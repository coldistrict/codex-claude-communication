// Real Duet UI, service, event store and project history. No provider prompts or account access.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { effectivePlanning, GEMINI_GATES, type CouncilPreview, type CriticPort } from "@collab/contracts";
import { councilId, digest } from "@collab/kernel";
import { createCollabServer } from "../packages/service/src/server.ts";
import type { PlanningCall } from "../packages/service/src/planning-runner.ts";
import {
  councilFixture,
  criticText,
  fakeCritic,
  finding,
  changedBody,
  type Scenario
} from "../packages/service/test/council-fixture.ts";
import { fixturePort } from "../packages/service/test/planning-fixture.ts";

interface Trial {
  name: string;
  primary?: Scenario;
  mode?: "opt-out" | "disagree" | "cancel" | "connection" | "no allowance" | "failed check" | "drift";
  critique?: object;
  final?: object;
  xhigh?: boolean;
  fable?: boolean;
  revised?: boolean;
  error?: RegExp;
  expected: [number, number]; // Automated Gemini calls and primary reconsideration calls
}
const minor = { ...finding, severity: "minor" };
const resolved = {
  verdicts: [{ id: "F1", verdict: "addressed", reason: "Recovery is covered." }],
  concerns: []
};
const cases: Trial[] = [
  {
    name: "Clean critique after first connection check",
    mode: "connection",
    critique: { findings: [] },
    expected: [1, 0]
  },
  { name: "Minor advice only", critique: { findings: [minor] }, expected: [1, 0] },
  { name: "Opus approves a revised answer", revised: true, final: resolved, expected: [2, 5] },
  {
    name: "Fable and Neon Extra High with final dissent",
    revised: true,
    xhigh: true,
    fable: true,
    expected: [2, 5]
  },
  { name: "Both reviewers independently reaffirm", primary: { reject: true }, expected: [2, 2] },
  {
    name: "Mixed severities with one public decision",
    critique: { findings: [finding, { ...minor, id: "F2" }] },
    final: {
      ...resolved,
      verdicts: [...resolved.verdicts, { id: "F2", verdict: "uncertain", reason: "Still open." }]
    },
    revised: true,
    expected: [2, 5]
  },
  { name: "Agreed unresolved response keeps the original", primary: { unchanged: true }, expected: [2, 5] },
  {
    name: "Refusal prevents the final send",
    primary: { refuse: true },
    error: /did not agree/,
    expected: [1, 5]
  },
  {
    name: "One repair per reviewer reaches the nine-call ceiling",
    primary: { recover: true },
    revised: true,
    expected: [2, 7]
  },
  {
    name: "Repeated invalid primary output stops work",
    primary: { fail: "claude" },
    error: /invalid/,
    expected: [1, 3]
  },
  {
    name: "Invented citation rejected",
    critique: {
      findings: [{ ...finding, references: [{ id: "document", quote: "fabricated quote", omission: "" }] }]
    },
    error: /cited/,
    expected: [1, 0]
  },
  {
    name: "Stale packet reference rejected",
    critique: { reference: "wrong" },
    error: /packet or phase/,
    expected: [1, 0]
  },
  {
    name: "Potential secret blocked before disclosure",
    primary: { body: "Synthetic password=abcdef123456" },
    error: /privacy/,
    expected: [0, 0]
  },
  {
    name: "Missing Gemini allowance blocks dispatch",
    mode: "no allowance",
    error: /allowance/,
    expected: [0, 0]
  },
  {
    name: "Failed synthetic check stops before the critique",
    mode: "failed check",
    error: /connection check failed/,
    expected: [0, 0]
  },
  {
    name: "Changed account binding stops the final send",
    mode: "drift",
    error: /session changed/,
    revised: true,
    expected: [1, 5]
  },
  {
    name: "Missing final verdict keeps the reapproved answer",
    final: { verdicts: [] },
    error: /required fields/,
    revised: true,
    expected: [2, 5]
  },
  { name: "Cancel an in-flight Gemini critique", mode: "cancel", expected: [1, 0] },
  { name: "Deep review with automatic Council off", mode: "opt-out", expected: [0, 0] },
  { name: "Deep disagreement never starts Council", mode: "disagree", expected: [0, 0] }
];

const home = realpathSync(mkdtempSync(join(tmpdir(), "duet-scenarios-")));
const folders = ["one", "two"].map((dir) => join(home, dir, "Practice"));
for (const folder of folders) mkdirSync(folder, { recursive: true });
const report: {
  name: string;
  passed: boolean;
  observedState: string;
  gemini: number;
  reconsiderations: number;
  checks: number;
}[] = [];
// Reopen the same isolated database between scenarios. Two unrelated
// projects deliberately share the same display name.
const history = new Map<string, string[]>();
const saved = new Map<string, string>();
const geminiHistory = new Map<string, string[]>();
const browser = await chromium.launch();
try {
  for (const [index, t] of cases.entries()) {
    const folder = folders[index % folders.length]!;
    const calls: PlanningCall[] = [];
    const sent: CouncilPreview[] = [];
    const test = fakeCritic([]);
    let checks = 0;
    const critic: CriticPort = {
      async inspect(effort) {
        const info = await test.inspect(effort);
        if (t.mode === "no allowance") info.blockers.push(GEMINI_GATES.quota);
        if (t.mode === "drift" && sent.length) info.fingerprint = digest("changed");
        if ((t.mode === "connection" || t.mode === "failed check") && !checks) delete info.synthetic;
        return info;
      },
      async synthetic(effort, fingerprint) {
        checks++;
        assert.equal(fingerprint, digest(effort));
        if (t.mode === "failed check") throw new Error("Fixture connection failure");
        return test.inspect(effort);
      },
      async call(packet, _, signal) {
        sent.push(packet);
        if (t.mode === "cancel")
          await new Promise<void>((_, reject) =>
            signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })
          );
        return {
          identity: {
            model: packet.model,
            effort: packet.effort,
            reported: { model: packet.model, effort: packet.effort }
          },
          output: criticText(packet, packet.phase === "critique" ? t.critique : t.final)
        };
      }
    };
    const stateFile = join(home, "fixture.sqlite");
    const app = createCollabServer({
      stateFile,
      critic,
      uiDirectory: resolve("packages/ui/dist"),
      planning: {
        codexBinary: "/unused",
        portFactory: () =>
          t.mode === "disagree" ? fixturePort({ disagree: true }) : councilFixture(calls, t.primary)
      }
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().includes("/council/")) errors.push("Unexpected Council action");
    });
    page.setDefaultTimeout(7000);
    try {
      const address = await app.listen();
      await page.goto(address.launchUrl);
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const checkHistory = async (entries = history) => {
        await expect(page.locator(".project-group")).toHaveCount(entries.size);
        for (const [path, titles] of entries) {
          const group = page
            .locator(".project-group")
            .filter({ has: page.locator(".project-row").and(page.getByTitle(path, { exact: true })) });
          await expect(group.locator(".run-item")).toHaveCount(titles.length);
          const present = await group
            .locator(".run-item")
            .evaluateAll((rows) => rows.map((r) => r.getAttribute("title")));
          assert.deepEqual(present.sort(), [...titles].sort());
        }
        for (const [id, hash] of saved) assert.equal(digest(app.store.projection(id)), hash);
      };
      if (index > 0) {
        await checkHistory();
        await button("New collaboration").click();
      }
      const brief = "Review practice plan " + (index + 1) + ".";
      await page.locator("[name=goal]").fill(brief);
      await page.getByLabel("Project or workspace", { exact: true }).fill(folder);
      await page.getByRole("radio", { name: "Deep review" }).check();
      const auto = page.getByLabel("Automatic Gemini review");
      await expect(auto).toBeChecked();
      if (t.mode === "opt-out") await auto.uncheck();
      if (t.fable) await page.getByLabel("Claude model", { exact: true }).selectOption("claude-fable-5-2");
      if (t.xhigh) await page.getByLabel("Gemini Neon effort", { exact: true }).selectOption("xhigh");
      await button("Start collaboration").click();
      const sourceId = () =>
        app.store
          .listRunIds()
          .find((id) => !saved.has(id) && app.store.projection(id).goal?.workflow === "planning");
      await expect
        .poll(() => sourceId() && app.store.projection(sourceId()!).state)
        .toBe(t.mode === "disagree" ? "completed_disagreement" : "completed_consensus");
      const source = app.store.projection(sourceId()!);
      const original = source.planning!.documents.at(-1)!;
      const child = councilId(source.runId, original.revision);
      const get = () => app.store.projection(child);
      const linked = t.mode !== "opt-out" && t.mode !== "disagree";
      const expectedState = t.error ? "failed" : t.mode === "cancel" ? "cancelled" : "completed_consensus";
      if (linked) {
        await expect.poll(() => new URL(page.url()).searchParams.get("run")).toBe(child);
        if (t.mode === "cancel") {
          await expect.poll(() => sent.length).toBe(1);
          await button("Cancel").click();
        }
        await expect.poll(() => get().state).toBe(expectedState);
        const run = get(),
          c = run.council!;
        assert.equal(run.goal!.workspace, source.goal!.workspace);
        assert.equal(run.goal!.planningModels?.claude?.model, t.fable ? "claude-fable-5-2" : "claude-opus-5-6");
        if (t.error) assert.match(c.reason!, t.error);
        assert.equal(c.attempts.length, t.expected[0] + t.expected[1]);
        assert.equal(
          c.usedMs,
          c.attempts.reduce((n, a) => n + a.durationMs!, 0)
        );
        assert.equal(effectivePlanning(run)!.documents[0]!.body, t.revised ? changedBody : original.body);
        if (t.expected[0] === 2) {
          assert.equal(c.outcome?.confirmed, true);
          assert.equal(sent[1]!.phase, "final");
          assert(sent[1]!.message.includes(t.revised ? changedBody : original.body));
          if (!t.error) assert.deepEqual(c.final?.verdicts, JSON.parse(criticText(sent[1]!, t.final)).verdicts);
        }
        if (calls.length >= 2 && !t.primary?.recover && calls[1]!.key === "respond:claude")
          assert.deepEqual(calls[0]!.prompt, calls[1]!.prompt);
        for (const packet of sent) {
          assert.equal(packet.effort, t.xhigh ? "xhigh" : "high");
          assert.deepEqual(packet.evidence, []);
          assert(!packet.message.includes(folder));
        }
        saved.set(child, digest(run));
        await page.reload();
        await expect(page.getByRole("link", { name: /Return to source/ })).toBeVisible();
        const sessions = page.locator(".gemini-history > details");
        await expect(sessions).toHaveCount(sent.length);
        const confirmations = c.attempts.filter((a) => a.role === "gemini" && a.identity?.reported);
        await expect(page.locator(".council-log").getByText(/Antigravity confirmed these settings for the session/))
          .toHaveCount(confirmations.length);
        for (const [i, packet] of sent.entries()) {
          const session = sessions.nth(i);
          await session.locator(":scope > summary").click();
          await expect(session).toContainText(packet.model);
          await session.getByText("Exact review request").click();
          assert.equal(await session.locator("pre").textContent(), packet.message);
          const valid = c.attempts.find((a) => a.stage === packet.phase)?.status === "ok";
          if (!valid) await expect(session).toContainText("No validated reply");
          else if (packet.phase === "final") await expect(session).toContainText(c.final!.verdicts[0]!.reason);
          else await expect(session).toContainText(c.findings?.[0]?.issue ?? "No findings.");
        }
        if (sent.length) geminiHistory.set(folder, [...(geminiHistory.get(folder) ?? []), brief]);
        assert.deepEqual(get(), run);
        app.store.verifyHashChain(child);
      } else {
        await page.reload();
        await expect(page.locator(".run-item-selected")).toHaveAttribute("title", brief);
        assert.equal(get().goal, null);
      }
      assert.equal(source.goal?.workspace, folder);
      saved.set(source.runId, digest(source));
      history.set(folder, [...(history.get(folder) ?? []), brief, ...(linked ? [brief] : [])]);
      await checkHistory();
      const filter = page.getByRole("button", { name: /Gemini history/ });
      await filter.click();
      await checkHistory(geminiHistory);
      const search = page.getByRole("searchbox");
      await search.fill("Antigravity");
      await checkHistory(geminiHistory);
      await search.fill("");
      await filter.click();
      await checkHistory();
      assert.deepEqual(app.store.projection(source.runId), source);
      app.store.verifyHashChain(source.runId);
      assert.deepEqual([sent.length, calls.length], t.expected);
      assert.equal(checks, t.mode === "connection" || t.mode === "failed check" ? 1 : 0);
      assert.deepEqual(errors, []);
      report.push({
        name: t.name,
        passed: true,
        observedState: linked ? get().state : source.state,
        gemini: sent.length,
        reconsiderations: calls.length,
        checks
      });
      console.log("PASS", index + 1, t.name);
    } catch (error) {
      console.error("FAIL", index + 1, t.name);
      throw error;
    } finally {
      await page.close();
      await app.close();
    }
  }
  const summary = {
    suite: "automatic-council",
    passed: report.length,
    liveModelStarts: 0,
    sameNameProjects: history.size,
    restarts: cases.length - 1,
    verifiedRecords: saved.size,
    geminiReviews: [...geminiHistory.values()].flat().length,
    providers: "deterministic fixtures",
    checkedAt: new Date().toISOString(),
    scenarios: report
  };
  const out = resolve("artifacts/verification");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "automatic-council-scenarios.json"), JSON.stringify(summary, null, 2) + "\n", {
    mode: 0o600
  });
  console.log("RESULT", summary.passed, "browser scenarios passed with zero live model starts.");
} finally {
  await browser.close();
  rmSync(home, { recursive: true, force: true });
}
