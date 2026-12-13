import { useEffect, useRef, useState } from "preact/hooks";
import {
  ArrowRight,
  CircleHelp,
  X,
  FolderOpen,
  GitCompare,
  ListChecks,
  MessagesSquare,
  MessageSquarePlus,
  ShieldCheck,
  Sparkles,
} from "lucide-preact";
import { PLANNING_EFFORTS, type RunProjection } from "@collab/contracts";
import { readWithSession } from "./session.ts";
import { byProject, projectName } from "./projects.tsx";
import { effortLabel, ProviderMark } from "./ui.tsx";

export function BriefHeader() {
  return (
    <div class="brief-heading">
      <svg class="weave" viewBox="0 0 320 112" fill="none" aria-hidden="true">
        {Array.from({ length: 19 }, (_, n) => (
          <g key={n}>
            <path
              d={`M 0 ${40 + 2 * n} C 86 ${40 + 2 * n} 86 ${-54 + 5 * n} 159 ${55 + n / 2} S 254 ${55 - n} 320 ${34 + 2 * n}`}
              stroke="var(--codex)"
              stroke-width="1"
              opacity={0.45 + n / 42}
            />
            <path
              d={`M 0 ${74 - 2 * n} C 83 ${74 - 2 * n} 92 ${163 - 5 * n} 159 ${58 - n / 2} S 252 ${62 + n} 320 ${75 - 2 * n}`}
              stroke="var(--claude)"
              stroke-width="1"
              opacity={0.45 + n / 42}
            />
          </g>
        ))}
      </svg>
      <h2 id="new-run-heading">New collaboration</h2>
      <p>Two independent takes from Codex and Claude. One plan they both review.</p>
    </div>
  );
}

export function Examples({ onChoose }: { onChoose: (prompt: string) => void }) {
  return (
    <div class="prompt-examples" role="group" aria-label="Ideas to get started">
      <button
        type="button"
        class="btn btn-sm"
        onClick={() => onChoose("Help me turn this goal into a practical plan: ")}
      >
        <ListChecks size={15} /> Make a plan
      </button>
      <button
        type="button"
        class="btn btn-sm"
        onClick={() => onChoose("Help me compare these options and decide which fits best: ")}
      >
        <GitCompare size={15} /> Compare options
      </button>
      <button
        type="button"
        class="btn btn-sm"
        onClick={() => onChoose("Review this idea, identify weak spots, and suggest improvements: ")}
      >
        <MessagesSquare size={15} /> Review an idea
      </button>
    </div>
  );
}

function EffortOptions() {
  return <>{PLANNING_EFFORTS.map(value => (
    <option key={value} value={value}>{effortLabel(value)}</option>
  ))}</>;
}

export function ModelFields() {
  return (
    <div class="model-pair">
      <div class="model-field">
        <span>
          <ProviderMark role="codex" /> Codex
        </span>
        <select name="codexModel" aria-label="Codex model">
          <option value="default">Provider default</option>
          {[
            "gpt-6.3-astra",
            "gpt-6.2-sol",
            "gpt-6.2-astra",
            "gpt-6.1-terra",
            "gpt-6.1-sol",
            "gpt-6-astra",
            "gpt-6-sol",
            "gpt-6-luna",
            "gpt-5.6-luna",
          ].map((model) => (
            <option key={model} value={model}>
              {model.replace("gpt-", "GPT-").replace(/-([a-z])/, (_, c) => " " + c.toUpperCase())}
            </option>
          ))}
        </select>
        <select name="codexEffort" aria-label="Codex reasoning">
          <EffortOptions />
        </select>
      </div>
      <div class="model-field">
        <span>
          <ProviderMark role="claude" /> Claude
        </span>
        <select name="claudeModel" aria-label="Claude model">
          <option value="claude-opus-5-5">Opus 5.5</option>
          <option value="claude-sonnet-5-5">Sonnet 5.5</option>
          <option value="claude-haiku-5-5">Haiku 5.5</option>
          <option value="default">Provider default</option>
          <option value="claude-fable-5-2">Fable 5.2</option>
        </select>
        <select name="claudeEffort" aria-label="Claude effort">
          <EffortOptions />
        </select>
      </div>
    </div>
  );
}

interface DestinationProps {
  runs: RunProjection[];
  active: boolean;
  workspace: string;
  projectRunId: string;
  continueId: string;
  change: (id: string, folder: string) => void;
  goal: string;
}
export function Destination({
  runs,
  active,
  workspace,
  projectRunId,
  continueId,
  change,
  goal,
}: DestinationProps) {
  const [native, setNative] = useState<{ name: string; path: string }[]>([]);
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    readWithSession("/api/projects", { signal: controller.signal })
      .then(async (r) => {
        if (r.ok) setNative(await r.json());
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [active]);
  const groups = byProject(runs.filter((r) => r.planning && r.goal));
  const selected = runs.find((r) => r.runId === projectRunId);
  const matched =
    !workspace &&
    !selected &&
    !fresh &&
    runs
      .filter((r) => r.planning && !r.goal?.projectContext && r.goal?.goal === goal.trim())
      .sort((a, b) => b.goal!.createdAt.localeCompare(a.goal!.createdAt))[0];
  const known = new Set(groups.map((g) => g[0]!.goal!.workspace));
  const external = native.filter((p) => !known.has(p.path));
  const selectedPath = selected?.goal?.projectContext;
  const selectedValue = selected && !selectedPath ? selected.runId : workspace || (fresh ? "fresh" : "");
  return (
    <>
      <div class="project-picker">
        <label for="recent-project">
          <FolderOpen size={16} /> Project
        </label>
        <select
          id="recent-project"
          aria-label="Recent projects"
          value={selectedValue}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setFresh(value === "fresh");
            if (value.startsWith("/")) change("", value);
            else change(value === "fresh" ? "" : value, "");
          }}
        >
          <option value="">Automatic · create or reuse</option>
          <option value="fresh">Create a separate project</option>
          {workspace && !known.has(workspace) && !external.some((p) => p.path === workspace) && (
            <option value={workspace}>{workspace}</option>
          )}
          {groups.length > 0 && (
            <optgroup label="Saved projects">
              {groups.map((g) => {
                const r = g.find((row) => row.runId === projectRunId) ?? g[0]!;
                return (
                  <option key={r.runId} value={r.goal?.projectContext || r.runId}>
                    {projectName(r)} · {r.goal?.projectContext || r.runId.slice(4, 10)}
                  </option>
                );
              })}
            </optgroup>
          )}
          {external.length > 0 && (
            <optgroup label="Codex projects">
              {external.map((p) => (
                <option value={p.path} key={p.path}>
                  {p.name} · {p.path}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </div>
      {fresh && !workspace && !selected && (
        <label class="new-project-name">
          Project name
          <input
            type="text"
            name="projectName"
            maxLength={56}
            placeholder="Use the first line of your brief"
          />
          <input type="hidden" name="freshProject" value="yes" />
        </label>
      )}
      {selected && <input type="hidden" name="projectRunId" value={selected.runId} />}
      <small id="workspace-help">
        {workspace
          ? "Both providers use this folder. Its file names, README and selected text files are shared as read-only context."
          : projectRunId
            ? "The new task stays in this project. No additional files are shared."
            : fresh
              ? "This creates a new project, even if you’ve used this brief before."
              : "An identical brief reuses its project. A new brief gets a new project."}
      </small>
      {matched && (
        <small class="match">
          <Sparkles size={14} /> Reusing {projectName(matched)} for this exact brief.
        </small>
      )}
      {selected?.completedAt && selected.planning?.documents.length ? (
        <label key={selected.runId + continueId} class="carry">
          <input
            type="checkbox"
            name="includeAnswer"
            value="yes"
            defaultChecked={selected.runId === continueId}
          />
          <span>Include the last answer from “{selected.planning.documents.at(-1)?.title}” and its requirements and review as context</span>
        </label>
      ) : null}
    </>
  );
}

export function HowItWorks() {
  return (
    <aside class="how" aria-label="How a collaboration works">
      <span>
        <MessageSquarePlus size={16} /> Independent drafts
      </span>
      <ArrowRight size={14} />
      <span>
        <MessagesSquare size={16} /> Cross-review
      </span>
      <ArrowRight size={14} />
      <span>
        <ShieldCheck size={16} /> Reviewed plan
      </span>
    </aside>
  );
}

export function Guide() {
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        type="button"
        class="guide-link"
        aria-label="How Duet works"
        title="How Duet works"
        onClick={() => dialog.current?.showModal()}
      >
        <CircleHelp size={16} />
        <span>Guide</span>
      </button>
      <dialog
        class="composer-dialog guide"
        ref={dialog}
        aria-labelledby="guide-title"
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        <div class="dialog-panel">
          <div class="dialog-head">
            <h2 id="guide-title">How Duet works</h2>
            <button
              type="button"
              class="btn btn-icon"
              aria-label="Close guide"
              onClick={() => dialog.current?.close()}
            >
              <X size={16} />
            </button>
          </div>
          <section>
            <h3>
              <FolderOpen size={17} /> Choose a home for your task
            </h3>
            <p>
              Automatic creates a project or reuses one for an identical brief. Choosing a folder shares its
              top-level names, README and any text files you select with both providers. Duet leaves your
              files unchanged.
            </p>
          </section>
          <section>
            <h3>
              <MessagesSquare size={17} /> Follow the review
            </h3>
            <p>
              Codex and Claude draft independently. In a challenge round, each checks the other’s work.
              Deep review lets them answer each other’s objections in later rounds. Codex then combines
              the drafts and both models review the result.
            </p>
            <p>
              A revision changes the shared document, then both models review it again. The first pass
              needs seven calls. Extra rounds, revisions and corrections use more of your allowance.
              Work can end with a disagreement if progress stalls or a limit is reached.
            </p>
            <p>
              Activity shows who is working and what comes next. Select a finished call to read the response.
              If work pauses, look under <strong>Needs attention</strong>.
            </p>
          </section>
          <section>
            <h3>
              <ShieldCheck size={17} /> Check the answer
            </h3>
            <p>
              Read the evidence, assumptions and any disagreements before acting. Both providers can agree and
              still be wrong. Your plan stays here until you choose to copy or export it.
            </p>
          </section>
          <section>
            <h3>
              <MessageSquarePlus size={17} /> Pick up where you left off
            </h3>
            <p>
              <strong>Continue in project</strong> lets you include the previous answer with a new brief. Duet
              archives individual Codex stages by default. Open a saved call in Codex or Claude Desktop from{" "}
              <strong>Call history</strong>.
            </p>
          </section>
        </div>
      </dialog>
    </>
  );
}
