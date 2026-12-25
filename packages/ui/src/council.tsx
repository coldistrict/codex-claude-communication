import { useEffect, useState } from "preact/hooks";
import {
  councilStatus,
  effectivePlanning,
  type CouncilPreview,
  type CouncilSelection,
  type CriticReadiness,
  type RunProjection
} from "@collab/contracts";
import { effortLabel, Icon, PROVIDER_NAME, ReportedSettings } from "./ui.tsx";
import { projectName } from "./projects.tsx";

export function CouncilActivity({ run }: { run: RunProjection }) {
  const c = run.council!;
  return (
    <aside class="activity-rail council" aria-label="Council activity">
      <section class="card activity-card">
        <small>
          Version {effectivePlanning(run)!.documents[0]!.number} · Both approved ·{" "}
          {run.goal!.completionEvidence.length ? "Requirements met" : "No requirements"}
        </small>
        <h3>Council activity</h3>
        <p role="status">{councilStatus(c)}</p>
        <p>
          {c.attempts.length} of 9 calls reserved · {Math.ceil(c.usedMs / 1000)} of 3,600 seconds used
        </p>
        <small>Preflight counts toward each six-minute limit. Time waiting for you is excluded.</small>
        <ol class="council-log">
          {c.attempts.map((a) => (
            <li key={a.id}>
              <strong>{a.role === "gemini" ? "Gemini" : PROVIDER_NAME[a.role]}</strong> ·{" "}
              {a.stage.split(":")[0]}
              <p>
                {a.status} ·{" "}
                {a.durationMs == null
                  ? "deadline " + new Date(a.deadline).toLocaleTimeString()
                  : (a.durationMs / 1000).toFixed(1) + " s"}
              </p>
              {a.identity && (
                <small>
                  Sent {a.identity.model} · {effortLabel(a.identity.effort)}
                  <br />
                  {a.role === "gemini" && a.identity.reported ? (
                    "Antigravity confirmed these settings for the session."
                  ) : (
                    <ReportedSettings identity={a.identity} />
                  )}
                </small>
              )}
              <small>
                {a.usage && a.usageComplete
                  ? (a.usage.input + a.usage.cachedInput + a.usage.output).toLocaleString() + " reported tokens"
                  : "Usage unknown"}
              </small>
            </li>
          ))}
        </ol>
        {Object.values(c.packets)
          .filter((p) => p.route === "manual" || !c.attempts.some((a) => a.stage === p.phase))
          .map((p) => (
            <details key={p.phase}>
              <summary>
                {p.phase === "final" ? "Final check" : "Critique"} · {p.route}
              </summary>
              <p>
                {p.model} · {p.route === "manual" ? "Unverified" : "Requested"}
              </p>
              <pre>{p.message}</pre>
            </details>
          ))}
      </section>
    </aside>
  );
}

// Read the exact frozen packet and only the validated, public reply. No
// second transcript store, native session resume, or call to a provider.
function GeminiHistory({ run }: { run: RunProjection }) {
  const c = run.council!;
  const sessions = c.attempts.filter((a) => a.role === "gemini");
  if (!sessions.length) return null;
  return (
    <section class="gemini-history" aria-label="Gemini history">
      <h4>Antigravity · {projectName(run)}</h4>
      <small>Saved in this Duet project. Each review runs in a fresh Gemini session.</small>
      {sessions.map((attempt) => {
        const phase = attempt.stage === "critique" ? "critique" : "final";
        const packet = c.packets[phase]!;
        const findings = phase === "critique" ? c.findings : c.final?.concerns;
        const verdicts = phase === "final" ? c.final?.verdicts : undefined;
        const time = new Date(attempt.started);
        return (
          <details key={attempt.id}>
            <summary>
              <span class="disclosure-chevron" aria-hidden="true">
                {Icon.chevron({ size: 14 })}
              </span>{" "}
              {phase === "critique" ? "Critique" : "Final check"} · {effortLabel(packet.effort)} ·{" "}
              <time dateTime={time.toISOString()}>{time.toLocaleString()}</time>
            </summary>
            <div>
              <small>
                {packet.model} · {attempt.status === "ok" ? "Completed" : attempt.status}
              </small>
              <strong>Gemini response</strong>
              {findings ? (
                <>
                  {verdicts?.map((v) => (
                    <p key={v.id}>
                      <b>
                        {v.id} · {v.verdict}
                      </b>{" "}
                      {v.reason}
                    </p>
                  ))}
                  {!findings.length && <p>{verdicts ? "No new concerns." : "No findings."}</p>}
                  {findings.map((f) => (
                    <div key={f.id}>
                      <p>
                        <b>
                          {f.id} · {f.severity}
                        </b>{" "}
                        {f.issue}
                      </p>
                      <p>{f.consequence}</p>
                      <p>{f.correction}</p>
                      {f.references.map((ref) => (
                        <small key={ref.id}>
                          {ref.id} · {ref.quote ? "“" + ref.quote + "”" : "Missing " + ref.omission}
                        </small>
                      ))}
                    </div>
                  ))}
                </>
              ) : (
                <p>{attempt.status === "active" ? "Waiting for Gemini." : "No validated reply was saved."}</p>
              )}
              <details>
                <summary>
                  <span class="disclosure-chevron" aria-hidden="true">
                    {Icon.chevron({ size: 14 })}
                  </span>{" "}
                  Exact review request
                </summary>
                <pre>{packet.message}</pre>
              </details>
            </div>
          </details>
        );
      })}
    </section>
  );
}

function Findings({ run }: { run: RunProjection }) {
  const c = run.council!;
  return (
    <>
      {[...(c.findings ?? []), ...(c.final?.concerns ?? [])].map((f) => {
        const result = c.outcome?.rows.find((r) => r.id === f.id);
        const verdict = c.final?.verdicts.find((v) => v.id === f.id);
        return (
          <article class="council-finding" key={f.id}>
            <h4>
              {f.id} · {f.severity} · {f.issue}
            </h4>
            <p>{f.consequence}</p>
            <p>
              <strong>Proposed correction</strong> {f.correction}
            </p>
            {f.references.map((r) => (
              <p key={r.id}>
                <strong>{r.id}</strong> {r.quote ? "“" + r.quote + "”" : "Missing " + r.omission}
              </p>
            ))}
            {f.id.startsWith("N") ? (
              <strong class="council-warning">New open critic note · no further round</strong>
            ) : (
              f.severity === "material" && (
                <>
                  {(["codex", "claude"] as const).map((role) => {
                    const row = c.responses[role]?.rows.find((r) => r.id === f.id);
                    return (
                      <p key={role}>
                        <strong>
                          {PROVIDER_NAME[role]} · {row?.decision ?? "No response"}
                        </strong>{" "}
                        {row?.reason}
                      </p>
                    );
                  })}
                  <p>
                    <strong>
                      Decision · {result?.decision ?? "Open"}
                      {c.outcome?.confirmed === false && " (unconfirmed)"}
                    </strong>{" "}
                    {result?.reason}
                  </p>
                </>
              )
            )}
            {verdict && (
              <p>
                <strong>Gemini · {verdict.verdict}</strong> {verdict.reason}
              </p>
            )}
          </article>
        );
      })}
    </>
  );
}

interface Props {
  run: RunProjection;
  linked: RunProjection | undefined;
  post: (path: string, payload?: unknown) => Promise<Response>;
  open: (run: RunProjection) => void;
  source: RunProjection | undefined;
}
export function CouncilPanel({ run, linked, post, open, source }: Props) {
  const c = run.council;
  const phase = c?.stage === "final" ? "final" : "critique";
  const packet = c?.packets[phase];
  const [expanded, setExpanded] = useState(false);
  const [selection, setSelection] = useState<CouncilSelection>({
    route: "automatic",
    effort: c?.packets.critique?.effort ?? "high",
    evidence: c?.packets.critique?.evidence ?? []
  });
  const [preview, setPreview] = useState<{ packet: CouncilPreview; token: string } | null>(null);
  const [ready, setReady] = useState<CriticReadiness | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [raw, setRaw] = useState("");
  const doc = effectivePlanning(run)!.documents.at(-1);
  const pending = !run.completedAt && (c?.stage === "critique" || c?.stage === "final");
  const choosing = !run.goal?.autoCouncil && (c ? pending && !packet : expanded);
  // Metadata only. Opening a previous review must never start a model.
  useEffect(() => {
    if (!choosing || linked) return;
    let active = true;
    setReady(null);
    setPreview(null);
    setError("");
    setBusy(true);
    void post("/api/runs/" + run.runId + "/council/inspect", { effort: selection.effort })
      .then(async (response) => {
        const value = await response.json();
        if (!response.ok) throw new Error(value.error);
        if (active) setReady(value);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : "Could not check Antigravity.");
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [choosing, !!linked, run.runId, phase, selection.effort]);
  if (!c && run.goal?.autoCouncil && !run.completedAt)
    return (
      <p class="council">
        Gemini Neon · {effortLabel(run.goal.autoCouncil.effort)} will review the answer automatically after both
        reviewers approve.
      </p>
    );
  if (!c && (!run.completedAt || run.goal?.planningProfile !== "deep")) return null;
  if (!c && (!doc || run.state !== "completed_consensus" || run.planning!.status !== "ready"))
    return (
      <p class="council">
        Council requires the latest completed Deep answer with both approvals and every requirement met.
      </p>
    );
  if (linked)
    return (
      <button type="button" class="btn" onClick={() => open(linked)}>
        Open Council · {councilStatus(linked.council!)}
      </button>
    );
  if (!c && run.goal?.autoCouncil)
    return (
      <p class="council" role="status">
        Automatic Gemini review requested. No linked review recorded yet.
      </p>
    );
  const candidate = c?.proposal?.candidate;
  const update = (change: Partial<CouncilSelection>) => {
    setSelection({ ...selection, ...change });
    setPreview(null);
    setError("");
    if (change.effort || change.route) setReady(null);
  };
  async function action(name: string, payload: unknown) {
    setBusy(true);
    setError("");
    try {
      const response = await post("/api/runs/" + run.runId + "/council/" + name, payload);
      const value = await response.json();
      if (!response.ok) throw new Error(value.error);
      if (name === "preview") setPreview(value);
      else if (name === "inspect" || name === "synthetic") setReady(value);
      else {
        setRaw("");
        setPreview(null);
        setCopied(false);
        open(value);
      }
    } catch (e) {
      if (["preview", "inspect", "synthetic", "consent"].includes(name)) {
        setReady(null);
        setPreview(null);
      }
      setError(e instanceof Error ? e.message : "Could not confirm the action. Check history.");
    } finally {
      setBusy(false);
    }
  }
  const evidence = run.planning!.context.filter(
    (e) => e.status === "observed" && e.source !== "Selected project: top-level inventory"
  );
  const authorized = (c?.stage === "authorize" && !c.automatic) || c?.stage === "recover" || c?.paused;
  return (
    <section class={"council " + (c ? "card council-panel" : "council-entry")} aria-label="Council review">
      {!c && !expanded ? (
        <button class="btn btn-sm" type="button" onClick={() => setExpanded(true)}>
          {Icon.spark()} Get a Gemini critique
        </button>
      ) : (
        <>
          <div class="council-actions">
            <h3>{c ? "Council review" : "Independent Gemini critique"}</h3>
            {source && (
              <a
                class="btn btn-sm"
                href={"?run=" + source.runId}
                onClick={(e) => {
                  if (!e.metaKey && !e.ctrlKey) {
                    e.preventDefault();
                    open(source);
                  }
                }}
              >
                Return to source · version {c!.original.documents[0]!.number}
              </a>
            )}
          </div>
          {c && (
            <>
              <p role="status" class="council-state">
                <strong>{councilStatus(c)}</strong> · Last agreed version {doc!.number} · Both approved ·{" "}
                {run.goal!.completionEvidence.length ? "Requirements met" : "No requirements"}
              </p>
              {c.automatic && (
                <small>Automatic review · Gemini Neon · {effortLabel(run.goal!.autoCouncil!.effort)}</small>
              )}
              {Object.values(c.packets).some((p) => p.route === "manual") && (
                <small>Manual exchange · origin, model, isolation and billing unverified.</small>
              )}
              {c.outcome && (
                <p class={c.outcome.confirmed ? "" : "council-warning"}>
                  {c.outcome.confirmed
                    ? "Both reviewers confirmed the public response."
                    : "Unconfirmed response. The original answer stands. Only unanimous rejections are retained."}
                </p>
              )}
              {candidate && (
                <details>
                  <summary>
                    {c.outcome?.confirmed ? "Compare versions" : "Provisional candidate · not approved"}
                  </summary>
                  <div class="council-compare">
                    {[c.original.documents[0]!, candidate].map((d) => (
                      <div key={d.revision}>
                        <h4>
                          Version {d.number} · {d.title}
                        </h4>
                        <pre>{d.body}</pre>
                      </div>
                    ))}
                  </div>
                </details>
              )}
              {(["codex", "claude"] as const).map(
                (role) =>
                  c.checks[role] && (
                    <p key={role}>
                      <strong>
                        {PROVIDER_NAME[role]} · {c.checks[role]!.confirmed ? "confirmed" : "refused"}
                      </strong>{" "}
                      {c.checks[role]!.review.rationale}
                    </p>
                  )
              )}
              <GeminiHistory run={run} />
              <Findings run={run} />
            </>
          )}
          {choosing && (
            <fieldset disabled={busy}>
              <legend>{phase === "final" ? "Final check" : "First critique"} · Google Antigravity</legend>
              <p>
                {projectName(run)} · Version {doc!.number} · Gemini Neon
              </p>
              <p>
                Separate Council allowance of up to 9 automated calls and 60 minutes of provider work, at most 6
                minutes per attempt. Primary work needs separate permission.
              </p>
              <div class="council-actions">
                <span>Automatic · Antigravity CLI</span>
                <label>
                  Neon effort{" "}
                  <select
                    value={selection.effort}
                    onChange={(e) => update({ effort: e.currentTarget.value as CouncilSelection["effort"] })}
                  >
                    <option value="high">High</option>
                    <option value="xhigh">Extra High</option>
                  </select>
                </label>
              </div>
              {ready && (
                <div role="status">
                  {ready.blockers.length ? (
                    <>
                      <strong>Automatic review unavailable</strong>
                      {ready.blockers.map((b) => (
                        <p key={b}>{b}</p>
                      ))}
                      <p>No review text was sent. Your agreed answer remains available.</p>
                    </>
                  ) : ready.synthetic?.passed ? (
                    <p>
                      Connection checked · {ready.synthetic.runtime} · {ready.synthetic.at}
                    </p>
                  ) : (
                    <>
                      <p>
                        First, check Neon with one separate subscription call. It sends only a fixed JSON test
                        with no project data. A restart or a change to the connection requires a new check.
                      </p>
                      <button
                        type="button"
                        class="btn"
                        onClick={() =>
                          action("synthetic", {
                            effort: selection.effort,
                            fingerprint: ready.fingerprint,
                            consent: true
                          })
                        }
                      >
                        Authorize one synthetic Neon call · no project data
                      </button>
                    </>
                  )}
                </div>
              )}
              {(!ready || ready.blockers.length > 0) && !busy && (
                <button
                  type="button"
                  class="btn"
                  onClick={() => action("inspect", { effort: selection.effort })}
                >
                  Check again
                </button>
              )}
              {evidence.length > 0 && (
                <details>
                  <summary>Optional redacted evidence · {selection.evidence.length} selected</summary>
                  {evidence.map((e) => (
                    <label class="council-choice" key={e.id}>
                      <input
                        type="checkbox"
                        checked={selection.evidence.includes(e.id)}
                        onChange={(ev) =>
                          update({
                            evidence: ev.currentTarget.checked
                              ? [...selection.evidence, e.id]
                              : selection.evidence.filter((id) => id !== e.id)
                          })
                        }
                      />{" "}
                      {e.id} · {e.source}
                    </label>
                  ))}
                </details>
              )}
              <p>
                Review every word. Approved text can identify you or the reviewers. If it contains secrets, stop
                and obtain a clean reviewed version.
              </p>
              {preview ? (
                <>
                  <strong>
                    Google Antigravity · {preview.packet.model} · {preview.packet.route}
                  </strong>
                  {preview.packet.warnings.map((w) => (
                    <p class="council-warning" key={w}>
                      {w}
                    </p>
                  ))}
                  <p>Unavailable for citation · {preview.packet.withheld.join(", ") || "none"}</p>
                  <label>
                    Exact disclosure
                    <textarea readOnly rows={10} value={preview.packet.message} />
                  </label>
                  <button
                    type="button"
                    class="btn btn-primary"
                    onClick={() =>
                      action("consent", { token: preview.token, approval: preview.packet.approval })
                    }
                  >
                    Approve limits and send once
                  </button>
                </>
              ) : (
                <button
                  class="btn btn-primary"
                  type="button"
                  disabled={!ready?.synthetic?.passed || !!ready.blockers.length}
                  onClick={() => action("preview", selection)}
                >
                  Preview {phase === "final" ? "final check" : "critique"}
                </button>
              )}
              {!c && (
                <button
                  class="btn"
                  type="button"
                  onClick={() => {
                    setExpanded(false);
                    setPreview(null);
                    setError("");
                  }}
                >
                  Not now
                </button>
              )}
            </fieldset>
          )}
          {pending && packet?.route === "manual" && (
            <>
              <h4>
                {phase === "final" ? "Final check" : "Independent critique"} · {packet.model}
              </h4>
              <p>
                Send this packet once in a fresh Antigravity session. Paste only the JSON response. You can
                correct an invalid paste here.
              </p>
              <label>
                Approved packet
                <textarea rows={5} readOnly value={packet.message} />
              </label>
              <button
                type="button"
                class="btn"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(packet.message);
                    setCopied(true);
                  } catch {
                    setError("Select and copy the approved packet manually.");
                  }
                }}
              >
                {copied ? "Copied" : "Copy packet"}
              </button>
              <label>
                Gemini JSON reply
                <textarea
                  rows={6}
                  value={raw}
                  spellcheck={false}
                  onInput={(e) => setRaw(e.currentTarget.value)}
                />
              </label>
              <button
                class="btn btn-primary"
                type="button"
                disabled={busy || !raw.trim()}
                onClick={() => action("import", { raw, seq: run.seq })}
              >
                Validate and import
              </button>
            </>
          )}
          {authorized && (
            <>
              {c?.automatic ? (
                <p>
                  {c.stage === "critique"
                    ? "The review paused before the critique was sent. Resuming sends the approved brief and answer to Gemini."
                    : "Resuming continues the saved review. If both reviewers agree, Duet sends their approved answer and public response to Gemini automatically."}{" "}
                  Duet may repeat the connection test without project data. Subscription allowance only.
                </p>
              ) : (
                <p>
                  Use the frozen Deep selections and original evidence with subscription allowance only. Up to 7
                  primary calls including one recovery per provider. You approve the final disclosure
                  separately.
                </p>
              )}
              {(["codex", "claude"] as const).map((role) => (
                <small key={role}>
                  {PROVIDER_NAME[role]} · {run.goal?.planningModels?.[role]?.model ?? "Unreported"} ·{" "}
                  {effortLabel(run.goal?.planningModels?.[role]?.effort ?? "unreported")}
                </small>
              ))}
              {c?.stage === "recover" && (
                <p class="council-warning">
                  The last call may have run. Its full timeout was charged. Recovery may duplicate usage.
                </p>
              )}
              <button
                class="btn btn-primary"
                type="button"
                disabled={busy}
                onClick={() => action("authorize", { seq: run.seq })}
              >
                {c?.paused
                  ? "Resume saved work"
                  : c?.stage === "recover"
                    ? "Approve charged recovery"
                    : "Authorize Codex and Claude"}
              </button>
            </>
          )}
          {c && run.state === "waiting_user" && (
            <small>Cancel ends this review permanently for this source version.</small>
          )}
          {busy && <p role="status">Checking…</p>}
          {error && (
            <p class="council-warning" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </section>
  );
}
