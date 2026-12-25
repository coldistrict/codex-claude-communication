import type {
  DocumentRevision,
  PlanningCallIdentity,
  PlanningProjection,
  PlanningReview,
  ProviderRole,
  RunProjection
} from "./index.ts";

export interface CouncilSource {
  version: 1;
  runId: string;
  revision: string;
  contextVersion: number;
}
export type CriticPhase = "critique" | "final";
export type CouncilStage =
  | CriticPhase
  | "respond:codex"
  | "respond:claude"
  | "reconcile"
  | "confirm:codex"
  | "confirm:claude";
export interface CouncilSelection {
  route: "manual" | "automatic";
  effort: "high" | "xhigh";
  evidence: string[];
}
export interface AutoCouncil {
  version: 1;
  effort: CouncilSelection["effort"];
}
export function isAutoCouncil(value: unknown): value is AutoCouncil {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Partial<AutoCouncil>;
  return (
    Object.keys(v).length === 2 &&
    Object.hasOwn(v, "version") &&
    Object.hasOwn(v, "effort") &&
    v.version === 1 &&
    (v.effort === "high" || v.effort === "xhigh")
  );
}
export interface CouncilPreview extends CouncilSelection {
  /** Missing on the original packet format. Older disclosures replay byte-for-byte. */
  format?: 2 | 3;
  phase: CriticPhase;
  model: string;
  readiness: string;
  reference: string;
  message: string;
  approval: string;
  withheld: string[];
  warnings: string[];
}
export interface Finding {
  id: string;
  severity: "minor" | "material";
  issue: string;
  consequence: string;
  correction: string;
  references: Array<{ id: string; quote: string; omission: string }>;
}
export interface CriticVerdict {
  id: string;
  verdict: "addressed" | "disputed" | "uncertain";
  reason: string;
}
export interface Disposition {
  id: string;
  decision: "accept" | "reject" | "unresolved";
  reason: string;
}
export interface PrimaryResponse {
  reaffirm: boolean;
  rows: Disposition[];
}
export interface CouncilAttempt {
  id: string;
  stage: CouncilStage;
  role: ProviderRole | "gemini";
  started: number;
  deadline: number;
  durationMs?: number;
  status: "active" | "ok" | "invalid" | "interrupted" | "blocked" | "timeout" | "failed" | "cancelled";
  identity?: PlanningCallIdentity;
  usage?: { input: number; cachedInput: number; output: number; reasoning: number };
  usageComplete?: boolean;
}
export interface CouncilProjection {
  automatic?: true;
  checkingConnection?: true;
  original: PlanningProjection;
  packets: Partial<Record<CriticPhase, CouncilPreview>>;
  findings?: Finding[];
  final?: { verdicts: CriticVerdict[]; concerns: Finding[] };
  responses: Partial<Record<ProviderRole, PrimaryResponse>>;
  proposal?: { rows: Disposition[]; candidate: DocumentRevision | null };
  checks: Partial<Record<ProviderRole, { confirmed: boolean; review: PlanningReview }>>;
  outcome?: { confirmed: boolean; rows: Disposition[] };
  attempts: CouncilAttempt[];
  usedMs: number;
  primaryAuthorized: boolean;
  recoveryFor?: string;
  paused?: boolean;
  stage: CouncilStage | "authorize" | "recover" | "finish";
  reason?: string;
}

/** Only a mutually confirmed, reapproved correction may replace the original. */
export function effectivePlanning(run: RunProjection): PlanningProjection | undefined {
  const c = run.council;
  if (!c) return run.planning;
  const doc = c.proposal?.candidate;
  if (!doc || !c.outcome?.confirmed) return c.original;
  return {
    ...c.original,
    documents: [doc],
    reviews: [c.checks.codex!.review, c.checks.claude!.review],
    issues: doc.unresolved,
    evidenceStatus: doc.claims.some((x) => x.status === "unsupported")
      ? "unsupported_claims"
      : "supplied_context"
  };
}

export function councilStatus(c: CouncilProjection) {
  if (c.reason) return c.reason;
  if (c.paused) return "Resume saved work";
  if (c.final) {
    const open = c.final.concerns.length + c.final.verdicts.filter((v) => v.verdict !== "addressed").length;
    const unresolved = c.outcome?.rows.filter((r) => r.decision === "unresolved").length;
    return [
      !c.outcome?.confirmed ? "Unconfirmed primary response" : unresolved ? unresolved + " unresolved" : "",
      open ? `Gemini left ${open} open` : "Gemini marked all addressed"
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (c.stage === "finish") return c.findings?.length ? "Minor comments only" : "No findings";
  if (c.stage === "authorize")
    return c.automatic ? "Starting independent reviews" : "Awaiting primary approval";
  if (c.stage === "recover") return "Recovery decision required";
  if (c.stage === "critique" || c.stage === "final") {
    const name = c.stage === "critique" ? "critique" : "final check";
    const packet = c.packets[c.stage];
    if (!packet && c.automatic) return "Checking Gemini readiness for " + name;
    return !packet ? "Preview " + name : packet.route === "manual" ? "Import " + name : "Checking " + name;
  }
  if (c.stage === "reconcile") return "Codex is reconciling the findings";
  const reviewer = c.stage.endsWith("codex") ? "Codex" : "Claude";
  return (
    reviewer +
    (c.stage.startsWith("respond:") ? " is reviewing Gemini’s findings" : " is checking the proposed response")
  );
}

export function councilSummary(run: RunProjection): string {
  const c = run.council!;
  const manual = Object.values(c.packets).some((p) => p.route === "manual");
  return [
    "Council · " + councilStatus(c),
    "Source " + run.goal!.council!.runId + " · " + run.goal!.council!.revision,
    c.attempts.length + " of 9 calls reserved · " + c.usedMs + " ms of provider work",
    ...Object.values(c.packets).map(
      (packet) => packet.phase + " · " + packet.route + " · requested " + packet.model
    ),
    c.automatic
      ? "Automatic Council enabled at the start of Deep review"
      : manual
        ? "Manual exchange. Origin, isolation, billing and model unverified."
        : "Automated critic",
    ...(["codex", "claude"] as const).flatMap((role) => {
      const confirmation = c.checks[role];
      return confirmation
        ? [
            role +
              (confirmation.confirmed ? " confirmed " : " refused ") +
              confirmation.review.revision +
              " · " +
              confirmation.review.rationale
          ]
        : [];
    }),
    c.outcome
      ? c.outcome.confirmed
        ? "Primary responses confirmed"
        : "Unconfirmed response · original answer retained"
      : "",
    ...[...(c.findings ?? []), ...(c.final?.concerns ?? [])].map((f) => {
      const row = c.outcome?.rows.find((r) => r.id === f.id);
      const verdict = c.final?.verdicts.find((v) => v.id === f.id);
      return [
        f.id + " · " + f.severity + " · " + f.issue,
        f.consequence,
        f.correction,
        f.references.map((ref) => ref.id + " " + (ref.quote || ref.omission)).join(", "),
        ...(["codex", "claude"] as const).map((role) => {
          const r = c.responses[role]?.rows.find((item) => item.id === f.id);
          return r ? role + " · " + r.decision + " · " + r.reason : "";
        }),
        row ? row.decision + " · " + row.reason : f.severity === "material" ? "Open" : "",
        verdict ? "Gemini · " + verdict.verdict + " · " + verdict.reason : c.final ? "New open critic note" : ""
      ]
        .filter(Boolean)
        .join("\n");
    })
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const GEMINI_GATES = {
  pinned: "The pinned Google-signed Antigravity CLI 1.6.4 for Apple silicon is missing or changed.",
  clean:
    "An environment override or an incompatible Antigravity preference prevents a subscription-only session.",
  native: "Native Google OAuth sign-in is unverified.",
  catalog: "Exact Gemini Neon selection is unavailable.",
  quota: "Positive Gemini weekly and five-hour allowance is unverified.",
  subscription: "The active Antigravity session has not confirmed Google AI Pro.",
  noCredits: "Duet could not verify that AI credit overages are off for this session.",
  isolation:
    "No proof of an empty agent context without prior history, global instructions, hooks, plugins or external tools.",
  deny: "The private Antigravity session did not load Duet’s required tool restrictions.",
  privacy: "Prompt logging and telemetry isolation are unverified."
};
export interface CriticReadiness {
  fingerprint: string;
  blockers: string[];
  synthetic?: { at: string; model: string; runtime: string; passed: boolean };
}
export interface CriticPort {
  inspect(effort: CouncilSelection["effort"]): Promise<CriticReadiness>;
  synthetic(
    effort: CouncilSelection["effort"],
    fingerprint: string,
    signal?: AbortSignal
  ): Promise<CriticReadiness>;
  call(
    packet: CouncilPreview,
    attemptId: string,
    signal: AbortSignal
  ): Promise<{ output: string; identity: PlanningCallIdentity }>;
}
