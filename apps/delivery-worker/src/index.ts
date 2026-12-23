import "dotenv/config";
import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { pool, checkDb } from "./db.js";
import { redis, checkRedis } from "./redis.js";

const app = express();
const port = Number(process.env.PORT ?? 4000);

app.use(express.json());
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

// Local dummy target for end-to-end testing
app.post("/internal/mock-receiver", (req: Request, res: Response) => {
  const sig = req.header("x-queuepulse-signature") ?? "";
  console.log("[mock-receiver] received webhook:", {
    deliveryId: req.header("x-queuepulse-delivery-id"),
    hasSignature: Boolean(sig),
    body: req.body,
  });
  res.status(200).json({ received: true });
});

// End-to-end test: enqueue -> sign -> deliver -> log attempt in Neon Postgres & Upstash Redis
app.post("/internal/test-enqueue", async (req: Request, res: Response) => {
  try {
    const targetUrl =
      typeof req.body?.targetUrl === "string" && req.body.targetUrl.length > 0
        ? req.body.targetUrl
        : `http://127.0.0.1:${port}/internal/mock-receiver`;

    const payload = req.body?.payload ?? {
      event: "order.created",
      orderId: `ord_${Date.now()}`,
      amount: 49900,
    };
    const payloadStr = JSON.stringify(payload);
    const payloadBytes = Buffer.byteLength(payloadStr, "utf8");
    const idempotencyKey = `test-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const eventId = `evt_${crypto.randomBytes(6).toString("hex")}`;

    // 1. Ensure a test source & endpoint exist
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

    // 2. Insert webhook_events row
    const evRes = await pool.query(
      `INSERT INTO webhook_events (
        event_id, source_id, endpoint_id, event_type,
        idempotency_key, payload_redacted, headers_redacted,
        payload_bytes, status, attempt_count
      ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, 'processing', 1)
      RETURNING delivery_id`,
      [
        eventId,
        sourceId,
        endpointId,
        "order.created",
        idempotencyKey,
        payloadStr,
        JSON.stringify({ "content-type": "application/json" }),
        payloadBytes,
      ]
    );
    const deliveryId: string = evRes.rows[0].delivery_id;

    // 3. Push job to Upstash Redis stream/list
    if (redis) {
      await redis.lpush("queuepulse:deliveries", JSON.stringify({ deliveryId, endpointId, targetUrl }));
    }

    // 4. Sign payload (HMAC-SHA256) & deliver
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

    // 5. Log attempt & update event status
    await pool.query(
      `INSERT INTO delivery_attempts (delivery_id, attempt_no, http_status, latency_ms, error_message)
       VALUES ($1, 1, $2, $3, $4)`,
      [deliveryId, httpStatus, latencyMs, errorMessage]
    );

    await pool.query(
      `UPDATE webhook_events
       SET status = $2,
           last_error = $3,
           delivered_at = CASE WHEN $2 = 'delivered' THEN NOW() ELSE delivered_at END
       WHERE delivery_id = $1`,
      [deliveryId, ok ? "delivered" : "retrying", errorMessage]
    );

    res.status(ok ? 200 : 502).json({
      ok,
      deliveryId,
      eventId,
      endpointId,
      httpStatus,
      latencyMs,
      errorMessage,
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
