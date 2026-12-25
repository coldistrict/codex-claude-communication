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
  { value: 'opus', resolvedModel: 'claude-opus-5-6', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
];
const models = { codex: { model: 'gpt-5.6-luna', effort: 'high' as const }, claude: { model: 'opus[1m]', effort: 'medium' as const } };
const extraHigh = {
  codex: { model: 'gpt-6.3-astra', effort: 'xhigh' },
  claude: { model: 'claude-fable-5-2', effort: 'xhigh' },
} as const;
const opus56 = { ...extraHigh, claude: { model: 'claude-opus-5-6', effort: 'xhigh' } } as const;
afterEach(() => vi.restoreAllMocks());

describe('per-run planning models', () => {
  it('matches Opus 5.6 through its wire ID without accepting a different model or effort', () => {
    const selection = opus56.claude;
    const row = claudeRows[2]!;
    expect(resolvePlanningProfile('claude', selection, [
      { ...row, value: 'default', resolvedModel: 'claude-opus-5-5' }, row,
    ])).toEqual({ model: selection.model, effortValue: 'xhigh' });
    for (const unavailable of [
      { ...row, value: selection.model, resolvedModel: 'claude-opus-5-5' },
      { ...row, hidden: true },
      { ...row, supportsEffort: false },
      { ...row, supportedEffortLevels: ['high'] },
    ]) {
      expect(() => resolvePlanningProfile('claude', selection, [unavailable])).toThrow(/UNAVAILABLE:claude/);
    }
  });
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
    const extraId = coordinator.createRun({ goal: 'Test Extra High', planningModels: opus56 }, true);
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
    expect(reopened.projection(extraId).goal?.planningModels).toEqual(opus56);
    expect(reopened.verifyHashChain(extraId).ok).toBe(true);
    expect(reopened.verifyHashChain(id).ok).toBe(true);
    reopened.close();
  });
  it('blocks both providers before a turn when Opus 5.6 cannot run at the requested effort', async () => {
    const ok = { ok: true, billing: { route: 'subscription_allowance' } } as any;
    vi.spyOn(CodexAppServerClient.prototype, 'metadataPreflight').mockResolvedValue(ok);
    vi.spyOn(ClaudeAgentAdapter.prototype, 'metadataPreflight').mockResolvedValue(ok);
    vi.spyOn(CodexAppServerClient.prototype, 'listModels').mockResolvedValue(codexRows);
    const catalog = vi.spyOn(ClaudeAgentAdapter.prototype, 'listModels');
    vi.spyOn(CodexAppServerClient.prototype, 'close').mockResolvedValue();
    const codex = vi.spyOn(CodexAppServerClient.prototype, 'runBurst').mockRejectedValue(new Error('unexpected turn'));
    const claude = vi.spyOn(ClaudeAgentAdapter.prototype, 'startBurst').mockRejectedValue(new Error('unexpected turn'));
    const row = claudeRows[2]!;
    for (const invalid of [
      { ...row, value: opus56.claude.model, resolvedModel: 'claude-opus-5-5' },
      { ...row, hidden: true },
      { ...row, supportedEffortLevels: ['high'] },
    ]) {
      catalog.mockResolvedValue([invalid]);
      const port = realPlanningPort({ codexBinary: '/unused', models: opus56, environment: {} }, tmpdir());
      await expect(port.call({ role: 'codex', signal: new AbortController().signal } as any)).rejects.toThrow(/UNAVAILABLE:claude/);
      await port.close();
    }
    expect(codex).not.toHaveBeenCalled();
    expect(claude).not.toHaveBeenCalled();
  });
  it.each([
    { selected: models, claudeModel: 'claude-opus-5[1m]' },
    { selected: extraHigh, claudeModel: extraHigh.claude.model },
    { selected: opus56, claudeModel: opus56.claude.model },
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

it.each(["catalog", "thread"])("blocks dispatch on a limit notification during %s setup", async (point) => {
  const codex = CodexAppServerClient.prototype;
  const ok = { ok: true, billing: { route: "subscription_allowance", authenticatedBy:"chatgpt" } } as any;
  const notify = (client: any) => client.options.onNotification({
    method:"account/rateLimits/updated", params:{ rateLimits:{primary:{usedPercent:100}} }
  });
  vi.spyOn(codex, "metadataPreflight").mockImplementation(async function(this: any) {
    this.billing = ok.billing;
    return ok;
  });
  vi.spyOn(ClaudeAgentAdapter.prototype, "metadataPreflight").mockResolvedValue({
    ...ok,billing:{ ...ok.billing,authenticatedBy:"claude.ai" }
  });
  vi.spyOn(ClaudeAgentAdapter.prototype, "listModels").mockResolvedValue(claudeRows);
  vi.spyOn(codex, "listModels").mockImplementation(async function(this: any){
    if(point==="catalog")notify(this);
    return codexRows;
  });
  vi.spyOn(codex,"ensureProject").mockResolvedValue({id:"p"} as any);
  const setup = vi.spyOn(codex,"startOrResumeThread").mockImplementation(async function(this: any){
    if(point==="thread")notify(this);
    return {thread:{id:"t",projectId:"p",model:opus56.codex.model}};
  });
  const requests=vi.spyOn(codex as any,"request").mockResolvedValue({});
  vi.spyOn(codex,"close").mockResolvedValue();
  const port=realPlanningPort({codexBinary:"/unused",environment:{},models:opus56,subscriptionOnly:true},tmpdir(),"deep");
  const signal=new AbortController().signal;
  try{
    await expect(port.call({role:"codex",phase:"review",key:"respond:codex",runId:"test",schema:{},prompt:"test",signal,
      authorization:{kind:"council",runId:"test",providers:["codex"],id:"attempt_12345678-0000-0000-0000-000000000000",recordedAt:new Date().toISOString(),council:{signal,deadline:Date.now()+5000}}})).rejects.toThrow("CODEX_SUBSCRIPTION_LIMIT_OR_SPEND_CONTROL");
    expect(setup).toHaveBeenCalledTimes(point==="catalog"?0:1);
    expect(requests.mock.calls.map(([method])=>method)).not.toContain("turn/start");
  }finally{await port.close();}
});
