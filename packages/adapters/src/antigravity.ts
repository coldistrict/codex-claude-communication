import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  GEMINI_GATES as gates,
  type CouncilSelection,
  type CriticPort,
  type CriticReadiness
} from "@collab/contracts";
import { assertSafe, NeonSession } from "./acp-session.ts";
import { councilJson, digest } from "@collab/kernel";

type Effort = CouncilSelection["effort"];
const binary = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../artifacts/runtime/antigravity/1.6.4/agy"
);
const pin = "13582618a5470511c1fdecfb77f725757076785defb807e6803a06413e43f926";
const version = "1.6.4";
const invokeMetadata = promisify(execFile);
const settings = {
  toolPermission: "strict",
  agentMode: "",
  modelProvider: "",
  enableTerminalSandbox: true,
  useG1Credits: false,
  permissions: {
    allow: [],
    deny: ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]
  }
};
const flags = [
  "--no-server",
  "--log-file",
  "/dev/null",
  "--disable-slash-commands",
  "--settings",
  JSON.stringify(settings)
];
const environment = () => ({ HOME: homedir(), PATH: "/usr/bin:/bin" });
const model = (effort: Effort) => "gemini-4-neon-" + effort;
const syntheticTask =
  'This is a synthetic format check with no project data. Use no tools. Reply with only this JSON object: {"check":"neon"}';

export type GoogleEvidence = Partial<Record<keyof typeof gates, boolean>> & {
  binding?: string;
  failedPhase?: string;
};
export function googleBlockers(e: GoogleEvidence) {
  return (Object.keys(gates) as (keyof typeof gates)[]).filter((k) => e[k] !== true).map((k) => gates[k]);
}

async function emptyWorkspace<T>(work: (cwd: string) => Promise<T>) {
  const cwd = await mkdtemp(join(tmpdir(), "duet-neon-"));
  try {
    return await work(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
async function verifyBinary(cwd: string) {
  if (process.platform !== "darwin" || process.arch !== "arm64" || !(await lstat(binary)).isFile())
    throw new Error("Unsupported runtime");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  if (hash.digest("hex") !== pin) throw new Error("Runtime changed");
  const options = { cwd, env: environment(), timeout: 10_000, maxBuffer: 8192 };
  await invokeMetadata(
    "/usr/bin/codesign",
    ["--verify", "--strict", "-R=anchor apple generic and certificate leaf[subject.OU] = EQHXZ8M8AV", binary],
    options
  );
  const info = await invokeMetadata(binary, ["--version"], options);
  if (info.stderr || info.stdout.trim() !== version) throw new Error("Unrecognized runtime");
}

export function positiveAllowance(report: any) {
  const groups = report?.command?.data?.groups;
  if (
    report?.status !== "SUCCESS" ||
    report.command?.name !== "usage" ||
    report.num_turns !== 0 ||
    report.usage?.total_tokens !== 0 ||
    !Array.isArray(groups)
  )
    return false;
  const gemini = groups.filter((g) => g?.name === "Gemini Models");
  const windows = gemini[0]?.buckets;
  if (
    gemini.length !== 1 ||
    !/\bGemini Neon\b/.test(gemini[0]?.description ?? "") ||
    !Array.isArray(windows) ||
    windows.length !== 2
  )
    return false;

  const weekly = windows.find((w) => w?.window === "weekly");
  const fiveHour = windows.find((w) => w?.window === "5h");
  const fractions = [weekly?.remaining_fraction, fiveHour?.remaining_fraction];
  if (!fractions.every((f) => Number.isFinite(f) && f > 0 && f < 1.01)) return false;

  // Corroborate both windows against the same zero-turn report, including
  // ordinary balances. CLI 1.6.4 can report slightly more than 100%.
  // A matching rounded display establishes availability only.
  if (typeof report.response !== "string") return false;
  const rows = report.response.split(/\r?\n/).filter((line: string) => line.startsWith("Gemini Models\t"));
  function matches(label: string, bucket: { remaining_fraction: number; reset_time?: unknown }) {
    const reset = bucket.reset_time;
    if (typeof reset !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(reset)) return false;
    const time = Date.parse(reset);
    const percent = Math.round(bucket.remaining_fraction * 100);
    return (
      time > Date.now() &&
      new Date(time).toISOString() === reset.replace("Z", ".000Z") &&
      percent > 0 &&
      rows.includes(["Gemini Models", label, percent + "%", reset].join("\t"))
    );
  }
  return (
    rows.length === 2 &&
    matches("Weekly Limit Remaining", weekly) &&
    matches("Five Hour Limit Remaining", fiveHour)
  );
}

const controls = [
  "--stdio",
  "--disable-telemetry",
  "--include-default-customizations=false",
  "--sandbox",
  "--log-file",
  "/dev/null"
];
const deadline = () => AbortSignal.timeout(30000);

async function optionalStat(path: string) {
  try {
    return await lstat(path);
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
    return undefined;
  }
}
async function cleanContext(home: string) {
  for (const dir of [".gemini", ".gemini/config", ".gemini/antigravity-cli", ".agents"]) {
    const info = await optionalStat(join(home, dir));
    if (info && !info.isDirectory()) return false;
  }
  for (const item of [
    ".gemini/AGENTS.md",
    ".gemini/GEMINI.md",
    ".agents/skills",
    ".gemini/skills",
    ".gemini/antigravity-cli/skills",
    ...[
      "AGENTS.md",
      "GEMINI.md",
      "hooks.json",
      "skills",
      "skills.json",
      "agents",
      "agents.json",
      "rules",
      "rules.json",
      "plugins",
      "plugins.json",
      "workflows",
      "workflows.json",
      "mcp_config.json"
    ].map((n) => ".gemini/config/" + n)
  ]) {
    const path = join(home, item);
    const info = await optionalStat(path);
    if (!info) continue;
    if (info.isDirectory() && !(await readdir(path)).length) continue;
    if (item.endsWith("mcp_config.json") && info.isFile() && info.size === 0) continue;
    return false;
  }
  return true;
}

// A personal profile can veto a conflicting route or grant. It never has to
// contain Duet's policy and cannot establish permission to launch a review.
export function checkProfile(profile: any) {
  // The pinned CLI stores only overrides. Its published settings schema sets
  // useG1Credits to false by default. Only a missing key gets that default.
  // https://antigravity.google/schemas/v1/settings.json
  const noCreditOverride =
    profile != null && (!Object.hasOwn(profile, "useG1Credits") || profile.useG1Credits === false);
  const safe =
    profile &&
    typeof profile === "object" &&
    !Array.isArray(profile) &&
    Object.keys(profile).every((k) =>
      [
        "toolPermission",
        "permissions",
        "useG1Credits",
        "agentMode",
        "modelProvider",
        "enableTerminalSandbox",
        "colorScheme"
      ].includes(k)
    ) &&
    !profile.modelProvider &&
    !profile.agentMode &&
    profile.enableTerminalSandbox !== false &&
    (!profile.toolPermission || profile.toolPermission === "strict") &&
    noCreditOverride;
  const permissions = profile?.permissions;
  const noGrants =
    !permissions ||
    (typeof permissions === "object" &&
      !Array.isArray(permissions) &&
      Object.keys(permissions).every((k) => ["allow", "deny", "ask"].includes(k)) &&
      [permissions.allow, permissions.ask].every((v) => v === undefined || (Array.isArray(v) && !v.length)));
  return {
    clean: !!safe && noGrants,
    noCredits: !!safe && noCreditOverride
  };
}
// Check the actual launch options and the isolated settings independently of
// preferences and of the object used to build the command line.
export function sessionRestrictions(value: any) {
  const deny = value?.permissions?.deny;
  return (
    value?.toolPermission === "strict" &&
    value.agentMode === "" &&
    value.modelProvider === "" &&
    value.enableTerminalSandbox === true &&
    value.useG1Credits === false &&
    Array.isArray(value.permissions?.allow) &&
    value.permissions.allow.length === 0 &&
    !Object.hasOwn(value.permissions, "ask") &&
    Array.isArray(deny) &&
    deny.length === 6 &&
    ["read_file", "write_file", "command", "read_url", "execute_url", "mcp"].every((name) =>
      deny.includes(name + "(*)")
    )
  );
}
async function profileState() {
  const path = join(homedir(), ".gemini/antigravity-cli/settings.json");
  const info = await optionalStat(path);
  if (!info) return checkProfile({});
  assertSafe(info.isFile() && info.size <= 65536);
  return checkProfile(councilJson(await readFile(path, "utf8"), 65536));
}

async function* records(stdout: NodeJS.ReadableStream) {
  let bytes = 0,
    pending = "",
    count = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of stdout) {
    assertSafe(Buffer.isBuffer(chunk));
    bytes += chunk.length;
    assertSafe(bytes <= 2 * 1024 * 1024);
    pending += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = pending.indexOf("\n")) !== -1) {
      assertSafe(i > 0 && ++count <= 8192);
      yield pending.slice(0, i);
      pending = pending.slice(i + 1);
    }
  }
  assertSafe(!pending && !decoder.decode());
}

export function bindingFor(
  account: string,
  tier: string,
  effort: Effort,
  profile: ReturnType<typeof checkProfile>
) {
  // Balances and reset timestamps change on every call. Recheck them for each
  // launch, but scope the synthetic pass to stable policy and identity only.
  return digest({ account, tier, effort, profile, pin, flags, controls, model: model(effort) });
}

async function nativeSession(effort: Effort, signal: AbortSignal, send?: { binding: string; task: string }) {
  const proof: GoogleEvidence = {
    clean: !Object.keys(process.env).some(
      (k) =>
        /^(?:GOOGLE_.*(?:KEY|PROJECT|TOKEN|CREDENTIALS|VERTEX.*)|GEMINI_.*(?:KEY|TOKEN)|CLOUDSDK_.*|ANTIGRAVITY_.*)$/i.test(
          k
        ) && process.env[k]
    )
  };
  let output = "";
  // Only local phase names are safe for the app. Never surface raw CLI errors.
  let phase = "runtime checks";
  try {
    await emptyWorkspace(async (cwd) => {
      await verifyBinary(cwd);
      proof.pinned = true;
      if (!proof.clean) return;
      proof.isolation = await cleanContext(homedir());
      if (!proof.isolation) return;
      const profile = await profileState();
      proof.clean = profile.clean;
      if (!profile.clean) return;
      const options = { cwd, env: environment(), timeout: 15000, maxBuffer: 256 * 1024, signal };
      const login = await invokeMetadata(binary, [...flags, "login", "--status"], options);
      proof.native = !login.stderr && /^Signed in as \S+ \(Google OAuth\)\.$/.test(login.stdout.trim());
      if (!proof.native) return;
      const catalog = await invokeMetadata(binary, [...flags, "models"], options);
      proof.catalog =
        !catalog.stderr.replace(/\r|([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] )?Fetching available models\.\.\.|\x1b\[K/g, "").trim() &&
        catalog.stdout.split("\n").filter((line) => line.split("\t")[0] === model(effort)).length === 1;
      const usage = await invokeMetadata(binary, [...flags, "usage", "--json"], options);
      proof.quota = !usage.stderr && positiveAllowance(councilJson(usage.stdout, 256 * 1024));
      if (!proof.quota || !proof.catalog) return;
      phase = "private session startup";
      // The official --gemini-dir option is home-relative. Only this session's
      // private state goes here. The CLI itself handles native OAuth.
      const root = await mkdtemp(join(homedir(), ".duet-neon-"));
      try {
        const privateSettings = join(root, "antigravity-cli", "settings.json");
        await mkdir(dirname(privateSettings), { mode: 0o700 });
        const policy = JSON.stringify(settings);
        await writeFile(privateSettings, policy, { flag: "wx", mode: 0o600 });
        // A read of this newly created private file is additional evidence of
        // profile discovery, not a report of individual effective permissions.
        // Inspect its timestamp before opening it ourselves. Fail closed when
        // this filesystem cannot report reads.
        await utimes(privateSettings, 1, new Date());
        const created = await lstat(privateSettings);
        signal.throwIfAborted();
        const child = spawn(binary, [...flags, "acp", ...controls, "--gemini-dir", basename(root)], {
          cwd,
          env: environment(),
          stdio: "pipe",
          signal,
          killSignal: "SIGKILL"
        });
        let failed = false;
        const stop = () => {
          failed = true;
          child.kill("SIGKILL");
        };
        child.stdin.on("error", stop);
        child.stdout.on("error", stop);
        child.stderr.on("data", stop);
        child.on("error", stop);
        const closed = new Promise<boolean>((resolve) => child.once("close", (code) => resolve(code === 0)));
        try {
          const lines = records(child.stdout);
          const session = new NeonSession(effort);
          let id = 0;
          async function rpc(method: string, params: unknown) {
            phase = method;
            signal.throwIfAborted();
            const input = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n";
            assertSafe(!failed && Buffer.byteLength(input) <= 1100000);
            child.stdin.write(input);
            for (;;) {
              const line = await lines.next();
              assertSafe(!line.done && !failed);
              const result = session.receive(line.value, id);
              if (result !== undefined) return result;
            }
          }
          const init = await rpc("initialize", {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: "duet", version: "1" }
          });
          assertSafe(init.protocolVersion === 1 && init.agentCapabilities?._meta?.antigravity?.tier === true);
          const current = await rpc("session/new", { cwd, mcpServers: [] });
          if (!session.open(current)) {
            const result = await rpc("session/set_config_option", {
              sessionId: session.sessionId,
              configId: "thought_level",
              value: effort
            });
            session.configured(result.configOptions);
          }
          proof.subscription = true;
          phase = "session policy checks";
          proof.privacy = (await optionalStat(join(root, "antigravity-cli/cache")))?.isDirectory() === true;
          const discovered = await lstat(privateSettings);
          assertSafe(
            discovered.isFile() &&
              discovered.ino === created.ino &&
              discovered.dev === created.dev &&
              discovered.nlink === 1 &&
              (discovered.mode & 0o077) === 0
          );
          const scoped = await readFile(privateSettings, "utf8");
          const sessionPolicy = councilJson(scoped, 65536);
          const launchPolicy = councilJson(flags.at(-1)!, 65536);
          // Unlike the user preferences, the session must contain an explicit
          // opt-out in both the CLI arguments and the private settings file.
          proof.noCredits =
            profile.noCredits &&
            scoped === policy &&
            sessionPolicy.useG1Credits === false &&
            launchPolicy.useG1Credits === false;
          proof.deny =
            discovered.atimeMs > created.atimeMs &&
            scoped === policy &&
            sessionRestrictions(sessionPolicy) &&
            sessionRestrictions(launchPolicy);
          assertSafe(
            scoped === policy &&
              (await readdir(cwd)).length === 0 &&
              (await cleanContext(homedir())) &&
              digest(await profileState()) === digest(profile)
          );
          proof.binding = bindingFor(login.stdout.trim(), session.tier, effort, profile);
          if (send) {
            assertSafe(
              !googleBlockers(proof).length && send.binding === proof.binding && !send.task.startsWith("/")
            );
            session.begin(send.task);
            const result = await rpc("session/prompt", {
              sessionId: session.sessionId,
              prompt: [{ type: "text", text: send.task }]
            });
            phase = "reply validation";
            output = session.finish(result);
          }
          await rpc("session/close", { sessionId: session.sessionId });
          phase = "session shutdown";
          child.stdin.end();
          // Informational notifications may race the close acknowledgement.
          // Reject any extra RPC result, text, request or tool event.
          for await (const line of lines) assertSafe(session.receive(line, id) === undefined);
          assertSafe((await closed) && !failed && !signal.aborted);
        } finally {
          if (child.exitCode === null && child.signalCode === null) stop();
          // A protocol rejection can leave the async reader paused at a
          // yielded frame. Discard unread bytes so close cannot wait on it.
          child.stdout.destroy();
          child.stderr.destroy();
          child.stdin.destroy();
          await closed;
        }
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    });
  } catch {
    delete proof.binding;
    proof.failedPhase = phase;
    if (send) throw new Error("Antigravity failed verification during " + phase + ".");
  }
  return { proof, output };
}
interface Runtime {
  probe(effort: Effort): Promise<GoogleEvidence>;
  agent(task: string, effort: Effort, signal: AbortSignal, binding: string): Promise<string>;
}
async function officialEvidence(effort: Effort) {
  return (await nativeSession(effort, deadline())).proof;
}
async function officialAgent(task: string, effort: Effort, signal: AbortSignal, binding: string) {
  const reply = await nativeSession(effort, signal, { task, binding });
  assertSafe(reply.proof.binding === binding && reply.output.trim());
  return reply.output;
}
/** A test double supplies BOTH interfaces. The native transport is private and
 * cannot be combined with fabricated evidence or flags via configuration. */
export function guardedCritic(
  runtime: Runtime,
  record?: (result: NonNullable<CriticReadiness["synthetic"]>) => void
): CriticPort {
  const proofs = new Map<string, NonNullable<CriticReadiness["synthetic"]>>();
  const used = new Set<string>();
  const active = new Map<Effort, string>();
  const testing = new Set<string>();
  const inspect = async (effort: Effort) => {
    assertSafe(effort === "high" || effort === "xhigh");
    const evidence = await runtime.probe(effort);
    const blockers = googleBlockers(evidence);
    if (!evidence.binding)
      blockers.push(
        evidence.failedPhase
          ? "Antigravity check failed during " + evidence.failedPhase + "."
          : "Missing verified session binding."
      );
    const fingerprint = digest({ effort, evidence, pin, flags, controls });
    const previous = active.get(effort);
    if (previous && previous !== fingerprint) proofs.delete(previous);
    active.set(effort, fingerprint);
    const synthetic = proofs.get(fingerprint);
    return { fingerprint, blockers, ...(synthetic ? { synthetic } : {}), binding: evidence.binding };
  };
  async function dispatch(
    task: string,
    effort: Effort,
    fingerprint: string,
    signal: AbortSignal,
    synthetic: boolean
  ) {
    const current = await inspect(effort);
    signal.throwIfAborted();
    assertSafe(
      !current.blockers.length &&
        current.fingerprint === fingerprint &&
        (synthetic ? task === syntheticTask : current.synthetic?.passed) &&
        Buffer.byteLength(task) <= 512 * 1024
    );
    assertSafe(current.binding);
    try {
      const output = await runtime.agent(task, effort, signal, current.binding);
      signal.throwIfAborted();
      assertSafe(output.trim() && Buffer.byteLength(output) <= 65536);
      // NeonSession validated the active model and effort in ACP session settings.
      // This is session confirmation, not a separate per-response model receipt.
      return { output, identity: { model: model(effort), effort, reported: { model: model(effort), effort } } };
    } catch (e) {
      proofs.delete(fingerprint);
      throw e;
    }
  }
  return {
    async inspect(effort) {
      const { binding, ...info } = await inspect(effort);
      return info;
    },
    async synthetic(effort, fingerprint, signal) {
      assertSafe(!testing.has(fingerprint) && !proofs.get(fingerprint)?.passed);
      testing.add(fingerprint);
      const result = {
        at: new Date().toISOString(),
        model: model(effort),
        runtime: "Antigravity " + version,
        passed: false
      };
      try {
        const reply = await dispatch(
          syntheticTask,
          effort,
          fingerprint,
          signal
            ? AbortSignal.any([signal, AbortSignal.timeout(ATTEMPT_TIMEOUT)])
            : AbortSignal.timeout(ATTEMPT_TIMEOUT),
          true
        );
        assertSafe(digest(councilJson(reply.output, 65536)) === digest({ check: "neon" }));
        result.passed = true;
      } finally {
        testing.delete(fingerprint);
        record?.(result);
        if (active.get(effort) === fingerprint) proofs.set(fingerprint, result);
      }
      const { binding, ...info } = await inspect(effort);
      return info;
    },
    async call(packet, attemptId, signal) {
      assertSafe(
        packet.route === "automatic" &&
          packet.model === model(packet.effort) &&
          /^attempt_[a-f0-9-]{36}$/.test(attemptId) &&
          !used.has(attemptId)
      );
      used.add(attemptId);
      return dispatch(packet.message, packet.effort, packet.readiness, signal, false);
    }
  };
}
const ATTEMPT_TIMEOUT = 360000;
export function antigravity(record?: (result: NonNullable<CriticReadiness["synthetic"]>) => void) {
  return guardedCritic({ probe: officialEvidence, agent: officialAgent }, record);
}
