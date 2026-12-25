import { mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { effectivePlanning, type GoalPacket } from "@collab/contracts";
import type { EventStore } from "@collab/kernel";
import { redactSecrets } from "@collab/security";

export interface ProjectRequest {
  /** Reference an existing task project without accepting a managed path from the browser. */
  projectRunId?: string;
  /** Explicit, opt-in use of that task's last completed answer as context. */
  includeAnswer?: boolean;
  freshProject?: boolean;
  projectName?: string;
}

export function projectTitle(goal: string): string {
  const text = redactSecrets(goal).replace(/\s+/g, " ").trim();
  return (text.length > 56 ? text.slice(0, 55).trimEnd() + "…" : text) || "Collaboration";
}

export function planningProject(
  store: EventStore,
  runId: string,
  request: ProjectRequest & { goal: string; workspace?: string },
) {
  const path = request.workspace?.trim();
  const { projectRunId, includeAnswer, freshProject } = request;
  if (
    (request.projectName !== undefined &&
      (!freshProject || typeof request.projectName !== "string" || request.projectName.length > 56)) ||
    (includeAnswer !== undefined && typeof includeAnswer !== "boolean") ||
    (freshProject !== undefined && typeof freshProject !== "boolean") ||
    (projectRunId !== undefined &&
      (typeof projectRunId !== "string" || !/^run_[a-f0-9-]+$/.test(projectRunId))) ||
    (includeAnswer && !projectRunId) ||
    (freshProject && (projectRunId || path))
  ) {
    throw new Error("INVALID_PROJECT_SELECTION");
  }
  if (projectRunId) {
    const previous = store.projection(projectRunId);
    const goal = previous.goal;
    const planning = effectivePlanning(previous);
    if (!planning || !goal || (path && path !== goal.projectContext))
      throw new Error("INVALID_PROJECT_SELECTION");
    const doc = planning.documents.at(-1);
    if (includeAnswer && (!previous.completedAt || !doc)) throw new Error("PROJECT_ANSWER_UNAVAILABLE");
    return {
      workspace: goal.workspace,
      projectContext: goal.projectContext ?? null,
      projectName:
        goal.projectName ?? (goal.projectContext ? basename(goal.projectContext) : projectTitle(goal.goal)),
      ...(includeAnswer && doc ? { continuation: { runId: projectRunId, revision: doc.revision } } : {}),
    };
  }
  if (path) {
    if (!path.startsWith("/")) throw new Error("WORKSPACE_MUST_BE_ABSOLUTE");
    const workspace = realpathSync(path);
    return { workspace, projectContext: workspace, projectName: basename(workspace) || workspace };
  }

  // Exact, complete brief only. Matching a shortened label could mix unrelated tasks.
  // Never add a folder's files or a past answer on an automatic match.
  const brief = request.goal.trim();
  if (!freshProject && redactSecrets(brief) === brief) {
    const match = store.db
      .prepare(
        `SELECT json_extract(projection_json, '$.goal') AS goal
      FROM projections WHERE json_extract(projection_json, '$.goal.workflow') = 'planning'
      AND json_extract(projection_json, '$.goal.projectContext') IS NULL
      AND json_extract(projection_json, '$.goal.goal') = ?
      ORDER BY json_extract(projection_json, '$.goal.createdAt') DESC, rowid DESC LIMIT 1`,
      )
      .get(brief) as { goal: string } | undefined;
    if (match) {
      const goal = JSON.parse(match.goal) as GoalPacket;
      return {
        workspace: goal.workspace,
        projectContext: null,
        projectName: goal.projectName ?? projectTitle(brief),
      };
    }
  }
  const projectName = projectTitle(request.projectName?.trim() || brief.split("\n")[0] || brief);
  const slug = projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 36)
    .replace(/^-|-$/g, "");
  const root = join(dirname(store.file), "projects");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const workspace = join(realpathSync(root), (slug || "task") + "-" + runId.slice(4, 16));
  mkdirSync(workspace, { mode: 0o700 });
  return { workspace, projectContext: null, projectName };
}

export function verifyProjectFolder(path: string): void {
  try {
    if (statSync(path).isDirectory() && realpathSync(path) === path) return;
  } catch {
    /* Present the same recovery guidance for a missing or redirected folder. */
  }
  throw new Error("PLANNING_PROJECT_UNAVAILABLE");
}
