import "dotenv/config";
import express, { type Request, type Response } from "express";
import { checkDb } from "./db.js";
import { checkRedis } from "./redis.js";

const app = express();
const port = Number(process.env.PORT ?? 3000);

// Basic in-memory counters (will be expanded with OpenTelemetry / Redis in Phase 2)
let deliveriesAttempted = 0;
let deliveriesSucceeded = 0;
let deliveriesFailed = 0;

app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({
    status: "ok",
    service: "queuepulse-delivery-worker",
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

app.get("/health/deps", async (_req: Request, res: Response) => {
  const result = {
    postgres: false,
    redis: false,
  };

  try {
    result.postgres = await checkDb();
  } catch (err) {
    console.error("[health/deps] postgres error:", err instanceof Error ? err.message : err);
  }

  try {
    result.redis = await checkRedis();
  } catch (err) {
    console.error("[health/deps] redis error:", err instanceof Error ? err.message : err);
  }

  const allOk = result.postgres && result.redis;
  res.status(allOk ? 200 : 503).json({
    status: allOk ? "ok" : "degraded",
    deps: result,
  });
});

app.get("/metrics", (_req: Request, res: Response) => {
  const lines = [
    "# HELP queuepulse_deliveries_attempted_total Total webhook delivery attempts",
    "# TYPE queuepulse_deliveries_attempted_total counter",
    `queuepulse_deliveries_attempted_total ${deliveriesAttempted}`,
    "# HELP queuepulse_deliveries_succeeded_total Total successful webhook deliveries",
    "# TYPE queuepulse_deliveries_succeeded_total counter",
    `queuepulse_deliveries_succeeded_total ${deliveriesSucceeded}`,
    "# HELP queuepulse_deliveries_failed_total Total failed webhook deliveries",
    "# TYPE queuepulse_deliveries_failed_total counter",
    `queuepulse_deliveries_failed_total ${deliveriesFailed}`,
  ];
  res.setHeader("Content-Type", "text/plain; version=0.0.4");
  res.status(200).send(lines.join("\n") + "\n");
});

app.listen(port, () => {
  console.log(`[queuepulse-delivery-worker] listening on port ${port}`);
});
