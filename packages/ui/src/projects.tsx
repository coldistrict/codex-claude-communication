import type { RunProjection } from "@collab/contracts";
import { useMemo, useState } from "preact/hooks";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Files,
  Folder,
  FolderOpen,
  Inbox,
  Search,
  X,
} from "lucide-preact";
import { relativeTime, runStatus } from "./ui.tsx";

export function projectLabel(path: string) {
  return path.split("/").filter(Boolean).at(-1) || "/";
}
export function projectName(run: RunProjection) {
  const goal = run.goal;
  if (goal?.projectName) return goal.projectName;
  if (goal?.projectContext || !run.planning)
    return projectLabel(goal?.projectContext || goal?.workspace || "/");
  return run.planning.documents.at(-1)?.title || goal?.goal.slice(0, 56) || "Saved project";
}

export function byProject(runs: RunProjection[]) {
  const groups = new Map<string, RunProjection[]>();
  for (const run of runs) {
    const key = run.goal?.workspace || run.runId;
    const group = groups.get(key) ?? [];
    group.push(run);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function DuetMark() {
  return (
    <svg class="duet-mark" viewBox="0 0 48 44" fill="none" aria-hidden="true">
      {Array.from({ length: 5 }, (_, i) => (
        <ellipse
          key={i}
          stroke="currentColor"
          stroke-width="2.65"
          cx={15 + i * 4.5}
          cy="22"
          rx="10"
          ry="18"
          transform={`rotate(${26 - i * 13} ${15 + i * 4.5} 22)`}
        />
      ))}
    </svg>
  );
}

export function ProjectHistory({
  runs,
  selectedId,
  onSelect,
  now,
}: {
  runs: RunProjection[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  now: number;
}) {
  const [search, setSearch] = useState("");
  const [inbox, setInbox] = useState(false);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const needsInput = runs.filter((run) => run.actions.length > 0).length;
  const groups = useMemo(() => {
    const query = search.trim().toLowerCase();
    return byProject(
      runs.filter(
        (run) =>
          (!inbox || run.actions.length) &&
          (!query ||
            [
              projectName(run),
              run.goal?.goal,
              run.goal?.workspace,
              run.planning?.documents.at(-1)?.title,
            ].some((value) => value?.toLowerCase().includes(query))),
      ),
    );
  }, [runs, search, inbox]);
  return (
    <>
      <div class="history-controls">
        <div class="search-box">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            aria-label="Search projects and tasks"
            placeholder="Search projects and tasks"
            value={search}
            onInput={(event) => setSearch(event.currentTarget.value)}
          />
          {search && (
            <button type="button" aria-label="Clear search" onClick={() => setSearch("")}>
              <X size={15} />
            </button>
          )}
        </div>
        <button type="button" class="inbox-link" aria-pressed={inbox} onClick={() => setInbox(!inbox)}>
          <Inbox size={17} /> Needs attention <span>{needsInput}</span>
        </button>
      </div>
      <h2 id="run-list-heading">
        {inbox ? "Needs attention" : "Projects"} <span>{groups.length}</span>
      </h2>
      <div class="project-groups">
        {groups.length === 0 && (
          <div class="no-projects">
            {inbox ? <Check size={23} /> : <Files size={24} />}
            <strong>
              {search ? "No matching tasks" : inbox ? "You're all caught up" : "No projects yet"}
            </strong>
            <p>
              {search || inbox
                ? "Try another search or view all projects."
                : "Start a collaboration to save your first project here."}
            </p>
            {(search || inbox) && (
              <button
                class="btn btn-sm"
                type="button"
                onClick={() => {
                  setSearch("");
                  setInbox(false);
                }}
              >
                Show all projects
              </button>
            )}
          </div>
        )}
        {groups.map((group) => {
          const first = group[0]!;
          const id = first.goal?.workspace || first.runId;
          const open = !collapsed.has(id) || Boolean(search.trim());
          return (
            <div key={id} class="project-group">
              <button
                type="button"
                class="project-row"
                aria-label={`Toggle project ${projectName(first).replace(/[.!?]$/, "")}`}
                title={id}
                aria-expanded={open}
                onClick={() => {
                  const updated = new Set(collapsed);
                  if (open) updated.add(id);
                  else updated.delete(id);
                  setCollapsed(updated);
                  setSearch("");
                }}
              >
                {open ? <FolderOpen size={17} /> : <Folder size={17} />}
                <span>{projectName(first)}</span>
                {group.length > 1 && <small>{group.length}</small>}
                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
              {open && (
                <ol>
                  {group.map((run) => {
                    const status = runStatus(run);
                    const selected = run.runId === selectedId;
                    const active = !run.completedAt && !run.actions.length && status.tone === "working";
                    const current =
                      active &&
                      (["codex", "claude"] as const).find((role) => run.workers[role].state === "working");
                    const calls = run.budgets.provider.codex.consumed + run.budgets.provider.claude.consumed;
                    return (
                      <li key={run.runId}>
                        <button
                          type="button"
                          class={selected ? "run-item run-item-selected" : "run-item"}
                          aria-current={selected ? "true" : undefined}
                          title={run.goal?.goal}
                          onClick={() => onSelect(run.runId)}
                        >
                          <span class="run-item-body">
                            <span class="run-item-goal">{run.goal?.goal ?? run.runId}</span>
                            <span class="run-item-meta">
                              <span class={`run-item-status tone-${status.tone}`}>
                                {run.actions.length > 0 ? (
                                  <CircleHelp size={12} />
                                ) : (
                                  <span class="status-dot" aria-hidden="true" />
                                )}
                                {current && run.planning
                                  ? `${current === "codex" ? "Codex" : "Claude"} · Call ${calls}`
                                  : status.label}
                              </span>
                              {relativeTime(run.goal?.createdAt, now)}
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}
