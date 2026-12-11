import type { BaseMessage } from "@langchain/core/messages";
import type { z } from "zod";
import type { Model, OnUsage, ToolRequest } from "../../src/agent/model.ts";
import { usageOf } from "../../src/agent/usage.ts";

/** Every scripted provider response reports this usage, so the plumbing can be asserted. */
export const SCRIPTED_USAGE = usageOf(5, 100, 20);

export interface ToolStep {
  content?: string;
  toolCalls?: ToolRequest[];
}

export interface Script {
  triage?: unknown[];
  propose?: unknown[];
  tools?: ToolStep[];
}

/**
 * A fake model with the same two methods the agent calls. Each call takes the next scripted
 * answer. Structured answers go through the real Zod schema, so a bad one fails like a real
 * bad reply would. An Error in the script is thrown (a provider outage).
 */
export class ScriptedModel implements Model {
  calls: string[] = [];
  seen: BaseMessage[][] = [];

  constructor(private script: Script = {}) {}

  async structured<T>(name: string, schema: z.ZodType<T>, messages: BaseMessage[], onUsage?: OnUsage): Promise<T> {
    this.calls.push(name);
    this.seen.push(messages);
    const next = (this.script as Record<string, unknown[] | undefined>)[name]?.shift();
    if (next === undefined) throw new Error(`model call "${name}" was not scripted`);
    if (next instanceof Error) throw next;
    onUsage?.(SCRIPTED_USAGE); // the provider answered, so it is billed even if the schema rejects it
    return schema.parse(next);
  }

  async toolStep(messages: BaseMessage[], onUsage?: OnUsage) {
    this.calls.push("tools");
    this.seen.push(messages);
    const next = this.script.tools?.shift();
    if (next === undefined) throw new Error("model call \"tools\" was not scripted");
    onUsage?.(SCRIPTED_USAGE);
    return { content: next.content ?? "", toolCalls: next.toolCalls ?? [] };
  }
}

export const lookup = (name: "lookup_customer" | "lookup_order", args: object, id = `c_${Math.random()}`): ToolRequest => ({
  id,
  name,
  args,
});
