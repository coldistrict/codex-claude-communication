import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMPOSER_CLAUDE_MODEL, PLANNING_EFFORTS, type PlanningEffort, type ProviderRole } from "@collab/contracts";
import { resolvePlanningProfile } from "../packages/service/src/planning-models.ts";
import {
  antigravity,
  ClaudeAgentAdapter,
  CodexAppServerClient,
  scrubProviderEnvironment,
} from "../packages/adapters/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const productRoot = resolve(here, "..");
const manifest = JSON.parse(await readFile(join(productRoot, "pin-manifest.json"), "utf8"));
const workspace = process.argv.includes("--workspace")
  ? resolve(process.argv[process.argv.indexOf("--workspace") + 1]!)
  : resolve(productRoot, "..");
const scrubbed = scrubProviderEnvironment(process.env);

// Authentication can be healthy while the installed catalog still lacks a
// new release. Exercise the same resolver as a real run without sending a prompt.
async function planningOptions(provider: ProviderRole, client: ClaudeAgentAdapter | CodexAppServerClient) {
  const requested = provider === "codex" ? "default" : COMPOSER_CLAUDE_MODEL;
  try {
    const rows = await client.listModels();
    const efforts = PLANNING_EFFORTS.flatMap(effort => {
      try {
        return [resolvePlanningProfile(provider, { model: requested, effort }, rows)];
      } catch {
        return [];
      }
    });
    return { requested, resolved: efforts[0]?.model ?? null, efforts: efforts.map(e => e.effortValue) };
  } catch {
    return { requested, resolved: null, efforts: [] as PlanningEffort[], error: "Model catalog unavailable" };
  }
}

const codex = new CodexAppServerClient({
  binary: manifest.codex.binary,
  cwd: workspace,
  env: scrubbed.env,
});
let codexResult;
let codexOptions;
try {
  codexResult = await codex.metadataPreflight({
    versionMatches: false,
    schemaMatches: false,
    forbiddenEnvironment: scrubbed.forbiddenPresent,
    spawnArgs: ["app-server", "--listen", "stdio://"],
    effectiveProviderOverride: false,
    subscriptionsRegistered: true,
  });
  if (codexResult.ok) codexOptions = await planningOptions("codex", codex);
} catch (error) {
  codexResult = {
    ok: false,
    provider: "codex",
    predicate: "codex.metadata_probe_failed",
    remedy: error instanceof Error ? error.message : String(error),
    billing: { provider: "codex", route: "unknown" },
  };
} finally {
  await codex.close();
}

const claude = new ClaudeAgentAdapter({ cwd: workspace, env: scrubbed.env });
const claudeResult = await claude.metadataPreflight({
  versionMatches: false,
  sdkMatches: false,
  forbiddenEnvironment: scrubbed.forbiddenPresent,
  spawnArgs: [],
  apiKeyHelperPresent: false,
  effectiveProviderOverride: false,
  subscriptionsRegistered: true,
});

const claudeOptions = claudeResult.ok ? await planningOptions("claude", claude) : undefined;
const extraHighReady = Boolean(codexOptions?.efforts.includes("xhigh") && claudeOptions?.efforts.includes("xhigh"));
const council = await antigravity().inspect("high");
const report = {
  council: { automatic:!council.blockers.length && council.synthetic?.passed === true, model:"gemini-4-neon-high", blockers:council.blockers, syntheticAvailable:!council.blockers.length },
  modelStarts: 0,
  creditPurchases: 0,
  automaticTopUpsEnabledByProduct: 0,
  resetCreditsConsumed: 0,
  codex: codexResult,
  claude: claudeResult,
  composer: { codex: codexOptions ?? null, claude: claudeOptions ?? null, extraHighReady },
  realProviderReady: Boolean(codexResult.ok && claudeResult.ok),
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(
  `RESULT ${JSON.stringify({
    suite: "doctor",
    passed: true,
    codexReady: Boolean(codexResult.ok),
    codexBillingRoute: codexResult.billing?.route ?? "unknown",
    claudeReady: Boolean(claudeResult.ok),
    claudeBillingRoute: claudeResult.billing?.route ?? "unknown",
    extraHighReady,
    modelStarts: 0,
  })}\n`,
);
