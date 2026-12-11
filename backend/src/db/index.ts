import { Pool } from "pg";
import { readFileSync } from "node:fs";
import { config } from "../config.ts";
import type { Usage } from "../agent/usage.ts";

// pg returns numeric(10,2) as a string, which is what we want: money never becomes a float.
export const pool = new Pool({ connectionString: config.databaseUrl });

export async function migrate(): Promise<void> {
  await pool.query(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
}

export async function audit(
  ticketId: number,
  kind: "llm" | "tool" | "decision",
  name: string,
  input: unknown,
  output: unknown,
  metrics?: Partial<Usage>,
): Promise<void> {
  await pool.query(
    `INSERT INTO audit_log (ticket_id, kind, name, input, output, latency_ms, input_tokens, output_tokens, cost_usd)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      ticketId,
      kind,
      name,
      JSON.stringify(input ?? null),
      JSON.stringify(output ?? null),
      metrics?.latency_ms ?? null,
      metrics?.input_tokens ?? null,
      metrics?.output_tokens ?? null,
      metrics?.cost_usd ?? null,
    ],
  );
}
