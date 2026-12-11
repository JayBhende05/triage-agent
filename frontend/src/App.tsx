// One page: top bar, then the queue (left) and one ticket's evidence (right).
// Each pane scrolls on its own. Background work never blocks the page: polling shows progress.
import { useCallback, useState } from "react";
import { isApiError, messageFor } from "./api/client";
import { useAppConfig, useHealth, useMetrics, useResetDemo, useTickets } from "./api/hooks";
import { duration, usd } from "./lib/format";
import { NewTicketForm } from "./components/NewTicketForm";
import { QueuePane } from "./components/QueuePane";
import { TicketDetail } from "./components/TicketDetail";
import { useToast } from "./components/Toasts";
import { useSelectedTicket } from "./lib/useSelectedTicket";

export default function App() {
  const [selected, select] = useSelectedTicket();
  const [creating, setCreating] = useState(false);
  const tickets = useTickets();
  const toast = useToast();

  const onDecided = useCallback(
    (ticketId: number, verdict: "approve" | "reject") => {
      toast(verdict === "reject" ? "Rejected." : "Approved. Finishing in the background.");
      // Open the next ticket waiting for approval, so a review session keeps moving.
      const next = tickets.data?.find((t) => t.status === "awaiting_approval" && t.id !== ticketId);
      if (next) select(next.id);
    },
    [tickets.data, select, toast],
  );

  const clearSelection = useCallback(() => select(null), [select]);

  return (
    <div className="grid h-dvh grid-rows-[auto_auto_1fr] bg-zinc-50 text-zinc-900">
      <TopBar />
      <NetworkBanner failed={isApiError(tickets.error, "network")} />
      {/* Phones show one pane: the queue, or the open ticket with a way back. */}
      <main className="grid min-h-0 grid-cols-1 md:grid-cols-[minmax(340px,1fr)_2fr]">
        <QueuePane
          className={selected === null ? "" : "hidden md:flex"}
          selected={selected}
          onSelect={select}
          onNew={() => setCreating(true)}
        />
        <div className={`min-h-0 overflow-y-auto bg-zinc-50 ${selected === null ? "hidden md:block" : ""}`}>
          {selected !== null && (
            <div className="sticky top-0 z-10 border-b border-zinc-200 bg-white/95 px-2 py-1.5 backdrop-blur md:hidden">
              <button
                type="button"
                onClick={clearSelection}
                className="rounded-md px-2 py-1.5 text-sm font-medium text-indigo-700 active:bg-indigo-50"
              >
                ← Queue
              </button>
            </div>
          )}
          {selected === null ? (
            <p className="px-8 py-16 text-center text-sm text-zinc-500">
              Pick a ticket from the queue to see what the agent did.
            </p>
          ) : (
            <TicketDetail key={selected} ticketId={selected} onGone={clearSelection} onDecided={onDecided} />
          )}
        </div>
      </main>
      {creating && (
        <NewTicketForm
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            select(id);
          }}
        />
      )}
    </div>
  );
}

function TopBar() {
  const health = useHealth();
  const tickets = useTickets();
  const metrics = useMetrics().data;
  const demo = useAppConfig().data?.demo ?? false;
  const reset = useResetDemo();
  const toast = useToast();
  const all = tickets.data ?? [];
  const count = (s: string) => all.filter((t) => t.status === s).length;

  return (
    <header className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-zinc-200 bg-white px-4 py-2.5 md:px-5 md:py-3">
      <div className="flex min-w-0 items-baseline gap-3">
        <h1 className="text-base font-semibold tracking-tight">Triage Desk</h1>
        <span className="hidden text-xs text-zinc-500 lg:inline">The model proposes; code decides; you approve.</span>
      </div>
      <div className="order-last flex w-full flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500 sm:order-none sm:ml-auto sm:w-auto sm:justify-end md:gap-x-4">
        <span>{count("awaiting_approval")} awaiting</span>
        <span className="hidden sm:inline">{count("resolved")} resolved</span>
        <span className="hidden sm:inline">{count("escalated")} escalated</span>
        <span className="hidden sm:inline">{count("failed")} failed</span>
        {metrics && metrics.tickets > 0 && (
          <span
            className="font-mono tabular-nums sm:border-l sm:border-zinc-200 sm:pl-4"
            title={`${metrics.tickets} tickets, ${metrics.llm_calls} model calls, ${usd(metrics.cost_usd)} total`}
          >
            {usd(metrics.avg_cost_per_ticket_usd)}/ticket · p95 {duration(metrics.ticket_latency_ms.p95)}
          </span>
        )}
        {demo && (
          <button
            type="button"
            disabled={reset.isPending}
            onClick={() =>
              reset.mutate(undefined, {
                onSuccess: () => toast("Demo reset: the six sample tickets are back."),
                onError: (err) => toast(messageFor(err) ?? "Reset failed.", "error"),
              })
            }
            className="ml-auto rounded border border-zinc-300 px-2 py-0.5 text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 sm:ml-0"
          >
            Reset demo
          </button>
        )}
      </div>
      {/* Phones: beside the title, with the stats on their own row below. */}
      <span className="ml-auto flex items-center gap-1.5 text-xs text-zinc-500 sm:order-last sm:ml-0">
        <span className={`size-2 rounded-full ${health.data?.ok ? "bg-emerald-500" : "bg-zinc-300"}`} />
        API
      </span>
    </header>
  );
}

/** Shown while the API is unreachable; the data on screen stays and polling keeps retrying. */
function NetworkBanner({ failed }: { failed: boolean }) {
  if (!failed) return <div />;
  return (
    <div role="alert" className="bg-amber-100 px-5 py-1.5 text-center text-sm text-amber-900">
      Can't reach the server. Retrying...
    </div>
  );
}
