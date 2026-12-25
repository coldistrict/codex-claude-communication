import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { PlanningProfile } from '@collab/contracts';
import { EventStore } from '@collab/kernel';
import { Coordinator } from '../src/coordinator.ts';
import { PlanningRunner, type PlanningCall } from '../src/planning-runner.ts';
import { fixturePort } from './planning-fixture.ts';

it('rejects closing a new debate before a complete pair or recording the second reply first', () => {
  const root = mkdtempSync(join(tmpdir(), 'debate-order-'));
  const store = new EventStore(join(root, 'test.sqlite'));
  onTestFinished(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const runId = new Coordinator(store, { codexBinary: '/unused' }).createRun({
    goal: 'Review a learning schedule.', planningProfile: 'deep',
  }, true);
  for (const actor of ['codex', 'claude'] as const) {
    store.append({ runId, actor, type: 'opening_committed', idempotencyKey: actor, payload: { packetId: actor } });
  }
  store.append({ runId, actor: 'coordinator', type: 'barrier_released', idempotencyKey: 'release', payload: {} });
  expect(() => store.append({ runId, actor: 'coordinator', type: 'debate_finished',
    idempotencyKey: 'premature', payload: { reason: 'Both approved.' },
  })).toThrow('DEBATE_SEQUENCE_INVALID');
  expect(() => store.append({ runId, actor: 'claude', type: 'planning_step', idempotencyKey: 'out-of-order',
    payload: { step: { key: '0|cross:claude', role: 'claude', phase: 'cross_review' } },
  })).toThrow('DEBATE_SEQUENCE_INVALID');
});

// Run the real stage loop and store, with deterministic replies and no live ports.
async function run(options: {
  profile?: PlanningProfile;
  budgets?: { perProvider?: number; combined?: number };
  maxCalls?: number;
  maxDurationMinutes?: number;
  preflightMinutes?: number;
  alwaysReject?: boolean;
  change?: (input: PlanningCall, task: any, result: any) => void;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'debate-'));
  const store = new EventStore(join(root, 'test.sqlite'));
  onTestFinished(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const id = new Coordinator(store, { codexBinary: '/unused' }).createRun({
    goal: 'Review a learning schedule.', planningProfile: options.profile ?? 'deep',
    budgets: options.budgets ?? {},
    stopConditions: { maxDurationMinutes: options.maxDurationMinutes ?? null },
  }, true);
  const calls: PlanningCall[] = [];
  const port = fixturePort({ calls, alwaysReject: options.alwaysReject === true });
  const preflight = port.preflight;
  port.preflight = async () => {
    if (options.preflightMinutes) vi.advanceTimersByTime(options.preflightMinutes * 60_000);
    return preflight();
  };
  const original = port.call;
  port.call = async input => {
    const reply = await original(input);
    const task = JSON.parse(input.prompt.split('\n\n').at(-1)!).task;
    const result = (reply.output as any).result;
    if (input.phase === 'synthesis') {
      result.dispositions = task.crossReviews.flatMap((step: any) => step.output.objections.map((o: any) => ({
        objectionId: o.id, disposition: 'addressed', reason: 'The combined plan schedules a shorter trial.',
      })));
    }
    options.change?.(input, task, result);
    return reply;
  };
  await new PlanningRunner(store, {
    codexBinary: '/unused', portFactory: () => port,
    ...(options.maxCalls === undefined ? {} : { maxCalls: options.maxCalls }),
  }).run(id);
  const state = store.projection(id);
  return {
    calls, state, p: state.planning!,
    markdown: () => readFileSync(join(root, 'documents', id, 'current.md'), 'utf8'),
  };
}

function challenge(result: any, session: number) {
  result.verdict = 'revision_requested';
  result.objections = [{
    id: 'time', severity: 'material', issue: `Session ${session} exceeds the available time.`,
    correction: 'Shorten the session.', evidenceIds: ['E1'],
  }];
}

it('stops after the first mutual approval but still synthesizes and checks the result twice', async () => {
  const { p, calls, state } = await run();
  expect(calls).toHaveLength(7);
  expect(p.debateStop).toMatch(/approved/);
  expect(p.reviews).toHaveLength(2);
  expect(state.state).toBe('completed_consensus');
});

it('allows a direct reply, then recognizes repeated issues despite cosmetic changes', async () => {
  const { p, calls, markdown } = await run({ change(input, task, result) {
    if (input.phase !== 'cross_review' || input.role !== 'codex') return;
    challenge(result, 1);
    if (task.round === 2) {
      result.objections[0].id = 'shorten';
      result.objections[0].issue = '  Session  1 EXCEEDS the available time!';
    }
  } });
  expect(calls).toHaveLength(9);
  expect(p.debateStop).toMatch(/repeated/);
  expect(p.documents[0]?.dispositions).toHaveLength(2);
  expect(markdown()).toContain(p.debateStop);
});

it('allows a reply to a tradeoff without manufacturing agreement or asking for pointless rewrites', async () => {
  const { p, state } = await run({ change(input, _task, result) {
    if (input.role === 'claude' && ['cross_review', 'review'].includes(input.phase)) {
      result.verdict = 'disagreement';
      result.rationale = 'A slower schedule trades coverage for depth.';
    }
  } });
  expect(p.steps.filter(s => s.phase === 'cross_review')).toHaveLength(4);
  expect(p.documents).toHaveLength(1);
  expect(state.state).toBe('completed_disagreement');
  expect(p.revisionStop).toMatch(/disagree/);
});

it('caps an evolving dispute at ten paired rounds and preserves all material objections', async () => {
  const { calls, p } = await run({ change(input, task, result) {
    if (input.phase === 'cross_review') challenge(result, task.round);
  } });
  expect(calls.filter(c => c.phase === 'cross_review')).toHaveLength(20);
  expect(p.debateStop).toMatch(/10 challenge rounds/);
  expect(new Set(p.documents[0]!.dispositions.map(d => d.objectionId)).size).toBe(20);
  expect(p.reviews).toHaveLength(2);
}, 30_000);

it('checks every rewrite, preserving unresolved feedback after ten changing requests', async () => {
  const { calls, state, p, markdown } = await run({ alwaysReject: true, change(input, task, result) {
    if (input.phase === 'review' && input.role === 'claude') challenge(result, task.document.number);
  } });
  expect(calls).toHaveLength(37);
  expect(p.documents).toHaveLength(11);
  expect(p.reviews).toHaveLength(22);
  expect(state.state).toBe('completed_disagreement');
  expect(p.revisionStop).toMatch(/10 revisions/);
  expect(markdown()).toContain(p.revisionStop);
  expect(markdown()).toContain('Session 11 exceeds the available time.');
  expect(markdown()).toContain('Shorten the session.');
}, 30_000);

it('leaves one author call unspent when ten rounds and eight rewrites leave too little for both reviews', async () => {
  const { calls, state, p } = await run({ alwaysReject: true, change(input, task, result) {
    if (input.phase === 'cross_review') challenge(result, task.round);
    if (input.phase === 'review' && input.role === 'claude') challenge(result, task.document.number);
  } });
  expect(calls.filter(c => c.role === 'codex')).toHaveLength(29);
  expect(calls.filter(c => c.role === 'claude')).toHaveLength(20);
  expect(state.budgets.provider.codex.consumed).toBe(29);
  expect(state.budgets.provider.claude.consumed).toBe(20);
  expect(p.documents).toHaveLength(9);
  expect(p.reviews).toHaveLength(18);
  expect(p.reviews.slice(-2).every(r => r.revision === p.documents.at(-1)?.revision)).toBe(true);
  expect(state.actions[0]?.kind).toBe('budget_exhausted');
  expect(state.actions[0]?.actions).toContain('Keep partial result');
  expect(state.completedAt).toBeNull();
}, 60_000);

it.each([
  { budgets: { combined: 7 }, expected: 7 },
  { budgets: { perProvider: 5 }, expected: 9 },
  { budgets: { combined: 10 }, expected: 9 },
  { budgets: { combined: 60 }, maxCalls: 7, expected: 7 },
])('reserves synthesis and both reviews before another pair with $budgets', async ({ expected, ...options }) => {
  const { calls, p } = await run({ ...options, change(input, task, result) {
    if (input.phase === 'cross_review') challenge(result, task.round);
  } });
  expect(calls).toHaveLength(expected);
  expect(calls.slice(-3).map(c => c.phase)).toEqual(['synthesis', 'review', 'review']);
  expect(p.debateStop).toMatch(/budget/);
  expect(p.status).toBe('ready');
});

it.each([
  { maxDurationMinutes: 40, preflightMinutes: 0 },
  // A second pair would finish at minute 45 without preflight, but at 49 with it.
  { maxDurationMinutes: 47, preflightMinutes: 4 },
])('reserves the draft and reviews within $maxDurationMinutes minutes including $preflightMinutes minutes of preflight', async options => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const start = Date.now();
    const { calls, p } = await run({ ...options, change(input, task, result) {
      vi.advanceTimersByTime(5 * 60_000);
      if (input.phase === 'cross_review') challenge(result, task.round);
    } });
    expect(calls.map(c => c.phase)).toEqual(['proposal', 'proposal', 'cross_review', 'cross_review', 'synthesis', 'review', 'review']);
    expect(Date.now() - start).toBe((options.preflightMinutes + 35) * 60_000);
    expect(p.debateStop).toMatch(/Reserved time/);
    expect(p.status).toBe('ready');
  } finally {
    vi.useRealTimers();
  }
});

it('charges a malformed optional reply but never spends a final review on its repair', async () => {
  const { calls, p } = await run({ budgets: { combined: 9 }, change(input, task, result) {
    if (input.phase !== 'cross_review') return;
    challenge(result, task.round);
    if (task.round === 2 && input.role === 'claude') result.objections = [];
  } });
  expect(calls).toHaveLength(9);
  expect(p.attempts).toHaveLength(9);
  expect(p.attempts?.some(a => a.repairOf)).toBe(false);
  expect(p.steps.filter(s => s.phase === 'output_rejected')).toHaveLength(1);
  expect(p.steps.filter(s => s.phase === 'cross_review')).toHaveLength(3);
  expect(p.documents[0]?.dispositions).toHaveLength(3);
  expect(p.debateStop).toMatch(/budget/);
  expect(p.reviews).toHaveLength(2);
});

it('records exactly one repair when the tenth call fits beside the final reviews', async () => {
  let malformed = true;
  const { calls, p } = await run({ budgets: { combined: 10 }, change(input, task, result) {
    if (input.phase !== 'cross_review') return;
    challenge(result, task.round);
    if (input.key === '0|cross:claude:2' && malformed) {
      malformed = false;
      result.objections = [];
    }
  } });
  expect(calls).toHaveLength(10);
  const rejected = p.steps.find(s => s.phase === 'output_rejected')!;
  const repairs = p.attempts!.filter(a => a.repairOf);
  expect(repairs).toHaveLength(1);
  expect(repairs[0]).toMatchObject({ role: 'claude', key: '0|cross:claude:2', repairOf: rejected.attemptId });
  expect(p.steps.find(s => s.key === '0|cross:claude:2')?.attemptId).toBe(repairs[0]!.id);
  expect(p.reviews).toHaveLength(2);
});

it('keeps quick review to one pair and a single automatic correction', async () => {
  const { calls, p, state } = await run({ profile: 'quick', alwaysReject: true });
  expect(calls).toHaveLength(10);
  expect(p.documents).toHaveLength(2);
  expect(p.debateStop).toBeUndefined();
  expect(state.state).toBe('completed_disagreement');
  expect(state.actions).toHaveLength(0);
});
