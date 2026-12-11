import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/api/server.ts";
import { pool } from "../src/db/index.ts";
import { seed } from "../src/db/seed.ts";
import { runTicket } from "../src/agent/service.ts";
import { costOf, percentile, usageOf } from "../src/agent/usage.ts";
import { newGraph, scripts } from "./support/harness.ts";
import { SCRIPTED_USAGE } from "./support/scripted-model.ts";

beforeEach(async () => {
  await seed();
  await pool.query("TRUNCATE run_ledger");
});

describe("usage math", () => {
  test("cost is tokens times the per-million price", () => {
    expect(costOf(1_000_000, 0, { inputPerMillion: 0.075, outputPerMillion: 0.3 })).toBeCloseTo(0.075, 10);
    expect(costOf(2000, 500, { inputPerMillion: 0.075, outputPerMillion: 0.3 })).toBeCloseTo(0.0003, 10);
    expect(usageOf(12.6, 10, 5).latency_ms).toBe(13);
  });

  test("percentile is nearest-rank and safe on empty input", () => {
    expect(percentile([], 95)).toBe(0);
    expect(percentile([5], 50)).toBe(5);
    const xs = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(xs, 50)).toBe(50);
    expect(percentile(xs, 95)).toBe(100);
    expect(percentile([3, 1, 2], 100)).toBe(3);
  });
});

describe("usage in the audit log", () => {
  test("every LLM step records latency, tokens and cost; tool steps record latency", async () => {
    const { graph } = await newGraph(scripts.refund());
    await runTicket(2, graph);
    const { rows } = await pool.query(
      "SELECT kind, latency_ms, input_tokens, output_tokens, cost_usd::float8 AS cost FROM audit_log WHERE ticket_id = 2 ORDER BY id",
    );
    const llm = rows.filter((r) => r.kind === "llm");
    expect(llm.length).toBe(4); // triage, 2 lookup turns, propose
    for (const r of llm) {
      expect(r).toMatchObject({ latency_ms: SCRIPTED_USAGE.latency_ms, input_tokens: 100, output_tokens: 20 });
      expect(r.cost).toBeCloseTo(SCRIPTED_USAGE.cost_usd, 10);
    }
    const tools = rows.filter((r) => r.kind === "tool");
    expect(tools.length).toBe(2);
    for (const r of tools) {
      expect(r.latency_ms).toBeGreaterThanOrEqual(0);
      expect(r.input_tokens).toBeNull();
    }
  });

  test("a rejected (schema-invalid) answer is still counted", async () => {
    const bad = { category: "nonsense", confidence: 2, summary: "x" };
    const { graph } = await newGraph({ triage: [bad, bad] });
    await runTicket(1, graph);
    const { rows } = await pool.query("SELECT input_tokens, output FROM audit_log WHERE ticket_id = 1 AND kind = 'llm'");
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.output.error).toBeDefined();
      expect(r.input_tokens).toBe(100);
    }
  });
});

describe("usage over the API", () => {
  test("ticket detail carries totals, and /api/metrics aggregates across tickets", async () => {
    const { graph } = await newGraph(scripts.refund());
    const app = buildApp(graph, {});
    await runTicket(2, graph);

    const detail = (await app.inject({ method: "GET", url: "/api/tickets/2" })).json();
    expect(detail.usage).toMatchObject({ llm_calls: 4, input_tokens: 400, output_tokens: 80 });
    expect(detail.usage.cost_usd).toBeCloseTo(4 * SCRIPTED_USAGE.cost_usd, 10);
    expect(detail.usage.llm_latency_ms).toBe(4 * SCRIPTED_USAGE.latency_ms);
    expect(typeof detail.audit.find((a: { kind: string }) => a.kind === "llm").cost_usd).toBe("number");

    const m = (await app.inject({ method: "GET", url: "/api/metrics" })).json();
    expect(m).toMatchObject({ tickets: 1, llm_calls: 4, input_tokens: 400, output_tokens: 80 });
    expect(m.avg_cost_per_ticket_usd).toBeCloseTo(4 * SCRIPTED_USAGE.cost_usd, 10);
    expect(m.llm_call_latency_ms).toEqual({ p50: SCRIPTED_USAGE.latency_ms, p95: SCRIPTED_USAGE.latency_ms });
  });
});

describe("demo mode", () => {
  test("limits runs per client per hour with a 429", async () => {
    const { graph } = await newGraph({ triage: [new Error("503"), new Error("503")] });
    const app = buildApp(graph, { demo: { runsPerIpPerHour: 1, dailyRunLimit: 100 } });
    expect((await app.inject({ method: "POST", url: "/api/tickets/1/run" })).statusCode).toBe(202);
    await app.idle();
    const second = await app.inject({ method: "POST", url: "/api/tickets/2/run" });
    expect(second.statusCode).toBe(429);
    expect(second.json().error.code).toBe("demo_rate_limit");
  });

  test("stops every client at the daily cap, and a reset does not clear it", async () => {
    const { graph } = await newGraph({ triage: [new Error("503")] });
    const app = buildApp(graph, { demo: { runsPerIpPerHour: 100, dailyRunLimit: 1 } });
    expect((await app.inject({ method: "POST", url: "/api/tickets/1/run" })).statusCode).toBe(202);
    await app.idle();
    expect((await app.inject({ method: "POST", url: "/api/demo/reset" })).json()).toEqual({ ok: true });
    const capped = await app.inject({ method: "POST", url: "/api/tickets/2/run", remoteAddress: "10.0.0.9" });
    expect(capped.statusCode).toBe(429);
    expect(capped.json().error.code).toBe("demo_daily_limit");
  });

  test("reset puts the sample tickets back; it does not exist outside demo mode", async () => {
    const { graph } = await newGraph({});
    await pool.query("UPDATE tickets SET status = 'resolved'");
    const demo = buildApp(graph, { demo: { runsPerIpPerHour: 10, dailyRunLimit: 10 } });
    await demo.inject({ method: "POST", url: "/api/demo/reset" });
    const { rows } = await pool.query("SELECT DISTINCT status FROM tickets");
    expect(rows).toEqual([{ status: "new" }]);
    expect((await demo.inject({ method: "GET", url: "/api/config" })).json()).toEqual({ demo: true });

    const plain = buildApp(graph, {});
    expect((await plain.inject({ method: "POST", url: "/api/demo/reset" })).statusCode).toBe(404);
  });

  test("new tickets are size-capped", async () => {
    const { graph } = await newGraph({});
    const app = buildApp(graph, {});
    const r = await app.inject({
      method: "POST",
      url: "/api/tickets",
      payload: { from_email: "a@b.com", subject: "s", body: "x".repeat(4001) },
    });
    expect(r.statusCode).toBe(422);
  });
});

describe("static frontend", () => {
  test("serves files, falls back to index.html, and never leaves the build folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "triage-static-"));
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "index.html"), "<!doctype html><title>app</title>");
    await writeFile(join(dir, "assets", "app-abc.js"), "console.log(1)");
    const { graph } = await newGraph({});
    const app = buildApp(graph, { staticDir: dir });

    const js = await app.inject({ method: "GET", url: "/assets/app-abc.js" });
    expect(js.statusCode).toBe(200);
    expect(js.headers["content-type"]).toContain("javascript");
    expect(js.headers["cache-control"]).toContain("immutable");

    const deep = await app.inject({ method: "GET", url: "/tickets/4" });
    expect(deep.body).toContain("<title>app</title>");

    const escape = await app.inject({ method: "GET", url: "/..%2f..%2fpackage.json" });
    expect(escape.body).toContain("<title>app</title>");

    const api = await app.inject({ method: "GET", url: "/api/nope" });
    expect(api.statusCode).toBe(404);
    expect(api.json().error.code).toBe("not_found");
  });
});
