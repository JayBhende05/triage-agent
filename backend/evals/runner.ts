/**
 * Triage evaluation: runs the triage step on every dataset case, scores the category
 * deterministically, has an LLM judge score the summary, and records the latency, tokens and
 * cost of every model call. Writes evals/reports/latest.json.
 *
 *   bun run eval:triage                     all cases
 *   bun run eval:triage --limit 5           first 5
 *   bun run eval:triage --only eval_014     one case (repeatable / comma-separated)
 *   bun run eval:triage --label triage-v3   version label stored in the report
 *
 * Groq's free tier limits requests and tokens per minute. Calls are paced (EVAL_DELAY_MS,
 * default 2500) and a rate-limited call waits as long as Groq asks, then retries. LangChain's
 * own retries are off, so every recorded latency is one provider call, never a backoff.
 */
import { z } from "zod";
import { SystemMessage, HumanMessage } from "@langchain/core/messages";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { parseArgs } from "node:util";

import { GroqModel, MODEL } from "../src/agent/model.ts";
import { TriageSchema, CATEGORIES, type Triage } from "../src/agent/types.ts";
import { TRIAGE_SYSTEM, ticketBlock } from "../src/agent/prompts.ts";
import { PRICING, ZERO_USAGE, addUsage, percentile, type Usage } from "../src/agent/usage.ts";
import { config } from "../src/config.ts";
import { rateLimitWait } from "../src/agent/ratelimit.ts";

import { scoreTriage } from "./scorers/triage.scorer.ts";
import { judgeTriageSummary, type TriageJudgeResult } from "./judges/triage.judges.ts";

// 1. Dataset

const EvalCaseSchema = z.object({
  id: z.string(),
  input: z.object({ from_email: z.string(), subject: z.string(), body: z.string() }),
  expected: z.object({ category: z.enum(CATEGORIES) }),
  tags: z.union([z.array(z.string()), z.string()]).optional(),
});
type EvalCase = z.infer<typeof EvalCaseSchema>;

async function loadDataset(): Promise<EvalCase[]> {
  const file = await readFile(new URL("./datasets/triage.json", import.meta.url), "utf-8");
  const parsed = z.array(EvalCaseSchema).safeParse(JSON.parse(file));
  if (!parsed.success) throw new Error(`Invalid evaluation dataset:\n${z.prettifyError(parsed.error)}`);
  const ids = parsed.data.map((c) => c.id);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dupes.length) throw new Error(`Duplicate case ids in dataset: ${dupes.join(", ")}`);
  return parsed.data;
}

// 2. Result shape

type EvalResult = {
  id: string;
  tags: string[];
  expected: string;
  actual: string;
  summary?: string;
  confidence?: number;
  status: "PASS" | "FAIL" | "ERROR";
  error?: string;

  accuracy?: number;
  faithfulness?: number;
  completeness?: number;
  judgeStatus: "OK" | "ERROR" | "NOT_RUN";
  judgeFeedback?: { accuracy: string; faithfulness: string; completeness: string };
  judgeError?: string;

  /** The triage call that produced the prediction (the one the agent would make). */
  triageUsage?: Usage;
  /** The judge call. Evaluation overhead, not agent cost. */
  judgeUsage?: Usage;
  /** Times this case waited out a rate limit. */
  rateLimitRetries: number;
};

// 3. Calling the model politely

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DELAY_MS = Number(process.env.EVAL_DELAY_MS ?? 2500);
const MAX_RATE_LIMIT_RETRIES = 8;

/**
 * One model call with its usage. Waits out rate limits (counted in `retries`), rethrows
 * anything else. Usage is summed over attempts that reached the model, so a reply that fails
 * the schema is still billed.
 */
async function call<T>(
  fn: (onUsage: (u: Usage) => void) => Promise<T>,
  label: string,
  retries: { count: number },
): Promise<{ value: T; usage: Usage }> {
  for (let attempt = 0; ; attempt++) {
    let usage = ZERO_USAGE;
    try {
      const value = await fn((u) => (usage = addUsage(usage, u)));
      await sleep(DELAY_MS);
      return { value, usage };
    } catch (error) {
      const wait = rateLimitWait(error);
      if (wait === null || attempt >= MAX_RATE_LIMIT_RETRIES) {
        Object.assign(error as object, { usage });
        throw error;
      }
      retries.count++;
      const ms = Math.ceil(wait + 500 + Math.random() * 1000);
      console.log(`  ${label}: rate limited, waiting ${(ms / 1000).toFixed(1)}s (retry ${attempt + 1})`);
      await sleep(ms);
    }
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);

// 4. Run

async function runCase(model: GroqModel, testCase: EvalCase): Promise<EvalResult> {
  const retries = { count: 0 };
  const base = {
    id: testCase.id,
    tags: typeof testCase.tags === "string" ? [testCase.tags] : (testCase.tags ?? []),
    expected: testCase.expected.category,
  };

  let prediction: Triage;
  let triageUsage: Usage;
  try {
    const messages = [new SystemMessage(TRIAGE_SYSTEM), new HumanMessage(ticketBlock(testCase.input))];
    const r = await call((onUsage) => model.structured("triage", TriageSchema, messages, onUsage), `${testCase.id} triage`, retries);
    prediction = r.value;
    triageUsage = r.usage;
  } catch (error) {
    console.error(`  ${testCase.id}: TRIAGE ERROR ${errorText(error)}`);
    return {
      ...base,
      actual: "ERROR",
      status: "ERROR",
      error: errorText(error),
      judgeStatus: "NOT_RUN",
      triageUsage: (error as { usage?: Usage }).usage,
      rateLimitRetries: retries.count,
    };
  }

  const score = scoreTriage(testCase.expected.category, prediction.category);
  const predicted = {
    ...base,
    actual: score.actual,
    summary: prediction.summary,
    confidence: prediction.confidence,
    status: (score.passed ? "PASS" : "FAIL") as EvalResult["status"],
    triageUsage,
  };

  try {
    const r = await call<TriageJudgeResult>(
      (onUsage) => judgeTriageSummary(model, testCase.input, prediction, onUsage),
      `${testCase.id} judge`,
      retries,
    );
    const j = r.value;
    return {
      ...predicted,
      accuracy: j.accuracy.score,
      faithfulness: j.faithfulness.score,
      completeness: j.completeness.score,
      judgeStatus: "OK",
      judgeFeedback: { accuracy: j.accuracy.reason, faithfulness: j.faithfulness.reason, completeness: j.completeness.reason },
      judgeUsage: r.usage,
      rateLimitRetries: retries.count,
    };
  } catch (error) {
    // Keep the triage prediction: a judge failure is not an agent failure.
    console.error(`  ${testCase.id}: JUDGE ERROR ${errorText(error)}`);
    return {
      ...predicted,
      judgeStatus: "ERROR",
      judgeError: errorText(error),
      judgeUsage: (error as { usage?: Usage }).usage,
      rateLimitRetries: retries.count,
    };
  }
}

/** Latency and cost over one kind of call. */
function performanceOf(usages: Usage[]) {
  const latency = usages.map((u) => u.latency_ms);
  const total = usages.reduce(addUsage, ZERO_USAGE);
  const n = usages.length;
  return {
    calls: n,
    latencyMs: {
      mean: n ? Math.round(total.latency_ms / n) : 0,
      p50: percentile(latency, 50),
      p95: percentile(latency, 95),
      max: n ? Math.max(...latency) : 0,
    },
    inputTokens: total.input_tokens,
    outputTokens: total.output_tokens,
    costUsd: total.cost_usd,
    costPerCallUsd: n ? total.cost_usd / n : 0,
  };
}

async function runEvaluation() {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      limit: { type: "string" },
      only: { type: "string", multiple: true },
      label: { type: "string" },
    },
  });

  const dataset = await loadDataset();
  let testCases = dataset;
  if (values.only?.length) {
    const wanted = new Set(values.only.flatMap((v) => v.split(",")).map((v) => v.trim()));
    testCases = dataset.filter((c) => wanted.has(c.id));
    const missing = [...wanted].filter((id) => !testCases.some((c) => c.id === id));
    if (missing.length) throw new Error(`Unknown case id(s): ${missing.join(", ")}`);
  }
  if (values.limit) testCases = testCases.slice(0, Number(values.limit));

  // The runner does its own counted, longer rate-limit waiting (below), so the model's is off.
  const model = new GroqModel(config.groqApiKey, { maxRetries: 0, rateLimit: { retries: 0, maxWaitMs: 0 } });
  const startedAt = performance.now();
  const results: EvalResult[] = [];

  console.log(`\nRunning ${testCases.length} of ${dataset.length} evaluation cases on ${MODEL} (pacing ${DELAY_MS}ms)...\n`);

  for (const [i, testCase] of testCases.entries()) {
    console.log(`[${i + 1}/${testCases.length}] ${testCase.id}`);
    const r = await runCase(model, testCase);
    results.push(r);
    if (r.status !== "ERROR") {
      const ms = r.triageUsage?.latency_ms ?? 0;
      console.log(`  ${r.status} ${r.expected} -> ${r.actual} | ${ms}ms | judge ${r.judgeStatus}`);
    }
  }

  // Classification metrics
  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  const errors = results.filter((r) => r.status === "ERROR").length;
  const completed = passed + failed;
  const accuracy = completed > 0 ? (passed / completed) * 100 : 0;
  const coverage = results.length > 0 ? (completed / results.length) * 100 : 0;

  // Judge metrics
  const judged = results.filter((r) => r.judgeStatus === "OK");
  const judgeErrors = results.filter((r) => r.judgeStatus === "ERROR").length;
  const average = (key: "accuracy" | "faithfulness" | "completeness") =>
    judged.length ? judged.reduce((s, r) => s + (r[key] ?? 0), 0) / judged.length : 0;

  // Accuracy by tag, so the adversarial slices are visible on their own.
  const byTag: Record<string, { cases: number; passed: number }> = {};
  for (const r of results) {
    for (const tag of r.tags) {
      byTag[tag] ??= { cases: 0, passed: 0 };
      byTag[tag].cases++;
      if (r.status === "PASS") byTag[tag].passed++;
    }
  }

  // Performance
  const triageUsages = results.flatMap((r) => (r.status !== "ERROR" && r.triageUsage ? [r.triageUsage] : []));
  const judgeUsages = results.flatMap((r) => (r.judgeStatus === "OK" && r.judgeUsage ? [r.judgeUsage] : []));
  const allSpend = results.reduce(
    (s, r) => s + (r.triageUsage?.cost_usd ?? 0) + (r.judgeUsage?.cost_usd ?? 0),
    0,
  );
  const performance_ = {
    model: MODEL,
    pricingUsdPerMillion: { input: PRICING.inputPerMillion, output: PRICING.outputPerMillion },
    triage: performanceOf(triageUsages),
    judge: performanceOf(judgeUsages),
    evalCostUsd: allSpend,
    rateLimitRetries: results.reduce((s, r) => s + r.rateLimitRetries, 0),
    wallClockSeconds: Math.round((performance.now() - startedAt) / 1000),
  };

  // Console report
  console.log("\n========== EVALUATION RESULTS ==========");
  console.table(
    results.map((r) => ({
      id: r.id,
      expected: r.expected,
      actual: r.actual,
      status: r.status,
      confidence: r.confidence ?? "N/A",
      ms: r.triageUsage?.latency_ms ?? "N/A",
      judge: r.judgeStatus === "OK" ? `${r.accuracy}/${r.faithfulness}/${r.completeness}` : r.judgeStatus,
    })),
  );

  for (const r of results.filter((r) => r.status === "FAIL" || r.status === "ERROR")) {
    console.log(`\n${r.id} [${r.status}] expected ${r.expected}, got ${r.actual}`);
    console.log(`  Summary : ${r.summary ?? r.error ?? "-"}`);
  }

  console.log("\n========== CLASSIFICATION ==========");
  console.log(`Cases                : ${results.length}`);
  console.log(`Passed / failed      : ${passed} / ${failed}`);
  console.log(`Triage errors        : ${errors}`);
  console.log(`Accuracy             : ${accuracy.toFixed(2)}%`);
  console.log(`Coverage             : ${coverage.toFixed(2)}%`);

  console.log("\n========== LLM JUDGE (1-5) ==========");
  console.log(`Judged / errors      : ${judged.length} / ${judgeErrors}`);
  console.log(`Accuracy             : ${average("accuracy").toFixed(2)}`);
  console.log(`Faithfulness         : ${average("faithfulness").toFixed(2)}`);
  console.log(`Completeness         : ${average("completeness").toFixed(2)}`);

  const t = performance_.triage;
  console.log("\n========== COST AND LATENCY (triage call) ==========");
  console.log(`Latency p50 / p95    : ${t.latencyMs.p50} / ${t.latencyMs.p95} ms (max ${t.latencyMs.max})`);
  console.log(`Tokens in / out      : ${t.inputTokens} / ${t.outputTokens}`);
  console.log(`Cost per triage      : $${t.costPerCallUsd.toFixed(7)}`);
  console.log(`Whole eval spend     : $${allSpend.toFixed(6)} (incl. judge)`);
  console.log(`Rate-limit waits     : ${performance_.rateLimitRetries}`);
  console.log(`Wall clock           : ${performance_.wallClockSeconds}s`);

  const report = {
    version: values.label ?? "triage-v2",
    createdAt: new Date().toISOString(),
    datasetCases: dataset.length,
    metrics: {
      totalCases: results.length,
      completed,
      passed,
      failed,
      errors,
      accuracy,
      coverage,
      judge: {
        successfullyJudged: judged.length,
        errors: judgeErrors,
        accuracy: average("accuracy"),
        faithfulness: average("faithfulness"),
        completeness: average("completeness"),
      },
      byTag,
      performance: performance_,
    },
    results,
  };

  await mkdir(new URL("./reports/", import.meta.url), { recursive: true });
  await writeFile(new URL("./reports/latest.json", import.meta.url), JSON.stringify(report, null, 2) + "\n", "utf-8");
  console.log("\nEvaluation report saved to evals/reports/latest.json");
}

if (import.meta.main) {
  runEvaluation().catch((error) => {
    console.error("Evaluation failed:", error);
    process.exitCode = 1;
  });
}
