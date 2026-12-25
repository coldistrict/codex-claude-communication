import {
  GEMINI_GATES,
  PROVIDER_ROLES,
  reviewsForDocument,
  type CouncilAttempt,
  type CouncilPreview,
  type CouncilProjection,
  type CouncilStage,
  type Disposition,
  type DocumentRevision,
  type GoalPacket,
  type PlanningCallIdentity,
  type PlanningProjection,
  type PlanningReview,
  type ProviderRole,
  type RunProjection,
  type StoredEvent
} from "@collab/contracts";
import { canonicalJson, digest } from "./canonical.ts";
import { assessDocument, documentDigest, validateDocument, validateReview } from "./documents.ts";
import {
  bounded,
  councilPacket,
  criticReply,
  exactRows,
  fields,
  requireCouncil as check,
  safeText
} from "./council-packet.ts";

export const COUNCIL_MS = 60 * 60_000;
export const ATTEMPT_MS = 6 * 60_000;
export const councilId = (runId: string, revision: string) =>
  "run_" + digest({ runId, revision, workflow: "council" });

export function councilOrigin(source: RunProjection, createdAt: string) {
  const p = source.planning;
  const parent = source.goal;
  const doc = p?.documents.at(-1);
  check(
    p &&
      parent?.workflow === "planning" &&
      parent.planningProfile === "deep" &&
      source.completedAt &&
      source.state === "completed_consensus" &&
      p.debateStop &&
      doc &&
      assessDocument(p, parent.completionEvidence).status === "ready" &&
      documentDigest(doc) === doc.revision,
    "Council requires a completed, approved Deep review"
  );
  const reviews = reviewsForDocument(p, doc);
  check(
    reviews.length === 2 &&
      reviews.every((r) => r.verdict === "approved" && !r.objections.some((o) => o.severity === "material")),
    "Two current approvals required"
  );
  // Older automatic sources may have repeated the same required line.
  const required = parent.autoCouncil ? [...new Set(parent.completionEvidence)] : parent.completionEvidence;
  for (const row of [doc, ...reviews]) {
    exactRows(row.conditions, required, "condition");
    check(
      row.conditions.every((c) => c.status === "met"),
      "Every requirement must be met"
    );
  }
  const runId = councilId(source.runId, doc.revision);
  const models = { ...parent.planningModels };
  for (const role of PROVIDER_ROLES) {
    const identity = p.steps.findLast((s) => s.phase === "model_identity" && s.role === role)?.output as
      | PlanningCallIdentity
      | undefined;
    if (identity) {
      check(
        ["high", "medium", "xhigh"].includes(identity.effort) && identity.model && identity.model !== "default"
      );
      models[role] = { model: identity.model, effort: identity.effort as "high" | "medium" | "xhigh" };
    }
  }
  const base = {
    workflow: "council" as const,
    council: {
      version: 1 as const,
      runId: source.runId,
      revision: doc.revision,
      contextVersion: p.answers.length
    },
    planningProfile: "deep" as const,
    planningModels: models,
    ...(parent.autoCouncil ? { autoCouncil: parent.autoCouncil } : {}),
    goal: parent.goal,
    workspace: parent.workspace,
    projectContext: parent.projectContext ?? null,
    ...(parent.projectName ? { projectName: parent.projectName } : {}),
    constraints: parent.constraints,
    completionEvidence: required,
    authority: {
      writableRoots: [],
      readableRoots: [],
      network: "off" as const,
      permissionPreset: "read_only" as const
    },
    stopConditions: { maxDurationMinutes: 60 },
    usefulWorkBudget: { perMaterialChallenge: 0, perProvider: 4, combined: 9 }
  };
  const goal: GoalPacket = { ...base, runId, id: "goal_" + runId, createdAt, digest: digest(base) };
  const original: PlanningProjection = {
    context: p.context,
    contextNotes: [],
    answers: p.answers,
    documents: [doc],
    reviews,
    steps: [],
    extensionFocus: null,
    ...assessDocument(p, parent.completionEvidence)
  };
  return { goal, original };
}

export function councilRole(stage: CouncilStage) {
  return stage === "critique" || stage === "final" ? "gemini" : stage.endsWith(":claude") ? "claude" : "codex";
}
const reserve: Record<CouncilStage, number> = {
  critique: 7,
  "respond:codex": 6,
  "respond:claude": 5,
  reconcile: 4,
  "confirm:codex": 3,
  "confirm:claude": 2,
  final: 1
};
export function capacity(c: CouncilProjection, stage: CouncilStage) {
  if (c.attempts.length + reserve[stage] > 9) return "Insufficient calls for the remaining stages";
  if (c.usedMs >= COUNCIL_MS) return "Council time allowance exhausted";
  const role = councilRole(stage);
  if (c.attempts.filter((a) => a.role === role).length >= { gemini: 2, codex: 4, claude: 3 }[role])
    return "Provider call limit reached";
  return "";
}

function checkRows(rows: Disposition[], ids: string[]) {
  exactRows(rows, ids);
  for (const r of rows) {
    fields(r, "id decision reason");
    check(["accept", "reject", "unresolved"].includes(r.decision));
    bounded(r.reason, 900);
    check(
      !/\b(?:codex|claude|gpt-\d|opus|anthropic|openai)\b|\/(?:Users|home|private|tmp)\//i.test(r.reason),
      "Remove private attribution from public reasons"
    );
  }
}
function paired(c: CouncilProjection) {
  return c.responses.codex!.rows.map((a) => {
    const b = c.responses.claude!.rows.find((row) => row.id === a.id)!;
    const decision =
      a.decision === "reject" && b.decision === "reject" ? ("reject" as const) : ("unresolved" as const);
    return { id: a.id, decision, reason: [...new Set([a.reason, b.reason])].sort().join(" / ") };
  });
}
function validateContent(doc: any, required: string[]) {
  fields(doc, "title body assumptions nextSteps claims conditions dispositions changes unresolved");
  for (const key of [
    "assumptions",
    "nextSteps",
    "changes",
    "unresolved",
    "claims",
    "conditions",
    "dispositions"
  ]) {
    check(Array.isArray(doc[key]) && doc[key].length <= 256);
  }
  for (const item of doc.claims) fields(item, "text evidenceIds status");
  for (const item of doc.conditions) fields(item, "condition status reason");
  for (const item of doc.dispositions) fields(item, "objectionId disposition reason");
  exactRows(doc.conditions, required, "condition");
}

/** The same reducer checks fresh and replayed results. Raw provider envelopes are never persisted. */
function primaryResult(run: RunProjection, a: CouncilAttempt, output: any, ts: string) {
  const c = run.council!;
  const role = a.role as ProviderRole;
  const ids = c.findings!.filter((f) => f.severity === "material").map((f) => f.id);
  const original = c.original.documents[0]!;
  const required = run.goal!.completionEvidence;
  const evidence = c.original.context.map((e) => e.id);
  check(Buffer.byteLength(canonicalJson(output)) <= 384 * 1024, "Primary reply exceeds document limits");
  safeText(output, c.packets.critique?.format ?? 1);
  if (a.stage.startsWith("respond:")) {
    fields(output, "reaffirm rows");
    check(typeof output.reaffirm === "boolean");
    checkRows(output.rows, ids);
    c.responses[role] = output;
    if (role === "codex") {
      c.stage = "respond:claude";
      return;
    }
    const rows = paired(c);
    if (rows.every((row) => row.decision === "reject") && c.responses.codex!.reaffirm && output.reaffirm) {
      c.outcome = { confirmed: true, rows };
      c.stage = "final";
    } else c.stage = "reconcile";
    return;
  }
  if (a.stage === "reconcile") {
    fields(output, "rows document");
    checkRows(output.rows, ids);
    const changed = output.rows.some((r: Disposition) => r.decision === "accept");
    check(changed === (output.document !== null), "An accepted correction requires a changed document");
    let candidate: DocumentRevision | null = null;
    if (changed) {
      validateContent(output.document, required);
      candidate = {
        ...output.document,
        schemaVersion: 1,
        revision: documentDigest(output.document),
        author: "codex",
        number: original.number + 1,
        createdAt: ts
      } as DocumentRevision;
      validateDocument(candidate, required, evidence);
      check(
        candidate.body.trim() !== original.body.trim() && candidate.revision !== original.revision,
        "An accepted correction must change the body"
      );
    }
    c.proposal = { candidate, rows: output.rows };
    c.stage = "confirm:codex";
    return;
  }
  fields(output, "revision responseDigest confirmed verdict conditions objections rationale");
  const { confirmed, revision, responseDigest, verdict, conditions, objections, rationale } = output;
  const doc = c.proposal!.candidate ?? original;
  check(
    typeof confirmed === "boolean" && revision === doc.revision && responseDigest === digest(c.proposal!.rows),
    "Confirmation does not match the candidate and public response"
  );
  const review: PlanningReview = {
    reviewer: role,
    contextVersion: c.original.answers.length,
    revision,
    verdict,
    conditions,
    objections,
    rationale
  };
  validateReview(review, doc, required, evidence);
  exactRows(conditions, required, "condition");
  for (const item of conditions) fields(item, "condition status reason");
  check(objections.length <= 64);
  for (const item of objections) fields(item, "id severity issue correction evidenceIds");
  check(
    verdict !== "needs_input" &&
      (!confirmed ||
        (verdict === "approved" &&
          conditions.every((r: any) => r.status === "met") &&
          doc.conditions.every((r) => r.status === "met"))),
    "Full approval required to confirm"
  );
  c.checks[role] = { confirmed, review };
  if (role === "codex") {
    c.stage = "confirm:claude";
    return;
  }
  c.outcome =
    confirmed && c.checks.codex!.confirmed
      ? { confirmed: true, rows: c.proposal!.rows }
      : { confirmed: false, rows: paired(c) };
  if (c.automatic && !c.outcome.confirmed) {
    c.stage = "finish";
    c.reason = "The reviewers did not agree. The original answer stands and Gemini received no final response.";
  } else c.stage = "final";
}

function receive(run: RunProjection, raw: string) {
  const c = run.council!;
  check(c.stage === "critique" || c.stage === "final");
  const reply = criticReply(raw, c.packets[c.stage]!, c.findings?.map((f) => f.id) ?? []);
  if (reply.phase === "critique") {
    c.findings = reply.findings;
    c.stage = reply.findings.some((f) => f.severity === "material") ? "authorize" : "finish";
  } else {
    c.final = { verdicts: reply.verdicts, concerns: reply.concerns };
    c.stage = "finish";
  }
}
function approve(run: RunProjection, packet: CouncilPreview) {
  const c = run.council!;
  check(
    (c.stage === "critique" || c.stage === "final") &&
      packet.phase === c.stage &&
      !c.packets[c.stage] &&
      !c.attempts.some((a) => a.stage === c.stage),
    "This exchange is already reserved"
  );
  if (c.automatic) {
    check(
      (packet.format === 2 || packet.format === 3) &&
        packet.route === "automatic" &&
        packet.effort === run.goal!.autoCouncil!.effort &&
        packet.evidence.length === 0 &&
        (c.stage === "critique" ||
          (c.outcome?.confirmed && packet.readiness === c.packets.critique?.readiness)),
      "Outside the automatic review authorized at start"
    );
  }
  const expected = councilPacket(run, c.stage, packet, packet.readiness, packet.format ?? 1);
  check(digest(expected) === digest(packet), "Disclosure changed. Review a fresh preview.");
  c.packets[c.stage] = packet;
}

const criticIssues = {
  format: "Gemini did not return a single valid JSON object.",
  reference: "The Gemini reply did not match this packet or phase.",
  citation: "Gemini cited unavailable evidence or did not quote the supplied text exactly.",
  schema: "The Gemini reply did not match the required fields or limits."
} as const;

export function criticIssue(error: unknown): keyof typeof criticIssues {
  const reason = error instanceof Error ? error.message : "";
  if (reason.startsWith("Incomplete or invalid JSON")) return "format";
  if (reason.startsWith("Wrong packet")) return "reference";
  if (/citation|document omission/i.test(reason)) return "citation";
  return "schema";
}
function result(run: RunProjection, event: StoredEvent, a: CouncilAttempt) {
  const c = run.council!;
  const p = event.payload as any;
  const hasIssue = Object.hasOwn(p, "issue");
  fields(p, "id status output identity usage usageComplete" + (hasIssue ? " issue" : ""));
  if (hasIssue)
    check(
      a.role === "gemini" &&
        p.status === "invalid" &&
        typeof p.issue === "string" &&
        Object.hasOwn(criticIssues, p.issue)
    );
  check(
    p.id === a.id &&
      ["ok", "blocked", "invalid", "failed", "timeout", "interrupted", "cancelled"].includes(p.status)
  );
  a.status = p.status;
  const uncertain = a.status === "interrupted" || a.status === "timeout";
  a.durationMs = uncertain
    ? a.deadline - a.started
    : Math.max(0, Math.min(Date.parse(event.ts), a.deadline) - a.started);
  c.usedMs += a.durationMs;
  if (p.identity) {
    fields(p.identity, p.identity.reported ? "model effort reported" : "model effort");
    const { model, effort, reported } = p.identity as PlanningCallIdentity;
    bounded(model, 120);
    bounded(effort, 20);
    if (reported) fields(reported, reported.effort === undefined ? "model" : "model effort");
    const expected =
      a.role === "gemini" ? c.packets[a.stage as "critique" | "final"] : run.goal!.planningModels?.[a.role];
    check(
      (!expected || (expected.model === model && expected.effort === effort)) &&
        (!reported ||
          (reported.model === model && (reported.effort === undefined || reported.effort === effort))),
      "Provider identity drift"
    );
    safeText(p.identity);
    a.identity = p.identity;
  }
  if (p.usage) {
    fields(p.usage, "input cachedInput output reasoning");
    check(Object.values(p.usage).every((n) => Number.isSafeInteger(n) && Number(n) >= 0));
    check(typeof p.usageComplete === "boolean");
    a.usage = p.usage;
    a.usageComplete = p.usageComplete;
  }
  if (p.status === "ok") {
    check(Date.parse(event.ts) <= a.deadline, "Council deadline elapsed");
    if (a.role === "gemini") receive(run, p.output);
    else primaryResult(run, a, p.output, event.ts);
    return;
  }
  check(p.output === null);
  const repairable =
    a.role !== "gemini" &&
    ["invalid", "interrupted", "timeout"].includes(a.status) &&
    c.attempts.filter((x) => x.role === a.role && x.status !== "ok").length === 1 &&
    !capacity(c, a.stage);
  if (repairable) {
    if (uncertain) c.stage = "recover";
    return;
  }
  c.reason = hasIssue
    ? criticIssues[p.issue as keyof typeof criticIssues] + " No further calls."
    : a.status === "cancelled"
      ? "Cancelled by user"
      : a.status === "blocked"
        ? a.role +
          " blocked. Check subscription allowance, frozen model availability and system resources. No further calls."
        : a.role + " · " + a.stage + " · " + a.status + ". No further calls.";
  c.stage = "finish";
}

export function applyCouncil(run: RunProjection, event: StoredEvent) {
  const p = event.payload as any;
  check(!run.completedAt && Number.isFinite(Date.parse(event.ts)));
  if (event.type === "goal_set") {
    const automatic = !!p.goal?.autoCouncil;
    fields(p, automatic ? "goal original" : "goal original packet");
    check(
      event.actor === (automatic ? "coordinator" : "user") &&
        !run.goal &&
        p.goal.council.version === 1 &&
        p.goal.workflow === "council"
    );
    run.goal = p.goal;
    run.council = {
      ...(automatic ? { automatic: true as const } : {}),
      original: p.original,
      packets: {},
      responses: {},
      checks: {},
      attempts: [],
      usedMs: 0,
      primaryAuthorized: false,
      stage: "critique"
    };
    if (!automatic) approve(run, p.packet);
  } else {
    const c = run.council!;
    const a = c.attempts.at(-1);
    const active = a?.status === "active";
    check(!active || event.type === "council_result", "Attempt is in flight");
    check(
      !c.paused || event.type === "council_authorized" || event.type === "council_finished",
      "Resume the saved Council review first"
    );
    const user =
      (event.type === "council_finished" && p.outcome === "cancelled") ||
      event.type === "council_import" ||
      (event.type === "council_consent" && !c.automatic) ||
      (event.type === "council_authorized" && (!c.automatic || c.paused || c.stage !== "authorize"));
    check(event.actor === (user ? "user" : "coordinator"), "Council actor forbidden");
    switch (event.type) {
      case "council_check_started":
        fields(p, "stage");
        check(
          c.automatic &&
            !c.checkingConnection &&
            c.stage === p.stage &&
            (c.stage === "critique" || c.stage === "final") &&
            !c.packets[c.stage] &&
            !c.attempts.some((x) => x.stage === c.stage)
        );
        c.checkingConnection = true;
        break;
      case "council_paused":
        fields(p, "stage");
        check(!c.checkingConnection);
        check(c.stage === p.stage && !c.paused && !["recover", "finish"].includes(c.stage));
        check(c.stage !== "authorize" || c.automatic);
        if (c.stage === "critique" || c.stage === "final") {
          check(!c.attempts.some((x) => x.stage === c.stage));
          check(c.automatic || c.packets[c.stage]?.route === "automatic");
          // No claim exists. Rebuild and validate the unsent packet on resume.
          delete c.packets[c.stage];
          if (c.automatic) c.paused = true;
        } else c.paused = true;
        break;
      case "council_consent":
        fields(p, "packet");
        approve(run, p.packet);
        delete c.checkingConnection;
        break;
      case "council_import":
        fields(p, "raw");
        check((c.stage === "critique" || c.stage === "final") && c.packets[c.stage]?.route === "manual");
        receive(run, p.raw);
        break;
      case "council_authorized":
        fields(p, "stage binding");
        check(
          p.stage === c.stage && p.binding === digest({ runId: run.runId, seq: event.seq - 1, stage: c.stage })
        );
        if (c.paused) delete c.paused;
        else if (c.stage === "authorize") {
          c.primaryAuthorized = true;
          c.stage = "respond:codex";
        } else {
          check(c.stage === "recover" && a && a.role !== "gemini");
          c.recoveryFor = a.id;
          c.stage = a.stage;
        }
        break;
      case "council_claimed": {
        fields(p, "stage role id started deadline status");
        check(
          !c.paused &&
            c.stage !== "authorize" &&
            c.stage !== "finish" &&
            c.stage !== "recover" &&
            p.stage === c.stage &&
            p.role === councilRole(c.stage) &&
            Number.isSafeInteger(p.started) &&
            p.started <= Date.parse(event.ts) &&
            Date.parse(event.ts) - p.started < ATTEMPT_MS &&
            p.deadline === p.started + Math.min(ATTEMPT_MS, COUNCIL_MS - c.usedMs) &&
            p.status === "active" &&
            /^attempt_[a-f0-9-]{36}$/.test(p.id) &&
            !c.attempts.some((x) => x.id === p.id),
          "Invalid Council claim"
        );
        const reason = capacity(c, c.stage);
        check(!reason, reason);
        if (c.stage === "critique" || c.stage === "final")
          check(c.packets[c.stage]?.route === "automatic" && !c.attempts.some((x) => x.stage === c.stage));
        else check(c.primaryAuthorized);
        c.attempts.push(p);
        break;
      }
      case "council_result":
        check(active, "Stale Council result");
        result(run, event, a);
        break;
      case "council_finished": {
        const stopped = Object.hasOwn(p, "issue");
        fields(p, stopped ? "outcome issue" : "outcome");
        if (stopped) {
          const reasons = {
            ...GEMINI_GATES,
            drift: "The Gemini session changed. Duet withheld the final response.",
            resources: "System resources are low. Duet stopped before contacting Gemini.",
            readiness:
              "Gemini unavailable. Check Antigravity, subscription allowance and the selected model. No further calls.",
            connection: "The Gemini connection check failed. No project content was sent.",
            disclosure: "The public packet failed privacy or size checks. No further exchange.",
            interrupted: "Automatic review interrupted before dispatch. No calls were repeated."
          };
          check(
            c.automatic &&
              p.outcome === "failed" &&
              typeof p.issue === "string" &&
              Object.hasOwn(reasons, p.issue) &&
              ["critique", "final", "authorize"].includes(c.stage)
          );
          c.reason = reasons[p.issue as keyof typeof reasons];
          c.stage = "finish";
        }
        if (
          c.stage !== "authorize" &&
          c.stage !== "recover" &&
          c.stage !== "finish" &&
          p.outcome === "failed"
        ) {
          const reason = capacity(c, c.stage);
          check(reason, "Capacity remains");
          c.reason = reason;
          c.stage = "finish";
        }
        const cancelled = p.outcome === "cancelled";
        check(
          cancelled || (c.stage === "finish" && p.outcome === (c.reason ? "failed" : "completed_consensus")),
          "Premature Council completion"
        );
        if (cancelled) c.reason = "Cancelled by user · no further exchange";
        c.stage = "finish";
        delete c.checkingConnection;
        delete c.paused;
        run.state = p.outcome;
        run.completedAt = event.ts;
        return run;
      }
      default:
        throw new Error("Council rejects non-Council events");
    }
  }
  const c = run.council!;
  run.state =
    c.paused ||
    c.stage === "recover" ||
    (!c.automatic &&
      (c.stage === "authorize" ||
        ((c.stage === "critique" || c.stage === "final") && c.packets[c.stage]?.route !== "automatic")))
      ? "waiting_user"
      : "verifying";
  return run;
}
