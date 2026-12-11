// Every step the agent took, in order, from audit_log. Amber marks a failed tool call or an
// error; the input and output of a step open on click. Rendered as text, never as HTML.
import type { AuditRow } from "../api/client";
import { duration, time, usd, words } from "../lib/format";
import { Chip } from "./ui";

const KIND_TONES = { llm: "info", tool: "neutral", decision: "risk" } as const;

function isFailure(row: AuditRow): boolean {
  const out = row.output as { ok?: boolean; error?: unknown } | null;
  return row.name === "error" || out?.ok === false || (row.kind === "llm" && !!out && "error" in out);
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export function TraceTimeline({ audit }: { audit: AuditRow[] }) {
  if (audit.length === 0) return <p className="text-sm text-zinc-500">No steps recorded yet.</p>;
  return (
    <ol className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 bg-white">
      {audit.map((row) => (
        <li key={row.id}>
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm hover:bg-zinc-50">
              <span className="hidden w-16 shrink-0 font-mono text-xs text-zinc-400 sm:block">{time(row.created_at)}</span>
              <Chip tone={KIND_TONES[row.kind]}>{row.kind}</Chip>
              <span className="font-medium">{words(row.name)}</span>
              {isFailure(row) && <Chip tone="risk">failed</Chip>}
              <Cost row={row} />
              <span aria-hidden className="text-zinc-400 group-open:rotate-90">›</span>
            </summary>
            <div className="grid gap-2 border-t border-zinc-100 bg-zinc-50 px-3 py-2 md:grid-cols-2">
              <Block label="Input" value={row.input} />
              <Block label="Output" value={row.output} />
            </div>
          </details>
        </li>
      ))}
    </ol>
  );
}

/** Latency for every timed step; tokens and cost for model calls. */
function Cost({ row }: { row: AuditRow }) {
  if (row.latency_ms === null || row.latency_ms === undefined) return <span className="ml-auto" />;
  const tokens = row.input_tokens !== null ? (row.input_tokens ?? 0) + (row.output_tokens ?? 0) : null;
  return (
    <span className="ml-auto flex items-center gap-2 font-mono text-[11px] tabular-nums text-zinc-500">
      <span>{duration(row.latency_ms)}</span>
      {tokens !== null && (
        <span className="hidden sm:inline" title={`${row.input_tokens} in / ${row.output_tokens} out`}>{tokens.toLocaleString()} tok</span>
      )}
      {row.cost_usd !== null && <span>{usd(row.cost_usd)}</span>}
    </span>
  );
}

function Block({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">{label}</div>
      <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-white p-2 font-mono text-xs text-zinc-700 ring-1 ring-zinc-200">
        {value === null || value === undefined ? "—" : json(value)}
      </pre>
    </div>
  );
}
