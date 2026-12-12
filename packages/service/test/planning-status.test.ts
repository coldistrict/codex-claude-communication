// @vitest-environment jsdom
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { h } from "preact";
import { cleanup, render } from "@testing-library/preact";
import { afterEach, expect, it } from "vitest";
import type { RunProjection } from "@collab/contracts";
import { EventStore, assessDocument, documentMarkdown } from "@collab/kernel";
import { PlanningView, planningStages } from "../../ui/src/planning-view.tsx";
import { Coordinator } from "../src/coordinator.ts";
import { PlanningRunner } from "../src/planning-runner.ts";
import { fixturePort } from "./planning-fixture.ts";

afterEach(cleanup);

// Ask for input after the first final review. Answering restarts the drafts
// and reviews in a fresh context, but keeps the posted document.
async function lateClarification() {
  const directory = mkdtempSync(join(tmpdir(), "planning-status-"));
  const store = new EventStore(join(directory, "events.sqlite"));
  const conditions = ["Stay within the time available."];
  const runId = new Coordinator(store, { codexBinary: "/unused" }).createRun(
    { goal: "Plan a short lesson.", completionEvidence: conditions }, true,
  );
  const port = fixturePort({ conditions });
  const runner = new PlanningRunner(store, {
    codexBinary: "/unused",
    portFactory: () => ({
      ...port,
      async call(input) {
        const result = await port.call(input);
        if (input.key === "0|review:1:claude") {
          result.output = { question: "How much time is available?", result: null };
        }
        return result;
      },
    }),
  });
  try {
    await runner.run(runId);
    const paused = store.projection(runId);
    const card = paused.actions[0]!;
    store.append({
      runId, actor: "user", type: "clarification_answered", idempotencyKey: "answer",
      payload: { cardId: card.id, question: card.body, answer: "One hour." },
    });
    const restarting = store.projection(runId);
    await runner.run(runId);
    return { paused, restarting, finished: store.projection(runId) };
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function view(run: RunProjection) {
  return render(h(PlanningView, { run, connected: true, onExport() {} })).container;
}

it("counts the posted document after a late clarification without carrying forward old approvals", async () => {
  const { restarting, finished } = await lateClarification();
  const progress = planningStages(restarting).stages;
  expect(progress.find(s => s.key === "synthesis")?.status).toBe("done");
  expect(progress.find(s => s.key === "review:1")?.status).toBe("pending");
  expect(finished.planning?.status).toBe("ready");
  expect(planningStages(finished).stages.map(s => s.status)).toEqual(["done", "done", "done", "done"]);
});

it("reports a pending condition while awaiting review and confirms it only after both reviews", async () => {
  const { paused, finished } = await lateClarification();
  expect(paused.planning?.fulfillment).toBe("pending");
  expect(paused.planning?.issues).toEqual([]);
  const pending = view(paused);
  expect(pending.querySelector(".planning-status")?.textContent).not.toContain("Unmet");
  expect(pending.querySelector(".condition .badge")?.textContent).toBe("pending");
  expect(documentMarkdown(paused.planning!, paused.goal!.completionEvidence)).toContain("pending — Waiting for both reviews");
  expect(finished.planning?.fulfillment).toBe("met");
  expect(view(finished).querySelector(".condition .badge")?.textContent).toBe("met");
  expect(documentMarkdown(finished.planning!)).toContain("met — Addressed explicitly in the body.");
});

it("keeps free-form questions separate from required condition assessments", async () => {
  const { finished } = await lateClarification();
  const p = finished.planning!;
  const note = "Required condition for next term remains to be decided.";
  p.documents.at(-1)!.unresolved = [note];
  expect(assessDocument(p, finished.goal!.completionEvidence)).toMatchObject({
    issues: [note], fulfillment: "met", status: "ready",
  });
});

it.each(["unmet", "unknown", "omitted"] as const)("blocks readiness for a reviewer's %s condition when the author reports met", async status => {
  const { finished } = await lateClarification();
  const p = finished.planning!;
  const review = p.reviews.at(-1)!;
  const reason = "No schedule was supplied.";
  if (status === "omitted") review.conditions = [];
  else review.conditions[0] = { ...review.conditions[0]!, status, reason };
  Object.assign(p, assessDocument(p, finished.goal!.completionEvidence));
  expect(p.fulfillment).toBe("unmet");
  expect(p.status).toBe("partial");
  const result = view(finished);
  expect(result.querySelector(".planning-status")?.textContent).toContain(status === "unmet" ? "Unmet" : "Not confirmed");
  expect(result.querySelector(".condition .badge")?.textContent).toBe(status === "unmet" ? "unmet" : "unconfirmed");
  expect(result.querySelector(".condition-reason")?.textContent).toContain(status === "omitted" ? "No assessment returned." : reason);
  const markdown = documentMarkdown(p, finished.goal!.completionEvidence, true);
  expect(markdown).toContain(`${result.querySelector(".condition .badge")?.textContent} — ${result.querySelector(".condition-reason")?.textContent}`);
  expect(markdown).not.toContain(": met — Addressed explicitly");
});

it("includes a required condition in Markdown even if everyone omitted it", async () => {
  const { finished } = await lateClarification();
  const required = [...finished.goal!.completionEvidence, "Allow time for questions"];
  expect(documentMarkdown(finished.planning!, required, true))
    .toContain("Allow time for questions: unconfirmed — Document — No assessment returned.");
});
