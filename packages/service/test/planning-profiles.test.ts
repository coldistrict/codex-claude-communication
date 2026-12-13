import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { EventStore } from '@collab/kernel';
import { Coordinator, type CreateRunInput } from '../src/coordinator.ts';

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'duet-limits-')));
  const store = new EventStore(join(root, 'state.sqlite'));
  const coordinator = new Coordinator(store, { codexBinary: '/unused' });
  onTestFinished(async () => {
    await coordinator.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  // Defer every run. Only the input, event recording and replay paths run here.
  const create = (options: Partial<CreateRunInput>) =>
    coordinator.createRun({ goal: 'Review a plan', ...options }, true);
  return { root, store, create };
}

it('records the effective profile and limits even when the numeric fields are left blank', () => {
  const { store, create } = setup();
  for (const [profile, perProvider, combined, maxDurationMinutes] of [
    ['standard', 9, 16, 12], ['quick', 6, 10, 10], ['deep', 30, 60, 120],
  ] as const) {
    const id = create({
      ...(profile === 'standard' ? {} : { planningProfile: profile }),
      stopConditions: { maxDurationMinutes: null },
    });
    store.rebuildAllProjections();
    expect(store.projection(id).goal).toMatchObject({
      planningProfile: profile, usefulWorkBudget: { perProvider, combined },
      stopConditions: { maxDurationMinutes }, authority: { permissionPreset: 'read_only' },
    });
    expect(store.verifyHashChain(id).ok).toBe(true);
  }
});

it('keeps custom limits local to one run when the same project is reused', () => {
  const { create, store } = setup();
  const first = create({
    planningProfile: 'deep', budgets: { perProvider: 5, combined: 8 },
    stopConditions: { maxDurationMinutes: 4 },
  });
  const next = create({ projectRunId: first });
  expect(store.projection(first).goal).toMatchObject({
    planningProfile: 'deep', usefulWorkBudget: { perProvider: 5, combined: 8 },
    stopConditions: { maxDurationMinutes: 4 },
  });
  expect(store.projection(next).goal).toMatchObject({
    planningProfile: 'standard', usefulWorkBudget: { perProvider: 9, combined: 16 },
    stopConditions: { maxDurationMinutes: 12 },
  });
});

it('enforces the combined cap even if a caller bypasses the stage scheduler', () => {
  const { store, create } = setup();
  const runId = create({ planningProfile: 'deep', budgets: { combined: 7 } });
  const charge = (index: number) => store.append({
    runId, actor: 'coordinator', type: 'work_claimed', idempotencyKey: `claim-${index}`,
    payload: { role: index % 2 ? 'claude' : 'codex', chargeBudget: true },
  });
  for (let i = 0; i < 7; i++) charge(i);
  expect(() => charge(7)).toThrow('Useful-work burst budget is exhausted');
  expect(() => store.append({
    runId, actor: 'user', type: 'budget_extended', idempotencyKey: 'extra',
    payload: { role: 'codex', units: 1 },
  })).toThrow('PLANNING_EXTENSION_INVALID');
  store.rebuildAllProjections();
  expect(store.projection(runId).budgets.provider).toMatchObject({
    codex: { consumed: 4, limit: 30 }, claude: { consumed: 3, limit: 30 },
  });
});

it('rejects invalid or unsafe limits before allocating a project or recording a goal', () => {
  const { root, create, store } = setup();
  for (const profile of ['constructor', 'extended', '__proto__', null, ['deep']]) {
    expect(() => create({ planningProfile: profile } as CreateRunInput)).toThrow('INVALID_PLANNING_PROFILE');
  }
  for (const budgets of [{ combined: 61 }, { combined: 7.5 }, { perProvider: 31 }, { perProvider: NaN }]) {
    expect(() => create({ planningProfile: 'deep', budgets })).toThrow('INVALID_WORK_BUDGET');
  }
  for (const budgets of [{ combined: 6 }, { perProvider: 3 }]) {
    expect(() => create({ budgets })).toThrow('PLANNING_BUDGET_TOO_SMALL');
  }
  for (const maxDurationMinutes of [0, 121, Infinity]) {
    expect(() => create({ stopConditions: { maxDurationMinutes } })).toThrow('INVALID_MAX_DURATION_MINUTES');
  }
  expect(() => create({ workflow: 'execution', planningProfile: 'deep', workspace: root })).toThrow('INVALID_PLANNING_PROFILE');
  expect(() => create({ workflow: 'execution', budgets: { combined: 60 }, workspace: root })).toThrow('INVALID_WORK_BUDGET');
  expect(store.listRunIds()).toHaveLength(0);
  expect(existsSync(join(root, 'projects'))).toBe(false);
});
