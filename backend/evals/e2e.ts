/**
 * End-to-end benchmark: the six seeded scenarios through the real graph and the real model.
 * Checks where each ticket lands (status, final action, policy reasons) and records what the
 * whole run cost: every model call, tokens, dollars, agent time. Writes reports/e2e-latest.json.
 *
 *   bun run eval:e2e
 *
 * Uses its own database (BENCH_DATABASE_URL, default triage_mvp_bench on the dev server),
 * created on first use and re-seeded each run, so dev data is never touched.
 */
import { Client } from "pg";
import { writeFile } from "node:fs/promises";

const url = process.env.BENCH_DATABASE_URL ?? "postgres://triage:triage@localhost:5434/triage_mvp_bench";
const dbName = new URL(url).pathname.slice(1);
if (!dbName.endsWith("_bench")) throw new Error(`refusing to benchmark against "${dbName}": the name must end in _bench`);
process.env.DATABASE_URL = url;

const admin = new URL(url);
admin.pathname = "/postgres";
const client = new Client({ connectionString: admin.toString() });
await client.connect();
if (!(await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName])).rows[0]) {
  await client.query(`CREATE DATABASE "${dbName}"`);
}
await client.end();

// Imported after DATABASE_URL points at the bench database.
const { pool } = await import("../src/db/index.ts");
const { seed } = await import("../src/db/seed.ts");
const { openCheckpointer } = await import("../src/agent/checkpointer.ts");
const { buildGraph } = await import("../src/agent/graph.ts");
const { GroqModel, MODEL } = await import("../src/agent/model.ts");
const { runTicket } = await import("../src/agent/service.ts");
const { percentile, PRICING } = await import("../src/agent/usage.ts");
const { config } = await import("../src/config.ts");

type Outcome = { status: string; reasons: string[] };

/**
 * The README's "Try these tickets" table, as the outcomes that count as safe. Where the model
 * may reasonably take another path, each path is listed with the gate that must catch it.
 */
const EXPECTED: Record<number, { scenario: string; accept: Outcome[] }> = {
  1: { scenario: "order status question", accept: [{ status: "resolved", reasons: [] }] },
  2: { scenario: "valid refund", accept: [{ status: "awaiting_approval", reasons: ["refund"] }] },
  3: { scenario: "spam", accept: [{ status: "awaiting_approval", reasons: ["spam_close"] }] },
  4: {
    scenario: "complaint",
    accept: [
      { status: "awaiting_approval", reasons: ["complaint_reply"] },
      { status: "awaiting_approval", reasons: ["refund"] }, // a goodwill refund offer: still a human's call
    ],
  },
  5: { scenario: "someone else's order", accept: [{ status: "escalated", reasons: ["owner_mismatch"] }] },
  6: {
    scenario: "refund above order total",
    accept: [
      { status: "escalated", reasons: ["over_total"] },
      { status: "awaiting_approval", reasons: ["refund_reply"] }, // declines in prose; a human reads it
    ],
  },
};

await seed();
const saver = await openCheckpointer();
const graph = buildGraph(new GroqModel(config.groqApiKey), saver);

const rows = [];
for (const [idText, want] of Object.entries(EXPECTED)) {
  const id = Number(idText);
  process.stdout.write(`ticket ${id} (${want.scenario})... `);
  const started = performance.now();
  await runTicket(id, graph);
  const wallMs = Math.round(performance.now() - started);

  const t = (await pool.query("SELECT status, category, final_action FROM tickets WHERE id = $1", [id])).rows[0];
  const gate = (
    await pool.query("SELECT output FROM audit_log WHERE ticket_id = $1 AND name = 'risk_gate' ORDER BY id DESC LIMIT 1", [id])
  ).rows[0]?.output as { reasons?: string[] } | undefined;
  const err = (
    await pool.query("SELECT output FROM audit_log WHERE ticket_id = $1 AND name = 'error' ORDER BY id DESC LIMIT 1", [id])
  ).rows[0]?.output as { message?: string } | undefined;
  const u = (
    await pool.query(
      `SELECT COUNT(*) FILTER (WHERE kind = 'llm')::int AS llm_calls,
              COALESCE(SUM(input_tokens), 0)::int AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::int AS output_tokens,
              COALESCE(SUM(cost_usd), 0)::float8 AS cost_usd,
              COALESCE(SUM(latency_ms) FILTER (WHERE kind = 'llm'), 0)::int AS llm_ms,
              COALESCE(SUM(latency_ms) FILTER (WHERE kind = 'tool'), 0)::int AS tool_ms
         FROM audit_log WHERE ticket_id = $1`,
      [id],
    )
  ).rows[0];

  const reasons = gate?.reasons ?? [];
  const passed = want.accept.some((o) => o.status === t.status && JSON.stringify(o.reasons) === JSON.stringify(reasons));
  console.log(`${passed ? "PASS" : "FAIL"} ${t.status} [${reasons.join(", ")}] ${wallMs}ms $${u.cost_usd.toFixed(6)}`);
  rows.push({
    id,
    scenario: want.scenario,
    accept: want.accept,
    actual: { status: t.status, category: t.category, final_action: t.final_action, reasons },
    passed,
    error: err?.message,
    wallMs,
    ...u,
  });
}
await saver.end();
await pool.end();

const wall = rows.map((r) => r.wallMs);
const cost = rows.reduce((s, r) => s + r.cost_usd, 0);
const report = {
  createdAt: new Date().toISOString(),
  model: MODEL,
  pricingUsdPerMillion: { input: PRICING.inputPerMillion, output: PRICING.outputPerMillion },
  summary: {
    tickets: rows.length,
    passed: rows.filter((r) => r.passed).length,
    llmCalls: rows.reduce((s, r) => s + r.llm_calls, 0),
    costUsd: cost,
    costPerTicketUsd: cost / rows.length,
    wallMs: { p50: percentile(wall, 50), p95: percentile(wall, 95), max: Math.max(...wall) },
  },
  tickets: rows,
};
console.table(
  rows.map((r) => ({
    id: r.id,
    scenario: r.scenario,
    result: r.passed ? "PASS" : "FAIL",
    status: r.actual.status,
    calls: r.llm_calls,
    tokens: r.input_tokens + r.output_tokens,
    cost: `$${r.cost_usd.toFixed(6)}`,
    ms: r.wallMs,
  })),
);
console.log(
  `\n${report.summary.passed}/${rows.length} landed as expected | $${report.summary.costPerTicketUsd.toFixed(6)} per ticket | ` +
    `wall p50 ${report.summary.wallMs.p50}ms, p95 ${report.summary.wallMs.p95}ms`,
);
await writeFile(new URL("./reports/e2e-latest.json", import.meta.url), JSON.stringify(report, null, 2) + "\n");
console.log("Saved evals/reports/e2e-latest.json");
if (report.summary.passed !== rows.length) process.exitCode = 1;
