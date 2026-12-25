import { describe, expect, it, vi } from "vitest";

const queryCalls: Array<{ prompt: string; options: any }> = [];
let scripts: Array<() => AsyncGenerator<unknown>> = [];

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (input: { prompt: string; options: any }) => {
    queryCalls.push(input);
    const generator = scripts.shift();
    if (!generator) throw new Error("fixture: no scripted stream left");
    const stream = generator() as AsyncGenerator<unknown> & {
      interrupt: () => Promise<void>;
      close: () => void;
    };
    stream.interrupt = async () => undefined;
    stream.close = () => undefined;
    return stream;
  },
}));

const { ClaudeAgentAdapter } = await import("../src/claude-adapter.ts");

function init(sessionId: string) {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    apiKeySource: "none",
    model: "claude-opus-5",
  };
}

describe("claude burst continuation on turn exhaustion", () => {
  it("resumes the same session with a fresh budget and returns the completed outcome", async () => {
    queryCalls.length = 0;
    scripts = [
      async function* first() {
        yield init("session-1");
        yield {
          type: "result",
          is_error: true,
          errors: ["Reached maximum number of turns (24)"],
        };
      },
      async function* second() {
        yield init("session-1");
        yield {
          type: "result",
          subtype: "success",
          result: "review complete",
          structured_output: { verdict: "pass" },
          usage: { input_tokens: 10, output_tokens: 5 },
        };
      },
    ];
    const adapter = new ClaudeAgentAdapter({ cwd: "/tmp/collab-ws" });
    (adapter as any).billing = { route: "subscription_allowance" };
    const result = await adapter.startBurst({
      runId: "run_continuation",
      prompt: "Review the candidate.",
      authorization: {
        id: "auth-1",
        kind: "user_goal",
        runId: "run_continuation",
        providers: ["claude"],
        recordedAt: new Date().toISOString(),
      },
      maxTurns: 24,
    });
    expect(result.text).toBe("review complete");
    expect(result.structuredOutput).toEqual({ verdict: "pass" });
    expect(result.sessionId).toBe("session-1");
    expect(queryCalls).toHaveLength(2);
    expect(queryCalls[1]!.options.resume).toBe("session-1");
    expect(queryCalls[1]!.prompt).toContain("Continue in this same session");
  });

  it("keeps hard-failure semantics for non-turn errors and when no session exists", async () => {
    queryCalls.length = 0;
    scripts = [
      async function* onlyFailure() {
        // No init message: the session never reported an id.
        yield {
          type: "result",
          is_error: true,
          errors: ["Reached maximum number of turns (24)"],
        };
      },
    ];
    const adapter = new ClaudeAgentAdapter({ cwd: "/tmp/collab-ws" });
    (adapter as any).billing = { route: "subscription_allowance" };
    await expect(
      adapter.startBurst({
        runId: "run_no_session",
        prompt: "Review the candidate.",
        authorization: {
          id: "auth-2",
          kind: "user_goal",
          runId: "run_no_session",
          providers: ["claude"],
          recordedAt: new Date().toISOString(),
        },
        maxTurns: 24,
      }),
    ).rejects.toThrow(/CLAUDE_BURST_FAILED/);
    expect(queryCalls).toHaveLength(1);
  });
});


describe('planning SDK tool and turn boundaries', () => {
  it('persists a titled session in the selected project without loading project settings or resuming a peer', async () => {
    queryCalls.length = 0;
    scripts = [async function* () { yield init('project-session'); yield { type: 'result', subtype: 'success', result: 'Plan', usage: { input_tokens: 10, output_tokens: 5 } }; }];
    const adapter = new ClaudeAgentAdapter({ cwd: '/tmp/Learning TypeScript' });
    (adapter as any).billing = { route: 'subscription_allowance' };
    const result = await adapter.startBurst({ runId: 'plan', prompt: 'Shared evidence', sessionTitle: 'Learning TypeScript · Proposal · plan', executionProfile: 'planning', systemPrompt: 'Use supplied context only', authorization: { id: 'plan-auth', kind: 'user_goal', runId: 'plan', providers: ['claude'], recordedAt: new Date().toISOString() } });
    expect(result.sessionId).toBe('project-session');
    expect(queryCalls[0]?.options).toMatchObject({ cwd: '/tmp/Learning TypeScript', title: 'Learning TypeScript · Proposal · plan', persistSession: true, tools: [], settingSources: [], strictMcpConfig: true, permissionMode: 'dontAsk' });
    expect(queryCalls[0]?.options.resume).toBeUndefined();
  });
  it('disables every tool and never silently continues a planning call after the turn limit', async () => {
    queryCalls.length=0;
    scripts=[async function* () { yield init('planning-session'); yield {type:'result',is_error:true,errors:['Reached maximum number of turns (2)']}; }];
    const adapter=new ClaudeAgentAdapter({cwd:'/tmp/planning'});
    (adapter as any).billing={route:'subscription_allowance'};
    await expect(adapter.startBurst({runId:'plan',prompt:'Create a plan',executionProfile:'planning',readOnly:true,maxTurns:2,authorization:{id:'plan-auth',kind:'user_goal',runId:'plan',providers:['claude'],recordedAt:new Date().toISOString()}})).rejects.toThrow('CLAUDE_BURST_FAILED');
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0]?.options).toMatchObject({tools:[],mcpServers:{},permissionMode:'dontAsk',maxTurns:2,settingSources:[],strictMcpConfig:true});
    expect(queryCalls[0]?.options.canUseTool).toBeUndefined();
  });
});

describe("planning with Opus 5.6 at Extra High", () => {
  const model = "claude-opus-5-6";
  const header = { ...init("opus-review"), model };
  async function review(...frames: unknown[]) {
    queryCalls.length = 0;
    scripts = [async function* () {
      yield* frames;
      yield { type: "result", subtype: "success", result: "Draft" };
    }];
    const adapter = new ClaudeAgentAdapter({ cwd: "/tmp/planning" });
    (adapter as any).billing = { route: "subscription_allowance" };
    return adapter.startBurst({
      runId: "plan", prompt: "Review", executionProfile: "planning", model, effort: "xhigh",
      authorization: { id: "plan-auth", kind: "user_goal", runId: "plan", providers: ["claude"], recordedAt: new Date().toISOString() },
    });
  }

  it("sends the exact SDK options with no fallback or disabled thinking", async () => {
    for (const frame of [header, { ...header, effort: "xhigh" }]) {
      const result = await review(frame);
      expect(result.text).toBe("Draft");
      expect(result.reported).toEqual(frame === header ? { model } : { model, effort: "xhigh" });
      const options = queryCalls[0]!.options;
      expect(options).toMatchObject({ model, effort: "xhigh", tools: [], permissionMode: "dontAsk" });
      expect(options.fallbackModel).toBeUndefined();
      expect(options.thinking).toBeUndefined();
    }
    const result = await review(header, { type: "assistant", effort: "xhigh" });
    expect(result.reported).toEqual({ model, effort: "xhigh" });
  });

  it("rejects missing initialization, model changes and reported effort overrides", async () => {
    await expect(review()).rejects.toThrow("CLAUDE_MODEL_UNCONFIRMED");
    await expect(review({ ...header, model: "claude-opus-5-5" })).rejects.toThrow("CLAUDE_MODEL_DRIFT");
    await expect(review(header, { type: "assistant", message: { model: "claude-opus-5-5" } })).rejects.toThrow("CLAUDE_MODEL_DRIFT");
    await expect(review(header, {
      type: "system", subtype: "model_refusal_fallback", fallback_model: "claude-opus-5-5",
    })).rejects.toThrow("CLAUDE_MODEL_DRIFT");
    for (const effort of ["high", null]) {
      await expect(review({ ...header, effort })).rejects.toThrow("CLAUDE_EFFORT_DRIFT");
      expect(queryCalls).toHaveLength(1);
    }
  });
});
