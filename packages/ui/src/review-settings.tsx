import { useState } from "preact/hooks";
import { SlidersHorizontal } from "lucide-preact";
import {
  getPlanningLimits,
  MIN_COMBINED_PLANNING_CALLS,
  MIN_PLANNING_CALLS_PER_PROVIDER,
  PLANNING_FILE_BUDGET_BYTES,
  PLANNING_PROFILES,
  type PlanningProfile,
} from "@collab/contracts";
import { Icon } from "./ui.tsx";

export const reviewNames: Record<PlanningProfile, string> = {
  quick: "Quick",
  standard: "Standard",
  deep: "Deep review",
};

type LimitField = "perProvider" | "combined" | "maxDurationMinutes";
type CustomLimits = Partial<Record<LimitField, string>>;

export function ReviewSettings({ projectKey }: { projectKey: string }) {
  const [profile, setProfile] = useState<PlanningProfile>("standard");
  const [automatic, setAutomatic] = useState(true);
  const [effort, setEffort] = useState("high");
  // Preserve custom values when comparing modes, including blank fields.
  const [edits, setEdits] = useState<Partial<Record<PlanningProfile, CustomLimits>>>({});
  const limits = getPlanningLimits(profile);
  const caps = PLANNING_PROFILES.deep;
  const defaults = {
    perProvider: limits.perProvider,
    combined: limits.maxCalls,
    maxDurationMinutes: limits.maxDurationMinutes,
  };
  const value = (field: LimitField) => edits[profile]?.[field] ?? String(defaults[field]);
  const display = (field: LimitField) => value(field) || defaults[field];
  const numeric = (field: LimitField, min: number, max: number) => (
    <input
      name={field} type="number" min={min} max={max}
      value={value(field)} placeholder={String(defaults[field])}
      onInput={(event) => {
        const next = event.currentTarget.value;
        setEdits((prev) => ({ ...prev, [profile]: { ...prev[profile], [field]: next } }));
      }}
      onInvalid={(event) => event.currentTarget.closest("details")?.setAttribute("open", "")}
    />
  );
  return (
    <>
      <div class="review-mode">
        <span>Review mode</span>
        <div role="radiogroup" aria-label="Review mode" aria-describedby="review-summary">
          {(["quick", "standard", "deep"] as const).map((mode) => (
            <label key={mode}>
              <input type="radio" name="planningProfile" value={mode}
                checked={mode === profile} onChange={() => setProfile(mode)} />
              {reviewNames[mode]}
            </label>
          ))}
        </div>
        <small id="review-summary" aria-live="polite">
          {profile === "deep"
            ? `Up to ${limits.maxRounds} challenge rounds and ${limits.maxRevisions} automatic revisions. The shared call budget cannot cover both maximums. The models may agree early or stop with unresolved issues if feedback repeats.`
            : "One challenge round and up to one automatic revision."}
          {profile === "standard" && " If needed, you can request a final revision."}
        </small>
      </div>
      {profile === "deep" && (
        <div class="automatic-council">
          <label class="toggle-row">
            <input type="checkbox" name="autoCouncil" checked={automatic}
              aria-describedby="automatic-summary" onChange={(e) => setAutomatic(e.currentTarget.checked)} />
            <span>Automatic Gemini review</span>
          </label>
          {automatic && (
            <label class="critic-effort">
              Gemini Neon
              <select name="councilEffort" aria-label="Gemini Neon effort" value={effort} onChange={(e) => setEffort(e.currentTarget.value)}>
                <option value="high">High</option>
                <option value="xhigh">Extra High</option>
              </select>
            </label>
          )}
          <small id="automatic-summary">
            {automatic ? <>
              After both reviewers agree, Gemini critiques the answer. Codex and Claude reconsider material findings
              independently and send their agreed response back for one final check.
              <br />
              Starting shares the brief, constraints, conditions, clarifications and agreed text with Google.
              The text may quote files. Duet leaves out attachments and the private debate.
              {" "}Subscription only · up to 9 extra calls and 60 minutes of work, plus one connection test if needed.
            </> : "Codex and Claude will finish the review without sending anything to Gemini."}
          </small>
        </div>
      )}
      <details class="advanced-settings">
        <summary>
          <span class="disclosure-chevron" aria-hidden="true">{Icon.chevron({ size: 14 })}</span>
          <SlidersHorizontal size={16} />
          <span class="limits-summary">
            <span>Context and limits</span>
            <small>{display("perProvider")} calls each · {display("combined")} combined · {display("maxDurationMinutes")} min</small>
          </span>
        </summary>
        <p class="settings-intro">
          Both models get the same files and conditions. The first pass takes at least {MIN_COMBINED_PLANNING_CALLS} calls.
          Each extra challenge round takes two. A revision takes three, including both reviews. Corrections also count.
        </p>
        <div class="settings-grid">
          <label class="settings-wide">
            Selected text files (one path within the optional project per line)
            {/* A relative path belongs only to the folder where it was selected. */}
            <textarea key={projectKey} name="attachmentPaths" rows={3} placeholder="requirements.md" />
            <small>
              One file can use the full {PLANNING_FILE_BUDGET_BYTES / 1000} KB shared limit. Duet saves redacted snapshots in the order listed
              and skips binary files and files that do not fit. Changing folders clears this list.
            </small>
          </label>
          <label class="settings-wide">
            Required conditions (optional, one per line)
            <textarea name="completionEvidence" rows={3} placeholder="Fit the plan into two hours per week." />
            <small>Each condition is checked explicitly by both reviewers before the answer counts as ready.</small>
          </label>
          <div class="review-limits settings-wide">
            <label>
              Calls per provider ({MIN_PLANNING_CALLS_PER_PROVIDER}–{caps.perProvider})
              {numeric("perProvider", MIN_PLANNING_CALLS_PER_PROVIDER, caps.perProvider)}
            </label>
            <label>
              Combined calls ({MIN_COMBINED_PLANNING_CALLS}–{caps.maxCalls})
              {numeric("combined", MIN_COMBINED_PLANNING_CALLS, caps.maxCalls)}
            </label>
            <label>
              Total provider work (1–{caps.maxDurationMinutes} min)
              {numeric("maxDurationMinutes", 1, caps.maxDurationMinutes)}
            </label>
            <small class="settings-wide">
              Both providers share the time limit across all calls. Blank fields use the defaults for {reviewNames[profile]}.
              Changing limits alone does not add challenge rounds.
            </small>
          </div>
          <label class="toggle-row settings-wide">
            <input type="checkbox" name="keepStageThreads" value="yes" />
            <span>Keep individual Codex threads in recent history
              <small>By default, each stage is filed in the Codex project and archived after the call. Open any saved session from Activity. Desktop sidebar grouping can differ.</small>
            </span>
          </label>
        </div>
      </details>
    </>
  );
}
