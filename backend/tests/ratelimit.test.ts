import { describe, expect, test } from "bun:test";
import { rateLimitWait, withRateLimitRetry } from "../src/agent/ratelimit.ts";

// The exact text Groq sends for a per-minute token limit on the free tier.
const GROQ_TPM =
  '429 {"error":{"message":"Rate limit reached for model `openai/gpt-oss-20b` ... on tokens per minute (TPM): ' +
  'Limit 8000, Used 7329, Requested 838. Please try again in 0.01s. Need more tokens? Upgrade to Dev Tier today at ' +
  'https://console.groq.com/settings/billing","type":"tokens","code":"rate_limit_exceeded"}}';

describe("rateLimitWait", () => {
  test("ignores errors that are not rate limits", () => {
    expect(rateLimitWait(new Error("503 provider unavailable"))).toBeNull();
    expect(rateLimitWait(Object.assign(new Error("bad request"), { status: 400 }))).toBeNull();
  });

  test("prefers retry-after, then Groq's 'try again in' text, then a default", () => {
    expect(rateLimitWait(Object.assign(new Error("x"), { status: 429, headers: { "retry-after": "3" } }))).toBe(3000);
    expect(rateLimitWait(new Error("429 Rate limit reached ... Please try again in 7.66s."))).toBeCloseTo(7660, 5);
    expect(rateLimitWait(new Error("Rate limit reached. Please try again in 1m2.5s"))).toBeCloseTo(62500, 5);
    expect(rateLimitWait(new Error("rate limit. Please try again in 450ms"))).toBe(450);
    expect(rateLimitWait(Object.assign(new Error("slow down"), { status: 429 }))).toBe(10_000);
  });
});

describe("withRateLimitRetry", () => {
  test("waits out Groq's TPM 429 (which LangChain treats as a billing stop) and succeeds", async () => {
    let calls = 0;
    const waits: number[] = [];
    const out = await withRateLimitRetry(
      async () => {
        if (++calls < 3) throw Object.assign(new Error(GROQ_TPM), { status: 429 });
        return "ok";
      },
      { retries: 4, maxWaitMs: 5000, onWait: (ms) => waits.push(ms) },
    );
    expect(out).toBe("ok");
    expect(calls).toBe(3);
    expect(waits).toHaveLength(2);
  });

  test("rethrows other errors at once, and gives up when out of retries or the wait is too long", async () => {
    let calls = 0;
    const fail = (e: Error) => async () => {
      calls++;
      throw e;
    };
    await expect(withRateLimitRetry(fail(new Error("503")), { retries: 4, maxWaitMs: 5000 })).rejects.toThrow("503");
    expect(calls).toBe(1);

    calls = 0;
    await expect(withRateLimitRetry(fail(new Error(GROQ_TPM)), { retries: 1, maxWaitMs: 5000 })).rejects.toThrow("Rate limit");
    expect(calls).toBe(2);

    calls = 0;
    const daily = new Error("Rate limit reached on requests per day. Please try again in 14m2s");
    await expect(withRateLimitRetry(fail(daily), { retries: 4, maxWaitMs: 30_000 })).rejects.toThrow("per day");
    expect(calls).toBe(1);
  });
});
