import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { newId } from "@collab/kernel";
import type { CouncilPreview } from "@collab/contracts";
import { auditAntigravity } from "../../../tools/model-call-structure.ts";
import {
  guardedCritic,
  googleBlockers,
  positiveAllowance,
  checkProfile,
  sessionRestrictions,
  bindingFor,
  type GoogleEvidence
} from "../src/antigravity.ts";

import { NeonSession } from "../src/acp-session.ts";
const proof = {
  binding: "synthetic",
  pinned: true,
  clean: true,
  native: true,
  catalog: true,
  quota: true,
  subscription: true,
  noCredits: true,
  isolation: true,
  deny: true,
  privacy: true
};
const model = "gemini-4-neon-high";
function start() {
  let evidence: GoogleEvidence = { ...proof };
  const record = vi.fn();
  const agent = vi.fn(async (_task: string) => '{"check":"neon"}');
  const port = guardedCritic({ probe: async () => evidence, agent }, record);
  return { port, record, agent, set: (value: GoogleEvidence) => (evidence = value) };
}
const packet = (readiness: string) =>
  ({ route: "automatic", model, effort: "high", readiness, message: "bounded test" }) as CouncilPreview;
for (const key of Object.keys(proof))
  it("blocks missing " + key + " before a synthetic or project send", async () => {
    const f = start();
    f.set({ ...proof, [key]: undefined });
    const info = await f.port.inspect("high");
    expect(info.blockers.length).toBeGreaterThan(0);
    await expect(f.port.synthetic("high", info.fingerprint)).rejects.toThrow();
    await expect(
      f.port.call(packet(info.fingerprint), newId("attempt"), new AbortController().signal)
    ).rejects.toThrow();
    expect(f.agent).not.toHaveBeenCalled();
  });

it("separates explicit synthetic approval, drift checks and one-use dispatch", async () => {
  const f = start();
  const { fingerprint } = await f.port.inspect("high");
  const signal = new AbortController().signal;
  await expect(f.port.call(packet(fingerprint), newId("attempt"), signal)).rejects.toThrow();
  expect(f.agent).not.toHaveBeenCalled();
  const ready = await f.port.synthetic("high", fingerprint);
  expect(ready.synthetic?.passed).toBe(true);
  expect(f.agent.mock.calls[0]![0]).not.toContain("bounded test");
  expect(f.record).toHaveBeenCalledTimes(1);
  const id = newId("attempt");
  expect((await f.port.call(packet(fingerprint), id, signal)).identity).toEqual({
    model,
    effort: "high",
    reported: { model, effort: "high" }
  });
  await expect(f.port.call(packet(fingerprint), id, signal)).rejects.toThrow();
  f.set({ ...proof, binding: "changed" });
  await expect(f.port.call(packet(fingerprint), newId("attempt"), signal)).rejects.toThrow();
  f.set({ ...proof, quota: false });
  await expect(f.port.call(packet(fingerprint), newId("attempt"), signal)).rejects.toThrow();
  expect(f.agent).toHaveBeenCalledTimes(2);
});
it("does not repeat a connection test when two tabs approve the same session", async () => {
  const f = start();
  const { fingerprint } = await f.port.inspect("high");
  const results = await Promise.allSettled([
    f.port.synthetic("high", fingerprint),
    f.port.synthetic("high", fingerprint)
  ]);
  expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  await expect(f.port.synthetic("high", fingerprint)).rejects.toThrow();
  expect(f.agent).toHaveBeenCalledTimes(1);
  expect(f.record).toHaveBeenCalledTimes(1);
});
it("keeps failed synthetic checks disabled and honors abort before launch", async () => {
  const f = start();
  const { fingerprint } = await f.port.inspect("high");
  const controller = new AbortController();
  controller.abort();
  f.agent.mockResolvedValueOnce("wrong");
  await expect(f.port.synthetic("high", fingerprint)).rejects.toThrow();
  expect(f.record.mock.calls[0]![0].passed).toBe(false);
  await f.port.synthetic("high", fingerprint);
  await expect(f.port.call(packet(fingerprint), newId("attempt"), controller.signal)).rejects.toThrow();
  expect(f.agent).toHaveBeenCalledTimes(2);
});
it("does not infer effective safety or billing from metadata windows", () => {
  const report = quotaReport(0.2, 1, "20%", "100%").report();
  expect(positiveAllowance(report)).toBe(true);
  expect(positiveAllowance({ ...report, num_turns: 1 })).toBe(false);
  expect(positiveAllowance({ ...report, usage: { total_tokens: 1 } })).toBe(false);
  expect(googleBlockers({ pinned: true, clean: true, native: true, catalog: true, quota: true })).toHaveLength(
    5
  );
  const buckets = report.command.data.groups[0]!.buckets;
  for (const remaining_fraction of [0, -1, NaN, 1.1]) {
    buckets[1]!.remaining_fraction = remaining_fraction;
    expect(positiveAllowance(report)).toBe(false);
  }
  buckets.pop();
  expect(positiveAllowance(report)).toBe(false);
});

// Synthetic examples matching the two rounding cases seen with CLI 1.6.4.
function quotaReport(weekly: number, fiveHour: number, weeklyDisplay = "100%", fiveHourDisplay = "88%") {
  const reset = (hours: number) => new Date(Date.now() + hours * 3600000).toISOString().slice(0, 19) + "Z";
  const weekReset = reset(120);
  const shortReset = reset(3);
  const buckets = [
    { window: "weekly", remaining_fraction: weekly, reset_time: weekReset },
    { window: "5h", remaining_fraction: fiveHour, reset_time: shortReset }
  ];
  const display = [
    ["Gemini Models", "Weekly Limit Remaining", weeklyDisplay, weekReset],
    ["Gemini Models", "Five Hour Limit Remaining", fiveHourDisplay, shortReset]
  ];
  const report = () => ({
    status: "SUCCESS",
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: {
      name: "usage",
      data: { groups: [{ name: "Gemini Models", description: "Gemini Neon", buckets }] }
    },
    response: display.map((row) => row.join("\t")).join("\n")
  });
  return { report, buckets, display };
}

it("recognizes the CLI's rounded weekly and five-hour figures in the same zero-turn report", () => {
  const week = 1.0042;
  expect(positiveAllowance(quotaReport(week, 0.8821).report())).toBe(true);
  const { report, display, buckets } = quotaReport(week, 1.0068, "100%", "101%");
  display.reverse();
  buckets.reverse();
  expect(positiveAllowance(report())).toBe(true);
  expect(positiveAllowance({ ...report(), num_turns: 1 })).toBe(false);
  expect(positiveAllowance({ ...report(), usage: { total_tokens: 1 } })).toBe(false);
});

it("rejects contradictory or expired ordinary balances even below 100 percent", () => {
  const { report, display, buckets } = quotaReport(0.9665, 0.9832, "97%", "98%");
  expect(positiveAllowance(report())).toBe(true);
  for (const percent of ["0%", "96%", "99%"]) {
    display[1]![2] = percent;
    expect(positiveAllowance(report())).toBe(false);
  }
  display[1]![2] = "98%";
  buckets[0]!.reset_time = "2000-01-01T00:00:00Z";
  expect(positiveAllowance(report())).toBe(false);
  display[0]![3] = buckets[0]!.reset_time;
  expect(positiveAllowance(report())).toBe(false);
  expect(positiveAllowance(quotaReport(0.97, 0.001, "97%", "0%").report())).toBe(false);
});

it("does not round away exhaustion or accept a full percentage point of excess", () => {
  for (const value of [0, -1, NaN, Infinity, 1.01, 1.1]) {
    expect(positiveAllowance(quotaReport(value, 0.88, Math.round(100 * value) + "%").report())).toBe(false);
    expect(positiveAllowance(quotaReport(1.004, value, "100%", Math.round(100 * value) + "%").report())).toBe(
      false
    );
  }
  expect(positiveAllowance(quotaReport(1.004, 0.001, "100%", "0%").report())).toBe(false);
  expect(positiveAllowance(quotaReport(1.006, 0.88, "100%").report())).toBe(false);
  expect(positiveAllowance(quotaReport(1.004, 0.88, "100%", "87%").report())).toBe(false);
});

it.each([1, 1.004])("requires matching Gemini rows and future resets for weekly balance %s", (week) => {
  const { report, display, buckets } = quotaReport(week, 0.88);
  const valid = report();
  for (const response of [
    null,
    undefined,
    {},
    "",
    valid.response.split("\n")[0],
    valid.response.replace("Gemini Models", "Other models"),
    valid.response.replace("Weekly Limit Remaining", "Five Hour Limit Remaining"),
    valid.response + "\n" + valid.response.split("\n")[0],
    valid.response.replace("100%", "100% remaining")
  ]) {
    expect(positiveAllowance({ ...valid, response })).toBe(false);
  }
  buckets[0]!.reset_time = buckets[1]!.reset_time;
  expect(positiveAllowance(report())).toBe(false);
  for (const reset of ["", "invalid", "2000-01-01T00:00:00Z", "2099-02-31T12:00:00Z"]) {
    buckets[0]!.reset_time = reset;
    display[0]![3] = reset;
    expect(positiveAllowance(report())).toBe(false);
  }
});

it("rechecks a rounded report before dispatch and still requires the credit opt-out", async () => {
  const { report, display } = quotaReport(1.0042, 1.0068, "100%", "101%");
  const f = start();
  f.set({ ...proof, quota: positiveAllowance(report()) });
  const { fingerprint } = await f.port.inspect("high");
  const signal = new AbortController().signal;
  await f.port.synthetic("high", fingerprint);
  await f.port.call(packet(fingerprint), newId("attempt"), signal);
  display[1]![2] = "100%";
  f.set({ ...proof, quota: positiveAllowance(report()) });
  await expect(f.port.call(packet(fingerprint), newId("attempt"), signal)).rejects.toThrow();
  display[1]![2] = "101%";
  f.set({ ...proof, quota: positiveAllowance(report()), noCredits: false });
  const blocked = await f.port.inspect("high");
  expect(blocked.blockers).toContainEqual(expect.stringContaining("credit overages"));
  await expect(f.port.synthetic("high", blocked.fingerprint)).rejects.toThrow();
  expect(f.agent).toHaveBeenCalledTimes(2);
});

const options = (effort: string) =>
  [
    ["model", "gemini-4-neon"],
    ["mode", "default"],
    ["thought_level", effort]
  ].map(([id, currentValue]) => ({ id, currentValue, options: [{ value: currentValue }] }));
function fixtureSession() {
  return {
    sessionId: "fixture",
    models: {
      currentModelId: model,
      availableModels: [{ modelId: model }, { modelId: "gemini-4-neon-xhigh" }]
    },
    modes: { currentModeId: "default" },
    configOptions: options("high"),
    _meta: { antigravity: { tier: { id: "g1-pro-tier", name: "Google AI Pro" } } }
  };
}
const update = (data: unknown, sessionId = "fixture") =>
  JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: data } });
const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
function begin() {
  const s = new NeonSession("high");
  expect(s.open(fixtureSession())).toBe(true);
  s.begin();
  return s;
}
it("checks exact ACP model and thinking level before accepting a reply", () => {
  const s = new NeonSession("xhigh");
  expect(s.open(fixtureSession())).toBe(false);
  expect(() => s.begin()).toThrow();
  expect(() => s.configured(options("high"))).toThrow();
  s.configured(options("xhigh"));
  s.begin();
  expect(() => s.begin()).toThrow();
  const push = (u: any) => s.receive(update(u), 4);
  push({ sessionUpdate: "config_option_update", configOptions: options("xhigh") });
  push({ sessionUpdate: "usage_update", used: 0, size: 8192 });
  push({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "not part of the reply" } });
  push(chunk('{"check":'));
  push(chunk('"neon"}'));
  const end = s.receive('{"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn"}}', 4);
  expect(s.finish(end)).toBe('{"check":"neon"}');
  expect(() => push(chunk("duplicate"))).toThrow();
  expect(() => s.finish(end)).toThrow();
});
it("validates ACP message IDs and optional echoes against the single submitted task", () => {
  const session = new NeonSession("high");
  session.open(fixtureSession());
  session.begin("expected");
  const echo = (text: string) =>
    session.receive(update({ ...chunk(text), sessionUpdate: "user_message_chunk" }), 1);
  expect(() => echo("wrong")).toThrow();
  echo("expected");
  session.receive(update({ ...chunk("{}"), messageId: "answer" }), 1);
  expect(() => session.receive(update({ ...chunk("extra"), messageId: "another" }), 1)).toThrow();
  expect(session.finish({ stopReason: "end_turn" })).toBe("{}");
});
it("rejects mismatched model, effort, mode and subscription metadata", () => {
  for (const patch of [
    { models: { currentModelId: "other", availableModels: [{ modelId: model }] } },
    { configOptions: options("xhigh") },
    { modes: { currentModeId: "auto" } },
    { configOptions: [...options("high"), ...options("high")] },
    { _meta: {} },
    { _meta: { antigravity: { tier: { name: "Google AI Pro", id: "enterprise" } } } }
  ])
    expect(() => new NeonSession("high").open({ ...fixtureSession(), ...patch })).toThrow();
});
it("accepts bounded Gemini turn counters while rejecting any billing, tool or model override", () => {
  const report = (turnUsage: unknown) =>
    begin().receive(
      update({
        sessionUpdate: "usage_update",
        used: 10,
        size: 8192,
        _meta: { antigravity: { turnUsage } }
      }),
      3
    );
  expect(
    report({
      inputTokens: 30,
      outputTokens: 5,
      cachedReadTokens: 5,
      cachedWriteTokens: 0,
      thoughtTokens: 2,
      totalTokens: 42
    })
  ).toBeUndefined();
  for (const invalid of [
    { cost: 1 },
    { credits: 1 },
    { toolCall: {} },
    { permission: "granted" },
    { effort: "low" },
    { model: "fallback" },
    { totalTokens: -1 },
    { inputTokens: 0.5 },
    { error: "denied" }
  ])
    expect(() => report(invalid)).toThrow();
});
it("rejects permissions, tools, drift and malformed events even on a zero exit", () => {
  for (const raw of [
    "{",
    '{"jsonrpc":"2.0","id":1,"id":2,"result":{}}',
    '{"jsonrpc":"2.0","id":1,"error":{}}',
    '{"jsonrpc":"2.0","id":1,"method":"session/request_permission","params":{}}',
    '{"jsonrpc":"2.0","id":1,"method":"fs/read_text_file","params":{}}',
    '{"jsonrpc":"2.0","id":2,"result":{}}',
    update({ sessionUpdate: "tool_call" }),
    update({ sessionUpdate: "tool_call_update" }),
    update({ sessionUpdate: "current_mode_update", currentModeId: "auto" }),
    update({ sessionUpdate: "usage_update", used: 5, size: 10, cost: { amount: 1 } }),
    update({ sessionUpdate: "config_option_update", configOptions: options("xhigh") }),
    update({ ...chunk("a"), error: "bad" }),
    update(chunk("a"), "other"),
    update(chunk("x".repeat(65537))),
    update({ ...chunk("a"), content: { type: "image" } })
  ])
    expect(() => begin().receive(raw, 1)).toThrow();
  expect(() => begin().finish({ stopReason: "end_turn" })).toThrow();
  for (const result of [
    { stopReason: "cancelled" },
    { stopReason: "max_tokens" },
    { stopReason: "end_turn", error: "denied" },
    { stopReason: "end_turn", _meta: { antigravity: { turnUsage: { model: "other" } } } }
  ]) {
    const s = begin();
    s.receive(update(chunk("{}")), 1);
    expect(() => s.finish(result)).toThrow();
  }
});
it("binds the session to account, effort and policy without returning account data", () => {
  const state = checkProfile({});
  const scope = bindingFor("fixture", "g1-pro-tier", "high", state);
  expect(scope).toMatch(/^[a-f0-9]{64}$/);
  expect(bindingFor("fixture", "g1-pro-tier", "high", state)).toBe(scope);
  expect(bindingFor("changed", "g1-pro-tier", "high", state)).not.toBe(scope);
  expect(bindingFor("fixture", "g1-pro-tier", "xhigh", state)).not.toBe(scope);
});
it("uses the pinned CLI's disabled credit default only for omitted preferences", () => {
  expect(checkProfile({})).toEqual({ clean: true, noCredits: true });
  for (const value of [true, 0, null, "false", undefined, {}]) {
    expect(checkProfile({ useG1Credits: value }).noCredits).toBe(false);
  }
  expect(checkProfile({ useG1Credits: false }).noCredits).toBe(true);
});
it("rejects overrides, grants and partial profiles", () => {
  for (const bad of [
    { useG1Credits: true },
    { permissions: { allow: ["command(*)"] } },
    { agentMode: "auto" },
    { gcp: { project: "test" } },
    { modelProvider: "gemini" },
    { toolPermission: "always-proceed" },
    { unknown: true }
  ])
    expect(checkProfile(bad).clean).toBe(false);
  const deny = ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"];
  const profile = {
    toolPermission: "strict",
    useG1Credits: false,
    agentMode: "",
    modelProvider: "",
    enableTerminalSandbox: true,
    permissions: { allow: [], deny }
  };
  expect(checkProfile(profile)).toEqual({ clean: true, noCredits: true });
  expect(sessionRestrictions(profile)).toBe(true);
  for (const patch of [
    { toolPermission: "request-review" },
    { agentMode: "auto" },
    { modelProvider: "gemini" },
    { enableTerminalSandbox: false },
    { useG1Credits: true },
    { permissions: { allow: ["command(*)"], deny } },
    { permissions: { deny } }
  ])
    expect(sessionRestrictions({ ...profile, ...patch })).toBe(false);
  for (const rule of deny)
    expect(
      sessionRestrictions({ ...profile, permissions: { allow: [], deny: deny.filter((r) => r !== rule) } })
    ).toBe(false);
});
it("invalidates synthetic approval after a failed session or a temporary quota loss", async () => {
  const f = start();
  const { fingerprint } = await f.port.inspect("high");
  await f.port.synthetic("high", fingerprint);
  f.agent.mockRejectedValueOnce(new Error("interrupted"));
  await expect(
    f.port.call(packet(fingerprint), newId("attempt"), new AbortController().signal)
  ).rejects.toThrow();
  expect((await f.port.inspect("high")).synthetic).toBeUndefined();
  await f.port.synthetic("high", fingerprint);
  f.set({ ...proof, quota: false });
  await f.port.inspect("high");
  f.set({ ...proof });
  expect((await f.port.inspect("high")).synthetic).toBeUndefined();
});
it("audits all supported metadata sites and one guarded stdin-only agent site", () => {
  const source = readFileSync(new URL("../src/antigravity.ts", import.meta.url), "utf8");
  auditAntigravity("antigravity.ts", source);
  for (const bad of [
    source.replace('"--status"', '"--print"'),
    source.replace("!current.blockers.length", "true"),
    source.replace(/useG1Credits:\s*false/, "useG1Credits:true"),
    source.replace('"--gemini-dir"', '"--gemini-dir",task'),
    source.replace('"--disable-telemetry"', '"--unknown"'),
    source.replace("!googleBlockers(proof).length", "true"),
    source.replace("nativeSession(effort, deadline())", "nativeSession(effort,deadline(),{task,binding})"),
    source.replace("child.stdin.write(input)", "child.stdin.write(task)"),
    source + '\nrpc("session/prompt",{});',
    source + "\nspawn(binary,[]);",
    source + "\nconst again = officialAgent;",
    source + "\nconst start=spawn;"
  ]) {
    expect(() => auditAntigravity("antigravity.ts", bad)).toThrow();
  }
  for (const bad of [
    'import {spawn as go} from "node:child_process";',
    'exec["spawn"]("agy");',
    'const args=["--print"];',
    'const p = require("child_process");',
    'const p = await import("node:child_process");'
  ]) {
    expect(() => auditAntigravity("rogue.ts", bad)).toThrow();
  }
});
it("binds primary model starts to a live, single-provider, one-use Council claim", async () => {
  const { ModelStartGuard } = await import("../src/model-guard.ts");
  const guard = new ModelStartGuard();
  const controller = new AbortController();
  const auth = {
    id: newId("attempt"),
    kind: "council" as const,
    runId: "run_1",
    providers: ["claude" as const],
    recordedAt: new Date().toISOString(),
    council: { signal: controller.signal, deadline: Date.now() + 60000 }
  };
  expect(() => guard.authorize("codex", "run_1", auth)).toThrow();
  expect(() => guard.authorize("claude", "run_2", auth)).toThrow();
  expect(() =>
    guard.authorize("claude", "run_1", { ...auth, council: { ...auth.council, deadline: Date.now() - 1 } })
  ).toThrow();
  guard.authorize("claude", "run_1", auth);
  expect(() => guard.authorize("claude", "run_1", auth)).toThrow();
  controller.abort();
  expect(() => guard.authorize("claude", "run_1", { ...auth, id: newId("attempt") })).toThrow();
  expect(guard.started).toBe(1);
});
