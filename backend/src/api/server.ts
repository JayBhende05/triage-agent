import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import type { TriageGraph } from "../agent/graph.ts";
import { pool } from "../db/index.ts";
import { AppError } from "../lib/errors.ts";
import { claimTicket, decide, runClaimed } from "../agent/service.ts";
import { percentile } from "../agent/usage.ts";
import { config, type DemoLimits } from "../config.ts";
import { seed } from "../db/seed.ts";
import { serveStatic } from "./static.ts";

function parse<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data);
  if (!r.success) throw new AppError(422, "invalid_request", z.prettifyError(r.error));
  return r.data;
}

const Id = z.object({ id: z.coerce.number().int().positive() });
const NewTicket = z.strictObject({
  from_email: z.string().trim().toLowerCase().pipe(z.email()),
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(4000), // bounds what one run can cost
});
const Queue = z.object({ status: z.enum(["pending", "approved", "rejected"]).optional() });

export type App = FastifyInstance & { idle(): Promise<void> };

export interface AppOptions {
  /** Public-demo guards. Undefined (the default outside DEMO_MODE) disables them. */
  demo?: DemoLimits;
  /** Directory of the built frontend to serve for non-/api paths. */
  staticDir?: string;
}

/** Sums of the LLM rows of one ticket's audit log, across all its runs. */
const USAGE_TOTALS = `
  COALESCE(SUM(latency_ms) FILTER (WHERE kind = 'llm'), 0)::int AS llm_latency_ms,
  COALESCE(SUM(latency_ms), 0)::int                              AS agent_latency_ms,
  COALESCE(SUM(input_tokens), 0)::int                            AS input_tokens,
  COALESCE(SUM(output_tokens), 0)::int                           AS output_tokens,
  COALESCE(SUM(cost_usd), 0)::float8                             AS cost_usd,
  COUNT(*) FILTER (WHERE kind = 'llm')::int                      AS llm_calls`;

export function buildApp(graph: TriageGraph, options: AppOptions = { demo: config.demo, staticDir: config.staticDir }): App {
  // trustProxy: behind a host's load balancer, req.ip is the client, not the proxy.
  const app = Fastify({ trustProxy: !!options.demo });
  // Background runs, so a test (or a shutdown) can wait for them.
  const running = new Set<Promise<void>>();

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(422).send({ error: { code: "invalid_request", message: (err as Error).message } });
    }
    app.log.error(err);
    return reply.code(500).send({ error: { code: "internal", message: "something went wrong" } });
  });
  app.setNotFoundHandler(async (req, reply) => {
    if (options.staticDir && req.method === "GET" && !req.url.startsWith("/api")) {
      if (await serveStatic(options.staticDir, req.url, reply)) return reply;
    }
    return reply.code(404).send({ error: { code: "not_found", message: "no such route" } });
  });

  /** Demo only: throws 429 when this client or the whole demo has used up its runs. */
  async function checkDemoBudget(ip: string): Promise<void> {
    const demo = options.demo;
    if (!demo) return;
    const { rows } = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS day,
              COUNT(*) FILTER (WHERE created_at > now() - interval '1 hour' AND client_ip = $1)::int AS ip_hour
         FROM run_ledger`,
      [ip],
    );
    if (rows[0].day >= demo.dailyRunLimit) {
      throw new AppError(429, "demo_daily_limit", "The demo has reached its daily run limit. Try again tomorrow.");
    }
    if (rows[0].ip_hour >= demo.runsPerIpPerHour) {
      throw new AppError(429, "demo_rate_limit", "You have used this hour's demo runs. Try again later.");
    }
  }

  app.get("/api/health", async () => {
    await pool.query("SELECT 1");
    return { ok: true };
  });

  app.get("/api/tickets", async () => {
    const { rows } = await pool.query(
      `SELECT t.id, t.from_email, t.subject, t.status, t.category, t.final_action, a.id AS approval_id, a.reasons
         FROM tickets t LEFT JOIN approvals a ON a.ticket_id = t.id ORDER BY t.id DESC`,
    );
    return { tickets: rows };
  });

  app.post("/api/tickets", async (req, reply) => {
    const t = parse(NewTicket, req.body);
    const { rows } = await pool.query(
      "INSERT INTO tickets (from_email, subject, body) VALUES ($1,$2,$3) RETURNING *",
      [t.from_email, t.subject, t.body],
    );
    return reply.code(201).send(rows[0]);
  });

  app.post("/api/tickets/:id/run", async (req, reply) => {
    const { id } = parse(Id, req.params);
    await checkDemoBudget(req.ip);
    await claimTicket(id); // 404 or 409 here, before anything is started
    await pool.query("INSERT INTO run_ledger (ticket_id, client_ip) VALUES ($1,$2)", [id, req.ip]);
    const task = runClaimed(id, graph).finally(() => running.delete(task));
    running.add(task);
    return reply.code(202).send({ id, status: "running" });
  });

  app.get("/api/tickets/:id", async (req) => {
    const { id } = parse(Id, req.params);
    const { rows } = await pool.query("SELECT * FROM tickets WHERE id = $1", [id]);
    if (!rows[0]) throw new AppError(404, "ticket_not_found", `no ticket ${id}`);
    const [approval, refunds, auditRows, usage, state] = await Promise.all([
      pool.query("SELECT * FROM approvals WHERE ticket_id = $1", [id]),
      pool.query("SELECT * FROM refunds WHERE ticket_id = $1 ORDER BY id", [id]),
      pool.query("SELECT *, cost_usd::float8 AS cost_usd FROM audit_log WHERE ticket_id = $1 ORDER BY id", [id]),
      pool.query(`SELECT ${USAGE_TOTALS} FROM audit_log WHERE ticket_id = $1`, [id]),
      graph.getState({ configurable: { thread_id: String(id) } }),
    ]);
    return {
      ticket: rows[0],
      proposal: state.values?.proposal ?? approval.rows[0]?.proposal ?? null,
      approval: approval.rows[0] ?? null,
      refunds: refunds.rows,
      audit: auditRows.rows,
      usage: usage.rows[0],
    };
  });

  /** Cost and latency across every ticket the agent has worked on. */
  app.get("/api/metrics", async () => {
    const [perTicket, perCall] = await Promise.all([
      pool.query(`SELECT ticket_id, ${USAGE_TOTALS} FROM audit_log GROUP BY ticket_id HAVING COUNT(*) FILTER (WHERE kind = 'llm') > 0`),
      pool.query("SELECT latency_ms FROM audit_log WHERE kind = 'llm' AND latency_ms IS NOT NULL"),
    ]);
    const tickets = perTicket.rows as { agent_latency_ms: number; cost_usd: number; input_tokens: number; output_tokens: number; llm_calls: number }[];
    const sum = (k: "cost_usd" | "input_tokens" | "output_tokens" | "llm_calls") => tickets.reduce((a, t) => a + t[k], 0);
    const ticketLatency = tickets.map((t) => t.agent_latency_ms);
    const callLatency = perCall.rows.map((r) => r.latency_ms as number);
    const n = tickets.length;
    return {
      tickets: n,
      llm_calls: sum("llm_calls"),
      input_tokens: sum("input_tokens"),
      output_tokens: sum("output_tokens"),
      cost_usd: sum("cost_usd"),
      avg_cost_per_ticket_usd: n ? sum("cost_usd") / n : 0,
      ticket_latency_ms: { p50: percentile(ticketLatency, 50), p95: percentile(ticketLatency, 95) },
      llm_call_latency_ms: { p50: percentile(callLatency, 50), p95: percentile(callLatency, 95) },
    };
  });

  app.get("/api/approvals", async (req) => {
    const { status } = parse(Queue, req.query);
    const { rows } = await pool.query(
      `SELECT a.*, t.subject, t.from_email FROM approvals a JOIN tickets t ON t.id = a.ticket_id
        WHERE ($1::text IS NULL OR a.status = $1) ORDER BY a.id`,
      [status ?? null],
    );
    return { approvals: rows };
  });

  app.post("/api/approvals/:id/decision", async (req) => {
    const { id } = parse(Id, req.params);
    return decide(id, req.body, graph);
  });

  if (options.demo) {
    /** Demo only: put the six sample tickets back. Refused while a run is in flight. */
    app.post("/api/demo/reset", async () => {
      if (running.size > 0) throw new AppError(409, "busy", "A run is in progress. Try again in a moment.");
      const { rows } = await pool.query("SELECT 1 FROM tickets WHERE status = 'running' LIMIT 1");
      if (rows[0]) throw new AppError(409, "busy", "A run is in progress. Try again in a moment.");
      await seed();
      return { ok: true };
    });
  }

  app.get("/api/config", async () => ({ demo: !!options.demo }));

  app.addHook("onClose", async () => {
    await Promise.allSettled([...running]);
  });
  return Object.assign(app, { idle: () => Promise.allSettled([...running]).then(() => {}) });
}
