/**
 * Cost and latency of model calls. Pure: no database, no network.
 *
 * Prices are USD per million tokens. Defaults are Groq's listed on-demand rates for
 * openai/gpt-oss-20b at the time of writing; override them with env vars rather than trusting
 * them forever (https://groq.com/pricing).
 */

export interface Usage {
  /** Wall-clock time of the call, including network. */
  latency_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

export interface Pricing {
  inputPerMillion: number;
  outputPerMillion: number;
}

function envNumber(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 && process.env[name] !== "" && process.env[name] !== undefined ? v : fallback;
}

export const PRICING: Pricing = {
  inputPerMillion: envNumber("PRICE_INPUT_PER_M", 0.075),
  outputPerMillion: envNumber("PRICE_OUTPUT_PER_M", 0.3),
};

export function costOf(inputTokens: number, outputTokens: number, pricing: Pricing = PRICING): number {
  return (inputTokens * pricing.inputPerMillion + outputTokens * pricing.outputPerMillion) / 1_000_000;
}

export function usageOf(latencyMs: number, inputTokens: number, outputTokens: number, pricing: Pricing = PRICING): Usage {
  return {
    latency_ms: Math.round(latencyMs),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_usd: costOf(inputTokens, outputTokens, pricing),
  };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    latency_ms: a.latency_ms + b.latency_ms,
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cost_usd: a.cost_usd + b.cost_usd,
  };
}

export const ZERO_USAGE: Usage = { latency_ms: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 };

/** Nearest-rank percentile; p in [0, 100]. Returns 0 for an empty list. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((x, y) => x - y);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]!;
}
