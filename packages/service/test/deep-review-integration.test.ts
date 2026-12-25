import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { PlanningObjection, PlanningReview, PlanningEvidence } from '@collab/contracts';
import { EventStore } from '@collab/kernel';
import { exportRun } from '@collab/migration';
import { Coordinator, type CreateRunInput } from '../src/coordinator.ts';
import type { PlanningCall, PlanningPort } from '../src/planning-runner.ts';
import { fixtureDocument, fixturePort } from './planning-fixture.ts';

// The real coordinator, store and exporter run against temporary files. Only the
// providers are replaced. Use the same objection ID across rounds and providers.
const requirements = ['Give a recovery test.'];
// Each provider reply writes and verifies multiple real SQLite events.
const integrationTimeout = 20_000;
const proposal = {
  codex: 'Stop the worker on expiry.',
  claude: 'Persist the last eligible edit before grading.',
};
const exchanges = {
  codex: ['A late save might replace the frozen attempt.', 'A failed write needs an explicit interruption.'],
  claude: ['Stopping a worker cannot undo a committed grade.', 'A restart could enqueue a duplicate grade.'],
};
const corrections = [
  'Simulate a clock change.',
  'Kill the process before the save commits.',
  'Replay an old completion callback after restart.',
];
const packet = (call: PlanningCall) => JSON.parse(call.prompt.split('\n\n').at(-1)!);
type Feedback = Pick<PlanningReview, 'objections'>;

interface Scenario {
  requests?: readonly string[];
  newObjection?: string;
  budgets?: CreateRunInput['budgets'];
  intercept?: (call: PlanningCall) => Promise<string | void>;
  sources?: Record<string, string>;
}

function respond(call: PlanningCall, { requests = [], newObjection }: Scenario) {
  const { task, userAnswers } = packet(call);
  const draft = fixtureDocument('Freeze the eligible attempt, then grade once. Force a restart to check recovery.', requirements);
  draft.title = 'Timed submission review';
  draft.nextSteps = ['Replay the submission after a restart and assert a single grade.'];
  if (call.phase === 'proposal') return { ...draft, body: proposal[call.role] };
  if (call.phase === 'synthesis' || call.phase === 'revision') {
    const reviews: Feedback[] = task.previous && !task.clarified
      ? task.reviews
      : task.crossReviews.map((step: { output: Feedback }) => step.output);
    draft.dispositions = reviews.flatMap(r => r.objections.map(o => ({
      objectionId: o.id, disposition: 'addressed' as const, reason: o.correction,
    })));
    draft.body = [task.previous?.body ?? draft.body, ...draft.dispositions.map(d => d.reason)].join(' ');
    // Simulate an author omitting the new objection ID until the validator
    // explicitly requests a repair. The old draft already has dispositions.
    if (task.clarified && !call.prompt.includes('DOCUMENT_DROPPED_CROSS_REVIEW')) draft.dispositions = [];
    return draft;
  }
  const round = task.round ?? 1;
  const issue = call.phase === 'review'
    ? call.role === 'claude' && requests[task.document.number - 1]
    : userAnswers.length
      ? round === 1 && call.role === 'codex' && newObjection
      : exchanges[call.role][round - 1];
  const objections: PlanningObjection[] = issue ? [{
    id: 'O1', severity: 'material', issue, correction: `Verify recovery. ${issue}`, evidenceIds: ['E1'],
  }] : [];
  return {
    verdict: issue ? 'revision_requested' : 'approved', rationale: issue || 'Recovery is now testable.',
    objections, conditions: draft.conditions,
  };
}

function start(options: Scenario = {}) {
  const { budgets, intercept, sources = {} } = options;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'duet-review-')));
  const workspace = join(root, 'practice');
  mkdirSync(workspace);
  for (const [name, text] of Object.entries(sources)) writeFileSync(join(workspace, name), text);
  const calls: PlanningCall[] = [];
  const newStore = () => new EventStore(join(root, 'state.sqlite'));
  let store = newStore();
  const newCoordinator = () => new Coordinator(store, {
    codexBinary: '/unused',
    planning: {
      portFactory: (): PlanningPort => ({
        ...fixturePort(),
        async call(input) {
          calls.push(input);
          const question = await intercept?.(input);
          const output = question ? { question, result: null } : { question: '', result: respond(input, options) };
          return { output, usage: { input: 50, cachedInput: 5, output: 10, reasoning: 0 } };
        },
      }),
    },
  });
  let coordinator = newCoordinator();
  onTestFinished(async () => {
    await coordinator.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const id = coordinator.createRun({
    goal: 'Challenge the timer design and identify recovery failures.', workspace,
    workflow: 'planning', planningProfile: 'deep', completionEvidence: requirements,
    attachmentPaths: Object.keys(sources), ...(budgets ? { budgets } : {}),
  });
  const projection = () => store.projection(id);
  async function settled() {
    await vi.waitFor(() => {
      const p = projection();
      expect(Boolean(p.completedAt || p.actions.length)).toBe(true);
    }, { interval: 10, timeout: integrationTimeout - 1000 });
    return projection();
  }
  return {
    calls, id, root, workspace, settled, get store() { return store; },
    async restart() {
      await coordinator.shutdown();
      store.close();
      store = newStore();
      store.rebuildAllProjections();
      coordinator = newCoordinator();
    },
    async decide(label: string, details?: string) {
      await coordinator.decideAction(id, projection().actions[0]!.id, label, details);
      return settled();
    },
  };
}

it('delivers both sides of each previous round, preserves distinct objections and rechecks every revision', async () => {
  // Keep an entire plan above the old 64 KB cap in one file throughout the run.
  const sources = { 'Fable-review.md': 'Draft history.\n'.repeat(3600) + 'Deadline policy.\n'.repeat(2000) };
  const f = start({ requests: corrections, sources });
  const run = await f.settled();
  expect(run.state, JSON.stringify(run.actions)).toBe('completed_consensus');
  expect(run.goal?.authority.writableRoots).toEqual([]);
  expect(run.goal?.usefulWorkBudget).toMatchObject({ perProvider: 30, combined: 60 });
  expect(run.goal?.stopConditions?.maxDurationMinutes).toBe(120);
  const planning = run.planning!;
  expect(f.calls).toHaveLength(20); // 2 proposals + 6 replies + 4 documents with two reviews each
  for (const call of f.calls) {
    const { task, evidence } = packet(call);
    expect(evidence.slice(2).map((e: PlanningEvidence) => e.source)).toEqual(Object.keys(sources));
    Object.values(sources).forEach((source, i) => expect(evidence[i + 2].content === source).toBe(true));
    if (call.phase === 'proposal') expect(task).toBeNull();
    if (call.phase === 'review') {
      const previous = planning.documents[task.document.number - 2];
      expect(task.priorReviews).toEqual(planning.reviews.filter(r => r.revision === previous?.revision));
      expect(task.crossReviews).toHaveLength(6);
    }
    if (call.phase !== 'cross_review') continue;
    const peer = call.role === 'codex' ? 'claude' : 'codex';
    expect(task.peer.body).toBe(proposal[peer]);
    const round = task.round ?? 1;
    if (round > 1) {
      expect(task.own.body).toBe(proposal[call.role]);
      expect(task.history).toHaveLength(2 * (round - 1));
      for (const role of ['codex', 'claude'] as const) {
        for (let i = 1; i < round; i++) {
          expect(task.history).toContainEqual(expect.objectContaining({
            role, round: i, output: expect.objectContaining({ rationale: exchanges[role][i - 1] }),
          }));
        }
      }
    }
  }
  const dispositions = planning.documents[0]!.dispositions.map(d => d.objectionId);
  expect(new Set(dispositions).size).toBe(4);
  expect(planning.documents).toHaveLength(4);
  for (const doc of planning.documents) {
    expect(planning.reviews.filter(r => r.revision === doc.revision).map(r => r.reviewer)).toEqual(['codex', 'claude']);
  }
  expect(planning.steps.filter(s => s.phase === 'usage')).toHaveLength(f.calls.length);
  await f.restart();
  expect(f.store.projection(f.id).planning).toEqual(planning);
  expect(f.store.verifyHashChain(f.id).ok).toBe(true);
  const dest = join(f.root, 'export');
  exportRun(f.store, f.id, dest);
  const text = readFileSync(join(dest, 'document.md'), 'utf8');
  for (const test of corrections) expect(text).toContain(test);
  expect(readdirSync(f.workspace).sort()).toEqual(Object.keys(sources));
  for (const [name, original] of Object.entries(sources)) expect(readFileSync(join(f.workspace, name), 'utf8')).toBe(original);
}, integrationTimeout);

it('resumes only the unfinished half-round after a restart and charges the failed call against the saved limit', async () => {
  let fail = true;
  const f = start({
    budgets: { combined: 10 },
    async intercept(call) {
      if (call.key === '0|cross:claude:2' && fail) {
        fail = false;
        throw new Error('Temporary interruption');
      }
    },
  });
  const paused = await f.settled();
  expect(paused.actions[0]?.actions).toContain('Retry collaboration');
  await f.restart();
  const run = await f.decide('Retry collaboration');
  expect(run.state, JSON.stringify(run.actions)).toBe('completed_consensus');
  expect(f.calls.map(c => c.key)).toEqual([
    '0|proposal:codex', '0|proposal:claude', '0|cross:codex', '0|cross:claude',
    '0|cross:codex:2', '0|cross:claude:2', '0|cross:claude:2',
    '0|document:1', '0|review:1:codex', '0|review:1:claude',
  ]);
  expect(run.budgets.provider.codex.consumed + run.budgets.provider.claude.consumed).toBe(10);
  expect(run.planning?.documents[0]?.dispositions).toHaveLength(4);
}, integrationTimeout);

it('isolates debate history by clarification, even when the answer arrives midway through a round', async () => {
  const f = start({
    async intercept(call) {
      if (call.key === '0|cross:claude:2') return 'What happens after reboot?';
    },
  });
  const question = await f.settled();
  expect(question.actions[0]?.actions).toContain('Answer');
  const answer = 'Invalidate the timer after reboot.';
  const run = await f.decide('Answer', answer);
  expect(run.state, JSON.stringify(run.actions)).toBe('completed_consensus');
  const fresh = f.calls.filter(call => call.key.startsWith('1|'));
  expect(fresh).toHaveLength(7);
  for (const call of fresh) {
    expect(call.prompt).toContain(answer);
    for (const stale of [...exchanges.codex, ...exchanges.claude]) expect(call.prompt).not.toContain(stale);
  }
  expect(run.planning?.reviews.every(r => r.contextVersion === 1)).toBe(true);
  expect(run.planning?.documents[0]?.dispositions).toEqual([]);
}, integrationTimeout);

it('revises the saved document for a new objection after a clarification during final review', async () => {
  const newObjection = 'A server clock is unavailable in offline mode.';
  const f = start({
    newObjection,
    async intercept(call) {
      if (call.key === '0|review:1:claude') return 'Does the timer need to work offline?';
    },
  });
  const question = await f.settled();
  expect(question.actions[0]?.actions).toContain('Answer');
  const run = await f.decide('Answer', 'Yes, while disconnected too.');
  expect(run.state, JSON.stringify(run.actions)).toBe('completed_consensus');
  const fresh = f.calls.filter(call => call.key.startsWith('1|'));
  expect(fresh.filter(call => call.phase === 'cross_review')).toHaveLength(4);
  const rewrites = fresh.filter(call => call.phase === 'revision');
  expect(rewrites).toHaveLength(2);
  expect(packet(rewrites[0]!).task).toMatchObject({ clarified: true, reviews: [], previous: { number: 1 } });
  expect(rewrites[1]?.prompt).toContain('DOCUMENT_DROPPED_CROSS_REVIEW');
  const last = run.planning!.documents.at(-1)!;
  expect(last.number).toBe(2);
  expect(last.dispositions).toHaveLength(1);
  expect(last.dispositions[0]?.reason).toContain(newObjection);
  expect(fresh.filter(call => call.phase === 'review').map(call => packet(call).task.document.revision))
    .toEqual([last.revision, last.revision]);
}, integrationTimeout);

it('requires a fresh draft after clarification even if the estimate exceeds the remaining time', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const f = start({
      newObjection: 'Offline submissions require a restart check.',
      async intercept(call) {
        if (call.key === '0|review:1:claude') return 'Should this work offline?';
        // The pre-answer draft is stale. A slow new proposal leaves only one
        // minute, which still permits the mandatory redraft and fast reviews.
        if (call.key === '1|proposal:codex') vi.advanceTimersByTime(119 * 60_000);
      },
    });
    const question = await f.settled();
    expect(question.actions[0]?.actions).toContain('Answer');
    const run = await f.decide('Answer', 'Yes, include offline submissions.');
    expect(run.state, JSON.stringify(run.actions)).toBe('completed_consensus');
    expect(run.planning?.debateStop).toMatch(/Reserved time/);
    expect(run.planning?.documents).toHaveLength(2);
    expect(run.planning?.documents.at(-1)?.body).toContain('Offline submissions');
    expect(run.planning?.reviews.slice(-2).map(r => r.contextVersion)).toEqual([1, 1]);
  } finally {
    vi.useRealTimers();
  }
}, integrationTimeout);

it('keeps a repeated late objection visible when the author reports it fixed and the other reviewer approves', async () => {
  const issue = 'The restart still resets the deadline.';
  const f = start({ requests: [corrections[0]!, issue, issue] });
  const run = await f.settled();
  expect(run.state, JSON.stringify(run.actions)).toBe('completed_disagreement');
  const planning = run.planning!;
  expect(planning.documents).toHaveLength(3);
  expect(planning.revisionStop).toBeTruthy();
  expect(planning.agreement).toBe('disagreed');
  expect(planning.issues.join(' ')).toContain(issue);
  expect(planning.reviews.slice(-2).map(r => r.verdict)).toEqual(['approved', 'revision_requested']);
  const dest = join(f.root, 'export');
  exportRun(f.store, f.id, dest);
  expect(readFileSync(join(dest, 'document.md'), 'utf8')).toContain(`claude: ${issue}`);
}, integrationTimeout);

it('keeps a reviewed draft when earlier durations leave too little time for a rewrite and reviews', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const f = start({
      requests: corrections,
      async intercept(call) {
        if (call.key === '0|cross:claude:2') vi.advanceTimersByTime(119 * 60_000);
      },
    });
    const run = await f.settled();
    expect(run.state).toBe('completed_disagreement');
    expect(run.planning?.revisionStop).toContain('time limit');
    expect(run.planning?.documents).toHaveLength(1);
    expect(run.planning?.reviews).toHaveLength(2);
    expect(run.planning?.issues.join(' ')).toContain(corrections[0]!);
    expect(f.calls.some(c => c.phase === 'revision')).toBe(false);
  } finally {
    vi.useRealTimers();
  }
}, integrationTimeout);

it('preserves the last complete pair of reviews when a revision hits the time limit', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const minute = 60_000;
    const f = start({
      requests: corrections,
      async intercept(call) {
        // A single unexpected stall can still exceed the estimate.
        if (call.key === '0|document:3') vi.advanceTimersByTime(121 * minute);
      },
    });
    const paused = await f.settled();
    expect(paused.actions[0]?.title).toBe('Planning time limit reached');
    expect(f.calls.at(-1)?.key).toBe('0|document:3');
    expect(f.calls.at(-1)?.signal.aborted).toBe(true);
    expect(paused.planning?.documents).toHaveLength(2);
    expect(paused.planning?.reviews).toHaveLength(4);
    expect(paused.planning?.issues.join(' ')).toContain(corrections[1]!);
    const count = f.calls.length;
    const kept = await f.decide('Keep partial result');
    expect(kept.state).toBe('completed_disagreement');
    expect(kept.actions).toEqual([]);
    expect(f.calls).toHaveLength(count);
  } finally {
    vi.useRealTimers();
  }
}, integrationTimeout);
