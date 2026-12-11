/**
 * Waiting out provider rate limits.
 *
 * Why this exists: Groq's 429 body ends with "Upgrade to Dev Tier ... /settings/billing".
 * LangChain's retry handler matches /billing/i, decides the quota is exhausted for good, and
 * gives up at once. On a free-tier key that turns every per-minute token limit into a failed
 * ticket. These 429s clear in seconds, and Groq says exactly how long to wait.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long the provider asked us to wait, or null if this is not a rate-limit error. */
export function rateLimitWait(error: unknown): number | null {
  const e = error as { status?: number; message?: string; headers?: Record<string, string> } | null;
  const message = e?.message ?? String(error);
  const isRateLimit = e?.status === 429 || /\b429\b|rate.?limit/i.test(message);
  if (!isRateLimit) return null;
  const retryAfter = Number(e?.headers?.["retry-after"]);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
  // Groq's message: "Please try again in 7.66s" or "in 1m2.5s" or "in 450ms".
  const m = message.match(/try again in (?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?/i);
  if (m && (m[1] || m[2] || m[3])) {
    return Number(m[1] ?? 0) * 60_000 + Number(m[2] ?? 0) * 1000 + Number(m[3] ?? 0);
  }
  return 10_000;
}

export interface RetryOptions {
  /** Retries after the first attempt. */
  retries: number;
  /** A single requested wait above this is not worth it: give up (e.g. a daily limit). */
  maxWaitMs: number;
  /** Called before each wait, for logging. */
  onWait?: (ms: number, attempt: number) => void;
}

/** Runs fn, waiting out rate limits as asked. Any other error, or a long wait, is rethrown. */
export async function withRateLimitRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const wait = rateLimitWait(error);
      if (wait === null || attempt >= options.retries || wait > options.maxWaitMs) throw error;
      const ms = Math.ceil(wait + 250 + Math.random() * 750); // jitter, so parallel runs spread out
      options.onWait?.(ms, attempt + 1);
      await sleep(ms);
    }
  }
}
