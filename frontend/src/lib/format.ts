// Display helpers. Money arrives as a string ("499.00"); it becomes a number only to be shown.
const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });

export function inr(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "—";
  return rupees.format(Number(value));
}

const ACTIONS: Record<string, string> = {
  reply: "Reply",
  refund_and_reply: "Refund + reply",
  close_spam: "Close as spam",
  escalate: "Escalate",
};

export function actionLabel(action: string | null | undefined): string {
  if (!action) return "—";
  return ACTIONS[action] ?? action;
}

/** "owner_mismatch" -> "owner mismatch", for statuses, categories and reason codes. */
export function words(code: string | null | undefined): string {
  return code ? code.replaceAll("_", " ") : "—";
}

export function time(timestamp: string): string {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** A model-provider error in plain words; the raw message stays in the trace. */
export function explainFailure(message: string | null | undefined): string | null {
  if (!message) return null;
  if (/401|authentication|API key/i.test(message))
    return "The model rejected the API key, or none is set. Check GROQ_API_KEY in .env and restart the API.";
  if (/413|too large/i.test(message))
    return "The request is bigger than the tokens-per-minute limit. Wait a minute and run it again.";
  if (/429|quota|rate.?limit/i.test(message))
    return "The model rate limit is used up. Wait for it to reset, then run the ticket again.";
  if (/503|529|UNAVAILABLE|overloaded|high demand/i.test(message))
    return "The model provider is overloaded. Try again in a few minutes.";
  if (/504|timed? ?out/i.test(message)) return "The model call timed out. Try again.";
  if (/interrupted by restart/i.test(message))
    return "The server restarted mid-run. Run the ticket again.";
  return null;
}

/** Tiny US-dollar amounts stay readable: $0.000041, $0.0123, $1.20. */
export function usd(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  if (value === 0) return "$0";
  if (value < 0.01) return "$" + value.toPrecision(2);
  return "$" + value.toFixed(value < 1 ? 4 : 2);
}

/** 840ms, 1.2s, 12s. */
export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return Math.round(ms) + "ms";
  return (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + "s";
}
