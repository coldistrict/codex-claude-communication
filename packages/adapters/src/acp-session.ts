import type { CouncilSelection } from "@collab/contracts";
import { councilJson } from "@collab/kernel";

type Effort = CouncilSelection["effort"];
export function assertSafe(ok: unknown): asserts ok {
  if (!ok) throw new Error("Antigravity dispatch or response failed verification");
}
function only(value: any, keys: string[]) {
  assertSafe(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).every((k) => keys.includes(k))
  );
}

// Google can report the same turn accounting on a usage notification and
// the end-of-turn response. These are never additional instructions or tools.
function verifyAccounting(meta: any, effort: Effort) {
  only(meta, ["antigravity"]);
  const provider = meta.antigravity;
  only(provider, ["turnUsage"]);
  if (provider.turnUsage !== undefined) verifyCounters(provider.turnUsage, effort);
}

function verifyCounters(usage: any, effort: Effort) {
  assertSafe(usage && typeof usage === "object" && !Array.isArray(usage));
  for (const [key, value] of Object.entries(usage)) {
    if (key === "model" || key === "modelId") assertSafe(value === "gemini-4-neon-" + effort);
    else if (key === "effort") assertSafe(value === effort);
    else {
      assertSafe(
        [
          "inputTokens",
          "outputTokens",
          "cachedReadTokens",
          "cachedWriteTokens",
          "thoughtTokens",
          "totalTokens"
        ].includes(key) &&
          Number.isSafeInteger(value) &&
          Number(value) >= 0
      );
    }
  }
}
export function selectedNeon(options: any, effort: Effort) {
  if (!Array.isArray(options)) return false;
  const current = (id: string, value: string) => {
    const matches = options.filter((c) => c?.id === id);
    return (
      matches.length === 1 &&
      matches[0].currentValue === value &&
      matches[0].options?.some((v: any) => v?.value === value)
    );
  };
  return current("model", "gemini-4-neon") && current("thought_level", effort) && current("mode", "default");
}

/** A single ACP 1 session. Never answer a server request, grant a permission,
 * append thought chunks to the answer or accept output after end_turn. */
export class NeonSession {
  sessionId = "";
  tier = "";
  private output = "";
  private messageId: string | null | undefined;
  private submitted = "";
  private echoed = 0;
  private state: "opening" | "ready" | "sent" | "done" = "opening";
  constructor(readonly effort: Effort) {}
  open(result: any) {
    const tier = result?._meta?.antigravity?.tier;
    assertSafe(
      !this.sessionId &&
        typeof result?.sessionId === "string" &&
        result.sessionId.length > 0 &&
        result.sessionId.length < 256
    );
    this.sessionId = result.sessionId;
    assertSafe(tier?.id === "g1-pro-tier" && tier.name === "Google AI Pro");
    this.tier = tier.id;
    const list = result.models?.availableModels;
    assertSafe(
      result.modes?.currentModeId === "default" &&
        Array.isArray(list) &&
        list.filter((m) => m?.modelId === "gemini-4-neon-" + this.effort).length === 1
    );
    const current = result.models?.currentModelId;
    assertSafe(
      ["gemini-4-neon-high", "gemini-4-neon-xhigh"].includes(current) &&
        selectedNeon(result.configOptions, current.endsWith("-high") ? "high" : "xhigh")
    );
    if (current === "gemini-4-neon-" + this.effort) this.state = "ready";
    return this.state === "ready";
  }
  configured(options: any) {
    assertSafe(this.state === "opening" && this.sessionId && selectedNeon(options, this.effort));
    this.state = "ready";
  }
  begin(task = "") {
    assertSafe(this.state === "ready");
    this.submitted = task;
    this.state = "sent";
  }
  receive(raw: string, id: number) {
    const message = councilJson(raw, 1024 * 1024);
    assertSafe(message?.jsonrpc === "2.0");
    if (Object.hasOwn(message, "id")) {
      only(message, ["jsonrpc", "id", "result"]);
      assertSafe(
        message.id === id &&
          message.result &&
          typeof message.result === "object" &&
          !Array.isArray(message.result)
      );
      return message.result;
    }
    only(message, ["jsonrpc", "method", "params"]);
    assertSafe(
      message.method === "session/update" && this.sessionId && message.params?.sessionId === this.sessionId
    );
    only(message.params, ["sessionId", "update"]);
    const update = message.params.update;
    const kind = update?.sessionUpdate;
    switch (kind) {
      case "config_option_update":
        only(update, ["sessionUpdate", "configOptions"]);
        assertSafe(selectedNeon(update.configOptions, this.effort));
        break;
      case "current_mode_update":
        only(update, ["sessionUpdate", "currentModeId"]);
        assertSafe(update.currentModeId === "default");
        break;
      case "available_commands_update":
        only(update, ["sessionUpdate", "availableCommands"]);
        assertSafe(Array.isArray(update.availableCommands));
        break;
      case "usage_update":
        only(update, ["sessionUpdate", "used", "size", "cost", "_meta"]);
        if (update._meta !== undefined) verifyAccounting(update._meta, this.effort);
        assertSafe(
          Number.isSafeInteger(update.used) &&
            update.used >= 0 &&
            Number.isSafeInteger(update.size) &&
            update.size >= update.used &&
            update.cost == null
        );
        break;
      case "session_info_update":
        only(update, ["sessionUpdate", "title", "updatedAt"]);
        break;
      case "user_message_chunk":
      case "agent_thought_chunk":
      case "agent_message_chunk":
        only(update, ["sessionUpdate", "content", "messageId"]);
        assertSafe(
          update.messageId == null ||
            (typeof update.messageId === "string" &&
              update.messageId.length > 0 &&
              update.messageId.length <= 256)
        );
        only(update.content, ["type", "text"]);
        assertSafe(
          this.state === "sent" && update.content.type === "text" && typeof update.content.text === "string"
        );
        if (kind === "user_message_chunk") {
          assertSafe(
            !this.output &&
              update.content.text.length &&
              this.submitted.startsWith(update.content.text, this.echoed)
          );
          this.echoed += update.content.text.length;
        } else if (kind === "agent_message_chunk") {
          const id = update.messageId ?? null;
          if (this.messageId === undefined) this.messageId = id;
          assertSafe(this.messageId === id);
          this.output += update.content.text;
          assertSafe(Buffer.byteLength(this.output) <= 65536);
        }
        break;
      default:
        assertSafe(false);
    }
    return undefined;
  }
  finish(result: any) {
    only(result, ["stopReason", "usage", "_meta"]);
    assertSafe(
      this.state === "sent" &&
        result.stopReason === "end_turn" &&
        this.output.trim() &&
        (!this.echoed || this.echoed === this.submitted.length)
    );
    if (result._meta !== undefined) verifyAccounting(result._meta, this.effort);
    if (result.usage != null) verifyCounters(result.usage, this.effort);
    this.state = "done";
    return this.output;
  }
}
