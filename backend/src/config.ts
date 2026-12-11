const flag = (v: string | undefined) => v === "1" || v === "true";
const int = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isInteger(n) && n >= 0 ? n : fallback;
};

export const config = {
  databaseUrl: process.env.DATABASE_URL ?? "postgres://triage:triage@localhost:5434/triage_mvp",
  groqApiKey: process.env.GROQ_API_KEY,
  port: Number(process.env.PORT ?? 3000),
  /** Built frontend to serve from the API process (production). Unset in development. */
  staticDir: process.env.STATIC_DIR || undefined,
  /** Public-demo guards: per-IP run limit, a global daily run cap, and a reset endpoint. */
  demo: flag(process.env.DEMO_MODE)
    ? {
        runsPerIpPerHour: int(process.env.DEMO_RUNS_PER_IP_PER_HOUR, 10),
        dailyRunLimit: int(process.env.DEMO_DAILY_RUN_LIMIT, 200),
      }
    : undefined,
};

export type DemoLimits = NonNullable<(typeof config)["demo"]>;
