import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

type ProjectApi = {
  list(params: { limit: number; cursor?: string }): Promise<any>;
  create(params: { idempotencyKey: string; name: string; roots: { path: string }[] }): Promise<any>;
};
export interface CodexProject {
  id: string;
  name: string;
  roots: { path: string }[];
}

function project(value: any): CodexProject {
  if (
    !value ||
    typeof value.id !== "string" ||
    !value.id ||
    typeof value.name !== "string" ||
    !Array.isArray(value.roots) ||
    value.roots.some((root: any) => typeof root?.path !== "string" || !isAbsolute(root.path))
  ) {
    throw new Error("CODEX_PROJECT_RESPONSE_INVALID");
  }
  return {
    id: value.id,
    name: value.name,
    roots: value.roots.map(({ path }: { path: string }) => ({ path })),
  };
}

export async function listCodexProjects(api: Pick<ProjectApi, "list">): Promise<CodexProject[]> {
  const result: CodexProject[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await api.list({ limit: 100, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page?.data)) throw new Error("CODEX_PROJECT_RESPONSE_INVALID");
    result.push(...page.data.map(project));
    cursor = page.nextCursor ?? undefined;
    if (cursor !== undefined) {
      if (typeof cursor !== "string" || seen.has(cursor)) throw new Error("CODEX_PROJECT_RESPONSE_INVALID");
      seen.add(cursor);
    }
  } while (cursor);
  return result;
}

// A folder name is not an identity. Never attach to a similarly named or parent project.
export async function resolveCodexProject(api: ProjectApi, cwd: string, name: string): Promise<CodexProject> {
  if (realpathSync(cwd) !== cwd) throw new Error("PLANNING_PROJECT_UNAVAILABLE");
  const matches = (candidate: CodexProject) =>
    candidate.roots.some((root) => {
      if (root.path === cwd) return true;
      try {
        return realpathSync(root.path) === cwd;
      } catch {
        return false;
      }
    });
  const projects = (await listCodexProjects(api)).filter(matches);
  if (projects.length > 1) throw new Error("CODEX_PROJECT_AMBIGUOUS");
  if (projects[0]) return projects[0];
  const result = await api.create({
    idempotencyKey: createHash("sha256")
      .update("collaboration-project-v1\0" + cwd)
      .digest("hex"),
    name,
    roots: [{ path: cwd }],
  });
  const created = project(result?.project);
  if (!matches(created)) throw new Error("CODEX_PROJECT_MISMATCH");
  return created;
}
