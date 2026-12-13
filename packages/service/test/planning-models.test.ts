import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeAgentAdapter, CodexAppServerClient } from '@collab/adapters';
import { EventStore } from '@collab/kernel';
import { Coordinator } from '../src/coordinator.ts';
import { realPlanningPort } from '../src/planning-runner.ts';
import { resolvePlanningProfile } from '../src/planning-models.ts';

const codexRows = [
  { model: 'gpt-6-astra', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
  { model: 'gpt-5.6-luna', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
  { model: 'gpt-6.3-astra', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }] },
];
const claudeRows = [
  { value: 'opus[1m]', resolvedModel: 'claude-opus-5[1m]', supportedEffortLevels: ['medium', 'high'] },
  { value: 'claude-fable-5-2', resolvedModel: 'claude-fable-5-2', supportedEffortLevels: ['medium', 'high', 'xhigh'] },
];
const models = { codex: { model: 'gpt-5.6-luna', effort: 'high' as const }, claude: { model: 'opus[1m]', effort: 'medium' as const } };
const extraHigh = {
  codex: { model: 'gpt-6.3-astra', effort: 'xhigh' },
  claude: { model: 'claude-fable-5-2', effort: 'xhigh' },
} as const;
afterEach(() => vi.restoreAllMocks());

describe('per-run planning models', () => {
  it('resolves the selected model instead of the provider default, including Claude catalog aliases', () => {
    expect(resolvePlanningProfile('codex', models.codex, codexRows)).toEqual({ model: 'gpt-5.6-luna', effortValue: 'high' });
    expect(resolvePlanningProfile('claude', models.claude, claudeRows)).toEqual({ model: 'claude-opus-5[1m]', effortValue: 'medium' });
    expect(resolvePlanningProfile('codex', { model: 'default', effort: 'medium' }, codexRows).model).toBe('gpt-6-astra');
  });
  it('rejects unavailable, hidden, and unsupported-effort choices without a fallback', () => {
    expect(() => resolvePlanningProfile('codex', { model: 'missing', effort: 'high' }, codexRows)).toThrow('MODEL_UNAVAILABLE');
    expect(() => resolvePlanningProfile('codex', models.codex, [{ ...codexRows[1], hidden: true }])).toThrow('MODEL_UNAVAILABLE');
    expect(() => resolvePlanningProfile('codex', { ...models.codex, effort: 'medium' }, codexRows)).toThrow('EFFORT_UNAVAILABLE');
    expect(() => resolvePlanningProfile('claude', models.claude, [])).toThrow('MODEL_UNAVAILABLE');
  });
  it('checks Extra High on the actual default row and never substitutes a higher-capability model', () => {
    const requested = { model: 'default', effort: 'xhigh' } as const;
    const opus = { value: 'default', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['high', 'xhigh'] };
    expect(resolvePlanningProfile('codex', requested, [{ ...codexRows[2], isDefault: true }])).toEqual({
      model: extraHigh.codex.model, effortValue: 'xhigh',
    });
    expect(resolvePlanningProfile('claude', requested, [opus])).toEqual({ model: 'claude-opus-5-5', effortValue: 'xhigh' });
    expect(() => resolvePlanningProfile('codex', requested, codexRows)).toThrow('PLANNING_EFFORT_UNAVAILABLE:codex');
    expect(() => resolvePlanningProfile('claude', requested, [
      { ...opus, supportedEffortLevels: ['high'] }, ...claudeRows,
    ])).toThrow('PLANNING_EFFORT_UNAVAILABLE:claude');
    expect(() => resolvePlanningProfile('claude', requested, [{ ...claudeRows[1], value: 'default' }]))
      .toThrow('Fable requires an explicit selection');
    expect(() => resolvePlanningProfile('claude', extraHigh.claude, [
      { ...claudeRows[1], supportedEffortLevels: ['high'] },
    ])).toThrow('PLANNING_EFFORT_UNAVAILABLE:claude');
  });
  it('persists model selections through event replay and rejects malformed HTTP input before recording a goal', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'planning-models-')), 'events.sqlite');
    const store = new EventStore(file);
    const coordinator = new Coordinator(store, { codexBinary: '/unused' });
    const id = coordinator.createRun({ goal: 'Test models', planningModels: models }, true);
    const extraId = coordinator.createRun({ goal: 'Test Extra High', planningModels: extraHigh }, true);
    models.codex.model = 'changed-after-creation';
    expect(store.projection(id).goal?.planningModels?.codex?.model).toBe('gpt-5.6-luna');
    models.codex.model = 'gpt-5.6-luna';
    for (const bad of [null, [], { other: models.codex }, { codex: { model: '--bad', effort: 'high' } }, { codex: { model: 'gpt-5.6-luna', effort: 'ultra' } }]) {
      expect(() => coordinator.createRun({ goal: 'Invalid', planningModels: bad as any }, true)).toThrow('INVALID_PLANNING_MODELS');
    }
    store.close();
    const reopened = new EventStore(file);
    reopened.rebuildAllProjections();
    expect(reopened.projection(id).goal?.planningModels).toEqual(models);
    expect(reopened.projection(extraId).goal?.planningModels).toEqual(extraHigh);
    expect(reopened.verifyHashChain(extraId).ok).toBe(true);
    expect(reopened.verifyHashChain(id).ok).toBe(true);
    reopened.close();
  });
  it.each([
    { selected: models, claudeModel: 'claude-opus-5[1m]' },
    { selected: extraHigh, claudeModel: extraHigh.claude.model },
  ])('passes the exact requested effort to both adapters with $claudeModel and reports call identity', async ({ selected, claudeModel }) => {
    const ok = { ok: true, billing: { route: 'subscription_allowance' } } as any;
    vi.spyOn(CodexAppServerClient.prototype, 'metadataPreflight').mockResolvedValue(ok);
    vi.spyOn(ClaudeAgentAdapter.prototype, 'metadataPreflight').mockResolvedValue(ok);
    vi.spyOn(CodexAppServerClient.prototype, 'listModels').mockResolvedValue(codexRows);
    vi.spyOn(ClaudeAgentAdapter.prototype, 'listModels').mockResolvedValue(claudeRows);
    vi.spyOn(CodexAppServerClient.prototype, 'close').mockResolvedValue();
    const usage = { input: 50, cachedInput: 0, output: 10, reasoning: 0 };
    const codex = vi.spyOn(CodexAppServerClient.prototype, 'runBurst').mockResolvedValue({ text: '{}', usage } as any);
    const claude = vi.spyOn(ClaudeAgentAdapter.prototype, 'startBurst').mockResolvedValue({ text: '{}', usage } as any);
    const port = realPlanningPort({ codexBinary: '/unused', models: selected, environment: {} }, tmpdir());
    const input = { runId: 'test', phase: 'proposal', key: 'proposal', prompt: 'test', schema: {}, authorization: {}, signal: new AbortController().signal } as any;
    const resolvedClaude = { model: claudeModel, effort: selected.claude.effort };
    expect((await port.call({ ...input, role: 'codex' })).identity).toEqual(selected.codex);
    expect((await port.call({ ...input, role: 'claude' })).identity).toEqual(resolvedClaude);
    expect(codex).toHaveBeenCalledWith(expect.objectContaining({ ...selected.codex, executionProfile: 'planning', sandbox: 'read-only' }));
    expect(claude).toHaveBeenCalledWith(expect.objectContaining({ ...resolvedClaude, executionProfile: 'planning', readOnly: true }));
    await port.close();
    const unavailable = realPlanningPort({ codexBinary: '/unused', models: { codex: { model: 'missing', effort: 'high' } }, environment: {} }, tmpdir());
    await expect(unavailable.call({ ...input, role: 'codex' })).rejects.toThrow('MODEL_UNAVAILABLE');
    expect(codex).toHaveBeenCalledTimes(1);
    expect(claude).toHaveBeenCalledTimes(1);
    await unavailable.close();
  });
});

it('does not opt a default Claude selection into Fable', () => {
  const rows = [{ value: 'default', resolvedModel: 'claude-fable-5-2', supportedEffortLevels: ['medium'] }];
  expect(() => resolvePlanningProfile('claude', {model:'opus',effort:'medium'}, [{...rows[0],value:'opus'}])).toThrow('explicit selection');
  expect(() => resolvePlanningProfile('claude', {model:'default',effort:'medium'}, rows)).toThrow('explicit selection');
});
