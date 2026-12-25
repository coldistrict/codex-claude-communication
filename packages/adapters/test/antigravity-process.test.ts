import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { readFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newId } from "@collab/kernel";
import type { CouncilPreview } from "@collab/contracts";
import { antigravity } from "../src/antigravity.ts";

// Replace both launch APIs before importing the production adapter. No real
// executable, home directory or credential is used by this protocol fixture.
const fake = vi.hoisted(() => ({
  home: "",
  tasks: [] as string[],
  methods: [] as string[],
  fault: "",
  balance: 1,
  privateDirs: new Set<string>()
}));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => fake.home
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: (path: string) => (path.endsWith("/agy") ? Promise.resolve({ isFile: () => true }) : fs.lstat(path))
  };
});
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  createReadStream: () => [Buffer.from("fixture executable")]
}));
vi.mock("node:crypto", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:crypto")>();
  return {
    ...original,
    createHash: (algorithm: string) => {
      const hash = original.createHash(algorithm);
      const update = hash.update.bind(hash);
      hash.update = ((value: any) => {
        if (Buffer.isBuffer(value) && value.toString() === "fixture executable") {
          hash.digest = (() => "13582618a5470511c1fdecfb77f725757076785defb807e6803a06413e43f926") as any;
          return hash;
        }
        return update(value);
      }) as any;
      return hash;
    }
  };
});
vi.mock("node:child_process", () => ({
  execFile: (file: string, args: string[], _opts: unknown, complete: Function) => {
    if (args.includes("--verify")) expect(file).toBe("/usr/bin/codesign");
    const reset = (hours: number) => new Date(Date.now() + hours * 3600000).toISOString().slice(0, 19) + "Z";
    const weekly = reset(120);
    const short = reset(3);
    const percent = Math.round(fake.balance * 100) + "%";
    const stdout = args.includes("--version")
      ? "1.6.4"
      : args.includes("login")
        ? "Signed in as fixture (Google OAuth)."
        : args.includes("models")
          ? "gemini-4-neon-high\tHigh\ngemini-4-neon-xhigh\tExtra"
          : args.includes("usage")
            ? JSON.stringify({
                command: {
                  name: "usage",
                  data: {
                    groups: [
                      {
                        name: "Gemini Models",
                        description: "Gemini Neon",
                        buckets: [
                          { window: "weekly", remaining_fraction: fake.balance, reset_time: weekly },
                          { window: "5h", remaining_fraction: fake.balance, reset_time: short }
                        ]
                      }
                    ]
                  }
                },
                response: [
                  ["Gemini Models", "Weekly Limit Remaining", percent, weekly].join("\t"),
                  ["Gemini Models", "Five Hour Limit Remaining", percent, short].join("\t")
                ].join("\n"),
                status: "SUCCESS",
                usage: { total_tokens: 0 },
                num_turns: 0
              })
            : "";
    complete(null, { stdout, stderr: "" });
  },
  spawn: (_file: string, args: string[], options: any) => {
    expect(options.stdio).toBe("pipe");
    expect(Object.keys(options.env).sort()).toEqual(["HOME", "PATH"]);
    expect(args).toContain("--disable-telemetry");
    expect(args).toContain("--include-default-customizations=false");
    expect(JSON.parse(args[args.indexOf("--settings") + 1]!).useG1Credits).toBe(false);
    expect(JSON.stringify(args)).not.toContain("packet fixture");
    const dir = args.at(-1)!;
    expect(fake.privateDirs.has(dir)).toBe(false);
    fake.privateDirs.add(dir);
    mkdirSync(join(fake.home, dir, "antigravity-cli/cache"));
    const settingsPath = join(fake.home, dir, "antigravity-cli/settings.json");
    if (fake.fault !== "not-read") {
      const loaded = JSON.parse(readFileSync(settingsPath, "utf8"));
      expect(loaded).toEqual(JSON.parse(args[args.indexOf("--settings") + 1]!));
      if (fake.fault === "drift") {
        loaded.permissions.deny.pop();
        writeFileSync(settingsPath, JSON.stringify(loaded));
      }
    }
    if (fake.fault === "missing-opt-out")
      writeFileSync(join(fake.home, dir, "antigravity-cli/settings.json"), "{}");
    const stdin = new PassThrough(),
      stdout = new PassThrough(),
      stderr = new PassThrough();
    const end = (code: number) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      stdout.end();
      stderr.end();
      child.emit("close", code);
    };
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      exitCode: null as number | null,
      signalCode: null,
      kill: () => end(1)
    });
    stdin.on("finish", () => end(0));
    const emit = (msg: any) => stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    const update = (value: unknown) =>
      emit({ method: "session/update", params: { sessionId: dir, update: value } });
    const configOptions = (effort: string) =>
      [
        ["model", "gemini-4-neon"],
        ["mode", "default"],
        ["thought_level", effort]
      ].map(([id, currentValue]) => ({ id, currentValue, options: [{ value: currentValue }] }));
    stdin.on("data", (buffer) => {
      const { method, id, params } = JSON.parse(String(buffer));
      fake.methods.push(method);
      switch (method) {
        case "initialize":
          return emit({
            id,
            result: { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { tier: true } } } }
          });
        case "session/new":
          expect(params.mcpServers).toEqual([]);
          expect(readdirSync(params.cwd)).toEqual([]);
          return emit({
            id,
            result: {
              sessionId: dir,
              models: {
                currentModelId: "gemini-4-neon-high",
                availableModels: [{ modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-neon-xhigh" }]
              },
              modes: { currentModeId: "default" },
              configOptions: configOptions("high"),
              _meta: {
                antigravity: {
                  tier: { id: fake.fault === "tier" ? "unknown" : "g1-pro-tier", name: "Google AI Pro" }
                }
              }
            }
          });
        case "session/set_config_option":
          expect(params.value).toBe("xhigh");
          return emit({ id, result: { configOptions: configOptions(params.value) } });
        case "session/prompt":
          expect(params.sessionId).toBe(dir);
          fake.tasks.push(params.prompt[0].text);
          fake.balance -= 0.01;
          if (fake.fault === "partial") return end(0);
          if (fake.fault === "tool") update({ sessionUpdate: "tool_call" });
          if (fake.fault === "stderr") stderr.write("permission denied");
          const usage = {
            inputTokens: 5,
            outputTokens: 6,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 1,
            totalTokens: 12
          };
          update({
            sessionUpdate: "usage_update",
            used: 12,
            size: 8192,
            _meta: { antigravity: { turnUsage: usage } }
          });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"check":' } });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: '"neon"}' } });
          return emit({ id, result: { stopReason: "end_turn", usage } });
        case "session/close":
          emit({ id, result: {} });
          if (fake.fault === "late-permission")
            return emit({ id: 200, method: "session/request_permission", params: {} });
          if (fake.fault === "late-result") return emit({ id, result: {} });
          if (fake.fault === "late-output")
            return update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "extra" } });
          return update({ sessionUpdate: "usage_update", used: 12, size: 8192 });
        default:
          throw new Error("Unexpected fixture method");
      }
    });
    return child;
  }
}));
const profile = {
  toolPermission: "strict",
  useG1Credits: false,
  permissions: {
    deny: ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]
  }
};
beforeEach(() => {
  fake.home = mkdtempSync(join(tmpdir(), "duet-acp-fixture-"));
  fake.tasks.length = 0;
  fake.methods.length = 0;
  fake.fault = "";
  fake.balance = 1;
  vi.stubGlobal(
    "process",
    Object.create(process, { platform: { value: "darwin" }, arch: { value: "arm64" }, env: { value: {} } })
  );
  mkdirSync(join(fake.home, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(join(fake.home, ".gemini/antigravity-cli/settings.json"), JSON.stringify(profile));
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(readdirSync(fake.home)).toEqual([".gemini"]);
  rmSync(fake.home, { recursive: true, force: true });
});
it("drives a private ACP session through inspection, synthetic consent and a single stdin dispatch", async () => {
  const port = antigravity();
  const info = await port.inspect("xhigh");
  expect(info.blockers).toEqual([]);
  expect(fake.methods).toEqual(["initialize", "session/new", "session/set_config_option", "session/close"]);
  expect(fake.tasks).toHaveLength(0);
  const ready = await port.synthetic("xhigh", info.fingerprint);
  expect(ready.synthetic?.passed).toBe(true);
  expect(ready.fingerprint).toBe(info.fingerprint);
  const packet = {
    message: "packet fixture",
    route: "automatic",
    readiness: ready.fingerprint,
    effort: "xhigh",
    model: "gemini-4-neon-xhigh"
  } as CouncilPreview;
  const reply = await port.call(packet, newId("attempt"), new AbortController().signal);
  expect(reply.output).toBe('{"check":"neon"}');
  expect(fake.tasks).toEqual([expect.stringContaining("synthetic format check"), "packet fixture"]);
  expect(fake.methods.filter((m) => m === "initialize")).toHaveLength(
    fake.methods.filter((m) => m === "session/close").length
  );
});
for (const fault of ["tier", "partial", "tool", "stderr"])
  it("stops a failed ACP process on " + fault, async () => {
    const port = antigravity();
    const info = await port.inspect("high");
    fake.fault = fault;
    await expect(port.synthetic("high", info.fingerprint)).rejects.toThrow();
    expect(fake.tasks.length).toBe(fault === "tier" ? 0 : 1);
    expect((await port.inspect("high")).synthetic?.passed).toBeFalsy();
  });
it("loads the private policy without creating or requiring personal settings", async () => {
  rmSync(join(fake.home, ".gemini/antigravity-cli/settings.json"));
  const port = antigravity();
  const info = await port.inspect("high");
  expect(info.blockers).toEqual([]);
  expect((await port.synthetic("high", info.fingerprint)).synthetic?.passed).toBe(true);
  expect(readdirSync(join(fake.home, ".gemini/antigravity-cli"))).toEqual([]);
});
for (const fault of ["not-read", "drift"])
  it("blocks a private policy failure even with restrictive global settings: " + fault, async () => {
    fake.fault = fault;
    const port = antigravity();
    const info = await port.inspect("high");
    expect(info.blockers).toContainEqual(expect.stringContaining("tool restrictions"));
    await expect(port.synthetic("high", info.fingerprint)).rejects.toThrow();
    expect(fake.tasks).toHaveLength(0);
  });
it("refuses a missing private credit opt-out even with valid global settings", async () => {
  fake.fault = "missing-opt-out";
  const info = await antigravity().inspect("high");
  expect(info.blockers).toContainEqual(expect.stringContaining("credit overages"));
  expect(fake.tasks).toHaveLength(0);
});
it("never starts an agent with an explicit credit override", async () => {
  writeFileSync(
    join(fake.home, ".gemini/antigravity-cli/settings.json"),
    JSON.stringify({ ...profile, useG1Credits: true })
  );
  const info = await antigravity().inspect("high");
  expect(info.blockers).toContainEqual(expect.stringContaining("credit overages"));
  expect(fake.methods).toHaveLength(0);
});
for (const fault of ["late-permission", "late-result", "late-output"])
  it("rejects " + fault + " after the close acknowledgement", async () => {
    fake.fault = fault;
    const info = await antigravity().inspect("high");
    expect(info.blockers).toContainEqual(expect.stringContaining("session shutdown"));
    expect(fake.tasks).toEqual([]);
  });
it("refuses global hooks before starting any CLI session", async () => {
  mkdirSync(join(fake.home, ".gemini/config"));
  writeFileSync(join(fake.home, ".gemini/config/hooks.json"), "{}");
  expect((await antigravity().inspect("high")).blockers.length).toBeGreaterThan(0);
  expect(fake.methods).toEqual([]);
});
