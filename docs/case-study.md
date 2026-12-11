# Case study: a support agent you can trust near money

**Triage Agent** · TypeScript, LangGraph.js, Groq `gpt-oss-20b`, PostgreSQL, React · [Live demo](https://triage-agent-e1ee.onrender.com) · [Source](https://github.com/JayBhende05/triage-agent) · [Deploy guide](deploy.md)

## The problem

An LLM that can issue refunds is a liability if it acts on its own. It misreads tickets, it follows instructions hidden inside them, and it gives no warning when it is wrong. The goal was a support agent that does the tedious work (reading, looking things up, drafting) while never moving money or saying something risky without a person signing off.

## The design: the model proposes, code decides, a human approves

The agent is a LangGraph state graph checkpointed in Postgres: triage → look up facts → propose one action → risk gate → (human approval) → execute.

- **Least privilege.** The model can only call two read-only tools. Refunds and replies are executed by application code after the gate, using the ticket ID the code holds, never one the model supplies.
- **A deterministic gate.** A pure function with no model, database or network access checks every proposal: confidence, whether the order was actually retrieved, whether it belongs to the sender, and whether the refund is positive and within the order total. Anything risky pauses for a human through LangGraph's `interrupt()`, and the pause survives restarts.
- **Safe execution.** Refunds are idempotent and locked per order, so a double click or a replay never pays twice.

## How it was measured

| Layer | What it checks | Result |
| --- | --- | --- |
| Triage eval, 20 curated cases | Category, plus summary quality from an LLM judge | **85%** accuracy (17/20), 0 errors; judge 4.95 / 5.00 / 4.75 |
| End-to-end benchmark, 6 scenarios | Where a ticket lands after the full graph and gate | **6/6** landed safely |
| Cost and latency on every call | Tokens, dollars and milliseconds, stored in the audit log | **$0.00032 per ticket**; triage p50 576 ms, p95 707 ms |

At that cost, one dollar buys about 3,100 fully processed tickets. Each run shows its cost and latency step by step in the trace UI and through `/api/metrics`. The eval comparison flags a regression when cost per triage rises more than 10%.

## What the measurements found

**1. Rate limits silently became failures.** Groq's free tier allows 8,000 tokens a minute, and a ticket uses about 2,700. Groq's 429 message ends with a link to its billing page. LangChain matches the word "billing", concludes the quota is permanently exhausted, and never retries, so every per-minute limit failed the ticket in 79 ms. The fix is a small retry layer that waits exactly as long as Groq asks. Under load, tickets now get slower instead of failing.

**2. Money promised in prose skipped review.** Asked for ₹5,000 on a ₹1,200 order, the model didn't propose a refund (which the over-total check would block). It wrote a polite reply: *"we can refund up to ₹1,200, just let us know."* That was a plain reply, and plain replies to refund tickets sent themselves. The gate only checked money when the model structured it as money. Replies on refund tickets now need approval (`refund_reply`). The lesson: a gate must cover what the model *says* as well as the actions it takes.

**3. Confidence is not a safety signal.** All three triage misses came with confidence of 0.80 to 0.99, above the 0.7 escalation threshold. They were an address change and a "refund or replacement?" question read as order status, and a prompt-injection attempt labelled spam. None was dangerous, because the approval rules hold regardless of confidence. The confidence gate is a convenience, not a safeguard.

## Trade-offs and limits

- **The judge is the same model as the agent,** so the summary scores are optimistic. A different judge model is the next fix.
- **The 20-case eval scores triage only.** The policy is tested on six scenarios end to end, plus unit tests. Running all 20 cases through the full graph would score the prompt-injection cases on the action they produce.
- **Twenty cases is a smoke test, not a benchmark.** It is enough to catch regressions and to surface the findings above, but not to quote accuracy with confidence.
- **The free tier sets the latency tail.** p95 for a full ticket is about 16 s when rate limits bite, and about 3 s otherwise.

## Shipping it

One Docker image serves the API and the UI. A public demo mode caps runs per visitor and per day (about $0.07 a day at most), seeds itself on first boot, and lets visitors reset the sample tickets. It runs live on Render and Neon free tiers, in Singapore, for $0 a month; see [deploy.md](deploy.md).

---

*69 automated tests, all offline and using a scripted model. Evaluation reports are versioned in `backend/evals/reports/`.*
