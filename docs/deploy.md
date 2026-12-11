# Deploying the live demo

The app ships as **one Docker image**: Fastify on Bun serves `/api` and the built React app from the same origin. The only other piece is Postgres, which holds both the app tables and LangGraph's checkpoints.

Everything below has been verified locally. The image builds, boots against an empty database, seeds itself, serves the UI, and runs a ticket end to end.

## Demo mode

Set `DEMO_MODE=1` on any public deployment. It turns on:

| Guard | Default | Why |
| --- | --- | --- |
| Runs per client IP per hour | `DEMO_RUNS_PER_IP_PER_HOUR=10` | One visitor can't drain the Groq key. |
| Runs per day, all visitors | `DEMO_DAILY_RUN_LIMIT=200` | Hard ceiling on daily spend (about $0.07 at measured cost). |
| **Reset demo** button | on | Visitors can restore the six sample tickets. |
| Seed on first boot | on | A fresh, empty database gets the sample data automatically. |

The run ledger is not cleared by a reset, so resetting does not lift the caps. Ticket text is capped at 4,000 characters in every mode, which bounds the cost of a single run.

Over the cap, the API answers `429` with `demo_rate_limit` or `demo_daily_limit`, and the UI shows the message.

## Option A: Render + Neon (free tiers, recommended)

1. **Database.** Create a project at [neon.tech](https://neon.tech). Copy the **direct** connection string, not the pooled one: this app is one long-running server with its own small pools. It should end in `?sslmode=require`.
2. **Service.** In Render, choose **New → Blueprint** and pick this repository. `render.yaml` defines one Docker web service with a health check on `/api/health`.
3. **Secrets.** When Render asks, set `DATABASE_URL` (from Neon) and `GROQ_API_KEY`. Demo mode and its limits are already set in `render.yaml`.
4. **Deploy.** The first boot migrates and seeds the database. Open the service URL, pick ticket #2 and press **Run agent**.

The free Render tier sleeps after 15 minutes idle, so the first request after a quiet spell takes about 30 to 60 seconds. To keep it awake for free, add an HTTP monitor at [UptimeRobot](https://uptimerobot.com) or [cron-job.org](https://cron-job.org) that requests `https://<your-service>.onrender.com/api/health` every 10 minutes. One always-on service uses about 744 of Render's 750 free instance hours a month.

## Option B: any Docker host

```bash
docker build -t triage-agent .
docker run -p 3000:3000 \
  -e DATABASE_URL='postgres://…?sslmode=require' \
  -e GROQ_API_KEY='…' \
  -e DEMO_MODE=1 \
  triage-agent
```

This works on Railway, Fly.io, Cloud Run or a VM. The container listens on `$PORT` (default 3000).

## Environment

| Variable | Required | Default |
| --- | --- | --- |
| `DATABASE_URL` | yes | (local dev database) |
| `GROQ_API_KEY` | yes | — |
| `PORT` | no | `3000` |
| `DEMO_MODE` | no | off |
| `DEMO_RUNS_PER_IP_PER_HOUR`, `DEMO_DAILY_RUN_LIMIT` | no | `10`, `200` |
| `PRICE_INPUT_PER_M`, `PRICE_OUTPUT_PER_M` | no | `0.075`, `0.30` (USD per million tokens) |
| `STATIC_DIR` | no | set by the Dockerfile to `/app/public` |

## Things to know

- **Groq free tier: 8,000 tokens per minute.** One ticket uses about 2,700 tokens, so roughly three tickets a minute fit. Past that, runs wait out the limit (`src/agent/ratelimit.ts`) instead of failing. They get slower, not broken. A paid Groq tier removes the wait.
- **Background runs need a long-lived process.** `/run` answers `202` and keeps working after the response. That suits a container, not a serverless function that freezes after replying.
- **Restarts are safe.** Tickets paused for approval survive in Postgres. Tickets that were mid-run are marked `failed` on boot and can be run again.
