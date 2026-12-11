import { buildApp } from "./api/server.ts";
import { buildGraph } from "./agent/graph.ts";
import { openCheckpointer } from "./agent/checkpointer.ts";
import { GroqModel } from "./agent/model.ts";
import { config } from "./config.ts";
import { migrate, pool } from "./db/index.ts";
import { seed } from "./db/seed.ts";
import { sweepInterrupted } from "./agent/service.ts";

await migrate();
const swept = await sweepInterrupted();
if (swept) console.log(`marked ${swept} interrupted ticket(s) failed`);

// A fresh demo database gets the sample customers, orders and tickets on first boot.
if (config.demo) {
  const { rows } = await pool.query("SELECT 1 FROM customers LIMIT 1");
  if (!rows[0]) {
    await seed();
    console.log("demo: seeded an empty database");
  }
}

const graph = buildGraph(new GroqModel(config.groqApiKey), await openCheckpointer());
const app = buildApp(graph);
await app.listen({ port: config.port, host: "0.0.0.0" });
console.log(
  `listening on :${config.port}` +
    (config.staticDir ? `, serving ${config.staticDir}` : "") +
    (config.demo ? `, demo mode (${config.demo.runsPerIpPerHour}/ip/hour, ${config.demo.dailyRunLimit}/day)` : ""),
);
