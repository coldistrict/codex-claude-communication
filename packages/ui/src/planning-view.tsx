import { Copy, Check, FileText } from "lucide-preact";
import { councilStatus, assessConditions, getPlanningLimits, reviewsForDocument, type PlanningReview, type ProviderRole, type RunProjection } from "@collab/contracts";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon, PROVIDER_NAME, ProviderMark, ReportedSettings, effortLabel, formatClock, humanize, planningModelInfo } from "./ui.tsx";

/** Safe Markdown subset: all source text remains Preact text nodes, never innerHTML. */
function inline(text: string) {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g).map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (link) {
      return (
        <a key={i} href={link[2]} target="_blank" rel="noopener noreferrer">
          {link[1]}
        </a>
      );
    }
    return part;
  });
}

export function Markdown({ text }: { text: string }) {
  return <div class="document-markdown">{markdownBlocks(text.split(/\r?\n/), 0)}</div>;
}

const listMarker = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/;

function markdownBlocks(lines: string[], depth: number): ComponentChildren[] {
  const blocks: ComponentChildren[] = [];
  let i = 0;
  const row = (line: string) =>
    line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.startsWith("```")) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith("```")) code.push(lines[i++]!);
      i++;
      blocks.push(
        <pre>
          <code>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      blocks.push(heading[1]!.length >= 3 ? <h4>{inline(heading[2]!)}</h4> : <h3>{inline(heading[2]!)}</h3>);
      i++;
      continue;
    }
    if (line.includes("|") && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? "")) {
      const headers = row(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) rows.push(row(lines[i++]!));
      blocks.push(
        <div class="document-table" role="region" aria-label="Plan table" tabIndex={0}>
          <table>
            <thead>
              <tr>
                {headers.map((h) => (
                  <th scope="col">{inline(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((cells) => (
                <tr>
                  {headers.map((_, index) => (
                    <td>{inline(cells[index] ?? "")}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    const first = line.match(listMarker);
    if (first && depth < 12) {
      const indent = first[1]!.length;
      const ordered = first[3] !== undefined;
      const entries: ComponentChildren[] = [];
      while (i < lines.length) {
        const marker = lines[i]!.match(listMarker);
        if (!marker || marker[1]!.length !== indent || (marker[3] !== undefined) !== ordered) break;
        const column = lines[i++]!.length - marker[4]!.length;
        const children: string[] = [];
        // Only indented blocks belong to this item. Strip one level so a
        // nested list or code fence is parsed in its own scope.
        while (i < lines.length) {
          const next = lines[i]!;
          const spaces = next.length - next.trimStart().length;
          if (next.trim() && spaces <= indent) break;
          children.push(next.slice(Math.min(column, spaces)));
          i++;
        }
        entries.push(
          <li value={ordered ? Number(marker[3]) : undefined}>
            {inline(marker[4]!)}
            {markdownBlocks(children, depth + 1)}
          </li>,
        );
      }
      blocks.push(ordered ? <ol start={Number(first[3])}>{entries}</ol> : <ul>{entries}</ul>);
      continue;
    }
    const paragraph = [line];
    i++;
    while (i < lines.length && lines[i]!.trim() && !/^(?:#|```)/.test(lines[i]!) && !listMarker.test(lines[i]!)) {
      paragraph.push(lines[i++]!);
    }
    blocks.push(<p>{inline(paragraph.join("\n"))}</p>);
  }
  return blocks;
}

/* ---------- workflow timeline ---------- */

type StageStatus = "done" | "active" | "pending" | "partial";
interface StageItem {
  role: ProviderRole;
  status: StageStatus;
}
export interface Stage {
  key: string;
  label: string;
  items: StageItem[];
  status: StageStatus;
}

const ROLES: ProviderRole[] = ["codex", "claude"];

function challengeRound(key: string) {
  return Number(key.match(/(?:^|\|)cross:(?:codex|claude):(\d+)$/)?.[1] ?? 1);
}

// A clarification restarts the local round keys. As in the runner, each
// earlier Codex reply counts as a round started, even if Claude was interrupted.
function priorRounds(run: RunProjection, context: number) {
  return run.planning!.steps.filter(s =>
    s.phase === "cross_review" && s.role === "codex" && Number(s.key.split("|")[0]) < context,
  ).length;
}

export function challengeLabel(run: RunProjection, key: string) {
  if (run.goal?.planningProfile !== "deep") return "Cross-review";
  return `Challenge round ${priorRounds(run, Number(key.split("|")[0])) + challengeRound(key)}`;
}

/**
 * A clarification restarts drafts and reviews, but a posted document is
 * reused for the new reviews. At most one item is "active":
 * provider work is serialized, so the most recently claimed working worker is
 * the one actually running.
 */
export function planningStages(run: RunProjection): { stages: Stage[]; now: string | null } {
  const p = run.planning!;
  const prefix = `${p.answers.length}|`;
  const done = new Set(
    p.steps
      .filter((s) => s.key.startsWith(prefix) && !["usage", "provider_response"].includes(s.phase))
      .map((s) => s.key.slice(prefix.length)),
  );
  for (const doc of p.documents) {
    done.add(`document:${doc.number}`);
    for (const review of reviewsForDocument(p, doc)) done.add(`review:${doc.number}:${review.reviewer}`);
  }
  const paused = run.actions.length > 0 || Boolean(run.completedAt) ||
    ["paused", "cancelled", "failed", "preflight_blocked", "billing_integrity_unknown"].includes(run.state);
  const current = paused
    ? null
    : ROLES.filter((r) => run.workers[r].state === "working")
        .sort((a, b) =>
          String(run.workers[b].lastRuntimeActivity ?? "").localeCompare(
            String(run.workers[a].lastRuntimeActivity ?? ""),
          ),
        )[0] ?? null;
  let activeAssigned = false;
  let now: string | null = null;
  const item = (role: ProviderRole, key: string, phase: string, describe: string): StageItem => {
    if (done.has(key)) return { role, status: "done" };
    if (!activeAssigned && current === role && run.workers[role].activity === phase) {
      activeAssigned = true;
      now = `${PROVIDER_NAME[role]} ${describe}`;
      return { role, status: "active" };
    }
    return { role, status: "pending" };
  };
  const stages: Stage[] = [];
  const push = (key: string, label: string, items: StageItem[]) => {
    const status: StageStatus = items.every((i) => i.status === "done")
      ? "done"
      : items.some((i) => i.status === "active")
        ? "active"
        : items.some((i) => i.status === "done") ? "partial" : "pending";
    stages.push({ key, label, items, status });
  };
  push(
    "proposal",
    "Independent proposals",
    ROLES.map((r) => item(r, `proposal:${r}`, "proposal", "is writing an independent proposal")),
  );
  const activity = current && run.workers[current].activity;
  const activeRound = Number(activity?.match(/^cross_review:(\d+)$/)?.[1] ?? 1);
  const deep = run.goal?.planningProfile === "deep";
  const previous = deep ? priorRounds(run, p.answers.length) : 0;
  const rounds = Math.min(
    getPlanningLimits(run.goal?.planningProfile).maxRounds - previous,
    Math.max(activeRound, ...Array.from(done, challengeRound)),
  );
  for (let round = 1; round <= rounds; round++) {
    const suffix = round > 1 ? `:${round}` : "";
    const label = deep ? `Challenge round ${previous + round}` : "Cross-review";
    const description = round > 1 ? "is answering objections" : "is reviewing the peer proposal";
    push(
      `cross${suffix}`,
      label,
      ROLES.map((r) => item(r, `cross:${r}${suffix}`, `cross_review${suffix}`,
        deep ? `${description} in ${label.toLowerCase()}` : description)),
    );
  }
  const documents = p.documents;
  const author =
    documents[0]?.author ?? ROLES.find((r) => run.workers[r].activity === "synthesis") ?? "codex";
  push("synthesis", "Synthesis", [item(author, "document:1", "synthesis", "is synthesizing one document")]);
  const count = Math.max(documents.length, 1);
  for (let n = 1; n <= count; n++) {
    if (n > 1) {
      const revisor = documents[n - 1]?.author ?? author;
      push(`revision:${n}`, `Revision · v${n}`, [
        item(revisor, `document:${n}`, "revision", `is preparing version ${n}`),
      ]);
    }
    push(
      `review:${n}`,
      count > 1 ? `Review · v${n}` : "Review",
      ROLES.map((r) => item(r, `review:${n}:${r}`, "review", `is reviewing version ${n}`)),
    );
  }
  if (!activeAssigned && current && run.workers[current].activity === "revision" && documents.length) {
    const n = documents.length + 1;
    activeAssigned = true;
    now = `${PROVIDER_NAME[current]} is preparing version ${n}`;
    push(`revision:${n}`, `Revision · v${n}`, [{ role: current, status: "active" }]);
    push(`review:${n}`, `Review · v${n}`, ROLES.map((r) => ({ role: r, status: "pending" as const })));
  }
  if (!now && !paused && current) {
    now = `${PROVIDER_NAME[current]} is ${humanize(run.workers[current].activity ?? "working")}`;
  }
  return { stages, now };
}

export function PhaseTimeline({ run }: { run: RunProjection }) {
  const { stages, now } = planningStages(run);
  const finished = Boolean(run.completedAt);
  const waiting = run.actions.length > 0 && !finished;
  const timeline = (
    <div class={`timeline-wrap${finished ? " timeline-finished" : ""}`}>
      <ol class="timeline" aria-label="Workflow progress">
        {stages.map((stage, index) => (
          <li key={stage.key} class={`stage stage-${stage.status}`}>
            <span class="stage-icon" aria-hidden="true">
              {stage.status === "done" ? Icon.check({ size: 12 }) : stage.status === "active" ? <span class="spinner" /> : index + 1}
            </span>
            <span class="stage-label">{stage.label}</span>
            <span class="stage-roles" aria-hidden="true">
              {stage.items.map((entry, i) => (
                <span key={i} class={`mini mini-${entry.role} mini-${entry.status}`}>
                  <ProviderMark role={entry.role} size="sm"/>
                </span>
              ))}
            </span>
            <span class="sr-only">
              {stage.status === "done" ? "completed" : stage.status === "active" ? "in progress" : stage.status === "partial" ? "partially complete" : "pending"}
              {": "}
              {stage.items
                .map((entry) => `${PROVIDER_NAME[entry.role]} ${entry.status}`)
                .join(", ")}
            </span>
          </li>
        ))}
      </ol>
      {finished ? null : waiting ? (
        <p class="timeline-now timeline-now-waiting">
          {Icon.message({ size: 14 })} Waiting for your action below. No provider call is running.
        </p>
      ) : run.state === "paused" ? (
        <p class="timeline-now">Collaboration paused. No provider call is running.</p>
      ) : now ? (
        <p class="timeline-now">
          <span class="spinner spinner-inline" aria-hidden="true" /> {now}…
        </p>
      ) : (
        <p class="timeline-now">Waiting for both providers to pass preflight.</p>
      )}
    </div>
  );
  return finished ? (
    <details class="timeline-history">
      <summary>
        <span class="disclosure-chevron" aria-hidden="true">{Icon.chevron({ size: 14 })}</span>
        <span>Workflow history</span>
        <small>{stages.filter((stage) => stage.status === "done").length} of {stages.length} stages completed · {run.planning!.documents.length} document {run.planning!.documents.length === 1 ? "version" : "versions"}</small>
      </summary>
      {timeline}
    </details>
  ) : timeline;
}

/* ---------- document ---------- */

function Section({ title, items, empty = "None recorded." }: { title: string; items: string[]; empty?: string }) {
  return (
    <section class="doc-section">
      <h3>{title}</h3>
      {items.length ? (
        <ul>
          {items.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      ) : (
        <p class="doc-empty">{empty}</p>
      )}
    </section>
  );
}

const VERDICT: Record<PlanningReview["verdict"], { label: string; tone: string }> = {
  approved: { label: "Approved", tone: "ok" },
  revision_requested: { label: "Revision requested", tone: "warn" },
  disagreement: { label: "Disagreement", tone: "bad" },
  needs_input: { label: "Needs input", tone: "accent" },
};

function ReviewCard({ role, review }: { role: ProviderRole; review: PlanningReview | undefined }) {
  const verdict = review ? VERDICT[review.verdict] : null;
  return (
    <article class={`review review-${role}`}>
      <header class="review-head">
        <ProviderMark role={role} size="sm" />
        <h4>{PROVIDER_NAME[role]}</h4>
        <span class={`badge badge-${verdict?.tone ?? "muted"}`}>{verdict?.label ?? "Pending"}</span>
      </header>
      {review ? (
        <>
          <Markdown text={review.rationale} />
          {review.objections.length ? (
            <ul class="objections">
              {review.objections.map((objection) => (
                <li key={objection.id} class={`objection objection-${objection.severity}`}>
                  <span class={`badge badge-${objection.severity === "material" ? "warn" : "muted"}`}>
                    {objection.severity}
                  </span>
                  <div>
                    <p>{inline(objection.issue)}</p>
                    <p class="objection-fix">
                      <strong>Suggested correction</strong> {inline(objection.correction)}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : (
        <p class="doc-empty">No approval recorded for this revision yet.</p>
      )}
    </article>
  );
}

function Fact({ label, tone, children }: { label: string; tone: string; children: ComponentChildren }) {
  return (
    <span class={`fact fact-${tone}`}>
      <span class="fact-dot" aria-hidden="true" />
      <span class="fact-label">{label}</span>
      {children}
    </span>
  );
}

function Diagnostic({ summary, children }: { summary: ComponentChildren; children: () => ComponentChildren }) {
  const [open, setOpen] = useState(false);
  return (
    <details class="diag" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>{summary}</summary>
      {open && children()}
    </details>
  );
}

export function PlanningView({ run, onExport, connected, council }: { council?:ComponentChildren; connected: boolean; run: RunProjection; onExport: () => void }) {
  const p = run.planning!;
  const [copy, setCopy] = useState<{ revision: string; label: string } | null>(null);
  const copyRequest = useRef(0);
  useEffect(() => {
    if (!copy) return;
    const timer = setTimeout(() => setCopy(null), 2200);
    return () => clearTimeout(timer);
  }, [copy]);
  const [revisionNumber, setRevisionNumber] = useState<number | null>(null);
  const current = p.documents.at(-1);
  const { stages, now } = planningStages(run);
  const completedRounds = p.steps.filter(s => s.phase === "cross_review" && s.role === "claude").length;
  const revisions = Math.max(0, p.documents.length - 1);
  const active = stages.find(stage => stage.status === "active");
  const latestChallenge = stages.findLast(stage => stage.key.startsWith("cross"));
  const progress = stages.filter(stage => !stage.key.startsWith("cross") || stage === latestChallenge);
  const activeRole = active?.items.find(item => item.status === "active")?.role;
  const stageCopy: Record<string, string> = {
    proposal: "Each provider writes a draft from your brief before seeing the other’s answer.",
    cross: "Each provider checks the other’s draft for missing details and weak assumptions.",
    synthesis: "The drafts and feedback are being combined into one document.",
  };
  const heading = !connected ? "Waiting for updates"
    : !active ? "Checking readiness"
    : active.key === "proposal" ? "Writing independent drafts"
    : active.key === "cross" ? "Comparing the two drafts"
    : active.key.startsWith("cross:") ? active.label : "Combining the best ideas";
  const doc = p.documents.find((d) => d.number === revisionNumber) ?? current;
  const historical = Boolean(doc && current && doc.number !== current.number);
  const copyLabel = copy && copy.revision === doc?.revision ? copy.label : "";
  const reviews = doc ? reviewsForDocument(p, doc) : [];
  const usage = p.steps.filter((s) => s.phase === "usage");
  const rejected = p.steps.filter((s) => s.phase === "output_rejected");
  const repairs = p.attempts?.filter(a => a.repairOf).length;
  const noResponse = usage.filter(s => s.responseReceived === false).length;
  const attempts = Object.values(run.budgets.provider).reduce((n, b) => n + b.consumed, 0);
  const total = usage.reduce((n, s) => n + s.usage.input + s.usage.cachedInput + s.usage.output, 0);
  const seconds = Math.round(usage.reduce((n, s) => n + s.durationMs, 0) / 1000);
  const resultLabel =
    historical
      ? "Earlier revision"
      : p.status === "ready"
      ? "Ready for your consideration"
      : doc
        ? run.completedAt
          ? "Partial result"
          : "Draft under review"
        : run.completedAt ? "No document produced" : "Pending";
  const resultTone = historical ? "muted" : p.status === "ready" ? "ok" : doc ? (run.completedAt ? "warn" : "working") : "muted";
  const agreement = historical
    ? ROLES.every((role) => reviews.some((review) => review.reviewer === role && review.verdict === "approved"))
      ? "agreed" : reviews.some((review) => review.verdict !== "approved") ? "disagreed" : "pending"
    : p.agreement;
  const agreementLabel =
    agreement === "agreed"
      ? "Both approved"
      : agreement === "disagreed"
        ? reviews.some((r) => r.verdict === "revision_requested") && (historical || !run.completedAt)
          ? "Revision requested"
          : "Disagreement recorded"
        : run.completedAt ? (reviews.length ? "Not approved" : "Not reviewed") : "Pending";
  const agreementTone = agreement === "agreed" ? "ok" : agreement === "disagreed" ? "warn" : "muted";
  const conditions = assessConditions(run.goal?.completionEvidence ?? [], doc, reviews, historical || !!run.completedAt);
  const fulfillment = conditions.some(c => c.status === "unmet") ? "unmet"
    : conditions.every(c => c.status === "met") ? "met"
    : conditions.some(c => c.status === "pending") ? "pending" : "unconfirmed";
  const fulfillmentLabel = !conditions.length
    ? "None required"
    : fulfillment === "met"
      ? "All met"
      : fulfillment === "unmet"
        ? "Unmet"
        : fulfillment === "pending" ? "Pending" : "Not confirmed";
  const fulfillmentTone = !conditions.length
    ? "muted"
    : fulfillment === "met"
      ? "ok"
      : fulfillment === "unmet"
        ? "bad"
        : "muted";
  const list = (items: string[]) =>
    items.length ? (
      <ul>
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    ) : (
      <p class="doc-empty">None recorded.</p>
    );

  return (
    <>
      {run.council && council}
      <section class="card document" aria-labelledby="document-heading">
        <header class="document-head">
          <p class="eyebrow"><FileText size={15}/> {doc ? "Shared document" : "Workspace"}</p>
          <h2 id="document-heading">
            {doc?.title ?? (run.completedAt ? "No completed document" : run.actions.length ? "Waiting for your input" : heading)}
          </h2>
          {!doc && !run.completedAt ? null : <div class="planning-status" aria-label="Document status">
            <Fact label="Result" tone={resultTone}>
              <strong>{resultLabel}</strong>
            </Fact>
            <Fact label="Provider agreement" tone={agreementTone}>
              {agreementLabel}
            </Fact>
            <Fact label="Required conditions" tone={fulfillmentTone}>
              {fulfillmentLabel}
            </Fact>
          </div>}
          {!historical && !run.council && council}
          {!historical && (p.debateStop || p.revisionStop) && (
            <div class="review-outcome">
              <strong>{completedRounds} challenge {completedRounds === 1 ? "round" : "rounds"} · {revisions} {revisions === 1 ? "revision" : "revisions"}</strong>
              {p.debateStop && <p>{p.debateStop}</p>}
              {p.revisionStop && <p>{p.revisionStop}</p>}
            </div>
          )}
        </header>
        {doc ? (
          <>
            <div class="document-toolbar">
              <label class="select-field">
                <span class="sr-only">Document revision</span>{" "}
                <select value={doc.number} onChange={(e) => {
                  const number = Number(e.currentTarget.value);
                  setRevisionNumber(number === current?.number ? null : number);
                }}>
                  {p.documents.map((d) => (
                    <option value={d.number}>
                      Version {d.number}
                      {d.number === current?.number ? " (current)" : ""}
                    </option>
                  ))}
                </select>
              </label>
              <small class="document-meta">
                Written by {PROVIDER_NAME[doc.author]} · {formatClock(doc.createdAt)}
              </small>
              <button type="button" class="btn btn-sm" onClick={async () => {
                const request = ++copyRequest.current;
                let label = "Copied";
                try { await navigator.clipboard.writeText("# " + doc.title + "\n\n" + doc.body +
                  (run.council ? "\n\nVersion " + doc.number + " · Both approved · " + fulfillmentLabel + " · Council · " + councilStatus(run.council) +
                  (Object.values(run.council.packets).some(p=>p.route==="manual") ? " · Manual exchange unverified":"") : "")); }
                catch { label = "Copy failed"; }
                if (request === copyRequest.current) setCopy({ revision: doc.revision, label });
              }}>{copyLabel === "Copied" ? <Check size={14}/> : <Copy size={14}/>} {copyLabel || "Copy answer"}</button>
              {!run.council && (!run.completedAt || historical) && (
                <button type="button" class="btn btn-sm"
                  onClick={() => setRevisionNumber(revisionNumber === doc.number ? null : doc.number)}>
                  {historical ? "Back to latest" : revisionNumber === doc.number ? "Follow latest" : "Stay on this version"}
                </button>
              )}
              <button type="button" class="btn btn-sm" onClick={onExport}>
                {Icon.download({ size: 15 })} {historical ? "Export latest Markdown" : "Export Markdown"}
              </button>
            </div>
            <div role="status" class={historical ? "revision-notice" : "sr-only"}>
              {historical && <p>Viewing version {doc.number}. Version {current?.number} is available. Feedback below applies to this version. Exports include the latest document and the full review history.</p>}
            </div>
            <Markdown text={doc.body} />
            <div class="doc-sections">
              <Section title="Practical next steps" items={doc.nextSteps} />
              <Section title="Assumptions" items={doc.assumptions} />
              <Section title="Changes caused by review" items={doc.changes} empty="No review-driven changes in this revision." />
              <Section
                title="Remaining questions and disagreements"
                items={[...new Set([...doc.unresolved, ...(historical ? [] : p.issues)])]}
                empty="None recorded."
              />
              {conditions.length ? (
                <section class="doc-section">
                  <h3>Required conditions</h3>
                  <ul class="conditions">
                    {conditions.map(({ condition, status, reason }) => (
                      <li key={condition} class={`condition condition-${status}`}>
                        <span class={`badge badge-${status === "met" ? "ok" : status === "unmet" ? "bad" : "muted"}`}>
                          {status}
                        </span>
                        <div>
                          <p>{condition}</p>
                          <p class="condition-reason">{reason}</p>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </div>
            <section class="reviews-block" aria-labelledby="reviews-heading">
              <h3 id="reviews-heading">Review of this revision</h3>
              <div class="reviews">
                {ROLES.map((role) => (
                  <ReviewCard key={role} role={role} review={reviews.find((r) => r.reviewer === role)} />
                ))}
              </div>
            </section>
          </>
        ) : (
          <div class="document-pending">
            {run.completedAt ? (
              <p>This collaboration ended before a document was produced. Its messages and diagnostics are available below. Start a new collaboration to try again.</p>
            ) : run.actions.length || run.state === "paused" ? (
              <p>The document will appear here after collaboration resumes. {run.actions.length ? "Resolve the request above to continue." : "The collaboration is currently paused."}</p>
            ) : !connected ? (
              <p>Duet will refresh the latest activity when the connection returns.</p>
            ) : run.state === "preflight_blocked" ? (
              <p>
                Provider readiness must be resolved before collaboration can start. No second-provider
                approval has been inferred.
              </p>
            ) : (
              <>
                <p>{!active ? "Waiting for the next step."
                  : active.key.startsWith("cross:") ? "Both models respond to objections from the previous round."
                  : stageCopy[active.key]}</p>
                <div class="phase-progress" aria-label="Plan progress">
                  {progress.map(s => <div key={s.key} class={s.status}>
                    <span>{s.label === "Independent proposals" ? "Drafts" : s.label === "Synthesis" ? "Combine" : s.label}</span>
                    <div>{s.items.map(entry => <i class={entry.status}/>)}</div>
                  </div>)}
                </div>
                {activeRole && <p class="now-line"><ProviderMark role={activeRole} size="sm"/> {now}…</p>}
              </>
            )}
          </div>
        )}
        {!doc && <>

          <div class="early-drafts">{ROLES.map(role => {
            const proposal = p.steps.find(s => s.key === p.answers.length + "|proposal:" + role)?.output as { title?: string; body?: string } | undefined;
            return proposal?.body && <details class="draft-preview">
              <summary><ProviderMark role={role} size="sm"/>{PROVIDER_NAME[role]} · {proposal.title || "Draft"} {Icon.chevron()}</summary>
              <Markdown text={proposal.body}/>
            </details>;
          })}</div>
        </>}
        <p class="document-caveat">
          {Icon.info({ size: 14 })}
          <span>Agreement reflects the supplied evidence. Check important claims before acting on the plan.</span>
        </p>
      </section>

      <details class="card disclosure">
        <summary>
          <span class="disclosure-title">Evidence and claim support</span>
          <span class="disclosure-hint">
            {p.context.length} source{p.context.length === 1 ? "" : "s"} ·{" "}
            {doc ? `${doc.claims.length} claim${doc.claims.length === 1 ? "" : "s"}` : "no document yet"}
          </span>
          <span class="disclosure-chevron" aria-hidden="true">{Icon.chevron({ size: 16 })}</span>
        </summary>
        <div class="disclosure-body">
          {doc ? (
            <>
              <h3>Claims in this revision</h3>
              {doc.claims.length ? (
                <ul class="claims">
                  {doc.claims.map((claim, i) => (
                    <li key={i}>
                      <span
                        class={`badge badge-${claim.status === "supported" ? "ok" : claim.status === "unsupported" ? "bad" : "muted"}`}
                      >
                        {claim.status}
                      </span>
                      <div>
                        <p>{claim.text}</p>
                        <p class="claim-refs">References: {claim.evidenceIds.join(", ") || "none"}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p class="doc-empty">No claims were recorded.</p>
              )}
            </>
          ) : null}
          <h3>Context notes</h3>
          {list(p.contextNotes)}
          <h3>Evidence packet</h3>
          {p.context.length ? (
            p.context.map((e) => (
              <details key={e.id} class="evidence">
                <summary>
                  <code>{e.id}</code> {e.source} <span class="badge badge-muted">{e.status}</span>
                </summary>
                <pre>{e.content}</pre>
                <small>Snapshot SHA-256: {e.sha256}</small>
              </details>
            ))
          ) : (
            <p class="doc-empty">No evidence packet was recorded.</p>
          )}
        </div>
      </details>

      {!run.council && <details class="card disclosure">
        <summary>
          <span class="disclosure-title">Messages, provider activity, usage, and diagnostics</span>
          <span class="disclosure-hint">
            {attempts} attempt{attempts === 1 ? "" : "s"} · {total.toLocaleString()} reported tokens · {seconds}s
          </span>
          <span class="disclosure-chevron" aria-hidden="true">{Icon.chevron({ size: 16 })}</span>
        </summary>
        <div class="disclosure-body">
          <p>
            Duet recorded {seconds} seconds of work and {total.toLocaleString()} input, cached input and output
            tokens. Output includes reported reasoning tokens.
            {noResponse > 0 && <strong> {noResponse} {noResponse === 1 ? "attempt ended" : "attempts ended"} without a response.</strong>}
          </p>
          <p>
            Usage coverage:{" "}
            {!attempts ? "No calls started."
              : !connected && !run.completedAt ? "Waiting for updates."
              : usage.some(s => !s.usageComplete) ? "Incomplete. Missing usage is unknown."
              : usage.length === attempts ? "Complete for recorded attempts."
              : attempts - usage.length === 1 && active ? "One call is in progress."
              : "Incomplete. Some attempts have no usage record."}
          </p>
          {rejected.length ? (
            <p>
              {rejected.length === 1 ? "One response failed" : `${rejected.length} responses failed`} validation.{" "}
              {rejected.map((s) => `${PROVIDER_NAME[s.role]} (${(s.output as { code?: string })?.code ?? "unknown"})`).join(", ")}.
              {repairs !== undefined && <> Duet started {repairs} automatic {repairs === 1 ? "correction" : "corrections"}.</>}
            </p>
          ) : null}
          <h3>Models for this run</h3>
          {ROLES.map((role) => {
            const { requested, lastResponse } = planningModelInfo(run, role);
            return <p key={role}>
              <strong>{PROVIDER_NAME[role]}</strong><br/>
              Requested · {requested
                ? <><code>{requested.model === "default" ? "Provider default" : requested.model}</code> · {effortLabel(requested.effort)} effort</>
                : "No selection recorded"}<br/>
              {lastResponse
                ? <>Sent for last response · <code>{lastResponse.model}</code> · {effortLabel(lastResponse.effort)} effort<br/>
                    <ReportedSettings identity={lastResponse}/></>
                : "No response settings recorded yet"}
            </p>;
          })}
          <p>These settings describe what Duet sent. Providers may omit the applied effort from their replies.</p>
          <h3>Providers</h3>
          {ROLES.map((role) => (
            <Diagnostic key={role} summary={<>
                <ProviderMark role={role} size="sm" /> {PROVIDER_NAME[role]}:{" "}
                {humanize(run.workers[role].activity ?? run.workers[role].state)} · billing{" "}
                {run.billing[role]?.simulated
                  ? "simulated fixture"
                  : run.billing[role]?.route
                    ? humanize(run.billing[role]!.route)
                    : "unchecked"}
            </>}>
              {() => <pre>{JSON.stringify(run.billing[role], null, 2)}</pre>}
            </Diagnostic>
          ))}
          {p.answers.length ? (
            <>
              <h3>Your clarifications</h3>
              {p.answers.map((a, i) => (
                <article key={i} class="clarification">
                  <p class="clarification-q">{a.question}</p>
                  <p class="clarification-a">{a.answer}</p>
                </article>
              ))}
            </>
          ) : null}
          <h3>Validated steps</h3>
          {p.steps
            .filter((s) => !["usage", "provider_response", "model_identity", "output_rejected"].includes(s.phase))
            .map((s) => (
              <Diagnostic key={s.key} summary={<>
                  <ProviderMark role={s.role} size="sm" /> {PROVIDER_NAME[s.role]} · {s.phase === "cross_review" ? challengeLabel(run, s.key) : humanize(s.phase)}{" "}
                  <code>{s.key}</code>
              </>}>
                {() => <pre>{JSON.stringify(s.output, null, 2)}</pre>}
              </Diagnostic>
            ))}
          <Diagnostic summary="Original provider responses before validation">
            {() => p.steps
              .filter((s) => s.phase === "provider_response")
              .map((s) => (
                <pre key={s.key}>{JSON.stringify(s.output, null, 2)}</pre>
              ))}
          </Diagnostic>
          <h3>Reviews</h3>
          {p.reviews.map((r, i) => (
            <Diagnostic key={i} summary={<>
                <ProviderMark role={r.reviewer} size="sm" /> {PROVIDER_NAME[r.reviewer]}: {humanize(r.verdict)} ·{" "}
                <code>{r.revision.slice(0, 12)}</code>
            </>}>
              {() => <pre>{JSON.stringify(r, null, 2)}</pre>}
            </Diagnostic>
          ))}
        </div>
      </details>}
    </>
  );
}
