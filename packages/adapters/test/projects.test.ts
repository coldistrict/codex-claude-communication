import { expect, it, vi } from "vitest";
import { realpathSync } from "node:fs";
import { resolveCodexProject, listCodexProjects } from "../src/projects.ts";
import { CodexAppServerClient } from "../src/codex-client.ts";
import { ModelStartGuard } from "../src/model-guard.ts";

const cwd = realpathSync(process.cwd());
const project = { name: "Duet", roots: [{ path: cwd }], id: "project-one" };

it("checks every page and reuses only the exact folder, even if names differ", async () => {
  const api = {
    list: vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ ...project, id: "unrelated", roots: [{ path: "/" }] }],
        nextCursor: "page2",
      })
      .mockResolvedValueOnce({ data: [project], nextCursor: null }),
    create: vi.fn(),
  };
  expect(await resolveCodexProject(api, cwd, "New name")).toEqual(project);
  expect(api.list).toHaveBeenLastCalledWith({ limit: 100, cursor: "page2" });
  expect(api.create).not.toHaveBeenCalled();
});

it("uses a stable creation key and refuses ambiguous roots, mismatches, and invalid pages", async () => {
  const api = {
    list: vi.fn().mockResolvedValue({ data: [] }),
    create: vi.fn().mockResolvedValue({ project }),
  };
  await resolveCodexProject(api, cwd, "Duet");
  await resolveCodexProject(api, cwd, "Duet");
  expect(api.create.mock.calls[0]).toEqual(api.create.mock.calls[1]);
  expect(api.create.mock.calls[0]?.[0]).toMatchObject({
    name: "Duet",
    roots: [{ path: cwd }],
    idempotencyKey: expect.any(String),
  });
  api.create.mockResolvedValue({ project: { ...project, roots: [] } });
  await expect(resolveCodexProject(api, cwd, "Duet")).rejects.toThrow("MISMATCH");
  api.list.mockResolvedValue({ data: [project, { ...project, id: "two" }] });
  await expect(resolveCodexProject(api, cwd, "Duet")).rejects.toThrow("AMBIGUOUS");
  api.list.mockResolvedValue({ data: [], nextCursor: "again" });
  await expect(listCodexProjects(api)).rejects.toThrow("INVALID");
  expect(api.create).toHaveBeenCalledTimes(3);
});

it.each([
  { data: [{ ...project, roots: [{ path: "." }] }], nextCursor: null },
  { data: [], nextCursor: false },
  { data: [], nextCursor: 0 },
])("stops on a malformed project page before routing or creating a project ($nextCursor)", async page => {
  const api = { list: vi.fn().mockResolvedValue(page), create: vi.fn().mockResolvedValue({ project }) };
  await expect(resolveCodexProject(api, cwd, "Duet")).rejects.toThrow("CODEX_PROJECT_RESPONSE_INVALID");
  expect(api.create).not.toHaveBeenCalled();
});

function clientFixture(projectId: string | null, archiveErrors = false) {
  const guard = new ModelStartGuard();
  const client = new CodexAppServerClient({
    binary: "/unused",
    cwd,
    guard,
    projectRouting: true,
    advisorToolIsolation: true,
  });
  vi.spyOn(client, "connect").mockResolvedValue();
  const rpc = vi.fn(async (method: string, params: any) => {
    if (method === "project/list") return { data: [project] };
    if (method === "thread/start") return { thread: { id: "thread", projectId }, modelProvider: "openai" };
    if (method === "turn/start") {
      (client as any).completedTurns.set("turn", {
        turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "done" }] },
      });
      return { turn: { id: "turn" } };
    }
    if (method === "thread/archive" && archiveErrors) throw new Error("archive failed");
    return {};
  });
  Object.assign(client, { request: rpc, billing: { route: "subscription_allowance" } });
  const call = () =>
    client.runBurst({
      runId: "run",
      prompt: "brief",
      executionProfile: "planning",
      projectName: "Duet",
      archiveStage: true,
      sessionTitle: "Duet draft",
      authorization: {
        id: "test",
        kind: "user_goal",
        runId: "run",
        providers: ["codex"],
        recordedAt: new Date().toISOString(),
      },
    });
  return { guard, call, rpc };
}

it("checks project assignment before generation and archives only the new stage", async () => {
  const { guard, call, rpc } = clientFixture(project.id);
  expect(await call()).toMatchObject({
    threadId: "thread",
    projectId: project.id,
    archived: true,
    text: "done",
  });
  expect(rpc.mock.calls.map((c) => c[0])).toEqual([
    "project/list",
    "thread/start",
    "thread/name/set",
    "turn/start",
    "thread/archive",
  ]);
  expect(rpc.mock.calls[1]?.[1]).toMatchObject({
    projectId: project.id,
    environments: [],
    sandbox: "read-only",
  });
  expect(guard.started).toBe(1);
  const mismatch = clientFixture(null);
  await expect(mismatch.call()).rejects.toThrow("CODEX_PROJECT_MISMATCH");
  expect(mismatch.guard.started).toBe(0);
  const partial = clientFixture(project.id, true);
  expect(await partial.call()).toMatchObject({ archived: false, text: "done" });
  expect(partial.guard.started).toBe(1);
});
