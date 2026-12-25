import { describe,it,expect,onTestFinished,vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore, assessDocument, documentDigest, replay } from '@collab/kernel';
import { exportRun } from '@collab/migration';
import { Coordinator } from '../src/coordinator.ts';
import { normalizeClaimSupport, normalizeConditions, describePlanningFailure, repairHint } from '../src/planning-runner.ts';
import type { PlanningCall, PlanningOptions } from '../src/planning-runner.ts';
import { fixturePort } from './planning-fixture.ts';

function setup(options: Parameters<typeof fixturePort>[0] = {}, more: Partial<PlanningOptions> = {}) {
  const root=mkdtempSync(join(tmpdir(),'planning-regression-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const calls: PlanningCall[]=[];
  const store=new EventStore(join(root,'test.sqlite'));
  const coordinator=new Coordinator(store,{codexBinary:'/unused',planning:{portFactory:()=>fixturePort({...options,calls}),...more}});
  const id=coordinator.createRun({goal:'Create a practical learning plan from a rough goal.', completionEvidence:options?.conditions ?? []},true);
  const run=()=> (coordinator as any).planner().run(id);
  return {root,calls,store,coordinator,id,run};
}
async function settle(f: ReturnType<typeof setup>) {
  for(let i=0;i<200;i++) { const p=f.store.projection(f.id); if(p.completedAt || p.actions.length)return;await new Promise(r=>setTimeout(r,5)); }
  throw new Error('Fixture did not settle');
}
describe('planning workflow through the coordinator and event store (zero live calls)',()=>{
  it('creates a plan without a project; independently proposes, cross-reviews, then reviews exact content',async()=>{
    const f=setup();await f.run();const p=f.store.projection(f.id);
    expect(p.state).toBe('completed_consensus');expect(p.goal?.projectContext).toBe(null);expect(p.goal?.authority.writableRoots).toEqual([]);
    expect(f.calls.map(c=>c.phase)).toEqual(['proposal','proposal','cross_review','cross_review','synthesis','review','review']);
    const contexts=f.calls.slice(0,2).map(c=>JSON.parse(c.prompt.split('\n\n').at(-1)!));expect(contexts[0]).toEqual(contexts[1]);expect(contexts[0].task).toBeNull();
    expect(p.planning?.reviews.every(r=>r.revision===p.planning!.documents[0]!.revision)).toBe(true);f.store.close();
  });
  it('cannot complete successfully with an empty substantive result',async()=>{const f=setup({empty:true});await f.run();const p=f.store.projection(f.id);expect(p.completedAt).toBeNull();expect(p.actions[0]?.body).toContain('EMPTY');expect(p.planning?.documents).toHaveLength(0);f.store.close();});
  it('keeps failed required conditions visible even with both provider approvals',async()=>{const f=setup({unmet:true,conditions:['Use verified field evidence']},{maxRevisions:1});await f.run();const p=f.store.projection(f.id);expect(p.state).toBe('completed_disagreement');expect(p.planning?.fulfillment).toBe('unmet');expect(p.planning?.issues.join()).toContain('Use verified field evidence');f.store.close();});
  it('rejection produces a changed candidate and renewed reviews, invalidating prior approval',async()=>{const f=setup({reject:true});await f.run();const p=f.store.projection(f.id).planning!;expect(p.documents).toHaveLength(2);expect(p.documents[0]?.revision).not.toBe(p.documents[1]?.revision);expect(p.reviews).toHaveLength(4);expect(p.status).toBe('ready');const interim={...p,documents:p.documents,reviews:p.reviews.slice(0,2)};expect(assessDocument(interim,[]).agreement).toBe('pending');expect(p.documents[1]?.dispositions[0]?.objectionId).toBe('1:claude:time');f.store.close();});
  it('rejects a revision that only changes metadata',async()=>{const f=setup({reject:true,unchanged:true});await f.run();expect(f.store.projection(f.id).actions[0]?.body).toContain('UNCHANGED');expect(f.store.projection(f.id).completedAt).toBeNull();f.store.close();});
  it('preserves legitimate disagreement without inventing consensus or endless revision',async()=>{const f=setup({disagree:true});await f.run();const p=f.store.projection(f.id);expect(p.state).toBe('completed_disagreement');expect(p.planning?.reviews.find(r=>r.reviewer==='claude')?.rationale).toContain('preference tradeoff');expect(f.calls).toHaveLength(7);f.store.close();});
  it('a bounded extension addresses the issue in a new revision, then stops',async()=>{const f=setup({alwaysReject:true});await f.run();let p=f.store.projection(f.id);expect(p.planning?.documents).toHaveLength(2);const card=p.actions[0]!;await expect(f.coordinator.decideAction(f.id,card.id,'Extend budget','')).rejects.toThrow('DETAILS');await f.coordinator.decideAction(f.id,card.id,'Extend budget','Make the plan fit the two-session limit.');await settle(f);p=f.store.projection(f.id);expect(p.planning?.documents).toHaveLength(3);expect(p.state).toBe('completed_disagreement');expect(f.calls).toHaveLength(13);f.store.close();});
  it('routes clarification to a real card and resumes the same stage with the supplied answer',async()=>{const f=setup({clarify:true});await f.run();const card=f.store.projection(f.id).actions[0]!;expect(card.kind).toBe('needs_input');await expect(f.coordinator.decideAction(f.id,card.id,'Answer','')).rejects.toThrow('DETAILS');await f.coordinator.decideAction(f.id,card.id,'Answer','Two hours each week.');await settle(f);expect(f.store.projection(f.id).state).toBe('completed_consensus');expect(f.calls[1]?.prompt).toContain('Two hours each week.');expect(f.calls.filter(c=>c.phase==='proposal')).toHaveLength(3);f.store.close();});
  it('persists and exports readable documents with matching revision history',async()=>{const f=setup({reject:true});await f.run();const p=f.store.projection(f.id);const exported=exportRun(f.store,f.id,join(f.root,'export'));expect(exported.files.some(p=>p.endsWith('document.md'))).toBe(true);expect(readFileSync(join(f.root,'export/document.md'),'utf8')).toContain(p.planning!.documents.at(-1)!.body);expect(f.store.verifyHashChain(f.id).ok).toBe(true);f.store.close();const reopened=new EventStore(join(f.root,'test.sqlite'));reopened.rebuildAllProjections();expect(reopened.projection(f.id).planning).toEqual(p.planning);reopened.close();});
  it('blocks honestly when a provider is unavailable and permits cancellation',async()=>{const f=setup({unavailable:true});await f.run();expect(f.calls).toHaveLength(0);expect(f.store.projection(f.id).state).toBe('preflight_blocked');expect(f.store.projection(f.id).planning?.reviews).toHaveLength(0);await f.coordinator.cancelRun(f.id);expect(f.store.projection(f.id).state).toBe('cancelled');f.store.close();});
  it('snapshots selected project sources without changing them; rejects symlink escapes',async()=>{const f=setup();const source=join(f.root,'source');mkdirSync(source);writeFileSync(join(source,'README.md'),'# Source\nRead only original.');const id=f.coordinator.createRun({goal:'Plan using supplied project.',workspace:source},true);await(f.coordinator as any).planner().run(id);expect(readFileSync(join(source,'README.md'),'utf8')).toBe('# Source\nRead only original.');expect(f.store.projection(id).planning?.context.some(e=>e.source==='README.md')).toBe(true);symlinkSync('/etc/hosts',join(source,'escape.txt'));expect(()=>f.coordinator.createRun({goal:'Plan',workspace:source,attachmentPaths:['escape.txt']},true)).toThrow('OUTSIDE');f.store.close();});
  it('binds native Codex clarification to the user answer instead of an empty object',async()=>{const f=setup();const response=(f.coordinator as any).handleCodexServerRequest(f.id,{method:'item/tool/requestUserInput',params:{questions:[{id:'hours',question:'Hours per week?'}]}});const card=f.store.projection(f.id).actions[0]!;await f.coordinator.decideAction(f.id,card.id,'Answer','3');expect(await response).toEqual({answers:{hours:{answers:['3']}}});f.store.close();});
});

describe('planning failure and recovery boundaries',()=>{
  it.each([
    { reported: { model: 'other-model' }, error: 'PLANNING_REPORTED_MODEL_MISMATCH' },
    { reported: { model: 'test-model', effort: 'high' }, error: 'PLANNING_REPORTED_EFFORT_MISMATCH' },
  ])('preserves usage and blocks a conflicting response ($error)', async ({ reported, error }) => {
    const port = fixturePort();
    const f = setup({}, { portFactory: () => ({
      ...port,
      async call(input) {
        return { ...await port.call(input), identity: { model: 'test-model', effort: 'xhigh', reported } };
      },
    }) });
    await f.run();
    const p = f.store.projection(f.id);
    expect(p.actions[0]?.body).toContain(error);
    expect(p.planning?.steps.map(s => s.phase)).toEqual(['model_identity', 'usage']);
    expect(p.planning?.steps.at(-1)).toMatchObject({ responseReceived: true, usage: { output: 50 } });
    expect(p.planning?.attempts).toHaveLength(1);
    f.store.close();
  });

  it('distinguishes a failed call from a reply with no token data after replay', async () => {
    const port = fixturePort();
    const f = setup({}, { portFactory: () => ({
      ...port,
      async call(input) {
        if (input.role === 'claude') throw new Error('fixture provider failed');
        return { ...await port.call(input), usageComplete: false, usage: { input: 0, cachedInput: 0, output: 0, reasoning: 0 } };
      },
    }) });
    await f.run();
    f.store.rebuildAllProjections();
    const p = f.store.projection(f.id).planning!;
    const usage = p.steps.filter(s => s.phase === 'usage');
    expect(usage.map(s => s.responseReceived)).toEqual([true, false]);
    expect(usage.map(s => s.usageComplete)).toEqual([false, false]);
    expect(usage.map(s => s.attemptId)).toEqual(p.attempts?.map(a => a.id));
    f.store.close();
  });
  it('resumes a saved clarification after a service restart',async()=>{
    const f=setup({clarify:true});await f.run();const card=f.store.projection(f.id).actions[0]!;f.store.close();
    const store=new EventStore(join(f.root,'test.sqlite'));const coordinator=new Coordinator(store,{codexBinary:'/unused',planning:{portFactory:()=>fixturePort({clarify:true})}});
    await coordinator.decideAction(f.id,card.id,'Answer','Two hours.');
    for(let i=0;i<200 && !store.projection(f.id).completedAt;i++) await new Promise(r=>setTimeout(r,5));
    expect(store.projection(f.id).planning?.status).toBe('ready');store.close();
  });
  it('cancels an active provider call, preserves earlier work, and starts no next stage',async()=>{
    let called=0,closed=false;let release:(value:any)=>void=()=>{};
    const f=setup({}, {portFactory:()=>({...fixturePort(),call:async()=>{called++;return new Promise(resolve=>{release=resolve;});},close:async()=>{closed=true;release({output:{question:'',result:null},usage:{input:0,cachedInput:0,output:0,reasoning:0}});}})});
    const work=f.run();for(let i=0;i<50 && !called;i++)await new Promise(r=>setTimeout(r,5));
    await f.coordinator.cancelRun(f.id);await work;expect(closed).toBe(true);expect(called).toBe(1);expect(f.store.projection(f.id).state).toBe('cancelled');f.store.close();
  });
  it('refuses forged completion and stale document reviews at the durable boundary',async()=>{
    const f=setup({alwaysReject:true});await f.run();const p=f.store.projection(f.id);const old=p.planning!.reviews[0]!;
    expect(()=>f.store.append({runId:f.id,actor:old.reviewer,type:'document_reviewed',idempotencyKey:'stale',payload:{review:old}})).toThrow();
    expect(()=>f.store.append({runId:f.id,actor:'coordinator',type:'completed',idempotencyKey:'forged',payload:{outcome:'completed_consensus'}})).toThrow('DOCUMENT_COMPLETION');f.store.close();
  });
  it('allows an audit to report an incidental failed check without treating it as a missing condition',async()=>{
    const f=setup();await f.run();const p=f.store.projection(f.id).planning!;
    p.documents.at(-1)!.body='Audit finding: the check failed. Investigate the failure before deployment.';
    expect(assessDocument(p,[]).fulfillment).toBe('met');f.store.close();
  });
});

describe('live-trial regressions',()=>{
 it('allows disclosed ordinary unknowns when both reviewers approve and required conditions are met',async()=>{
  const f=setup();await f.run();const p=f.store.projection(f.id).planning!;p.documents.at(-1)!.unresolved=['Application access and actual learning pace are unverified.'];
  const assessment=assessDocument(p,[]);expect(assessment.status).toBe('ready');expect(assessment.issues).toContain('Application access and actual learning pace are unverified.');f.store.close();
 });
 it('namespaces identical cross-review objection IDs before synthesis',async()=>{
  const port=fixturePort();const seen:any[]=[];
  const f=setup({}, {portFactory:()=>({...port,call:async input=>{
   const r=await port.call(input);const envelope=r.output as any;
   if(input.phase==='cross_review')envelope.result.objections=[{id:'O1',severity:'minor',issue:'Clarify the tradeoff.',correction:'Keep the tradeoff visible.',evidenceIds:['E1']}];
   if(input.phase==='synthesis') {const task=JSON.parse(input.prompt.split('\n\n').at(-1)!).task;seen.push(...task.crossReviews.flatMap((s:any)=>s.output.objections.map((o:any)=>o.id)));}
   return r;
  }})});await f.run();expect(seen).toEqual(['0:cross:codex:O1','0:cross:claude:O1']);expect(f.store.projection(f.id).planning?.status).toBe('ready');f.store.close();
 });
});


describe('fourth live trial regression: structured-output rejections are repaired, not fatal',()=>{
 const required=['Explicitly address each of the five numbered requirements.'];
 // Recorded shape of the rejected live Opus proposal: trailing period dropped and five volunteered "Req N" conditions.
 const liveConditions=[{condition:'Explicitly address each of the five numbered requirements',status:'met',reason:'Each requirement receives a verdict.'},{condition:'Req 1: nightly reconciliation under 45 minutes',status:'unknown',reason:'No measurement exists yet.'},{condition:'Req 2: stock-take never observes partial data',status:'met',reason:'Atomic publish.'}];
 it('maps tolerant condition text onto the required strings and keeps volunteered conditions as notes',()=>{
  const output:any={conditions:structuredClone(liveConditions),unresolved:[]};
  normalizeConditions(output,required,true);
  expect(output.conditions).toEqual([{condition:required[0],status:'met',reason:'Each requirement receives a verdict.'}]);
  expect(output.unresolved).toHaveLength(2);expect(output.unresolved[0]).toContain('Req 1');expect(output.unresolved[0]).toContain('unknown');
  const review:any={conditions:[{condition:'  explicitly address EACH of the five numbered requirements. ',status:'met',reason:''},{condition:'Extra',status:'met',reason:''}]};
  normalizeConditions(review,required,false);expect(review.conditions).toEqual([{condition:required[0],status:'met',reason:''}]);
  const untouched:any={conditions:[{condition:'Other',status:'met',reason:''}],unresolved:[]};normalizeConditions(untouched,[],true);expect(untouched.conditions).toEqual([]);expect(untouched.unresolved).toHaveLength(1);
 });
 it('accepts the recorded live proposal shape through the full coordinator path without any repair call',async()=>{
  const calls:PlanningCall[]=[];const base=fixturePort({conditions:required,calls});
  const f=setup({conditions:required},{portFactory:()=>({...base,call:async input=>{const r=await base.call(input) as any;if(input.phase==='proposal'&&input.role==='claude')r.output.result.conditions=structuredClone(liveConditions);return r;}})});
  await f.run();const p=f.store.projection(f.id);expect(p.state).toBe('completed_consensus');expect(calls).toHaveLength(7);
  const proposal=p.planning!.steps.find(s=>s.key==='0|proposal:claude')!.output as any;expect(proposal.conditions).toHaveLength(1);expect(proposal.conditions[0].condition).toBe(required[0]);expect(proposal.unresolved.join()).toContain('Req 1');
  expect(p.planning!.steps.some(s=>s.phase==='output_rejected')).toBe(false);f.store.close();
 });
 it('re-requests a structurally invalid answer once with the rejection reason, then continues',async()=>{
  const calls:PlanningCall[]=[];const base=fixturePort({calls});let claudeProposals=0;
  const f=setup({},{portFactory:()=>({...base,call:async input=>{if(input.phase==='proposal'&&input.role==='claude'&&claudeProposals++===0){calls.push(input);return {output:'not json at all',usage:{input:50,cachedInput:0,output:5,reasoning:0},usageComplete:true};}return base.call(input);}})});
  await f.run();const p=f.store.projection(f.id);expect(p.state).toBe('completed_consensus');expect(calls).toHaveLength(8);
  const retry=calls.filter(c=>c.phase==='proposal'&&c.role==='claude');expect(retry).toHaveLength(2);expect(retry[0]!.prompt).not.toContain('rejected before it could be used');expect(retry[1]!.prompt).toContain('PLANNING_OUTPUT_NOT_JSON');expect(retry[1]!.prompt).toContain('no surrounding prose');
  expect(JSON.parse(retry[1]!.prompt.slice(retry[1]!.prompt.lastIndexOf('\n\n')+2)).brief).toContain('learning plan');
  const rejected=p.planning!.steps.filter(s=>s.phase==='output_rejected');expect(rejected).toHaveLength(1);expect((rejected[0]!.output as any).code).toBe('PLANNING_OUTPUT_NOT_JSON');
  expect(p.planning!.steps.filter(s=>s.phase==='usage')).toHaveLength(8);f.store.close();
 });
 it('stops with a retryable, plain-language card after the repair attempt also fails, and Retry collaboration resumes the stage',async()=>{
  const calls:PlanningCall[]=[];const base=fixturePort({calls});let broken=true;
  const f=setup({},{portFactory:()=>({...base,call:async input=>{if(broken&&input.phase==='cross_review'&&input.role==='codex'){calls.push(input);return {output:{question:'',result:{verdict:'approved',rationale:'Fine.',objections:[{id:'x',severity:'material',issue:'Contradiction.',correction:'Fix it.',evidenceIds:['E1']}],conditions:[]}},usage:{input:10,cachedInput:0,output:5,reasoning:0},usageComplete:true};}return base.call(input);}})});
  await f.run();let p=f.store.projection(f.id);expect(p.completedAt).toBeNull();
  const card=p.actions[0]!;expect(card.kind).toBe('needs_input');expect(card.agent).toBe('codex');expect(card.actions).toEqual(['Retry collaboration','Cancel']);
  expect(card.body).toContain('Codex returned a response that did not fit the required structure');expect(card.body).toContain('approved while still raising a material objection');expect(card.body).toContain('REVIEW_APPROVAL_WITH_MATERIAL_OBJECTION');expect(card.body).toContain('resumes at the first incomplete stage');
  expect(calls.filter(c=>c.phase==='cross_review'&&c.role==='codex')).toHaveLength(2);
  const rejected = p.planning!.steps.filter(s => s.phase === 'output_rejected');
  expect(rejected).toHaveLength(2);
  expect(p.planning!.attempts?.at(-1)).toMatchObject({ id: rejected[1]!.attemptId, repairOf: rejected[0]!.attemptId });
  broken=false;await f.coordinator.decideAction(f.id,card.id,'Retry collaboration','');await settle(f);p=f.store.projection(f.id);
  expect(p.state).toBe('completed_consensus');expect(calls.filter(c=>c.phase==='proposal')).toHaveLength(2);expect(calls).toHaveLength(9);f.store.close();
 });
 it('does not offer a retry for an unavailable explicit model selection',()=>{
  expect(describePlanningFailure('PLANNING_MODEL_UNAVAILABLE:claude:opus-99. Start a new collaboration with an available model.','claude')).toContain('Start a new collaboration');
  expect(describePlanningFailure('CLAUDE_SUBSCRIPTION_LIMIT_OR_OVERAGE',null)).toContain('subscription limit');
  expect(describePlanningFailure('SOMETHING_NEW','codex')).toContain("during Codex's turn");
  expect(repairHint('DOCUMENT_CONDITION_INVALID',['A condition.'],900)).toContain('"A condition."');
 });
});

describe('third live trial regression',()=>{
 it('retains a self-contained plan with an uncited claim as explicitly unsupported rather than rejecting the entire answer',()=>{
  const recorded=JSON.parse(readFileSync(new URL('./fixtures/planning-uncited-claim.json',import.meta.url),'utf8'));
  const original=recorded.result.body;normalizeClaimSupport(recorded.result,['E1']);
  expect(recorded.result.body).toBe(original);expect(recorded.result.claims[1].status).toBe('unsupported');expect(recorded.result.unresolved.join()).toContain('no cited source');
 });
});


it('replays the rejected live proposal through the complete corrected coordinator path with fixture peers',async()=>{
 const recorded=JSON.parse(readFileSync(new URL('./fixtures/planning-uncited-claim.json',import.meta.url),'utf8'));
 const conditions=recorded.result.conditions.map((c:any)=>c.condition);
 const base=fixturePort({conditions});
 const f=setup({conditions},{portFactory:()=>({...base,call:async input=>input.phase==='proposal'&&input.role==='codex'?{output:structuredClone(recorded),usage:{input:100,cachedInput:0,output:100,reasoning:0}}:base.call(input)})});
 await f.run();const p=f.store.projection(f.id);expect(p.planning?.status).toBe('ready');
 const proposal=p.planning!.steps.find(s=>s.key==='0|proposal:codex')!.output as any;expect(proposal.claims[1].status).toBe('unsupported');expect(proposal.body).toBe(recorded.result.body);
 expect(p.planning!.steps.some(s=>s.phase==='provider_response')).toBe(true);f.store.close();
});

describe('planning stage retry and context boundaries', () => {
  it('keeps reviewer feedback with its own saved revision while the next review is pending', async () => {
    const f = setup({ reject: true });
    await f.run();
    const events = f.store.events(f.id);
    const posted = events.findLastIndex(e => e.type === 'document_posted');
    const draft = replay(f.id, events.slice(0, posted + 1)).planning!;
    const earlier = readFileSync(join(f.root, 'documents', f.id, 'revision-1.md'), 'utf8');
    expect(draft.documents).toHaveLength(2);
    expect(draft.issues).toEqual([]);
    expect(draft.evidenceStatus).toBe('not_assessed');
    expect(earlier).toContain('claude: revision_requested');
    expect(earlier).toContain('The schedule exceeds the available time.');
    f.store.close();
  });

  it('counts provider work across a clarification without charging time spent waiting for the user', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const calls: PlanningCall[] = [];
    const port = fixturePort({ calls, clarify: true });
    const minute = 60_000;
    const f = setup({}, { portFactory: () => ({
      ...port,
      async call(input) {
        if (!calls.length) await vi.advanceTimersByTimeAsync(8 * minute);
        else if (calls.length === 1) await vi.advanceTimersByTimeAsync(5 * minute);
        return port.call(input);
      },
    }) });
    try {
      await f.run();
      const card = f.store.projection(f.id).actions[0]!;
      await vi.advanceTimersByTimeAsync(60 * minute);
      f.store.append({
        runId: f.id, actor: 'user', type: 'clarification_answered', idempotencyKey: 'answer',
        payload: { cardId: card.id, question: card.body, answer: 'Two hours per week.' },
      });
      await f.run();
      expect(calls).toHaveLength(2);
      expect(f.store.projection(f.id).actions[0]?.title).toBe('Planning time limit reached');
    } finally {
      vi.useRealTimers();
      f.store.close();
    }
  });

  it('requires repair when an approval gives conflicting verdicts for the same condition', async () => {
    const conditions = ['Respect the weekly time limit.'];
    const calls: PlanningCall[] = [];
    const port = fixturePort({ calls, conditions });
    const f = setup({ conditions }, { portFactory: () => ({
      ...port,
      async call(input) {
        const response = await port.call(input);
        if (input.phase === 'review' && input.role === 'claude' && !input.prompt.includes('REVIEW_CONDITION_INVALID')) {
          (response.output as any).result.conditions.push({
            condition: 'Respect the weekly time limit', status: 'unmet', reason: 'The sessions exceed the limit.',
          });
        }
        return response;
      },
    }) });
    await f.run();
    expect(calls.at(-1)?.prompt).toContain('REVIEW_CONDITION_INVALID');
    expect(f.store.projection(f.id).planning?.status).toBe('ready');
    f.store.close();
  });

  it('recovers a saved invalid revision from an earlier version without replacing its audit record', async () => {
    const f = setup({ reject: true, unchanged: true });
    await f.run();
    const paused = f.store.projection(f.id);
    const initial = paused.planning!.steps.find(s => s.key === '0|document:1')!;
    f.store.append({
      runId: f.id, actor: 'codex', type: 'planning_step', idempotencyKey: 'legacy-cached-revision',
      payload: { step: { ...initial, key: '0|document:2', phase: 'revision' } },
    });
    f.store.close();
    const store = new EventStore(join(f.root, 'test.sqlite'));
    const calls: PlanningCall[] = [];
    const coordinator = new Coordinator(store, { codexBinary: '/unused', planning: { portFactory: () => fixturePort({ calls }) } });
    await coordinator.decideAction(f.id, paused.actions[0]!.id, 'Retry collaboration');
    await settle({ ...f, store });
    const resumed = store.projection(f.id);
    expect(resumed.state).toBe('completed_consensus');
    expect(calls.map(c => c.phase)).toEqual(['revision', 'review', 'review']);
    expect(resumed.planning!.steps.find(s => s.key === '0|document:2')?.output).toEqual(initial.output);
    expect(store.verifyHashChain(f.id).ok).toBe(true);
    store.close();
  });

  it('reserves both reviews before starting a revision repair', async () => {
    const f = setup({ reject: true, unchanged: true }, { maxCalls: 10 });
    await f.run();
    const paused = f.store.projection(f.id);
    expect(paused.actions[0]?.kind).toBe('budget_exhausted');
    expect(f.calls).toHaveLength(8);
    expect(paused.planning!.documents).toHaveLength(1);
    expect(paused.planning!.steps.some(s => s.key === '0|document:2')).toBe(false);
    f.store.close();
  });

  it('keeps the reviewed draft when the combined limit cannot fit another full round', async () => {
    const f = setup({ reject: true }, { maxCalls: 8 });
    await f.run();
    const paused = f.store.projection(f.id);
    expect(f.calls).toHaveLength(7);
    expect(paused.actions[0]?.actions).toEqual(['Keep partial result', 'Cancel']);
    await f.coordinator.decideAction(f.id, paused.actions[0]!.id, 'Keep partial result');
    const kept = f.store.projection(f.id);
    expect(kept.state).toBe('completed_disagreement');
    expect(kept.planning!.reviews).toHaveLength(2);
    expect(kept.actions).toHaveLength(0);
    f.store.close();
  });

  it.each([3, 4])('checks the combined call limit before offering an extension after %i repairs', async repairs => {
    const calls: PlanningCall[] = [];
    const base = fixturePort({ alwaysReject: true, calls });
    const repaired = new Set<string>();
    const f = setup({}, { portFactory: () => ({
      ...base,
      async call(input) {
        const result = await base.call(input);
        if (repaired.size < repairs && !repaired.has(input.key)) {
          repaired.add(input.key);
          return { ...result, output: 'malformed' };
        }
        return result;
      },
    }) });
    await f.run();
    const before = f.store.projection(f.id);
    const card = before.actions[0]!;
    expect(calls).toHaveLength(10 + repairs);
    if (repairs === 4) {
      expect(card.kind).toBe('budget_exhausted');
      expect(card.body).toContain('14 of 16');
      expect(card.actions).toEqual(['Keep partial result', 'Cancel']);
      await expect(f.coordinator.decideAction(f.id, card.id, 'Extend budget', 'Reduce scope')).rejects.toThrow('ACTION_NOT_OFFERED');
      expect(f.store.projection(f.id).planning!.documents).toHaveLength(2);
      expect(calls).toHaveLength(14);
    } else {
      await f.coordinator.decideAction(f.id, card.id, 'Extend budget', 'Reduce scope');
      await settle(f);
      const final = f.store.projection(f.id);
      expect(final.state).toBe('completed_disagreement');
      expect(calls).toHaveLength(16);
      expect(final.planning!.documents).toHaveLength(3);
      expect(final.planning!.reviews).toHaveLength(6);
    }
    expect(f.store.verifyHashChain(f.id).ok).toBe(true);
    f.store.close();
  });

  it('rejects an impossible allowance before creating a project and honors a four-call allowance', async () => {
    const f = setup({ reject: true }, { synthesisRole: 'claude' });
    const projects = join(f.root, 'projects');
    const original = readdirSync(projects);
    expect(() => f.coordinator.createRun({ goal: 'Too short', budgets: { perProvider: 3 } })).toThrow('PLANNING_BUDGET_TOO_SMALL');
    expect(readdirSync(projects)).toEqual(original);
    expect(f.store.listRunIds()).toEqual([f.id]);
    const id = f.coordinator.createRun({ goal: 'Enough for both reviews', budgets: { perProvider: 4 } });
    await settle({ ...f, id });
    const paused = f.store.projection(id);
    expect(f.calls).toHaveLength(7);
    expect(paused.planning!.reviews).toHaveLength(2);
    expect(paused.actions[0]?.body).toContain('Claude needs 2');
    expect(paused.actions[0]?.actions).toContain('Keep partial result');
    f.store.close();
  });

  it.each([
    [undefined, 'REVIEW_INVALID'],
    [[{ id: '', severity: 'minor', issue: 'Tight timing.', correction: 'Add buffer.', evidenceIds: [] }], 'REVIEW_OBJECTION_INVALID'],
    [[null], 'REVIEW_OBJECTION_INVALID'],
  ] as const)('repairs malformed final-review objections %j before accepting an approval', async (objections, code) => {
    const calls: PlanningCall[] = [];
    const port = fixturePort({ calls });
    const f = setup({}, { portFactory: () => ({
      ...port,
      async call(input) {
        const response = await port.call(input);
        if (input.phase === 'review' && input.role === 'codex' && !input.prompt.includes(code)) {
          (response.output as any).result.objections = objections;
        }
        return response;
      },
    }) });
    await f.run();
    expect(f.store.projection(f.id).state).toBe('completed_consensus');
    expect(calls.filter(c => c.phase === 'review' && c.role === 'codex')).toHaveLength(2);
    expect(calls.at(-2)?.prompt).toContain(code);
    f.store.close();
  });

  it('repairs an unchanged revision once and lets the user retry the failed stage without replaying bad output', async () => {
    const calls: PlanningCall[] = [];
    const port = fixturePort({ calls, reject: true });
    let broken = true;
    const f = setup({}, { portFactory: () => ({
      ...port,
      async call(input) {
        const response = await port.call(input);
        if (broken && input.phase === 'revision') {
          const { task } = JSON.parse(input.prompt.split('\n\n').at(-1)!);
          (response.output as any).result.body = task.previous.body;
        }
        return response;
      },
    }) });
    await f.run();
    const paused = f.store.projection(f.id);
    const card = paused.actions[0]!;
    expect(card.body).toContain('DOCUMENT_REVISION_UNCHANGED');
    expect(paused.planning!.steps.some(s => s.key === '0|document:2')).toBe(false);
    expect(calls.filter(c => c.phase === 'revision')).toHaveLength(2);
    expect(calls.at(-1)!.prompt).toContain('DOCUMENT_REVISION_UNCHANGED');
    broken = false;
    await f.coordinator.decideAction(f.id, card.id, 'Retry collaboration');
    await settle(f);
    const resumed = f.store.projection(f.id);
    expect(resumed.state).toBe('completed_consensus');
    expect(calls.filter(c => c.phase === 'revision')).toHaveLength(3);
    expect(calls.filter(c => c.phase === 'synthesis')).toHaveLength(1);
    expect(resumed.planning!.steps.filter(s => s.phase === 'usage')).toHaveLength(calls.length);
    f.store.close();
  });

  it('asks for missing dispositions before accepting a synthesis or revision', async () => {
    const calls: PlanningCall[] = [];
    const port = fixturePort({ calls, reject: true });
    const f = setup({}, { portFactory: () => ({
      ...port,
      async call(input) {
        const response = await port.call(input);
        const result = (response.output as any).result;
        if (input.phase === 'cross_review' && input.role === 'claude') {
          result.verdict = 'revision_requested';
          result.objections = [{ id: 'scope', severity: 'material', issue: 'Too broad.', correction: 'Narrow scope.', evidenceIds: ['E1'] }];
        }
        if (input.phase === 'synthesis' && input.prompt.includes('DOCUMENT_DROPPED_CROSS_REVIEW')) {
          result.dispositions = [{ objectionId: '0:cross:claude:scope', disposition: 'addressed', reason: 'Narrowed the scope.' }];
        }
        if (input.phase === 'revision' && !input.prompt.includes('DOCUMENT_DROPPED_OBJECTION')) {
          result.dispositions = [];
        }
        return response;
      },
    }) });
    await f.run();
    const p = f.store.projection(f.id);
    expect(p.state).toBe('completed_consensus');
    expect(p.planning!.documents).toHaveLength(2);
    expect(calls.filter(c => c.phase === 'synthesis')).toHaveLength(2);
    expect(calls.filter(c => c.phase === 'revision')).toHaveLength(2);
    expect(p.planning!.steps.filter(s => s.phase === 'output_rejected')).toHaveLength(2);
    f.store.close();
  });

  it('restarts with matching proposals after a native clarification changes context during cross-review', async () => {
    const calls: PlanningCall[] = [];
    const port = fixturePort({ calls });
    const f = setup({}, { portFactory: () => ({
      ...port,
      async call(input) {
        if (input.key === '0|cross:codex') {
          const answer = (f.coordinator as any).handleCodexServerRequest(f.id, {
            method: 'item/tool/requestUserInput', params: { questions: [{ id: 'hours', question: 'Hours available?' }] },
          });
          await f.coordinator.decideAction(f.id, f.store.projection(f.id).actions[0]!.id, 'Answer', 'Two hours.');
          await answer;
        }
        return port.call(input);
      },
    }) });
    await f.run();
    const p = f.store.projection(f.id);
    expect(p.state).toBe('completed_consensus');
    expect(p.planning!.reviews.every(r => r.contextVersion === 1)).toBe(true);
    expect(p.planning!.steps.some(s => s.key === '0|cross:codex')).toBe(false);
    expect(p.planning!.steps.filter(s => s.answeredDuringCall).map(s => s.role)).toEqual(['codex']);
    expect(calls.filter(c => c.key.startsWith('1|proposal:')).map(c => c.role)).toEqual(['codex', 'claude']);
    expect(calls.slice(3).every(c => c.prompt.includes('Two hours.'))).toBe(true);
    expect(p.planning!.steps.filter(s => s.phase === 'usage')).toHaveLength(calls.length);
    f.store.close();
  });

  it('requires dispositions only for the current reviews after the user clarifies a late question', async () => {
    const port = fixturePort({ reject: true });
    const f = setup({}, { portFactory: () => ({
      ...port,
      async call(input) {
        const response = await port.call(input);
        if (input.key === '0|review:1:codex') {
          const review = (response.output as any).result;
          review.verdict = 'revision_requested';
          review.objections = [{ id: 'old', severity: 'material', issue: 'Time is unclear.', correction: 'Clarify hours.', evidenceIds: ['E1'] }];
        }
        if (input.key === '0|review:1:claude') response.output = { question: 'Hours available?', result: null };
        return response;
      },
    }) });
    await f.run();
    const card = f.store.projection(f.id).actions[0]!;
    await f.coordinator.decideAction(f.id, card.id, 'Answer', 'Two hours.');
    await settle(f);
    const p = f.store.projection(f.id);
    expect(p.state).toBe('completed_consensus');
    expect(p.planning!.reviews[0]!.objections[0]!.id).toBe('1:codex:old');
    expect(p.planning!.documents.at(-1)!.dispositions.map(d => d.objectionId)).toEqual(['1:claude:time']);
    f.store.close();
  });

  it('resumes once if a user answers while provider shutdown is still in progress', async () => {
    const calls: PlanningCall[] = [];
    let started = 0;
    let release!: () => void;
    let closing!: () => void;
    const closingStarted = new Promise<void>(resolve => { closing = resolve; });
    const waitForClose = new Promise<void>(resolve => { release = resolve; });
    const f = setup({}, { portFactory: () => {
      const attempt = ++started;
      return {
        ...fixturePort({ calls, clarify: true }),
        async close() { if (attempt === 1) { closing(); await waitForClose; } },
      };
    } });
    const first = f.run();
    await closingStarted;
    const card = f.store.projection(f.id).actions[0]!;
    await f.coordinator.decideAction(f.id, card.id, 'Answer', 'Two hours.');
    expect(started).toBe(1);
    release();
    await first;
    await settle(f);
    expect(f.store.projection(f.id).state).toBe('completed_consensus');
    expect(started).toBe(2);
    expect(calls).toHaveLength(8);
    f.store.close();
  });
});
