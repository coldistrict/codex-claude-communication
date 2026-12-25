import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  effectivePlanning,
  type CouncilPreview,
  type CouncilSelection,
  type CriticPort
} from "@collab/contracts";
import { EventStore, councilOrigin, criticReply, digest, newId } from "@collab/kernel";
import { exportRun } from "@collab/migration";
import { Coordinator } from "../src/coordinator.ts";
import type { PlanningCall } from "../src/planning-runner.ts";
import {
  changedBody,
  councilFixture,
  criticText,
  fakeCritic,
  finding,
  originalBody,
  type Scenario
} from "./council-fixture.ts";

const manual: CouncilSelection = { route: "manual", effort: "high", evidence: [] };
const automatic: CouncilSelection = { ...manual, route: "automatic" };
async function setup(
  scenario: Scenario = {},
  extra = {},
  auto?: {
    effort: CouncilSelection["effort"];
    critic?: (port: CriticPort) => CriticPort;
  }
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "duet-council-test-")));
  const file = join(root, "test.sqlite");
  const calls: PlanningCall[] = [];
  const sent: CouncilPreview[] = [];
  const critic = fakeCritic(sent, extra);
  const options = {
    codexBinary: "/unused",
    critic: auto?.critic?.(critic) ?? critic,
    planning: { portFactory: () => councilFixture(calls, { ...scenario, conditions: ["Recovery"] }) }
  };
  let store = new EventStore(file);
  let coordinator = new Coordinator(store, options);
  onTestFinished(async () => {
    await coordinator.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, "private-name.md"), "Redacted context sk-abcdefghijklmnop");
  const source = coordinator.createRun({
    goal: "Check the task",
    workflow: "planning",
    workspace: root,
    planningProfile: "deep",
    ...(auto ? { autoCouncil: { version: 1 as const, effort: auto.effort } } : {}),
    attachmentPaths: ["private-name.md"],
    completionEvidence: ["Recovery"]
  });
  await vi.waitFor(() => expect(store.projection(source).state).toBe("completed_consensus"));
  const original = store.projection(source);
  const id = councilOrigin(original, "fixture").goal.runId;
  const current = () => store.projection(id);
  const wait = async () =>
    vi.waitFor(
      () => expect(["waiting_user", "completed_consensus", "failed", "cancelled"]).toContain(current().state),
      { timeout: 4000, interval: 10 }
    );
  const exchange = async (route: CouncilSelection = manual) => {
    const target = current().goal ? id : source;
    const { packet, token } = await coordinator.council.preview(target, route);
    await coordinator.council.consent(target, token, packet.approval);
    if (route.route === "manual") coordinator.council.importReply(id, current().seq, criticText(packet, extra));
    await wait();
    return packet;
  };
  return {
    root,
    id,
    source,
    calls,
    sent,
    original,
    current,
    wait,
    exchange,
    get store() {
      return store;
    },
    get runner() {
      return coordinator.council;
    },
    get coordinator() {
      return coordinator;
    },
    async restart() {
      await coordinator.shutdown();
      store.close();
      store = new EventStore(file);
      coordinator = new Coordinator(store, options);
    }
  };
}

it("preserves a single manual exchange across restart, rejects bad pastes and leaves the source immutable", async () => {
  const f = await setup();
  const before = exportRun(f.store, f.source, join(f.root, "before")).checksums;
  const p = await f.runner.preview(f.source, { ...manual, evidence: ["E3"] });
  const other = await f.runner.preview(f.source, manual);
  expect(f.current().goal).toBeNull();
  expect(p.packet.warnings).toHaveLength(1);
  expect(p.packet.message).toContain(originalBody);
  expect(p.packet.message).toContain("[REDACTED]");
  expect(p.packet.message).not.toMatch(/private-name|sk-abcdefghijklmnop|approved|claude|\/Users|\.sqlite/);
  const consent = (x: typeof p) => f.runner.consent(f.source, x.token, x.packet.approval);
  expect(await Promise.all([consent(p), consent(other)])).toEqual([f.id, f.id]);
  await f.restart();
  expect(await consent(other)).toBe(f.id);
  const run = f.current();
  expect(run.council?.packets.critique).toEqual(p.packet);
  expect(run.council?.usedMs).toBe(0);
  for (const raw of [
    "{",
    "☃".repeat(30000),
    ...[
      { phase: "final" },
      { version: 0 },
      { reference: "stale" },
      { permission: "allow" },
      { findings: Array(9).fill(finding) },
      { findings: [finding, finding] },
      { findings: [{ ...finding, issue: "x".repeat(2001) }] },
      { findings: [{ ...finding, references: [{ id: "E2", quote: "no", omission: "" }] }] },
      { findings: [{ ...finding, references: [{ id: "document", quote: "invented", omission: "" }] }] }
    ].map((x) => criticText(p.packet, x))
  ]) {
    expect(() => f.runner.importReply(f.id, run.seq, raw)).toThrow();
    expect(f.current().seq).toBe(run.seq);
  }
  f.runner.importReply(f.id, run.seq, criticText(p.packet));
  expect(() => f.runner.importReply(f.id, run.seq, criticText(p.packet))).toThrow();
  expect(f.calls).toHaveLength(0);
  const seq = f.current().seq;
  f.runner.authorize(f.id, seq);
  expect(() => f.runner.authorize(f.id, seq)).toThrow();
  await f.wait();
  expect(f.calls.map((c) => c.key)).toEqual([
    "respond:codex",
    "respond:claude",
    "reconcile",
    "confirm:codex",
    "confirm:claude"
  ]);
  expect(f.calls[0]!.prompt).toEqual(f.calls[1]!.prompt);
  expect(f.calls[0]!.prompt).not.toContain("publishable explanation for F1");
  const final = await f.exchange();
  expect(final.message).toContain(changedBody);
  expect(final.message).not.toMatch(/codex|claude|approved|private-name|\/Users|sk-abcdefghijklmnop/i);
  expect(() => criticReply(criticText(final, { verdicts: [] }), final, ["F1"])).toThrow();
  expect(f.current().council!.final!.concerns[0]?.id).toBe("N1");
  expect(f.current().council!.final!.verdicts[0]?.verdict).toBe("disputed");
  expect(f.calls).toHaveLength(5);
  await f.restart();
  const plan = effectivePlanning(f.current())!;
  expect(plan.documents[0]!.body).toBe(changedBody);
  expect(plan.reviews).toHaveLength(2);
  expect(f.store.verifyHashChain(f.id).ok).toBe(true);
  expect(exportRun(f.store, f.source, join(f.root, "after")).checksums).toEqual(before);
  exportRun(f.store, f.id, join(f.root, "audit"));
  const text = readFileSync(join(f.root, "audit", "document.md"), "utf8");
  expect(text).toContain(changedBody);
  expect(text).toContain("disputed");
  expect(text).toContain("new race");
  const next = f.coordinator.createRun({
    goal: "Next",
    workflow: "planning",
    projectRunId: f.id,
    includeAnswer: true
  });
  await vi.waitFor(() => expect(f.store.projection(next).completedAt).toBeTruthy());
  expect(f.store.projection(next).planning!.context[1]?.content).toContain(changedBody);
  await expect(f.runner.preview(f.id, manual)).rejects.toThrow();
});

for (const [title, scenario, primaryCount] of [
  ["unanimous rejection", { reject: true }, 2],
  ["revision", {}, 5],
  ["refusal", { refuse: true }, 5],
  ["unchanged", { unchanged: true }, 5],
  ["one recovery each", { recover: true }, 7]
] as const)
  for (const route of [automatic, manual])
    it(title + " via " + route.route, async () => {
      const f = await setup(scenario);
      await f.exchange(route);
      expect(f.current().council!.stage).toBe("authorize");
      f.runner.authorize(f.id, f.current().seq);
      await f.wait();
      expect(f.current().council!.stage).toBe("final");
      const final = await f.exchange(route);
      expect(f.current().state).toBe("completed_consensus");
      expect(f.sent.length).toBe(route.route === "automatic" ? 2 : 0);
      expect(f.calls.length).toBe(primaryCount);
      const c = f.current().council!;
      expect(c.attempts.length).toBe(primaryCount + f.sent.length);
      expect(c.usedMs).toBe(c.attempts.reduce((n, a) => n + a.durationMs!, 0));
      expect(new Set(c.attempts.map((a) => a.id)).size).toBe(c.attempts.length);
      expect(c.outcome!.confirmed).toBe(title !== "refusal");
      const changed = title === "revision" || title === "one recovery each";
      expect(final.message).toContain(changed ? changedBody : originalBody);
      expect(effectivePlanning(f.current())!.documents[0]!.number).toBe(changed ? 2 : 1);
      if (title === "refusal") expect(c.outcome?.rows[0]?.decision).toBe("unresolved");
    });

for (const route of [automatic, manual])
  for (const findings of [[], [{ ...finding, severity: "minor" }]])
    it("ends immediately without primary work", async () => {
      const f = await setup({}, { findings });
      await f.exchange(route);
      expect(f.current().state).toBe("completed_consensus");
      expect(f.calls).toHaveLength(0);
      expect(f.sent).toHaveLength(route.route === "automatic" ? 1 : 0);
    });

it("requires current Deep consensus, read-only binding, matching actor and fresh claims", async () => {
  const f = await setup();
  const p = await f.runner.preview(f.source, manual);
  const origin = councilOrigin(f.original, "fixture");
  for (const source of [
    { ...f.original, completedAt: null },
    { ...f.original, state: "cancelled" as const },
    {
      ...f.original,
      planning: { ...f.original.planning!, answers: [{ question: "?", answer: "yes", cardId: "1" }] }
    }
  ]) {
    expect(() => councilOrigin(source, "fixture")).toThrow();
  }
  const { id, runId, createdAt, digest: _, ...base } = origin.goal;
  base.authority.writableRoots = ["/"];
  expect(() =>
    f.store.appendFresh({
      type: "goal_set",
      actor: "user",
      idempotencyKey: "forged",
      runId: f.id,
      expectedSeq: 0,
      payload: { ...origin, goal: { id, runId, createdAt, ...base, digest: digest(base) }, packet: p.packet }
    })
  ).toThrow();
  await f.runner.consent(f.source, p.token, p.packet.approval);
  expect(() => f.coordinator.retryRealPreflight(f.id)).toThrow();
  expect(() =>
    f.store.append({
      type: "work_claimed",
      actor: "coordinator",
      runId: f.id,
      idempotencyKey: "bypass",
      payload: {},
      expectedSeq: 1
    })
  ).toThrow();
  expect(() =>
    f.store.append({
      type: "council_import",
      actor: "system",
      runId: f.id,
      idempotencyKey: "bypass",
      payload: { raw: criticText(p.packet) },
      expectedSeq: 1
    })
  ).toThrow();
  expect(f.calls).toHaveLength(0);
});

it("charges an uncertain pre-spawn claim exactly once, and requires explicit recovery", async () => {
  const f = await setup();
  await f.exchange();
  const seq = f.current().seq;
  const stage = "authorize";
  f.store.appendFresh({
    type: "council_authorized",
    actor: "user",
    runId: f.id,
    expectedSeq: seq,
    idempotencyKey: "allow",
    payload: { stage, binding: digest({ runId: f.id, seq, stage }) }
  });
  const started = Date.now();
  const claim = {
    type: "council_claimed",
    actor: "coordinator",
    runId: f.id,
    expectedSeq: seq + 1,
    idempotencyKey: "only",
    ts: new Date(started).toISOString(),
    payload: {
      stage: "respond:codex",
      role: "codex",
      id: newId("attempt"),
      started,
      deadline: started + 360000,
      status: "active"
    }
  } as const;
  f.store.appendFresh(claim);
  expect(() => f.store.appendFresh(claim)).toThrow();
  await f.restart();
  await f.restart();
  expect(f.current().council).toMatchObject({ stage: "recover", usedMs: 360000 });
  expect(f.calls).toHaveLength(0);
  f.runner.authorize(f.id, f.current().seq);
  await f.wait();
  expect(f.calls).toHaveLength(5);
  expect(f.current().council?.attempts.length).toBe(6);
});

it("stops after a second invalid primary response", async () => {
  const f = await setup({ fail: "claude" });
  await f.exchange();
  f.runner.authorize(f.id, f.current().seq);
  await f.wait();
  expect(f.calls).toHaveLength(3);
  expect(f.current().state).toBe("failed");
  expect(effectivePlanning(f.current())!.documents[0]!.body).toBe(originalBody);
});
it("rejects secrets and invalid automated output", async () => {
  const f = await setup({ body: "My secret ghp_abcdefghijklmnopqrstuv" });
  await expect(f.runner.preview(f.source, manual)).rejects.toThrow(/secret/);
  const g = await setup({}, { permission: "allow" });
  await g.exchange(automatic);
  expect(g.current().state).toBe("failed");
  expect(g.current().council?.reason).toContain("required fields");
  expect(g.sent.length).toBe(1);
});
it("keeps old disclosures replayable and binds the new reply instructions to approval", async () => {
  const f = await setup();
  const { councilPacket } = await import("@collab/kernel");
  const prior = councilPacket(f.original, "critique", manual, "unverified", 1);
  const current = await f.runner.preview(f.source, manual);
  expect(current.packet.message).toContain("No Markdown fences");
  expect(current.packet.format).toBe(3);
  expect(current.packet.message).toContain("Derive the expected result independently");
  expect(current.packet.message).toContain("try a concrete counterexample");
  expect(current.packet.message).toContain("Do not invent problems");
  expect(current.packet.approval).not.toBe(prior.approval);
  expect(prior).not.toHaveProperty("format");
  const origin = councilOrigin(f.original, new Date().toISOString());
  f.store.appendFresh({
    runId: f.id,
    type: "goal_set",
    actor: "user",
    expectedSeq: 0,
    idempotencyKey: "prior-format",
    ts: origin.goal.createdAt,
    payload: { ...origin, packet: prior }
  });
  await f.restart();
  expect(f.current().council?.packets.critique).toEqual(prior);
});
it("reports a rejected packet without storing the invalid response or sending again", async () => {
  const f = await setup({}, { reference: "bad-test-reference" });
  await f.exchange(automatic);
  await f.restart();
  expect(f.current().council?.reason).toContain("packet or phase");
  expect(JSON.stringify(f.current())).not.toContain("bad-test-reference");
  expect(f.sent).toHaveLength(1);
  expect(f.calls).toHaveLength(0);
});
it("cancels active work without accepting a late answer", async () => {
  let release!: () => void;
  const f = await setup({ before: async () => new Promise<void>((resolve) => (release = resolve)) });
  await f.exchange();
  f.runner.authorize(f.id, f.current().seq);
  await vi.waitFor(() => expect(f.calls).toHaveLength(1));
  await f.coordinator.cancelRun(f.id);
  release();
  await f.restart();
  expect(f.current().state).toBe("cancelled");
  expect(f.current().council!.responses).toEqual({});
  expect(f.store.projection(f.source)).toEqual(f.original);
});

for (const point of [
  "before-claim",
  "claim",
  "inside-primary",
  "reply",
  "lost-google",
  "auto-source",
  "auto-linked",
  "auto-packet",
  "auto-authorize",
  "auto-final",
  "auto-lost"
])
  it(
    "recovers after abrupt process exit at " + point,
    async () => {
      const { spawnSync } = await import("node:child_process");
      const { fileURLToPath } = await import("node:url");
      const root = realpathSync(mkdtempSync(join(tmpdir(), "duet-crash-test-")));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const child = spawnSync(
        process.execPath,
        ["--import", "tsx", fileURLToPath(new URL("./council-crash-worker.ts", import.meta.url)), root, point],
        { timeout: 10000 }
      );
      expect(child.status, child.stderr.toString()).toBe(93);
      const store = new EventStore(join(root, "crash.sqlite"));
      const calls: PlanningCall[] = [];
      const sent: CouncilPreview[] = [];
      const coord = new Coordinator(store, {
        codexBinary: "/unused",
        critic: fakeCritic(sent),
        planning: { portFactory: () => councilFixture(calls) }
      });
      try {
        const id = store.listRunIds().find((x) => store.projection(x).council)!;
        const read = () => store.projection(id);
        const c = read().council!;
        expect(sent.length + calls.length).toBe(0);
        if (point === "auto-lost") {
          expect(read().state).toBe("failed");
          expect(c.attempts[0]).toMatchObject({ stage: "critique", status: "interrupted" });
          expect(() => coord.council.authorize(id, read().seq)).toThrow();
          expect(sent).toHaveLength(0);
        } else if (point.startsWith("auto-")) {
          expect(read().state).toBe("waiting_user");
          expect(c.paused).toBe(true);
          const seq = read().seq;
          coord.council.authorize(id, seq);
          expect(() => coord.council.authorize(id, seq)).toThrow();
          await vi.waitFor(() => expect(read().state).toBe("completed_consensus"));
          expect(sent.map((p) => p.phase)).toEqual(
            ["auto-final", "auto-authorize"].includes(point) ? ["final"] : ["critique", "final"]
          );
          expect(read().council!.attempts.map((a) => a.stage)).toEqual([
            "critique",
            "respond:codex",
            "respond:claude",
            "reconcile",
            "confirm:codex",
            "confirm:claude",
            "final"
          ]);
          expect(effectivePlanning(read())?.documents[0]?.body).toBe(changedBody);
          expect(store.verifyHashChain(id).ok).toBe(true);
        } else if (point === "before-claim") {
          expect(c.packets.critique).toBeUndefined();
          const replacement = await coord.council.preview(id, manual);
          await coord.council.consent(id, replacement.token, replacement.packet.approval);
          expect(read().council!.packets.critique?.route).toBe("manual");
        } else if (point === "lost-google") {
          expect(read().state).toBe("failed");
          expect(c.usedMs).toBe(360000);
          await expect(coord.council.preview(id, manual)).rejects.toThrow();
        } else {
          expect(c.attempts).toHaveLength(1);
          expect(c.attempts[0]!.status).toBe(point === "reply" ? "ok" : "interrupted");
          if (point === "reply") expect(c.paused).toBe(true);
          else expect(c.usedMs).toBe(360000);
          coord.council.authorize(id, read().seq);
          await vi.waitFor(() => expect(read().council?.stage).toBe("final"));
          expect(calls[0]!.key).toBe(point === "reply" ? "respond:claude" : "respond:codex");
          expect(calls.length).toBe(point === "reply" ? 4 : 5);
          expect(sent).toHaveLength(0);
        }
      } finally {
        await coord.shutdown();
        store.close();
      }
    },
    15000
  );

it("deduplicates concurrent automated previews before and after restart", async () => {
  const f = await setup();
  const previews = await Promise.all([
    f.runner.preview(f.source, automatic),
    f.runner.preview(f.source, automatic)
  ]);
  const approve = (p: (typeof previews)[number]) => f.runner.consent(f.source, p.token, p.packet.approval);
  expect(await Promise.all(previews.map(approve))).toEqual([f.id, f.id]);
  await f.wait();
  await f.restart();
  expect(await approve(previews[0])).toBe(f.id);
  expect(f.sent).toHaveLength(1);
  expect(f.current().council?.attempts).toHaveLength(1);
  await f.coordinator.cancelRun(f.id);
  expect(f.calls).toHaveLength(0);
});

it("keeps the agreed revision on declining final disclosure", async () => {
  const f = await setup();
  await f.exchange(automatic);
  f.runner.authorize(f.id, f.current().seq);
  await f.wait();
  const last = await f.runner.preview(f.id, automatic);
  await f.coordinator.cancelRun(f.id);
  await expect(f.runner.consent(f.id, last.token, last.packet.approval)).rejects.toThrow();
  expect(f.sent).toHaveLength(1);
  expect(effectivePlanning(f.current())!.documents[0]!.body).toBe(changedBody);
  expect(f.current().state).toBe("cancelled");
});

it("excludes raw continuations, local metadata, history and private votes from both messages", async () => {
  const f = await setup();
  const { councilPacket } = await import("@collab/kernel");
  const next = f.coordinator.createRun({
    goal: "Consider the next step",
    workflow: "planning",
    planningProfile: "deep",
    includeAnswer: true,
    projectRunId: f.source,
    completionEvidence: ["Recovery"]
  });
  await vi.waitFor(() => expect(f.store.projection(next).completedAt).toBeTruthy());
  const source = f.store.projection(next);
  const previous = source.planning!.context[1]!;
  expect(previous.content).toContain("codex review: approved");
  const preview = await f.runner.preview(next, manual);
  expect(preview.packet.withheld).toContain(previous.id);
  await expect(f.runner.preview(next, { ...manual, evidence: [previous.id] })).rejects.toThrow();
  for (const phase of ["critique", "final"] as const) {
    const run = structuredClone(source);
    run.planning!.context[1]!.content = "private-vote token abcdefghijklmnopqrstuvwxyz";
    run.planning!.documents[0]!.dispositions.push({
      objectionId: "codex-name",
      disposition: "addressed",
      reason: "vote-123"
    });
    run.planning!.reviews[0]!.rationale = "hidden judgment";
    if (phase === "final")
      run.council = {
        original: run.planning!,
        responses: {},
        checks: {},
        outcome: { confirmed: true, rows: [] },
        findings: [finding],
        packets: {},
        attempts: [],
        usedMs: 0,
        primaryAuthorized: true,
        stage: "final"
      };
    const packet = councilPacket(run, phase, manual, "unverified");
    expect(packet.message).not.toMatch(
      /private-vote|abcdefg|vote-123|codex-name|hidden judgment|earlier answer|\/Users|approved/i
    );
    expect(packet.message).toContain(originalBody);
    expect(packet.warnings.length).toBeGreaterThan(0);
    if (phase === "critique")
      expect(() =>
        criticReply(
          criticText(packet, {
            findings: [{ ...finding, references: [{ id: previous.id, quote: "private-vote", omission: "" }] }]
          }),
          packet,
          []
        )
      ).toThrow(/withheld/);
  }
});

for (const kind of [
  "wrong revision",
  "wrong response",
  "missing row",
  "duplicate row",
  "unchanged correction",
  "unmet condition"
])
  it("refuses " + kind + " without promoting the candidate", async () => {
    const f = await setup({
      alter(input, output) {
        if (input.key === "confirm:claude") {
          if (kind === "wrong revision") output.revision = "earlier";
          if (kind === "wrong response") output.responseDigest = "different";
          if (kind === "unmet condition") output.conditions[0].status = "unmet";
        }
        if (input.key === "reconcile") {
          if (kind === "unchanged correction") output.document.body = originalBody;
          if (kind === "missing row") output.rows = [];
          if (kind === "duplicate row") output.rows.push(output.rows[0]);
        }
      }
    });
    await f.exchange(automatic);
    f.runner.authorize(f.id, f.current().seq);
    await f.wait();
    expect(f.current().state).toBe("failed");
    expect(f.sent).toHaveLength(1);
    expect(effectivePlanning(f.current())!.documents[0]!.body).toBe(originalBody);
    const next = f.coordinator.createRun({ goal: "Follow up", projectRunId: f.id, includeAnswer: true }, true);
    expect(f.store.projection(next).goal!.continuation!.revision).toBe(
      f.original.planning!.documents[0]!.revision
    );
  });

it("charges a timed-out attempt, stops the pending provider and allows one explicit recovery", async () => {
  const expired = new AbortController();
  const f = await setup({
    before: async (input) => {
      if (f.calls.length === 1) {
        expired.abort();
        await Promise.resolve();
        expect(input.signal.aborted).toBe(true);
      }
    }
  });
  await f.exchange();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(() => expired.signal);
  try {
    f.runner.authorize(f.id, f.current().seq);
    await f.wait();
    expect(f.current().council!.stage).toBe("recover");
    expect(f.current().council!.attempts[0]).toMatchObject({ status: "timeout", durationMs: 360000 });
    expect(f.calls.length).toBe(1);
    f.runner.authorize(f.id, f.current().seq);
    await f.wait();
    expect(f.current().council!.stage).toBe("final");
    expect(f.calls.length).toBe(6);
  } finally {
    timeout.mockRestore();
  }
});

it("reserves downstream capacity and stops before a credit-funded call", async () => {
  const { capacity } = await import("@collab/kernel");
  const { CouncilRunner } = await import("../src/council-runner.ts");
  const f = await setup();
  await f.exchange();
  const c = f.current().council!;
  expect(capacity({ ...c, usedMs: 3600000 }, "respond:codex")).toMatch(/time/);
  expect(capacity({ ...c, attempts: Array(4).fill({ role: "codex" }) }, "respond:codex")).toMatch(/remaining/);
  expect(capacity({ ...c, attempts: Array(3).fill({ role: "claude" }) }, "confirm:claude")).toMatch(/Provider/);
  const blocked = new CouncilRunner(f.store, {
    codexBinary: "/unused",
    portFactory: () => {
      const port = councilFixture(f.calls);
      return {
        ...port,
        async preflight() {
          const routes = await port.preflight();
          routes.claude.billing.route = "existing_credits";
          return routes;
        }
      };
    }
  });
  blocked.authorize(f.id, f.current().seq);
  await f.wait();
  expect(f.current().state).toBe("failed");
  expect(f.current().council!.attempts[0]!.status).toBe("blocked");
  expect(f.calls).toHaveLength(0);
});

it("does not send on readiness drift, forged synthetic consent or duplicated action", async () => {
  const { CouncilRunner } = await import("../src/council-runner.ts");
  const f = await setup();
  const critic = fakeCritic(f.sent);
  const synthetic = vi.fn(critic.inspect);
  const port = {
    ...critic,
    synthetic,
    inspect: async (effort: CouncilSelection["effort"]) => {
      const value = await critic.inspect(effort);
      return synthetic.mock.calls.length ? value : { fingerprint: value.fingerprint, blockers: [] };
    }
  };
  const runner = new CouncilRunner(
    f.store,
    { codexBinary: "/unused", portFactory: () => councilFixture(f.calls) },
    port
  );
  const ready = await runner.inspect(f.source, "high");
  await expect(runner.synthetic(f.source, "xhigh", ready.fingerprint)).rejects.toThrow();
  expect(synthetic).not.toHaveBeenCalled();
  const permit = await runner.inspect(f.source, "high");
  await runner.synthetic(f.source, "high", permit.fingerprint);
  await expect(runner.synthetic(f.source, "high", permit.fingerprint)).rejects.toThrow();
  expect(synthetic).toHaveBeenCalledTimes(1);
  const p = await runner.preview(f.source, automatic);
  port.inspect = async (effort) => ({ ...(await critic.inspect(effort)), fingerprint: digest("changed") });
  await expect(runner.consent(f.source, p.token, p.packet.approval)).rejects.toThrow(/Readiness changed/);
  expect(f.current().goal).toBeNull();
  expect(f.sent).toHaveLength(0);
  await f.exchange(manual);
  expect(f.current().council!.stage).toBe("authorize");
});

it("checks an exact final verdict set and accepts mixed material and minor findings", async () => {
  const f = await setup();
  const first = await f.runner.preview(f.source, manual);
  await f.runner.consent(f.source, first.token, first.packet.approval);
  const findings = [
    finding,
    { ...finding, id: "F2", severity: "minor" },
    { ...finding, id: "F3", severity: "material" }
  ];
  const raw = criticText(first.packet, { findings });
  expect(() =>
    f.runner.importReply(f.id, f.current().seq, raw.replace('{"version":1', '{"version":2,"version":1'))
  ).toThrow();
  f.runner.importReply(f.id, f.current().seq, raw);
  f.runner.authorize(f.id, f.current().seq);
  await f.wait();
  expect(f.current().council!.outcome?.rows.map((row) => row.id)).toEqual(["F1", "F3"]);
  const p = await f.runner.preview(f.id, manual);
  await f.runner.consent(f.id, p.token, p.packet.approval);
  const seq = f.current().seq;
  const verdicts = findings.map(({ id }) => ({ id, verdict: "uncertain", reason: "Awaiting more evidence" }));
  for (const extra of [
    { verdicts: [...verdicts, verdicts[0]] },
    { verdicts: [verdicts[0], verdicts[0], verdicts[2]] },
    { verdicts, concerns: [finding] }
  ]) {
    expect(() => f.runner.importReply(f.id, seq, criticText(p.packet, extra))).toThrow();
  }
  f.runner.importReply(f.id, seq, criticText(p.packet, { verdicts }));
  expect(f.current().council?.final?.verdicts).toHaveLength(3);
  expect(f.calls).toHaveLength(5);
});

it("automatically runs the full approved Deep handoff once and never resends on replay", async () => {
  const f = await setup({}, {}, { effort: "xhigh" });
  await f.wait();
  const review = f.current();
  expect(review.state).toBe("completed_consensus");
  expect(review.council?.attempts.map((a) => a.stage)).toEqual([
    "critique",
    "respond:codex",
    "respond:claude",
    "reconcile",
    "confirm:codex",
    "confirm:claude",
    "final"
  ]);
  expect(f.sent.map((p) => [p.phase, p.effort, p.evidence])).toEqual([
    ["critique", "xhigh", []],
    ["final", "xhigh", []]
  ]);
  expect(f.sent[1]!.message).toContain(changedBody);
  for (const p of f.sent) {
    expect(p.message).not.toContain("private-name.md");
    expect(p.message).not.toContain("Redacted context");
  }
  expect(f.store.events(f.id).every((e) => e.actor === "coordinator")).toBe(true);
  expect(f.store.projection(f.source)).toEqual(f.original);
  const events = f.store.events(f.id);
  await f.restart();
  f.runner.beginAutomatic(f.source);
  expect(f.store.events(f.id)).toEqual(events);
  expect(f.sent).toHaveLength(2);
  expect(f.calls).toHaveLength(5);
  const follow = f.coordinator.createRun(
    { goal: "Follow-up", projectRunId: f.id, includeAnswer: true, planningProfile: "deep" },
    true
  );
  expect(f.store.projection(follow).goal?.autoCouncil).toBeUndefined();
  await expect(f.runner.preview(f.source, manual)).rejects.toThrow(/managed automatically/);
});

it("skips a final automatic exchange after a refusal", async () => {
  const f = await setup({ refuse: true }, {}, { effort: "high" });
  await f.wait();
  expect(f.current().state).toBe("failed");
  expect(f.current().council?.reason).toMatch(/did not agree/);
  expect(f.sent).toHaveLength(1);
  expect(effectivePlanning(f.current())!.documents[0]!.body).toBe(originalBody);
});

it("uses one connection test, then stops on a clean critique", async () => {
  let count = 0;
  const f = await setup(
    {},
    { findings: [] },
    {
      effort: "high",
      critic: (port) => ({
        ...port,
        async inspect(effort) {
          const info = await port.inspect(effort);
          if (!count) delete info.synthetic;
          return info;
        },
        async synthetic(effort, binding) {
          expect(binding).toBe(digest(effort));
          count++;
          return port.inspect(effort);
        }
      })
    }
  );
  await f.wait();
  expect(f.current().state).toBe("completed_consensus");
  expect(count).toBe(1);
  expect(f.sent).toHaveLength(1);
  expect(f.calls).toHaveLength(0);
});

it.each(["blocked", "changed", "secret", "failed test"] as const)(
  "stops automatic review safely for %s",
  async (reason) => {
    let checks = 0,
      tests = 0;
    const f = await setup(
      reason === "secret" ? { body: "Never disclose password=abcdef123456" } : {},
      {},
      {
        effort: "high",
        critic: (port) => ({
          ...port,
          async inspect(effort) {
            const info = await port.inspect(effort);
            checks++;
            if (reason === "blocked") info.blockers = ["offline"];
            if (reason === "changed" && checks > 1) info.fingerprint = digest("different");
            if (reason === "secret" || reason === "failed test") delete info.synthetic;
            return info;
          },
          async synthetic() {
            tests++;
            throw new Error("untrusted details");
          }
        })
      }
    );
    await f.wait();
    expect(f.current().state).toBe("failed");
    expect(f.current().council?.reason).not.toContain("untrusted");
    expect(tests).toBe(reason === "failed test" ? 1 : 0);
    expect(f.sent).toHaveLength(reason === "changed" ? 1 : 0);
    expect(f.original.state).toBe("completed_consensus");
    await f.restart();
    expect(f.sent).toHaveLength(reason === "changed" ? 1 : 0);
  }
);

it("can cancel during automatic connection setup without releasing a packet", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let signal: AbortSignal | undefined;
  const f = await setup(
    {},
    {},
    {
      effort: "high",
      critic: (port) => ({
        ...port,
        async inspect(effort) {
          return { blockers: [], fingerprint: digest(effort) };
        },
        async synthetic(effort, _, s) {
          signal = s;
          await gate;
          return port.inspect(effort);
        }
      })
    }
  );
  await vi.waitFor(() => expect(signal).toBeDefined());
  f.runner.cancel(f.id);
  release();
  await f.runner.close();
  expect(signal!.aborted).toBe(true);
  expect(f.current().state).toBe("cancelled");
  expect(f.sent).toHaveLength(0);
});

it("accepts only a versioned Deep opt-in for real planning", async () => {
  const f = await setup();
  const settings = { version: 1 as const, effort: "high" as const };
  const base = {
    goal: "Follow up",
    projectRunId: f.source,
    planningProfile: "deep" as const,
    autoCouncil: settings
  };
  for (const bad of [
    { planningProfile: "standard" },
    { mode: "preflight_only" },
    { autoCouncil: true },
    { autoCouncil: { ...settings, evidence: ["E1"] } },
    { autoCouncil: { version: 2, effort: "high" } },
    { autoCouncil: null }
  ])
    expect(() => f.coordinator.createRun({ ...base, ...bad } as any)).toThrow("INVALID_AUTOMATIC_COUNCIL");
  expect(f.store.listRunIds()).toEqual([f.source]);
  f.runner.beginAutomatic(f.source);
  expect(f.current().goal).toBeNull();
  expect(f.sent).toHaveLength(0);
});

it("does not launch a second automatic connection check on restart in preflight", async () => {
  let starts = 0;
  const f = await setup(
    {},
    {},
    {
      effort: "high",
      critic: (port) => ({
        ...port,
        async inspect(effort) {
          return { fingerprint: digest(effort), blockers: [] };
        },
        async synthetic(_, __, signal) {
          starts++;
          return new Promise((_, reject) =>
            signal!.addEventListener("abort", () => reject(new Error("closing")))
          );
        }
      })
    }
  );
  await vi.waitFor(() => expect(starts).toBe(1));
  f.runner.beginAutomatic(f.source);
  await f.restart();
  expect(f.current().state).toBe("failed");
  expect(f.current().council?.reason).toMatch(/interrupted/);
  expect(starts).toBe(1);
  expect(f.sent).toHaveLength(0);
});

it("shares one check across simultaneous Deep completions with the same binding", async () => {
  let passed = false;
  let tests = 0;
  let inspections = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await setup(
    { reject: true },
    {},
    {
      effort: "high",
      critic: (port) => ({
        ...port,
        async inspect(effort) {
          inspections++;
          const info = await port.inspect(effort);
          if (!passed) delete info.synthetic;
          return info;
        },
        async synthetic(effort) {
          tests++;
          await pending;
          passed = true;
          return port.inspect(effort);
        }
      })
    }
  );
  const other = f.coordinator.createRun({
    goal: "Another task",
    workspace: f.root,
    planningProfile: "deep",
    completionEvidence: ["Recovery"],
    autoCouncil: { version: 1, effort: "high" }
  });
  try {
    await vi.waitFor(() => expect(inspections).toBe(2));
  } finally {
    release();
  }
  const id = councilOrigin(f.store.projection(other), "fixture").goal.runId;
  await vi.waitFor(() => expect(f.store.projection(id).state).toBe("completed_consensus"));
  await f.wait();
  expect(tests).toBe(1);
  expect(f.sent).toHaveLength(4);
  expect(f.calls.map((c) => c.key)).toEqual(expect.arrayContaining(["respond:codex", "respond:claude"]));
  expect(f.calls).toHaveLength(4);
  expect(f.current().council!.outcome?.confirmed).toBe(true);
  expect(f.current().council!.proposal).toBeUndefined();
});

it("isolates cancellation while two Deep reviews share a connection exercise", async () => {
  let ready = false;
  let inspections = 0;
  let tests = 0;
  let signal: AbortSignal | undefined;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await setup(
    {},
    { findings: [] },
    {
      effort: "high",
      critic: (port) => ({
        ...port,
        async inspect(effort) {
          inspections++;
          const info = await port.inspect(effort);
          if (!ready) delete info.synthetic;
          return info;
        },
        async synthetic(effort, _, s) {
          signal = s;
          tests++;
          await gate;
          s!.throwIfAborted();
          ready = true;
          return port.inspect(effort);
        }
      })
    }
  );
  const second = f.coordinator.createRun({
    goal: "Second review",
    workspace: f.root,
    planningProfile: "deep",
    completionEvidence: ["Recovery", "Recovery"],
    autoCouncil: { version: 1, effort: "high" }
  });
  try {
    await vi.waitFor(() => expect(inspections).toBe(2));
    f.runner.cancel(f.id);
    expect(signal?.aborted).toBe(false);
  } finally {
    release();
  }
  expect(f.store.projection(second).goal?.completionEvidence).toEqual(["Recovery"]);
  const child = councilOrigin(f.store.projection(second), "fixture").goal.runId;
  await vi.waitFor(() => expect(f.store.projection(child).state).toBe("completed_consensus"));
  expect(tests).toBe(1);
  expect(f.current().state).toBe("cancelled");
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]!.message).toContain("Second review");
});

it.each(["same", "changed"] as const)(
  "recovers a primary interruption with a fresh connection and %s binding",
  async (binding) => {
    let attempts = 0;
    let checks = 0;
    let connected = false;
    let reopened = false;
    const f = await setup(
      {
        async before(input) {
          if (input.key === "respond:codex" && !attempts++) {
            await new Promise<void>((resolve) =>
              input.signal.addEventListener("abort", () => resolve(), { once: true })
            );
          }
        }
      },
      {},
      {
        effort: "high",
        critic: (port) => ({
          ...port,
          async inspect(effort) {
            const info = await port.inspect(effort);
            if (!connected) delete info.synthetic;
            if (reopened && binding === "changed") info.fingerprint = digest("other session");
            return info;
          },
          async synthetic(effort) {
            checks++;
            connected = true;
            return port.inspect(effort);
          }
        })
      }
    );
    await vi.waitFor(() => expect(attempts).toBe(1));
    connected = false;
    reopened = true;
    await f.restart();
    expect(f.current().council?.stage).toBe("recover");
    expect(checks).toBe(1);
    expect(f.sent.map((p) => p.phase)).toEqual(["critique"]);
    f.runner.authorize(f.id, f.current().seq);
    await f.wait();
    expect(f.current().council!.outcome?.confirmed).toBe(true);
    expect(effectivePlanning(f.current())?.documents[0]?.body).toBe(changedBody);
    if (binding === "same") {
      expect(f.current().state).toBe("completed_consensus");
      expect(f.sent.map((p) => p.phase)).toEqual(["critique", "final"]);
      expect(f.sent[1]?.message).toContain("Look for regressions");
      expect(checks).toBe(2);
    } else {
      expect(f.current().council?.reason).toContain("session changed");
      expect(f.sent).toHaveLength(1);
      expect(checks).toBe(1);
    }
    expect(f.store.verifyHashChain(f.id).ok).toBe(true);
    expect(f.store.projection(f.source)).toEqual(f.original);
  }
);

it("retains an approved Deep answer and offers recovery if cleanup rejects", async () => {
  const f = await setup();
  const calls: PlanningCall[] = [];
  const sent: CouncilPreview[] = [];
  const store = new EventStore(join(f.root, "cleanup.sqlite"));
  let fail = true;
  const coord = new Coordinator(store, {
    codexBinary: "/unused",
    critic: fakeCritic(sent, { findings: [] }),
    planning: {
      portFactory: () => ({
        ...councilFixture(calls),
        async close() {
          if (fail) throw new Error("shutdown failed");
        }
      })
    }
  });
  try {
    const source = coord.createRun({
      goal: "Interrupted cleanup",
      workspace: f.root,
      planningProfile: "deep",
      autoCouncil: { version: 1, effort: "high" }
    });
    await vi.waitFor(() => expect(store.listRunIds()).toHaveLength(2));
    const child = councilOrigin(store.projection(source), "fixture").goal.runId;
    const read = () => store.projection(child);
    expect(read().council?.paused).toBe(true);
    expect(sent).toHaveLength(0);
    fail = false;
    coord.council.authorize(child, read().seq);
    await vi.waitFor(() => expect(read().state).toBe("completed_consensus"));
    expect(sent).toHaveLength(1);
  } finally {
    await coord.shutdown();
    store.close();
  }
});

it.each(['{"password":"DEMO_VALUE_ONLY"}', 'password="DEMO_VALUE_ONLY"', '"api_key": "DEMO_VALUE_ONLY"'])(
  "withholds quoted credentials in an automatic answer (%s)",
  async (body) => {
    const f = await setup({ body }, {}, { effort: "high" });
    await f.wait();
    expect(f.current().state).toBe("failed");
    expect(f.current().council?.reason).toMatch(/privacy/);
    expect(f.sent).toHaveLength(0);
  }
);
it("rejects quoted secrets in changed text before the final exchange", async () => {
  const f = await setup(
    {
      alter(input, out) {
        if (input.key === "reconcile")
          out.document.body = 'Copied configuration {"password":"DEMO_VALUE_ONLY"}';
      }
    },
    {},
    { effort: "high" }
  );
  await f.wait();
  expect(f.sent.map((p) => p.phase)).toEqual(["critique"]);
  expect(f.current().state).toBe("failed");
  expect(f.current().council?.proposal).toBeUndefined();
  expect(JSON.stringify(f.current())).not.toContain("DEMO_VALUE_ONLY");
});
it("replays format 2 disclosures byte for byte after updating the review instructions", async () => {
  const f = await setup();
  const { councilPacket } = await import("@collab/kernel");
  const prior = councilPacket(f.original, "critique", manual, "unverified", 2);
  expect(prior.message).not.toContain("Derive the expected result independently");
  expect(prior.message).toContain("No Markdown fences");
  const origin = councilOrigin(f.original, new Date().toISOString());
  f.store.appendFresh({
    runId: f.id,
    type: "goal_set",
    actor: "user",
    expectedSeq: 0,
    idempotencyKey: "old",
    payload: { ...origin, packet: prior }
  });
  await f.restart();
  expect(f.current().council!.packets.critique).toEqual(prior);
  expect(f.store.verifyHashChain(f.id).ok).toBe(true);
});
