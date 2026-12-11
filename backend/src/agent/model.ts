/**
 * The two things the agent asks of a model. Tests swap in a scripted object with these same
 * two methods, so no key or network is needed.
 *
 * Each method takes an optional onUsage callback that receives the call's latency, tokens and
 * cost. It fires for every provider response, including one whose output then fails the
 * schema, so a retried call is still counted.
 */
import { tool } from "@langchain/core/tools";
import type { BaseMessage } from "@langchain/core/messages";
import type { LLMResult } from "@langchain/core/outputs";
import { ChatGroq } from "@langchain/groq";
import type { z } from "zod";
import { modelFacingSpecs } from "../tools/index.ts";
import { usageOf, type Usage } from "./usage.ts";
import { withRateLimitRetry, type RetryOptions } from "./ratelimit.ts";

export interface ToolRequest {
  id: string;
  name: string;
  args: unknown;
}

export type OnUsage = (usage: Usage) => void;

export interface Model {
  /** Structured output. Throws if the reply does not match the schema. */
  structured<T>(name: string, schema: z.ZodType<T>, messages: BaseMessage[], onUsage?: OnUsage): Promise<T>;
  /** One turn of the lookup loop: the model answers or asks for tool calls. */
  toolStep(messages: BaseMessage[], onUsage?: OnUsage): Promise<{ content: string; toolCalls: ToolRequest[] }>;
}

export const MODEL = "openai/gpt-oss-20b";

/** Token counts from one LLM response, from usage_metadata or the provider's tokenUsage. */
function tokensOf(output: LLMResult): { input: number; output: number } {
  const gen = output.generations?.[0]?.[0] as { message?: { usage_metadata?: { input_tokens?: number; output_tokens?: number } } } | undefined;
  const meta = gen?.message?.usage_metadata;
  if (meta) return { input: meta.input_tokens ?? 0, output: meta.output_tokens ?? 0 };
  const tu = (output.llmOutput as { tokenUsage?: { promptTokens?: number; completionTokens?: number } } | undefined)?.tokenUsage;
  return { input: tu?.promptTokens ?? 0, output: tu?.completionTokens ?? 0 };
}

/** A callbacks list that reports usage once the provider answers, timed from `start`. */
function usageCallbacks(start: number, onUsage?: OnUsage) {
  if (!onUsage) return undefined;
  return [
    {
      handleLLMEnd(output: LLMResult) {
        const t = tokensOf(output);
        onUsage(usageOf(performance.now() - start, t.input, t.output));
      },
    },
  ];
}

export class GroqModel implements Model {
  private chat: ChatGroq;

  private rateLimit: RetryOptions;

  /**
   * maxRetries: LangChain's own retries on provider errors (default 6). They happen inside one
   * call, so a measured latency includes their backoff. Evals set 0 and retry themselves.
   * rateLimit: how this class waits out 429s, which LangChain will not retry on Groq (see
   * ratelimit.ts). Each attempt is timed on its own, so latency never includes a wait.
   */
  constructor(apiKey: string | undefined, options: { maxRetries?: number; rateLimit?: RetryOptions } = {}) {
    if (!apiKey) throw new Error("GROQ_API_KEY is not set");
    this.chat = new ChatGroq({ model: MODEL, apiKey, temperature: 0, maxRetries: options.maxRetries });
    this.rateLimit = options.rateLimit ?? {
      retries: 4,
      maxWaitMs: 30_000,
      onWait: (ms, n) => console.warn(`groq rate limit: waiting ${(ms / 1000).toFixed(1)}s (retry ${n})`),
    };
  }

  async structured<T>(name: string, schema: z.ZodType<T>, messages: BaseMessage[], onUsage?: OnUsage): Promise<T> {
    const runnable = this.chat.withStructuredOutput(schema, { name });
    return withRateLimitRetry(async () => {
      const start = performance.now();
      return (await runnable.invoke(messages, { callbacks: usageCallbacks(start, onUsage) })) as T;
    }, this.rateLimit);
  }

  async toolStep(messages: BaseMessage[], onUsage?: OnUsage) {
    // Only the lookup tools are ever bound. The write tools do not exist as far as the model knows.
    const tools = modelFacingSpecs().map((t) =>
      tool(async () => "", { name: t.name, description: t.description, schema: t.input }),
    );
    const bound = this.chat.bindTools(tools);
    const reply = await withRateLimitRetry(() => {
      const start = performance.now();
      return bound.invoke(messages, { callbacks: usageCallbacks(start, onUsage) });
    }, this.rateLimit);
    return {
      content: typeof reply.content === "string" ? reply.content : JSON.stringify(reply.content),
      toolCalls: (reply.tool_calls ?? []).map((c, i) => ({ id: c.id ?? `call_${i}`, name: c.name, args: c.args })),
    };
  }
}
