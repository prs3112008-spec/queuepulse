import "dotenv/config";
import crypto from "node:crypto";
import express, { type Request, type Response, type NextFunction } from "express";
import helmet from "helmet";
import { z } from "zod";
import { pool, checkDb } from "./db.js";
import { redis, checkRedis } from "./redis.js";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  UPSTASH_REDIS_REST_URL: z.string().optional(),
  UPSTASH_REDIS_REST_TOKEN: z.string().optional(),
});

const parsedEnv = envSchema.safeParse(process.env);
if (!parsedEnv.success) {
  console.error(
    "[queuepulse-delivery-worker] Missing/invalid env vars:",
    parsedEnv.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", ")
  );
  process.exit(1);
}

const app = express();
const port = parsedEnv.data.PORT;

app.disable("x-powered-by");
app.use(
  helmet({
    strictTransportSecurity: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
    xFrameOptions: { action: "deny" },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
  })
);
app.use(express.json({ limit: "256kb" }));
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

// Lightweight in-memory sliding-window rate limiter for mutation routes
function createRateLimiter(maxRequests: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? req.socket.remoteAddress ?? "unknown";
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((ts) => now - ts < windowMs);
    if (recent.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      res.status(429).json({ error: "Too many requests", retryAfterSeconds: retryAfterSec });
      return;
    }
    recent.push(now);
    hits.set(key, recent);
    next();
  };
}

const mutationLimiter = createRateLimiter(30, 60_000);

let deliveriesAttempted = 0;
let deliveriesSucceeded = 0;
let deliveriesFailed = 0;

function computeBackoffSeconds(attemptNo: number): number {
  // Exponential backoff: 5s, 10s, 20s, 40s... capped at 60s for local testing
  return Math.min(60, 5 * Math.pow(2, Math.max(0, attemptNo - 1)));
}

async function performDeliveryAttempt(params: {
  deliveryId: string;
  targetUrl: string;
  payloadStr: string;
  attemptNo: number;
  maxAttempts: number;
}) {
  const { deliveryId, targetUrl, payloadStr, attemptNo, maxAttempts } = params;
  const ts = Math.floor(Date.now() / 1000).toString();
  const ephemeralSecret = crypto.randomBytes(24).toString("base64");
  const sig = crypto
    .createHmac("sha256", ephemeralSecret)
    .update(`${deliveryId}.${ts}.${payloadStr}`)
    .digest("hex");

  deliveriesAttempted++;
  const start = Date.now();
  let httpStatus: number | null = null;
  let errorMessage: string | null = null;

  try {
    const resp = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-queuepulse-delivery-id": deliveryId,
        "x-queuepulse-timestamp": ts,
        "x-queuepulse-signature": `v1=${sig}`,
        "x-queuepulse-attempt": String(attemptNo),
      },
      body: payloadStr,
    });
    httpStatus = resp.status;
    if (!resp.ok) {
      errorMessage = `HTTP ${resp.status}`;
    }
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  }

  const latencyMs = Date.now() - start;
  const ok = httpStatus !== null && httpStatus >= 200 && httpStatus < 300;
  if (ok) deliveriesSucceeded++;
  else deliveriesFailed++;

  await pool.query(
    `INSERT INTO delivery_attempts (delivery_id, attempt_no, http_status, latency_ms, error_message)
     VALUES ($1, $2, $3, $4, $5)`,
    [deliveryId, attemptNo, httpStatus, latencyMs, errorMessage]
  );

  if (ok) {
    await pool.query(
      `UPDATE webhook_events
       SET status = 'delivered',
           attempt_count = $2,
           last_error = NULL,
           next_retry_at = NULL,
           delivered_at = NOW()
       WHERE delivery_id = $1`,
      [deliveryId, attemptNo]
    );
    return { ok: true, status: "delivered", httpStatus, latencyMs, errorMessage: null };
  }

  if (attemptNo >= maxAttempts) {
    await pool.query(
      `UPDATE webhook_events
       SET status = 'dead_letter',
           attempt_count = $2,
           last_error = $3,
           next_retry_at = NULL
       WHERE delivery_id = $1`,
      [deliveryId, attemptNo, errorMessage]
    );
    return { ok: false, status: "dead_letter", httpStatus, latencyMs, errorMessage };
  }

  const delaySec = computeBackoffSeconds(attemptNo);
  await pool.query(
    `UPDATE webhook_events
     SET status = 'retrying',
         attempt_count = $2,
         last_error = $3,
         next_retry_at = NOW() + make_interval(secs => $4)
     WHERE delivery_id = $1`,
    [deliveryId, attemptNo, errorMessage, delaySec]
  );
  return { ok: false, status: "retrying", httpStatus, latencyMs, errorMessage, nextRetryInSeconds: delaySec };
}

let isPolling = false;
async function processDueRetries() {
  if (isPolling) return;
  isPolling = true;
  try {
    const due = await pool.query(`
      SELECT
        e.delivery_id,
        e.payload_redacted,
        e.attempt_count,
        e.max_attempts,
        ep.url AS target_url
      FROM webhook_events e
      JOIN webhook_endpoints ep ON ep.id = e.endpoint_id
      WHERE e.status = 'retrying'
        AND e.next_retry_at IS NOT NULL
        AND e.next_retry_at <= NOW()
      ORDER BY e.next_retry_at ASC
      LIMIT 10
    `);

    for (const row of due.rows) {
      const nextAttempt = Number(row.attempt_count) + 1;
      console.log(`[retry-worker] retrying ${row.delivery_id} (attempt ${nextAttempt}/${row.max_attempts})`);
      await performDeliveryAttempt({
        deliveryId: row.delivery_id,
        targetUrl: row.target_url,
        payloadStr: JSON.stringify(row.payload_redacted),
        attemptNo: nextAttempt,
        maxAttempts: Number(row.max_attempts),
      });
    }
  } catch (err) {
    console.error("[retry-worker] poll error:", err instanceof Error ? err.message : err);
  } finally {
    isPolling = false;
  }
}

app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({
    status: "ok",
    service: "queuepulse-delivery-worker",
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

app.get("/api/health", async (_req: Request, res: Response) => {
  let dbOk = false;
  try {
    const check = Promise.race([
      checkDb(),
      new Promise<boolean>((_, reject) =>
        setTimeout(() => reject(new Error("DB health timeout")), 2500)
      ),
    ]);
    dbOk = await check;
  } catch {
    dbOk = false;
  }
  res.status(dbOk ? 200 : 503).json({
    ok: dbOk,
    timestamp: new Date().toISOString(),
  });
});

app.get("/health/deps", async (_req: Request, res: Response) => {
  const result = { postgres: false, redis: false };
  try { result.postgres = await checkDb(); } catch (err) {
    console.error("[health/deps] postgres error:", err instanceof Error ? err.message : err);
  }
  try { result.redis = await checkRedis(); } catch (err) {
    console.error("[health/deps] redis error:", err instanceof Error ? err.message : err);
  }
  const allOk = result.postgres && result.redis;
  res.status(allOk ? 200 : 503).json({ status: allOk ? "ok" : "degraded", deps: result });
});

app.post("/internal/mock-receiver", (req: Request, res: Response) => {
  const sig = req.header("x-queuepulse-signature") ?? "";
  console.log("[mock-receiver] received webhook:", {
    deliveryId: req.header("x-queuepulse-delivery-id"),
    attempt: req.header("x-queuepulse-attempt"),
    hasSignature: Boolean(sig),
    body: req.body,
  });
  res.status(200).json({ received: true });
});

// Always fails with HTTP 500 to test retries & Dead-Letter Queue
app.post("/internal/mock-fail", (req: Request, res: Response) => {
  console.log("[mock-fail] rejecting webhook:", {
    deliveryId: req.header("x-queuepulse-delivery-id"),
    attempt: req.header("x-queuepulse-attempt"),
  });
  res.status(500).json({ error: "Simulated downstream failure" });
});

app.post("/internal/test-enqueue", mutationLimiter, async (req: Request, res: Response) => {
  try {
    const simulateFailure = Boolean(req.body?.fail);
    const maxAttempts = Number.isInteger(req.body?.maxAttempts) ? req.body.maxAttempts : (simulateFailure ? 3 : 5);
    const targetUrl =
      typeof req.body?.targetUrl === "string" && req.body.targetUrl.length > 0
        ? req.body.targetUrl
        : `http://127.0.0.1:${port}/internal/${simulateFailure ? "mock-fail" : "mock-receiver"}`;

    const payload = req.body?.payload ?? {
      event: simulateFailure ? "payment.failed_demo" : "order.created",
      orderId: `ord_${Date.now()}`,
      amount: 49900,
    };
    const payloadStr = JSON.stringify(payload);
    const payloadBytes = Buffer.byteLength(payloadStr, "utf8");
    const idempotencyKey = `test-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const eventId = `evt_${crypto.randomBytes(6).toString("hex")}`;

    const srcRes = await pool.query(
      `INSERT INTO sources (tenant_id, name, slug)
       VALUES ($1, $2, $3)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      ["tenant_dev", "dev-test-source", "dev-test-source"]
    );
    const sourceId = srcRes.rows[0].id;

    const epRes = await pool.query(
      `INSERT INTO webhook_endpoints (tenant_id, source_id, url)
       VALUES ($1, $2, $3)
       RETURNING id`,
      ["tenant_dev", sourceId, targetUrl]
    );
    const endpointId = epRes.rows[0].id;

    const evRes = await pool.query(
      `INSERT INTO webhook_events (
        event_id, source_id, endpoint_id, event_type,
        idempotency_key, payload_redacted, headers_redacted,
        payload_bytes, status, attempt_count, max_attempts
      ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, 'processing', 0, $9)
      RETURNING delivery_id`,
      [
        eventId,
        sourceId,
        endpointId,
        payload.event ?? "generic",
        idempotencyKey,
        payloadStr,
        JSON.stringify({ "content-type": "application/json" }),
        payloadBytes,
        maxAttempts,
      ]
    );
    const deliveryId: string = evRes.rows[0].delivery_id;

    if (redis) {
      await redis.lpush("queuepulse:deliveries", JSON.stringify({ deliveryId, endpointId, targetUrl }));
    }

    const outcome = await performDeliveryAttempt({
      deliveryId,
      targetUrl,
      payloadStr,
      attemptNo: 1,
      maxAttempts,
    });

    res.status(outcome.ok ? 200 : 202).json({
      ...outcome,
      deliveryId,
      eventId,
      endpointId,
      maxAttempts,
    });
  } catch (err) {
    console.error("[test-enqueue] error:", err);
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.get("/api/deliveries", async (_req: Request, res: Response) => {
  try {
    const result = await pool.query(`
      SELECT
        e.delivery_id,
        e.event_id,
        e.event_type,
        e.status,
        e.attempt_count,
        e.max_attempts,
        e.next_retry_at,
        e.received_at,
        e.delivered_at,
        e.last_error,
        ep.url AS target_url,
        a.http_status,
        a.latency_ms
      FROM webhook_events e
      JOIN webhook_endpoints ep ON ep.id = e.endpoint_id
      LEFT JOIN LATERAL (
        SELECT http_status, latency_ms
        FROM delivery_attempts da
        WHERE da.delivery_id = e.delivery_id
        ORDER BY da.attempt_no DESC
        LIMIT 1
      ) a ON true
      ORDER BY e.received_at DESC
      LIMIT 25
    `);
    res.status(200).json({ deliveries: result.rows });
  } catch (err) {
    console.error("[api/deliveries] error:", err);
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get("/api/deliveries/:deliveryId", async (req: Request, res: Response) => {
  try {
    const { deliveryId } = req.params;
    const evRes = await pool.query(
      `SELECT
        e.delivery_id,
        e.event_id,
        e.event_type,
        e.status,
        e.attempt_count,
        e.max_attempts,
        e.payload_redacted,
        e.headers_redacted,
        e.payload_bytes,
        e.next_retry_at,
        e.received_at,
        e.delivered_at,
        e.last_error,
        ep.url AS target_url
      FROM webhook_events e
      JOIN webhook_endpoints ep ON ep.id = e.endpoint_id
      WHERE e.delivery_id = $1`,
      [deliveryId]
    );
    if (evRes.rows.length === 0) {
      res.status(404).json({ error: "Delivery not found" });
      return;
    }
    const attemptsRes = await pool.query(
      `SELECT id, attempt_no, http_status, latency_ms, error_message, attempted_at
       FROM delivery_attempts
       WHERE delivery_id = $1
       ORDER BY attempt_no ASC`,
      [deliveryId]
    );
    res.status(200).json({
      delivery: evRes.rows[0],
      attempts: attemptsRes.rows,
    });
  } catch (err) {
    console.error("[api/deliveries/:id] error:", err);
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post("/api/deliveries/:deliveryId/replay", mutationLimiter, async (req: Request, res: Response) => {
  try {
    const { deliveryId } = req.params;
    const evRes = await pool.query(
      `SELECT
        e.delivery_id,
        e.payload_redacted,
        e.attempt_count,
        e.max_attempts,
        ep.url AS target_url
      FROM webhook_events e
      JOIN webhook_endpoints ep ON ep.id = e.endpoint_id
      WHERE e.delivery_id = $1`,
      [deliveryId]
    );
    if (evRes.rows.length === 0) {
      res.status(404).json({ error: "Delivery not found" });
      return;
    }

    const row = evRes.rows[0];
    const nextAttempt = Number(row.attempt_count) + 1;
    const newMaxAttempts = Math.max(Number(row.max_attempts), nextAttempt);

    await pool.query(
      `UPDATE webhook_events
       SET status = 'processing', max_attempts = $2, next_retry_at = NULL
       WHERE delivery_id = $1`,
      [deliveryId, newMaxAttempts]
    );

    const outcome = await performDeliveryAttempt({
      deliveryId: row.delivery_id,
      targetUrl: row.target_url,
      payloadStr: JSON.stringify(row.payload_redacted),
      attemptNo: nextAttempt,
      maxAttempts: newMaxAttempts,
    });

    res.status(outcome.ok ? 200 : 202).json({
      ...outcome,
      deliveryId,
      attemptNo: nextAttempt,
    });
  } catch (err) {
    console.error("[api/deliveries/:id/replay] error:", err);
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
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

// Explicit catch-all 404 handler for unknown routes
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found" });
});

const server = app.listen(port, () => {
  console.log(`[queuepulse-delivery-worker] listening on port ${port}`);
});
const retryTimer = setInterval(processDueRetries, 5000);

function shutdown(signal: string) {
  console.log(`[queuepulse-delivery-worker] received ${signal}, shutting down...`);
  clearInterval(retryTimer);
  server.close(async () => {
    try {
      await pool.end();
    } catch (err) {
      console.error("[shutdown] error closing pg pool:", err instanceof Error ? err.message : err);
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
