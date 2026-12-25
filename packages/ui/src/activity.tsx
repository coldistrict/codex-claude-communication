import { useEffect, useRef, useState } from "preact/hooks";
import { Activity, ArrowUpRight, ChevronRight, CirclePause, Clock3, X } from "lucide-preact";
import { getPlanningLimits, type PlanningCallIdentity, type PlanningProjection, type ProviderRole, type RunProjection } from "@collab/contracts";
import { Markdown, PhaseTimeline, challengeLabel, planningStages } from "./planning-view.tsx";
import { ProviderMark, PROVIDER_NAME, ReportedSettings, effortLabel, humanize, modelLabel, planningModelInfo } from "./ui.tsx";

type Step = PlanningProjection["steps"][number];
const roles: ProviderRole[] = ["codex", "claude"];
export const phases: Record<string, string> = {
  proposal: "Independent draft",
  cross_review: "Cross-review",
  synthesis: "Combined draft",
  review: "Final review",
  revision: "Revision",
};

function callLabel(run: RunProjection, step: Step) {
  if (step.phase === "cross_review") return challengeLabel(run, step.key);
  const label = phases[step.phase] || (step.output as { title: string }).title;
  const revision = step.key.match(/(?:document|review):(\d+)/)?.[1];
  return revision && run.planning!.documents.length > 1 ? `${label} · v${revision}` : label;
}

// A retry has the same logical key as its failed attempt. Pair events in
// recorded order so each row opens its own model session and duration.
export function callHistory(steps: Step[], attempts: PlanningProjection["attempts"] = []) {
  const repaired = new Set(attempts.flatMap(a => a.repairOf ? [a.repairOf] : []));
  const calls: { step: Step; identity: Step | undefined; time: number }[] = [];
  let identity: Step | undefined;
  let pending: (typeof calls)[number] | undefined;
  for (const step of steps) {
    if (step.phase === "model_identity") identity = step;
    if (step.phase === "usage") {
      if (identity && (identity.role !== step.role || identity.attemptId !== step.attemptId)) identity = undefined;
      const received = step.responseReceived ?? (step.usageComplete || !!identity);
      const title = received ? "Response received" : "No response recorded";
      pending = {
        step: { ...step, output: { title, body: received
          ? "See the questions and diagnostics for this call."
          : "Duet has no saved response for this attempt. Usage may be incomplete." } },
        identity,
        time: step.durationMs,
      };
      calls.push(pending);
      identity = undefined;
    } else if (phases[step.phase] || step.phase === "output_rejected") {
      const code = (step.output as { code?: string } | null)?.code;
      const reason =
        code === "REVIEW_REJECTION_REQUIRES_SPECIFIC_ISSUE"
          ? "The reviewer asked for a revision without naming a material problem."
          : "The response failed validation. " +
            humanize(String(code ?? "").toLowerCase());
      const correction = step.attemptId && repaired.has(step.attemptId);
      const entry =
        step.phase === "output_rejected"
          ? {
              ...step,
              output: { title: "Response rejected", body: reason + (correction ? " Duet started a correction." : "") },
            }
          : step;
      if (pending && pending.step.role === step.role && pending.step.attemptId === step.attemptId) pending.step = entry;
      else calls.push({ step: entry, identity, time: step.durationMs });
      pending = undefined;
      identity = undefined;
    }
  }
  return calls.reverse();
}

function seconds(ms: number) {
  if (ms > 0 && ms < 1000) return "<1s";
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + String(s % 60).padStart(2, "0") + "s";
}

function Timer({ start }: { start: string }) {
  const [time, setTime] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setTime(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span class="timer">
      <Clock3 size={13} /> {seconds(time - Date.parse(start))}
    </span>
  );
}

function Contribution({
  step,
  label,
  identity,
  close,
  open,
}: {
  step: Step;
  label: string;
  identity?: Step | undefined;
  close: () => void;
  open: (step: Step) => Promise<string>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const output = step.output as {
    title?: string;
    body?: string;
    rationale?: string;
    verdict?: string;
    objections?: { issue: string; correction: string }[];
  };
  const model = identity?.output as PlanningCallIdentity | undefined;
  const [request, setRequest] = useState("");
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      class="composer-dialog contribution"
      ref={ref}
      aria-labelledby="contribution-title"
      onClose={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) e.currentTarget.close();
      }}
    >
      <div class="dialog-panel">
        <div class="dialog-head">
          <div>
            <p class="contributor">
              <ProviderMark role={step.role} />
              {PROVIDER_NAME[step.role]} · {label}
            </p>
            <h2 id="contribution-title">{output.title || humanize(output.verdict || "Review")}</h2>
          </div>
          <button
            type="button"
            class="btn btn-icon"
            aria-label="Close contribution"
            onClick={() => ref.current?.close()}
          >
            <X size={16} />
          </button>
        </div>
        <Markdown text={output.body || output.rationale || ""} />
        {output.objections?.map((o) => (
          <div class="objection-fix">
            <strong>{o.issue}</strong>
            <p>{o.correction}</p>
          </div>
        ))}
        {model && (
          <small>
            Sent for this call · {model.model} · {effortLabel(model.effort)} effort<br/>
            <ReportedSettings identity={model}/>
          </small>
        )}
        {identity?.session && (
          <div class="session-link">
            <button
              type="button"
              class="btn"
              disabled={request === "Opening…"}
              onClick={async () => {
                setRequest("Opening…");
                setRequest(await open(identity));
              }}
            >
              Open in {step.role === "codex" ? "Codex" : "Claude Desktop"} <ArrowUpRight size={16} />
            </button>
            <small role="status">
              {request ||
                (identity.session.archived
                  ? "Opening restores this stage to recent history."
                  : "Open this exact session on your Mac.")}
            </small>
          </div>
        )}
      </div>
    </dialog>
  );
}

export function ActivityRail({
  run,
  connected,
  post,
}: {
  run: RunProjection;
  connected: boolean;
  post: (path: string, payload: unknown) => Promise<Response>;
}) {
  const p = run.planning!;
  const [choice, setChoice] = useState<string | null>(null);
  const { stages, now } = planningStages(run);
  const activeStage = stages.find(stage => stage.status === "active");
  const active = activeStage?.items.find(item => item.status === "active")?.role;
  const next = stages
    .flatMap((stage) => stage.items.map((item) => ({ ...item, stage })))
    .find((item) => item.status === "pending");
  const decidingRound = run.goal?.planningProfile === "deep" && next?.stage.key === "synthesis" && !p.debateStop;
  const calls = roles.reduce((s, role) => s + run.budgets.provider[role].consumed, 0);
  const combined = run.goal?.usefulWorkBudget.combined ?? getPlanningLimits(run.goal?.planningProfile).maxCalls;
  const usage = p.steps.filter((s) => s.phase === "usage");
  const elapsed = usage.reduce((s, entry) => s + entry.durationMs, 0);
  const entries = callHistory(p.steps, p.attempts);
  const current = entries.find((row) => row.step.key === choice);
  const paused = run.actions.length > 0 || run.state === "paused";
  const working = !run.completedAt && !paused && connected;
  const activity = run.completedAt
    ? "Activity"
    : !connected
      ? "Last update"
      : paused
        ? "Paused"
        : "Live activity";
  async function open(step: Step) {
    try {
      const r = await post(`/api/runs/${encodeURIComponent(run.runId)}/desktop`, { key: step.key });
      if (r.ok) return "Sent to desktop.";
      if ((await r.json()).error === "CLAUDE_ALREADY_OPEN")
        return "This session is already open. Check Claude Desktop or your terminal.";
    } catch {
      /* Offer recovery without exposing raw provider errors. */
    }
    return "Couldn’t open this saved session. Check the folder and desktop app.";
  }
  return (
    <aside class="activity-rail" aria-label="Provider activity">
      <div class="card activity-card">
        <div class="rail-head">
          <h2>
            {paused ? <CirclePause size={18} /> : <Activity size={18} />} {activity}
          </h2>
          {active && working && run.workers[active].startedAt ? (
            <Timer start={run.workers[active].startedAt!} />
          ) : (
            <small>{seconds(elapsed)} of work</small>
          )}
        </div>
        {!run.completedAt && (
          <div class={paused ? "live-note waiting" : "live-note"} role="status" aria-live="polite">
            <strong>
              {!connected
                ? "Waiting for updates"
                : paused
                  ? "Waiting for you"
                  : now || (calls ? "Preparing the next step" : "Checking both subscriptions")}
            </strong>
            {working && next && !decidingRound && (
              <small>
                Next · {PROVIDER_NAME[next.role]} · {next.stage.label}
              </small>
            )}
            {paused && <small>No call is running. Your progress is saved.</small>}
          </div>
        )}
        <div class="participants">
          {roles.map((role) => {
            const budget = run.budgets.provider[role];
            const { requested, lastResponse } = planningModelInfo(run, role);
            const settings = lastResponse ?? requested;
            const running = active === role && working;
            return (
              <div class="participant" key={role}>
                <ProviderMark role={role} />
                <strong>{PROVIDER_NAME[role]}</strong>
                <span class={running ? "running" : ""}>
                  {running && <span class="spinner" />}
                  {budget.consumed}/{budget.limit} calls
                </span>
                <small>
                  {run.billing[role]?.simulated ? "Demo" : lastResponse ? "Last response" : "Requested"}
                  {" · "}{modelLabel(settings?.model ?? "default")}
                  {settings && <> · {effortLabel(settings.effort)}</>}
                </small>
              </div>
            );
          })}
        </div>
        <div class="log-heading">
          <h3>Call history</h3>
          <span>{calls} of {combined} combined</span>
        </div>
        <ol class="call-log">
          {working && active && (
            <li class="running">
              <ProviderMark role={active} size="sm" />
              <strong>{activeStage?.label ?? "Working"}</strong>
              <span class="spinner" />
            </li>
          )}
          {connected && calls > entries.length + (active && working ? 1 : 0) && (
            <li class="repair-note">Some attempts have no saved response.</li>
          )}
          {entries.map(({ step, time }) => {
            return (
              <li key={step.key}>
                <button type="button" onClick={() => setChoice(step.key)}>
                  <ProviderMark role={step.role} size="sm" />
                  <span>
                    <strong>{callLabel(run, step)}</strong>
                    <small>
                      {PROVIDER_NAME[step.role]}
                      {time ? " · " + seconds(time) : ""}
                    </small>
                  </span>
                  <ChevronRight size={15} />
                </button>
              </li>
            );
          })}
          {!entries.length && !active && (
            <li class="empty-log">Completed drafts and reviews will appear here.</li>
          )}
        </ol>
        {p.steps.some((s) => s.session?.projectId && !s.session.archived) && !run.goal?.keepStageThreads && (
          <small class="repair-note">
            A Codex stage could not be archived and may appear in recent history.
          </small>
        )}
        {run.completedAt && <PhaseTimeline run={run} />}
      </div>
      {current && (
        <Contribution
          step={current.step}
          label={callLabel(run, current.step)}
          identity={current.identity}
          close={() => setChoice(null)}
          open={open}
        />
      )}
    </aside>
  );
}
