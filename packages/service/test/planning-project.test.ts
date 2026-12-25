import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore } from '@collab/kernel';
import type { PlanningReview } from '@collab/contracts';
import { exportRun } from '@collab/migration';
import { ClaudeAgentAdapter, CodexAppServerClient } from '@collab/adapters';
import { Coordinator } from '../src/coordinator.ts';
import { collectPlanningContext } from '../src/planning-context.ts';
import { PlanningRunner, planningSessionTitle, realPlanningPort, type PlanningCall } from '../src/planning-runner.ts';
import { fixturePort } from './planning-fixture.ts';

const roots: string[] = [];
const stores: EventStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'planning-project-')));
  roots.push(root);
  const project = join(root, 'Learning TypeScript');
  mkdirSync(project);
  writeFileSync(join(project, 'README.md'), '# Learning TypeScript\nOriginal context.');
  const store = new EventStore(join(root, 'events.sqlite'));
  stores.push(store);
  const coordinator = new Coordinator(store, { codexBinary: '/unused' });
  return { root, project, store, coordinator };
}

it('uses the chosen project for every provider stage and persists documents outside the sources', async () => {
  const { root, project, store, coordinator } = setup();
  const id = coordinator.createRun({ goal: 'Plan a TypeScript course.', workspace: project }, true);
  const calls: PlanningCall[] = [];
  const factory = vi.fn(() => fixturePort({ calls, reject: true }));
  await new PlanningRunner(store, { codexBinary: '/unused', portFactory: factory }).run(id);
  expect(store.projection(id).state).toBe('completed_consensus');
  expect(factory).toHaveBeenCalledWith(id, project);
  expect(new Set(calls.map(c => c.role))).toEqual(new Set(['codex', 'claude']));
  expect(calls.every(c => c.sessionTitle?.startsWith('Plan a TypeScript course. · '))).toBe(true);
  expect(calls.find(c => c.phase === 'revision')?.sessionTitle).toContain('Revision 2');
  expect(calls.filter(c => c.phase === 'review').at(-1)?.sessionTitle).toContain('Review 2');
  expect(readdirSync(project)).toEqual(['README.md']);
  expect(readFileSync(join(project, 'README.md'), 'utf8')).toContain('Original context.');
  expect(readFileSync(join(root, 'documents', id, 'current.md'), 'utf8')).toContain('Revised plan 2');
  store.rebuildAllProjections();
  expect(store.projection(id).goal?.projectContext).toBe(project);
  const documents = store.projection(id).planning!.documents;
  const next = coordinator.createRun({ goal: 'Revise the course.', projectRunId: id, includeAnswer: true }, true);
  const followUp = store.projection(next).goal!;
  expect(followUp.continuation).toEqual({ runId: id, revision: documents[1]!.revision });
  const previous = store.projection(id);
  const stale = { ...followUp, continuation: { runId: id, revision: documents[0]!.revision } };
  expect(() => collectPlanningContext(stale, previous)).toThrow('PROJECT_ANSWER_UNAVAILABLE');
  expect(() => collectPlanningContext(followUp, { ...previous, runId: next })).toThrow('PROJECT_ANSWER_UNAVAILABLE');
  const content = collectPlanningContext(followUp, previous).context[1]?.content;
  expect(content).toContain('Revised plan 2');
  expect(content).not.toContain('The schedule exceeds the available time.');
  expect(content).not.toContain('Original context.');
  const separate = coordinator.createRun({ goal: 'Another topic.', projectRunId: id, includeAnswer: false }, true);
  expect(store.projection(separate).goal?.continuation).toBeUndefined();
});

it('exports reviewer concerns and carries only the current answer and review into an opted-in follow-up', async () => {
  const { root, store, coordinator, project } = setup();
  const conditions = ['Keep each session under 20 minutes'];
  const reason = 'The plan does not specify a session length.';
  const id = coordinator.createRun({ goal: 'Plan a practice routine.', workspace: project, completionEvidence: conditions }, true);
  const base = fixturePort({ conditions, alwaysReject: true });
  const runner = new PlanningRunner(store, { codexBinary: '/unused', portFactory: () => ({
    ...base,
    async call(input) {
      const response = await base.call(input);
      if (input.phase === 'review' && input.role === 'claude') {
        const { result } = response.output as { result: Pick<PlanningReview, 'conditions'> };
        result.conditions[0] = { condition: conditions[0]!, status: 'unmet', reason };
      }
      return response;
    },
  }) });
  await runner.run(id);
  await coordinator.decideAction(id, store.projection(id).actions[0]!.id, 'Keep partial result');
  const destination = join(root, 'export');
  exportRun(store, id, destination);
  const persisted = readFileSync(join(root, 'documents', id, 'current.md'), 'utf8');
  expect(persisted).toContain(`${conditions[0]}: unmet — Claude — ${reason}`);
  expect(readFileSync(join(destination, 'document.md'), 'utf8')).toEqual(persisted);
  store.rebuildAllProjections();
  for (const includeAnswer of [true, false]) {
    const next = coordinator.createRun({ goal: 'Make a checklist.', projectRunId: id, includeAnswer }, true);
    const calls: PlanningCall[] = [];
    await new PlanningRunner(store, { codexBinary: '/unused', portFactory: () => fixturePort({ calls }) }).run(next);
    const proposals = calls.filter(call => call.phase === 'proposal');
    expect(proposals.map(call => call.role)).toEqual(['codex', 'claude']);
    for (const { prompt } of proposals) {
      const packet = JSON.parse(prompt.split('\n\n').at(-1)!);
      expect(packet.requiredConditions).toEqual([]);
      for (const text of [conditions[0]!, reason, 'The schedule exceeds the available time.',
        'Reduce scope and revise the schedule.', 'completed_disagreement', 'Revised plan 2']) {
        expect(prompt.includes(text)).toBe(includeAnswer);
      }
    }
  }
});

it('reuses a managed project for exact tasks, supports separation, and limits sharing to explicit continuation', async () => {
  const { root, store, coordinator } = setup();
  const runner = new PlanningRunner(store, { codexBinary: '/unused', portFactory: () => fixturePort() });
  const goal = 'A standalone question.';
  const first = coordinator.createRun({ goal }, true);
  await runner.run(first);
  const workspace = store.projection(first).goal!.workspace;
  expect(workspace.startsWith(join(root, 'projects') + '/')).toBe(true);
  store.rebuildAllProjections();
  const repeat = coordinator.createRun({ goal }, true);
  await runner.run(repeat);
  expect(store.projection(repeat).goal?.workspace).toBe(workspace);
  expect(store.projection(repeat).planning?.context).toHaveLength(1);
  const next = coordinator.createRun({ goal: 'How about tomorrow?', projectRunId: first, includeAnswer: true }, true);
  await runner.run(next);
  store.rebuildAllProjections();
  expect(store.projection(next).goal?.workspace).toBe(workspace);
  expect(store.projection(next).goal?.projectContext).toBeNull();
  expect(store.projection(next).planning?.context[1]?.content).toContain('A practical starting plan');
  expect(store.verifyHashChain(next).ok).toBe(true);
  const separate = coordinator.createRun({ goal, freshProject: true }, true);
  expect(store.projection(separate).goal?.workspace).not.toBe(workspace);
  expect(() => coordinator.createRun({ goal, projectRunId: first, workspace: root }, true)).toThrow('INVALID_PROJECT_SELECTION');
  expect(() => coordinator.createRun({ goal, projectRunId: separate, includeAnswer: true }, true)).toThrow('PROJECT_ANSWER_UNAVAILABLE');
});

it('reuses the saved project after restart and stops before provider startup when the folder is gone', async () => {
  const { project, store, coordinator } = setup();
  const id = coordinator.createRun({ goal: 'Plan a course.', workspace: project }, true);
  await new PlanningRunner(store, { codexBinary: '/unused', portFactory: () => fixturePort({ clarify: true }) }).run(id);
  const card = store.projection(id).actions[0]!;
  store.append({ runId: id, actor: 'user', type: 'clarification_answered', idempotencyKey: 'answer', payload: { cardId: card.id, question: card.body, answer: 'Two hours.' } });
  store.rebuildAllProjections();
  renameSync(project, `${project}-moved`);
  const factory = vi.fn(() => fixturePort());
  await new PlanningRunner(store, { codexBinary: '/unused', portFactory: factory }).run(id);
  expect(factory).not.toHaveBeenCalled();
  expect(store.projection(id).actions[0]?.body).toContain('saved project folder is unavailable');
  renameSync(`${project}-moved`, project);
  const resumed = new Coordinator(store, { codexBinary: '/unused', planning: { portFactory: factory } });
  await resumed.decideAction(id, store.projection(id).actions[0]!.id, 'Retry collaboration');
  for (let n = 0; n < 100 && !store.projection(id).completedAt; n++) await new Promise(r => setTimeout(r, 5));
  expect(factory).toHaveBeenCalledWith(id, project);
  expect(store.projection(id).state).toBe('completed_consensus');
  await resumed.shutdown();
});

it('passes the selected cwd and task title into both real adapters without reusing sessions', async () => {
  const { project } = setup();
  const ok = { ok: true, billing: { route: 'subscription_allowance' } } as any;
  vi.spyOn(CodexAppServerClient.prototype, 'metadataPreflight').mockResolvedValue(ok);
  vi.spyOn(ClaudeAgentAdapter.prototype, 'metadataPreflight').mockResolvedValue(ok);
  vi.spyOn(CodexAppServerClient.prototype, 'listModels').mockResolvedValue([{ model: 'fixture', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }]);
  vi.spyOn(ClaudeAgentAdapter.prototype, 'listModels').mockResolvedValue([{ value: 'default', resolvedModel: 'fixture', supportedEffortLevels: ['high'] }]);
  vi.spyOn(CodexAppServerClient.prototype, 'close').mockResolvedValue();
  const seen: unknown[] = [];
  const result = { text: '{}', usage: { input: 1, cachedInput: 0, output: 1, reasoning: 0 } } as any;
  vi.spyOn(CodexAppServerClient.prototype, 'runBurst').mockImplementation(async function (this: any, input) { seen.push({ cwd: this.options.cwd, title: input.sessionTitle, resume: input.threadId }); return result; });
  vi.spyOn(ClaudeAgentAdapter.prototype, 'startBurst').mockImplementation(async function (this: any, input) { seen.push({ cwd: this.options.cwd, title: input.sessionTitle, resume: input.sessionId }); return result; });
  const port = realPlanningPort({ codexBinary: '/unused', environment: {} }, project);
  const input = { runId: 'run_test', phase: 'proposal', key: 'proposal', prompt: 'Shared evidence', sessionTitle: 'Course · Proposal · test', schema: {}, authorization: {}, signal: new AbortController().signal } as const;
  for (const role of ['codex', 'claude'] as const) {
    const response = await port.call({ ...input, role } as PlanningCall);
    expect(response.identity?.effort).toBe('high');
  }
  expect(seen).toEqual([1, 2].map(() => ({ cwd: project, title: input.sessionTitle, resume: undefined })));
  await port.close();
});

it('keeps session labels compact and distinguishes repairs and runs', () => {
  const title = planningSessionTitle('A long\n brief '.repeat(30), 'run_12345678-1234', 'review', { document: { number: 2 } }, 2);
  expect(title).not.toContain('\n');
  expect(title.length).toBeLessThan(140);
  expect(title).toContain('Review 2 (repair) · 12345678');
  expect(planningSessionTitle('Same task', 'run_abcdef01', 'proposal')).not.toBe(planningSessionTitle('Same task', 'run_abcdef02', 'proposal'));
});

it('allows a single selected text file to fill the shared 160 KB before considering the README', () => {
  const { project, coordinator, store } = setup();
  const content = 'é'.repeat(80_000);
  writeFileSync(join(project, 'plan.md'), content);
  const id = coordinator.createRun({ goal: 'Review', workspace: project, attachmentPaths: ['plan.md'] }, true);
  const goal = store.projection(id).goal!;
  expect(goal.attachments?.[0]?.size).toBe(160_000);
  const { context, notes } = collectPlanningContext(goal);
  expect(context.slice(2).map(e => e.source)).toEqual(['plan.md']);
  expect(context[2]?.content === content).toBe(true);
  expect(notes).toContainEqual(expect.stringContaining('README.md'));
});

it('only shares a README above 64 KB when explicitly selected', () => {
  const { project, coordinator, store } = setup();
  const content = 'a'.repeat(64_001);
  writeFileSync(join(project, 'README.md'), content);
  for (const selected of [false, true]) {
    const id = coordinator.createRun({
      goal: 'Review', workspace: project, attachmentPaths: selected ? ['README.md'] : [],
    }, true);
    const { context } = collectPlanningContext(store.projection(id).goal!);
    expect(context.some(e => e.source === 'README.md' && e.content === content)).toBe(selected);
  }
});

it('rejects oversized selected files before saving a task or sending context', () => {
  const { project, coordinator, store } = setup();
  writeFileSync(join(project, 'long.txt'), 'é'.repeat(80_000) + 'a');
  expect(() => coordinator.createRun({ goal: 'Review', workspace: project, attachmentPaths: ['long.txt'] }, true))
    .toThrow('ATTACHMENT_TOO_LARGE');
  expect(store.listRunIds()).toEqual([]);
});

it('rejects attachments without a folder before creating an automatic or separate project', () => {
  const { root, coordinator, store } = setup();
  for (const freshProject of [false, true]) {
    expect(() => coordinator.createRun({ goal: 'Review', freshProject, attachmentPaths: ['notes.txt'] }, true))
      .toThrow('ATTACHMENT_PROJECT_REQUIRED');
  }
  expect(store.listRunIds()).toEqual([]);
  expect(existsSync(join(root, 'projects'))).toBe(false);
});

it('rejects credential paths before the attachment size check and before recording a task', () => {
  const { project, coordinator, store } = setup();
  mkdirSync(join(project, 'nested'));
  writeFileSync(join(project, '.env.local'), 'fixture');
  writeFileSync(join(project, 'nested', 'AUTH.json'), 'a'.repeat(160_001));
  for (const path of ['.env.local', join(project, 'nested', 'AUTH.json')]) {
    expect(() => coordinator.createRun({ goal: 'Review', workspace: project, attachmentPaths: [path] }, true))
      .toThrow('CONTEXT_PATH_FORBIDDEN');
  }
  expect(store.listRunIds()).toEqual([]);
});

it('includes README even when the 100-name inventory is truncated', () => {
  const { project, coordinator, store } = setup();
  for (let n = 0; n < 101; n++) writeFileSync(join(project, `000-${n}.txt`), 'not selected');
  const id = coordinator.createRun({ goal: 'Review', workspace: project }, true);
  const { context, notes } = collectPlanningContext(store.projection(id).goal!);
  expect(context[1]?.content.split('\n')).toHaveLength(100);
  expect(context[2]).toMatchObject({ source: 'README.md', content: expect.stringContaining('Original context.') });
  expect(notes.some(note => note.includes('100'))).toBe(true);
});

it.each(['oversized', 'over total budget'])('blocks a changed attachment even when %s before starting providers', async reason => {
  const { project, coordinator, store } = setup();
  const paths = reason === 'oversized' ? ['notes.txt'] : ['first.txt', 'second.txt', 'notes.txt'];
  for (const name of paths) writeFileSync(join(project, name), 'a'.repeat(60_000));
  const id = coordinator.createRun({ goal: 'Review', workspace: project, attachmentPaths: paths }, true);
  writeFileSync(join(project, 'notes.txt'), 'b'.repeat(reason === 'oversized' ? 160_001 : 60_000));
  const factory = vi.fn(() => fixturePort());
  await new PlanningRunner(store, { codexBinary: '/unused', portFactory: factory }).run(id);
  expect(factory).not.toHaveBeenCalled();
  expect(store.projection(id).actions[0]?.body).toContain('CONTEXT_CHANGED:notes.txt');
});

it('keeps unchanged files up to the shared limit and reports omissions', () => {
  const { project, coordinator, store } = setup();
  const paths = ['first.txt', 'second.txt', 'third.txt', 'fourth.txt'];
  for (const name of paths) writeFileSync(join(project, name), 'é'.repeat(name === 'third.txt' ? 16_000 : 32_000));
  writeFileSync(join(project, 'README.md'), 'a'.repeat(64_001));
  const id = coordinator.createRun({ goal: 'Review', workspace: project, attachmentPaths: paths }, true);
  const { context, notes } = collectPlanningContext(store.projection(id).goal!);
  expect(context.slice(2).map(e => e.source)).toEqual(paths.slice(0, 3));
  expect(notes).toContainEqual(expect.stringContaining('fourth.txt'));
  expect(notes).toContainEqual(expect.stringContaining('README.md'));
});

it('keeps binary bytes and sensitive filenames out of provider evidence and omission notes', () => {
  const { project, coordinator, store } = setup();
  const token = 'sk-' + 'x'.repeat(20);
  const paths = [`notes-${token}.md`, `image-${token}.bin`];
  writeFileSync(join(project, paths[0]!), 'useful text');
  writeFileSync(join(project, paths[1]!), Buffer.from([0xff, 0xd8, 0xff, 0xe1]));
  const id = coordinator.createRun({ goal: 'Review', workspace: project, attachmentPaths: paths }, true);
  const packet = collectPlanningContext(store.projection(id).goal!);
  expect(packet.context.map(source => source.content)).toContain('useful text');
  expect(packet.context.some(source => source.content.includes('\uFFFD'))).toBe(false);
  expect(packet.notes.some(note => note.includes('Binary source omitted'))).toBe(true);
  expect(JSON.stringify(packet)).not.toContain(token);
});

it('reuses the newest folder when identical briefs share a timestamp', () => {
  const { coordinator, store } = setup();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const goal = 'A standalone question.';
    coordinator.createRun({ goal }, true);
    const newest = coordinator.createRun({ goal, freshProject: true }, true);
    store.rebuildAllProjections();
    const repeat = coordinator.createRun({ goal }, true);
    expect(store.projection(repeat).goal?.workspace).toBe(store.projection(newest).goal?.workspace);
  } finally {
    vi.useRealTimers();
  }
});

it('only opens a recorded desktop step, never a user-supplied URL or session ID', async () => {
  const { coordinator, store } = setup();
  const id = coordinator.createRun({ goal: 'A new task' }, true);
  const { openDesktopStep } = await import('../src/desktop.ts');
  for (const value of ['codex://threads/123', '0198a12b-0000-0000-0000-000000000000', undefined]) {
    await expect(openDesktopStep(store.projection(id), value, '/unused')).rejects.toThrow('NATIVE_RECORD_NOT_FOUND');
  }
});
