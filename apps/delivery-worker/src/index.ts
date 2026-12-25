import "dotenv/config";
import crypto from "node:crypto";
import express, { type Request, type Response, type NextFunction } from "express";
import helmet from "helmet";
import { z } from "zod";
import {
  DEFAULT_RATE_LIMIT_RPM,
  MIN_RATE_LIMIT_RPM,
  MAX_RATE_LIMIT_RPM,
  classifyDeliveryResponse,
  computeCircuitAfterDelivery,
  computeCircuitPreflight,
  computeSmartBackoffMs,
  evaluateManualReplay,
  parseRetryAfterMs,
  type CircuitBreakerSnapshot,
  type CircuitState,
  type DeliveryAttemptOutcome,
} from "@queuepulse/shared";
import { pool, checkDb } from "./db.js";
import { redis, checkRedis } from "./redis.js";
import { createEndpointRateLimiter } from "./rateLimiter.js";
import { logger } from "./logger.js";
import {
  createMetricsRegistry,
  emptyDbSnapshot,
  verifyMetricsBearerToken,
  EVENT_STATUSES,
  CIRCUIT_STATES,
} from "./metrics.js";
import {
  createAuth,
  generateApiKey,
  verifySourceApiKey,
  type AuthedRequest,
} from "./auth.js";
import {
  decryptEndpointSecret,
  encryptEndpointSecret,
  generateSigningSecret,
  redactIncomingHeaders,
  redactPayload,
  safeEqualString,
  validateWebhookTargetUrl,
} from "./security.js";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  UPSTASH_REDIS_REST_URL: z.string().optional(),
  UPSTASH_REDIS_REST_TOKEN: z.string().optional(),
  ALLOWED_ORIGINS: z.string().optional(),
  ADMIN_PASSWORD: z.string().min(8, "ADMIN_PASSWORD must be at least 8 characters"),
  SESSION_SECRET: z.string().min(16, "SESSION_SECRET must be at least 16 characters"),
  DEMO_MODE_ENABLED: z.enum(["true", "false"]).default("true"),
  INTERNAL_INGEST_SECRET: z.string().optional(),
  METRICS_AUTH_TOKEN: z.string().optional(),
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
const sessionSecret = parsedEnv.data.SESSION_SECRET;
const internalIngestSecret = parsedEnv.data.INTERNAL_INGEST_SECRET?.trim() ?? "";
const metricsAuthToken = parsedEnv.data.METRICS_AUTH_TOKEN?.trim() ?? "";
const metrics = createMetricsRegistry();
const auth = createAuth({
  adminPassword: parsedEnv.data.ADMIN_PASSWORD,
  sessionSecret,
  demoModeEnabled: parsedEnv.data.DEMO_MODE_ENABLED === "true",
});
const endpointRateLimiter = createEndpointRateLimiter({
  redisUrl: parsedEnv.data.UPSTASH_REDIS_REST_URL,
  redisToken: parsedEnv.data.UPSTASH_REDIS_REST_TOKEN,
});

const SOURCE_SLUG_RE = /^[a-z0-9-]{2,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

app.disable("x-powered-by");
app.set("trust proxy", 1);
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
const standardJson = express.json({ limit: "256kb" });
const ingestJson = express.json({ limit: "1mb" });
app.use((req, res, next) => {
  if (req.path.startsWith("/internal/ingest/")) {
    ingestJson(req, res, next);
    return;
  }
  standardJson(req, res, next);
});
const DEFAULT_ALLOWED_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "https://queuepulse-dashboard.patelrudra.workers.dev",
];

const allowedOrigins = new Set(
  (parsedEnv.data.ALLOWED_ORIGINS
    ? parsedEnv.data.ALLOWED_ORIGINS.split(",")
    : DEFAULT_ALLOWED_ORIGINS
  )
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean)
);

app.use((req, res, next) => {
  const origin = req.headers.origin?.replace(/\/+$/, "");
  const isAllowed = origin ? allowedOrigins.has(origin) : false;

  res.vary("Origin");
  if (origin && isAllowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key");
  }

  if (req.method === "OPTIONS") {
    res.sendStatus(origin && !isAllowed ? 403 : 204);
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
const authLimiter = createRateLimiter(10, 15 * 60_000);
const ingestLimiter = createRateLimiter(300, 60_000);

let deliveriesAttempted = 0;
let deliveriesSucceeded = 0;
let deliveriesFailed = 0;

function toCircuitSnapshot(row: Record<string, unknown>): CircuitBreakerSnapshot {
  const rawState = String(row.circuit_state ?? "closed");
  const circuitState: CircuitState =
    rawState === "open" || rawState === "half_open" ? rawState : "closed";
  return {
    circuitState,
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    failureThreshold: Number(row.circuit_failure_threshold ?? 5),
    cooldownSeconds: Number(row.circuit_cooldown_seconds ?? 60),
    openedAt: row.circuit_opened_at ? new Date(String(row.circuit_opened_at)) : null,
    nextProbeAt: row.circuit_next_probe_at ? new Date(String(row.circuit_next_probe_at)) : null,
    lastFailureAt: row.last_failure_at ? new Date(String(row.last_failure_at)) : null,
    lastErrorReason: typeof row.last_error_reason === "string" ? row.last_error_reason : null,
  };
}

function isLocalMockTarget(targetUrl: string): boolean {
  const base = `http://127.0.0.1:${port}/internal/`;
  return (
    targetUrl === `${base}mock-receiver` ||
    targetUrl === `${base}mock-fail` ||
    targetUrl === `${base}mock-404` ||
    targetUrl === `${base}mock-429`
  );
}

async function performDeliveryAttempt(params: {
  deliveryId: string;
  endpointId?: string;
  circuitSnapshot?: CircuitBreakerSnapshot;
  isManualBypass?: boolean;
  targetUrl: string;
  payloadStr: string;
  attemptNo: number;
  maxAttempts: number;
  signingSecret?: string | null;
}) {
  const { deliveryId, endpointId, circuitSnapshot, isManualBypass, targetUrl, payloadStr, attemptNo, maxAttempts } = params;
  const ts = Math.floor(Date.now() / 1000).toString();
  const signingKey = params.signingSecret || crypto.randomBytes(24).toString("base64");
  const sig = crypto
    .createHmac("sha256", signingKey)
    .update(`${deliveryId}.${ts}.${payloadStr}`)
    .digest("hex");

  deliveriesAttempted++;
  const start = Date.now();
  let httpStatus: number | null = null;
  let errorMessage: string | null = null;
  let retryAfterMs: number | null = null;

  let safeUrl = targetUrl;
  let ssrfBlocked = false;
  if (!isLocalMockTarget(targetUrl)) {
    const check = await validateWebhookTargetUrl(targetUrl);
    if (!check.ok) {
      ssrfBlocked = true;
      errorMessage = `Blocked destination: ${check.reason}`;
    } else {
      safeUrl = check.normalizedUrl;
    }
  }

  if (!ssrfBlocked) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const resp = await fetch(safeUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-queuepulse-delivery-id": deliveryId,
          "x-queuepulse-timestamp": ts,
          "x-queuepulse-signature": `v1=${sig}`,
          "x-queuepulse-attempt": String(attemptNo),
        },
        body: payloadStr,
        signal: controller.signal,
        redirect: "manual",
      });
      httpStatus = resp.status;
      retryAfterMs = parseRetryAfterMs(resp.headers.get("retry-after"));
      if (resp.status >= 300 && resp.status < 400) {
        errorMessage = "Redirects are disabled for security";
      } else if (!resp.ok) {
        errorMessage = `HTTP ${resp.status}`;
      }
    } catch (err) {
      errorMessage =
        err instanceof Error && err.name === "AbortError"
          ? "Timeout after 10000ms"
          : err instanceof Error
            ? err.message
            : String(err);
    } finally {
      clearTimeout(timer);
    }
  }

  const latencyMs = Date.now() - start;
  const classification = classifyDeliveryResponse(httpStatus, errorMessage);
  const ok = classification === "success";
  if (ok) deliveriesSucceeded++;
  else deliveriesFailed++;

  let outcome: DeliveryAttemptOutcome;
  let delayMs: number | null = null;
  if (ok) {
    outcome = "delivered";
  } else if (classification === "non_retryable") {
    outcome = "dead_letter_non_retryable";
  } else if (attemptNo >= maxAttempts) {
    outcome = "dead_letter_exhausted";
  } else {
    outcome = "retry_scheduled";
    delayMs = computeSmartBackoffMs(attemptNo, { retryAfterMs });
  }

  await pool.query(
    `INSERT INTO delivery_attempts (delivery_id, attempt_no, http_status, latency_ms, error_message, outcome)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [deliveryId, attemptNo, httpStatus, latencyMs, errorMessage, outcome]
  );

  let finalCircuitState: CircuitState = circuitSnapshot?.circuitState ?? "closed";
  if (endpointId && circuitSnapshot) {
    const transition = computeCircuitAfterDelivery(
      circuitSnapshot,
      { ok, httpStatus, errorMessage },
      new Date(),
      { isManualBypass }
    );
    if (transition.shouldUpdateDb) {
      const next = transition.next;
      finalCircuitState = next.circuitState;
      await pool.query(
        `UPDATE webhook_endpoints
         SET circuit_state = $2,
             consecutive_failures = $3,
             circuit_opened_at = $4,
             circuit_next_probe_at = $5,
             last_failure_at = $6,
             last_error_reason = $7,
             updated_at = NOW()
         WHERE id = $1`,
        [
          endpointId,
          next.circuitState,
          next.consecutiveFailures,
          next.openedAt,
          next.nextProbeAt,
          next.lastFailureAt,
          next.lastErrorReason,
        ]
      );
      if (next.circuitState !== circuitSnapshot.circuitState) {
        metrics.recordCircuitTransition(circuitSnapshot.circuitState, next.circuitState);
        logger.info("circuit_transition", {
          endpointId,
          fromState: circuitSnapshot.circuitState,
          toState: next.circuitState,
          reason: next.lastErrorReason ?? (ok ? "delivery_succeeded" : "status_change"),
        });
      }
    }
  }

  metrics.recordDeliveryAttempt({ outcome, httpStatus, latencyMs });
  logger.info("delivery_attempt", {
    deliveryId,
    endpointId,
    attemptNo,
    httpStatus,
    outcome,
    latencyMs,
    circuitState: finalCircuitState,
  });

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
    return { ok: true, status: "delivered", outcome, httpStatus, latencyMs, errorMessage: null };
  }

  if (outcome === "dead_letter_non_retryable" || outcome === "dead_letter_exhausted") {
    await pool.query(
      `UPDATE webhook_events
       SET status = 'dead_letter',
           attempt_count = $2,
           last_error = $3,
           next_retry_at = NULL
       WHERE delivery_id = $1`,
      [deliveryId, attemptNo, errorMessage]
    );
    return { ok: false, status: "dead_letter", outcome, httpStatus, latencyMs, errorMessage };
  }

  const delaySec = Math.max(1, Math.ceil((delayMs ?? 10_000) / 1000));
  await pool.query(
    `UPDATE webhook_events
     SET status = 'retrying',
         attempt_count = $2,
         last_error = $3,
         next_retry_at = NOW() + make_interval(secs => $4)
     WHERE delivery_id = $1`,
    [deliveryId, attemptNo, errorMessage, delaySec]
  );
  return {
    ok: false,
    status: "retrying",
    outcome,
    httpStatus,
    latencyMs,
    errorMessage,
    retryAfterMs,
    nextRetryInSeconds: delaySec,
  };
}

let isPolling = false;
async function loadMetricsDbSnapshot() {
  const snapshot = emptyDbSnapshot();
  const [eventsRes, endpointsRes] = await Promise.all([
    pool.query(`
      SELECT status, COUNT(*)::int AS count
      FROM webhook_events
      WHERE status IN ('pending', 'retrying', 'delivered', 'dead_letter')
      GROUP BY status
    `),
    pool.query(`
      SELECT circuit_state, COUNT(*)::int AS count
      FROM webhook_endpoints
      WHERE circuit_state IN ('closed', 'open', 'half_open')
      GROUP BY circuit_state
    `),
  ]);
  for (const row of eventsRes.rows) {
    const status = String(row.status);
    if ((EVENT_STATUSES as readonly string[]).includes(status)) {
      snapshot.eventsByStatus[status as (typeof EVENT_STATUSES)[number]] = Number(row.count ?? 0);
    }
  }
  for (const row of endpointsRes.rows) {
    const state = String(row.circuit_state);
    if ((CIRCUIT_STATES as readonly string[]).includes(state)) {
      snapshot.endpointsByCircuitState[state as (typeof CIRCUIT_STATES)[number]] = Number(row.count ?? 0);
    }
  }
  return snapshot;
}
async function processDueRetries(): Promise<number> {
  if (isPolling) return 0;
  isPolling = true;
  try {
    const claimed = await pool.query(`
      WITH claimed AS (
        SELECT e.delivery_id
        FROM webhook_events e
        JOIN webhook_endpoints ep ON ep.id = e.endpoint_id
        WHERE e.status IN ('pending', 'retrying')
          AND ep.is_active = TRUE
          AND e.next_retry_at IS NOT NULL
          AND e.next_retry_at <= NOW()
        ORDER BY e.next_retry_at ASC
        LIMIT 10
        FOR UPDATE OF e SKIP LOCKED
      )
      UPDATE webhook_events w
      SET status = 'processing'
      FROM claimed c
      WHERE w.delivery_id = c.delivery_id
      RETURNING w.delivery_id
    `);
    if (claimed.rows.length === 0) return 0;

    const ids = claimed.rows.map((r) => String(r.delivery_id));
    const due = await pool.query(
      `SELECT
         e.delivery_id,
         e.endpoint_id,
         e.payload_redacted,
         e.attempt_count,
         e.max_attempts,
         ep.url AS target_url,
         ep.rate_limit_rpm,
         ep.circuit_state,
         ep.consecutive_failures,
         ep.circuit_failure_threshold,
         ep.circuit_cooldown_seconds,
         ep.circuit_opened_at,
         ep.circuit_next_probe_at,
         ep.last_failure_at,
         ep.last_error_reason,
         es.secret_enc
       FROM webhook_events e
       JOIN webhook_endpoints ep ON ep.id = e.endpoint_id
       LEFT JOIN LATERAL (
         SELECT secret_enc
         FROM endpoint_secrets
         WHERE endpoint_id = ep.id
           AND (expires_at IS NULL OR expires_at > NOW())
         ORDER BY is_primary DESC, version DESC
         LIMIT 1
       ) es ON TRUE
       WHERE e.delivery_id = ANY($1::uuid[])`,
      [ids]
    );

    const probedEndpoints = new Set<string>();
    let sentCount = 0;

    for (const row of due.rows) {
      try {
        const endpointId = String(row.endpoint_id);
        let snapshot = toCircuitSnapshot(row);

        // If another row in this same batch already claimed a probe for this endpoint, defer cleanly.
        if (probedEndpoints.has(endpointId)) {
          await pool.query(
            `UPDATE webhook_events
             SET status = CASE WHEN attempt_count = 0 THEN 'pending' ELSE 'retrying' END,
                 next_retry_at = NOW() + interval '15 seconds'
             WHERE delivery_id = $1`,
            [row.delivery_id]
          );
          continue;
        }

        const preflight = computeCircuitPreflight(snapshot, new Date());
        if (preflight.action === "skip") {
          await pool.query(
            `UPDATE webhook_events
             SET status = CASE WHEN attempt_count = 0 THEN 'pending' ELSE 'retrying' END,
                 next_retry_at = $2
             WHERE delivery_id = $1`,
            [row.delivery_id, preflight.rescheduleAt]
          );
          continue;
        }

        const limitRpm = Number(row.rate_limit_rpm ?? DEFAULT_RATE_LIMIT_RPM);
        const rl = await endpointRateLimiter.checkEndpointRateLimit(endpointId, limitRpm);
        metrics.recordRateLimitEvent(rl.backend, rl.allowed ? "allowed" : "limited");
        if (!rl.allowed) {
          const jitterMs = Math.floor(Math.random() * 1_000);
          const rescheduleAt = new Date(rl.retryAtMs + jitterMs);
          logger.warn("rate_limit_deferred", {
            endpointId,
            deliveryId: String(row.delivery_id),
            mode: rl.backend,
            limitRpm,
            retryAfterMs: rl.retryAfterMs,
          });
          await pool.query(
            `INSERT INTO delivery_attempts (delivery_id, attempt_no, http_status, latency_ms, error_message, outcome)
             VALUES ($1, $2, NULL, 0, $3, 'rate_limited')`,
            [
              row.delivery_id,
              Number(row.attempt_count),
              `Rate limit exceeded (${limitRpm} req/min); rescheduled`,
            ]
          );
          await pool.query(
            `UPDATE webhook_events
             SET status = CASE WHEN attempt_count = 0 THEN 'pending' ELSE 'retrying' END,
                 next_retry_at = $2
             WHERE delivery_id = $1`,
            [row.delivery_id, rescheduleAt]
          );
          continue;
        }

        if (preflight.action === "probe") {
          const probeRes = await pool.query(
            `UPDATE webhook_endpoints
             SET circuit_state = 'half_open',
                 updated_at = NOW()
             WHERE id = $1
               AND circuit_state = 'open'
               AND (circuit_next_probe_at IS NULL OR circuit_next_probe_at <= NOW())
             RETURNING circuit_state, consecutive_failures, circuit_failure_threshold,
                       circuit_cooldown_seconds, circuit_opened_at, circuit_next_probe_at,
                       last_failure_at, last_error_reason`,
            [endpointId]
          );
          if (probeRes.rows.length === 0) {
            await pool.query(
              `UPDATE webhook_events
               SET status = CASE WHEN attempt_count = 0 THEN 'pending' ELSE 'retrying' END,
                   next_retry_at = NOW() + interval '15 seconds'
               WHERE delivery_id = $1`,
              [row.delivery_id]
            );
            continue;
          }
          metrics.recordCircuitTransition("open", "half_open");
          logger.info("circuit_transition", {
            endpointId,
            fromState: "open",
            toState: "half_open",
            reason: "cooldown_elapsed_probe",
          });
          snapshot = toCircuitSnapshot(probeRes.rows[0]);
          probedEndpoints.add(endpointId);
        }

        const nextAttempt = Number(row.attempt_count) + 1;
        const signingSecret =
          typeof row.secret_enc === "string"
            ? decryptEndpointSecret(row.secret_enc, sessionSecret)
            : null;
        console.log(`[retry-worker] delivering ${row.delivery_id} (attempt ${nextAttempt}/${row.max_attempts})`);
        sentCount++;
        await performDeliveryAttempt({
          deliveryId: row.delivery_id,
          endpointId,
          circuitSnapshot: snapshot,
          targetUrl: row.target_url,
          payloadStr: JSON.stringify(row.payload_redacted),
          attemptNo: nextAttempt,
          maxAttempts: Number(row.max_attempts),
          signingSecret,
        });
      } catch (rowErr) {
        console.error(`[retry-worker] row error ${row.delivery_id}:`, rowErr instanceof Error ? rowErr.message : rowErr);
        await pool.query(
          `UPDATE webhook_events
           SET status = 'retrying',
               last_error = $2,
               next_retry_at = NOW() + interval '10 seconds'
           WHERE delivery_id = $1`,
          [row.delivery_id, "Internal worker error"]
        );
      }
    }
    return sentCount;
  } catch (err) {
    console.error("[retry-worker] poll error:", err instanceof Error ? err.message : err);
    return 0;
  } finally {
    isPolling = false;
  }
}

app.get("/", (_req: Request, res: Response) => {
  res.status(200).json({
    service: "queuepulse-delivery-worker",
    status: "ok",
    rateLimiterMode: endpointRateLimiter.mode,
  });
});

app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({
    status: "ok",
    service: "queuepulse-delivery-worker",
    rateLimiterMode: endpointRateLimiter.mode,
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

const loginSchema = z.object({ password: z.string().min(1) });
const createKeySchema = z.object({
  sourceSlug: z.string().regex(/^[a-z0-9-]+$/).min(2).max(64).default("dev-test-source"),
  sourceName: z.string().min(2).max(80).optional(),
});

app.post("/api/auth/login", authLimiter, (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Password is required" });
    return;
  }
  if (!auth.verifyAdminPassword(parsed.data.password)) {
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }
  const expiresInSeconds = 24 * 60 * 60;
  const token = auth.signSessionToken("admin", "owner", expiresInSeconds);
  res.status(200).json({ token, role: "admin", expiresInSeconds });
});

app.post("/api/auth/demo", mutationLimiter, (_req: Request, res: Response) => {
  if (!auth.demoModeEnabled) {
    res.status(403).json({ error: "Demo mode is disabled" });
    return;
  }
  const expiresInSeconds = 2 * 60 * 60;
  const token = auth.signSessionToken("demo", "demo-visitor", expiresInSeconds);
  res.status(200).json({ token, role: "demo", expiresInSeconds });
});

app.get("/api/auth/me", auth.requireAuth, (req: AuthedRequest, res: Response) => {
  res.status(200).json({
    role: req.auth?.role,
    sub: req.auth?.sub,
    exp: req.auth?.exp,
  });
});

app.post(
  "/api/auth/api-keys",
  auth.requireAuth,
  auth.requireAdmin,
  mutationLimiter,
  async (req: Request, res: Response) => {
    const parsed = createKeySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid sourceSlug (use lowercase letters, numbers, hyphens)" });
      return;
    }
    try {
      const { sourceSlug, sourceName } = parsed.data;
      const srcRes = await pool.query(
        `INSERT INTO sources (tenant_id, name, slug)
         VALUES ($1, $2, $3)
         ON CONFLICT (slug) DO UPDATE SET updated_at = NOW()
         RETURNING id`,
        ["tenant_dev", sourceName ?? sourceSlug, sourceSlug]
      );
      const sourceId = String(srcRes.rows[0].id);
      const verRes = await pool.query(
        `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
         FROM source_secrets
         WHERE source_id = $1`,
        [sourceId]
      );
      const version = Number(verRes.rows[0].next_version);
      const { rawKey, hash } = generateApiKey();
      await pool.query(
        `INSERT INTO source_secrets (source_id, secret_hash, version, is_primary)
         VALUES ($1, $2, $3, true)`,
        [sourceId, hash, version]
      );
      res.status(201).json({
        apiKey: rawKey,
        sourceId,
        sourceSlug,
        version,
        note: "Store this key now; it is hashed with SHA-256 and will not be shown again.",
      });
    } catch (err) {
      console.error("[api/auth/api-keys] error:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Failed to create API key" });
    }
  }
);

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

app.post("/internal/mock-404", (_req: Request, res: Response) => {
  res.status(404).json({ ok: false, mock: "permanent-404" });
});

app.post("/internal/mock-429", (_req: Request, res: Response) => {
  res.setHeader("Retry-After", "30");
  res.status(429).json({ ok: false, mock: "rate-limited-429" });
});

app.post("/internal/test-enqueue", auth.requireAuth, auth.requireAdmin, mutationLimiter, async (req: Request, res: Response) => {
  try {
    const simulateFailure = Boolean(req.body?.fail);
    let maxAttempts = simulateFailure ? 3 : 5;
    if (req.body?.maxAttempts !== undefined) {
      const candidate = Number(req.body.maxAttempts);
      if (!Number.isInteger(candidate) || candidate < 1 || candidate > 10) {
        res.status(400).json({ error: "maxAttempts must be an integer between 1 and 10" });
        return;
      }
      maxAttempts = candidate;
    }

    let targetUrl = `http://127.0.0.1:${port}/internal/${simulateFailure ? "mock-fail" : "mock-receiver"}`;
    if (req.body?.targetUrl !== undefined && req.body.targetUrl !== "") {
      if (typeof req.body.targetUrl !== "string") {
        res.status(400).json({ error: "targetUrl must be a string" });
        return;
      }
      if (isLocalMockTarget(req.body.targetUrl)) {
        targetUrl = req.body.targetUrl;
      } else {
        const check = await validateWebhookTargetUrl(req.body.targetUrl);
        if (!check.ok) {
          res.status(400).json({ error: check.reason });
          return;
        }
        targetUrl = check.normalizedUrl;
      }
    }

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
       RETURNING id, circuit_state, consecutive_failures, circuit_failure_threshold,
                 circuit_cooldown_seconds, circuit_opened_at, circuit_next_probe_at,
                 last_failure_at, last_error_reason`,
      ["tenant_dev", sourceId, targetUrl]
    );
    const endpointId = epRes.rows[0].id;
    const circuitSnapshot = toCircuitSnapshot(epRes.rows[0]);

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
      endpointId,
      circuitSnapshot,
      targetUrl,
      payloadStr,
      attemptNo: 1,
      maxAttempts,
    });

    if (outcome.status === "retrying") wakeRetryWorker();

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

app.get("/api/deliveries", auth.requireAuth, async (_req: Request, res: Response) => {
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

app.get("/api/deliveries/:deliveryId", auth.requireAuth, async (req: Request, res: Response) => {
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
      `SELECT id, attempt_no, http_status, latency_ms, error_message, outcome, attempted_at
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

app.post("/api/deliveries/:deliveryId/replay", auth.requireAuth, auth.requireAdmin, mutationLimiter, async (req: Request, res: Response) => {
  try {
    const { deliveryId } = req.params;
    if (!UUID_RE.test(deliveryId)) {
      res.status(400).json({ error: "Invalid deliveryId" });
      return;
    }
    const evRes = await pool.query(
      `SELECT
        e.delivery_id,
        e.endpoint_id,
        e.payload_redacted,
        e.attempt_count,
        e.max_attempts,
        ep.url AS target_url,
        ep.rate_limit_rpm,
        ep.circuit_state,
        ep.consecutive_failures,
        ep.circuit_failure_threshold,
        ep.circuit_cooldown_seconds,
        ep.circuit_opened_at,
        ep.circuit_next_probe_at,
        ep.last_failure_at,
        ep.last_error_reason,
        es.secret_enc
      FROM webhook_events e
      JOIN webhook_endpoints ep ON ep.id = e.endpoint_id
      LEFT JOIN LATERAL (
        SELECT secret_enc
        FROM endpoint_secrets
        WHERE endpoint_id = ep.id
          AND (expires_at IS NULL OR expires_at > NOW())
        ORDER BY is_primary DESC, version DESC
        LIMIT 1
      ) es ON TRUE
      WHERE e.delivery_id = $1`,
      [deliveryId]
    );
    if (evRes.rows.length === 0) {
      res.status(404).json({ error: "Delivery not found" });
      return;
    }

    const row = evRes.rows[0];
    const circuitSnapshot = toCircuitSnapshot(row);
    const force = req.query.force === "true";
    const replayCheck = evaluateManualReplay(circuitSnapshot, new Date(), force);
    if (!replayCheck.allowed) {
      res.status(409).json({
        error: replayCheck.message,
        circuitState: circuitSnapshot.circuitState,
        circuitNextProbeAt: replayCheck.retryAt.toISOString(),
      });
      return;
    }

    if (!force) {
      const limitRpm = Number(row.rate_limit_rpm ?? DEFAULT_RATE_LIMIT_RPM);
      const rl = await endpointRateLimiter.checkEndpointRateLimit(String(row.endpoint_id), limitRpm);
      metrics.recordRateLimitEvent(rl.backend, rl.allowed ? "allowed" : "limited");
      if (!rl.allowed) {
        const retryAfterSec = Math.max(1, Math.ceil(rl.retryAfterMs / 1_000));
        logger.warn("rate_limit_deferred", {
          endpointId: String(row.endpoint_id),
          deliveryId,
          mode: rl.backend,
          limitRpm,
          retryAfterMs: rl.retryAfterMs,
        });
        res.setHeader("Retry-After", String(retryAfterSec));
        res.status(429).json({
          error: `Endpoint rate limit exceeded (${limitRpm} req/min). Retry in ${retryAfterSec}s or pass force=true to bypass.`,
          retryAfterSeconds: retryAfterSec,
        });
        return;
      }
    }

    const nextAttempt = Number(row.attempt_count) + 1;
    const newMaxAttempts = Math.max(Number(row.max_attempts), nextAttempt);
    const signingSecret =
      typeof row.secret_enc === "string"
        ? decryptEndpointSecret(row.secret_enc, sessionSecret)
        : null;

    await pool.query(
      `UPDATE webhook_events
       SET status = 'processing', max_attempts = $2, next_retry_at = NULL
       WHERE delivery_id = $1`,
      [deliveryId, newMaxAttempts]
    );

    logger.info("admin_action", {
      action: "manual_replay",
      deliveryId,
      endpointId: String(row.endpoint_id),
      force,
      attemptNo: nextAttempt,
    });

    const outcome = await performDeliveryAttempt({
      deliveryId: row.delivery_id,
      endpointId: String(row.endpoint_id),
      circuitSnapshot,
      isManualBypass: force && circuitSnapshot.circuitState === "open",
      targetUrl: row.target_url,
      payloadStr: JSON.stringify(row.payload_redacted),
      attemptNo: nextAttempt,
      maxAttempts: newMaxAttempts,
      signingSecret,
    });

    if (outcome.status === "retrying") wakeRetryWorker();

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

app.get("/metrics", async (req: Request, res: Response) => {
  if (!metricsAuthToken) {
    res.status(503).json({ error: "Metrics endpoint not configured" });
    return;
  }
  if (!verifyMetricsBearerToken(req.header("authorization"), metricsAuthToken)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  await metrics.refreshDbSnapshotIfStale(loadMetricsDbSnapshot);
  res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(200).send(
    metrics.render({
      rateLimiterMode: endpointRateLimiter.mode,
      uptimeSeconds: process.uptime(),
    })
  );
});

const createEndpointSchema = z.object({
  sourceSlug: z.string().regex(SOURCE_SLUG_RE, "Invalid sourceSlug (use lowercase letters, numbers, hyphens)"),
  sourceName: z.string().min(2).max(80).optional(),
  url: z.string().min(1, "url is required").max(2048),
  redactionPaths: z.array(z.string().min(1).max(128)).max(20).optional(),
});

const endpointStatusSchema = z.object({
  isActive: z.boolean(),
});

const endpointRateLimitSchema = z.object({
  rateLimitRpm: z.coerce.number().int().min(MIN_RATE_LIMIT_RPM).max(MAX_RATE_LIMIT_RPM),
});

app.get("/api/sources", auth.requireAuth, async (_req: Request, res: Response) => {
  try {
    const result = await pool.query(`
      SELECT
        s.id,
        s.tenant_id,
        s.name,
        s.slug,
        s.is_active,
        s.redaction_paths,
        s.created_at,
        s.updated_at,
        COALESCE(
          json_agg(
            json_build_object(
              'id', ep.id,
              'url', ep.url,
              'is_active', ep.is_active,
              'delivery_mode', ep.delivery_mode,
              'circuit_state', ep.circuit_state,
              'consecutive_failures', ep.consecutive_failures,
              'circuit_failure_threshold', ep.circuit_failure_threshold,
              'circuit_cooldown_seconds', ep.circuit_cooldown_seconds,
              'circuit_opened_at', ep.circuit_opened_at,
              'circuit_next_probe_at', ep.circuit_next_probe_at,
              'last_failure_at', ep.last_failure_at,
              'last_error_reason', ep.last_error_reason,
              'rate_limit_rpm', ep.rate_limit_rpm,
              'created_at', ep.created_at,
              'updated_at', ep.updated_at
            )
            ORDER BY ep.created_at DESC
          ) FILTER (WHERE ep.id IS NOT NULL),
          '[]'::json
        ) AS endpoints
      FROM sources s
      LEFT JOIN webhook_endpoints ep ON ep.source_id = s.id
      GROUP BY s.id
      ORDER BY s.created_at DESC
    `);
    res.status(200).json({ sources: result.rows });
  } catch (err) {
    console.error("[api/sources] error:", err instanceof Error ? err.message : err);
    res.status(500).json({ error: "Failed to load sources" });
  }
});

app.get("/api/endpoints", auth.requireAuth, async (_req: Request, res: Response) => {
  try {
    const result = await pool.query(`
      SELECT
        ep.id,
        ep.source_id,
        s.slug AS source_slug,
        s.name AS source_name,
        ep.url,
        ep.is_active,
        ep.circuit_state,
        ep.consecutive_failures,
        ep.circuit_failure_threshold,
        ep.circuit_cooldown_seconds,
        ep.circuit_opened_at,
        ep.circuit_next_probe_at,
        ep.last_failure_at,
        ep.last_error_reason,
        ep.rate_limit_rpm,
        ep.created_at,
        ep.updated_at
      FROM webhook_endpoints ep
      JOIN sources s ON s.id = ep.source_id
      ORDER BY
        CASE ep.circuit_state
          WHEN 'open' THEN 0
          WHEN 'half_open' THEN 1
          ELSE 2
        END,
        ep.updated_at DESC
    `);
    res.status(200).json({ endpoints: result.rows });
  } catch (err) {
    console.error("[api/endpoints] list error:", err instanceof Error ? err.message : err);
    res.status(500).json({ error: "Failed to load endpoints" });
  }
});

app.patch(
  "/api/endpoints/:endpointId/rate-limit",
  auth.requireAuth,
  auth.requireAdmin,
  mutationLimiter,
  async (req: Request, res: Response) => {
    const { endpointId } = req.params;
    if (!UUID_RE.test(endpointId)) {
      res.status(400).json({ error: "Invalid endpointId" });
      return;
    }
    const parsed = endpointRateLimitSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: `rateLimitRpm must be an integer between ${MIN_RATE_LIMIT_RPM} and ${MAX_RATE_LIMIT_RPM}`,
      });
      return;
    }
    try {
      const updated = await pool.query(
        `UPDATE webhook_endpoints
         SET rate_limit_rpm = $2,
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, rate_limit_rpm`,
        [endpointId, parsed.data.rateLimitRpm]
      );
      if (updated.rows.length === 0) {
        res.status(404).json({ error: "Endpoint not found" });
        return;
      }
      logger.info("admin_action", {
        action: "update_rate_limit",
        endpointId: String(updated.rows[0].id),
        rateLimitRpm: Number(updated.rows[0].rate_limit_rpm),
      });
      res.status(200).json({
        ok: true,
        endpointId: String(updated.rows[0].id),
        rateLimitRpm: Number(updated.rows[0].rate_limit_rpm),
      });
    } catch (err) {
      console.error("[api/endpoints/:id/rate-limit] error:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Failed to update rate limit" });
    }
  }
);

app.post(
  "/api/endpoints/:endpointId/reset-circuit",
  auth.requireAuth,
  auth.requireAdmin,
  mutationLimiter,
  async (req: Request, res: Response) => {
    const { endpointId } = req.params;
    if (!UUID_RE.test(endpointId)) {
      res.status(400).json({ error: "Invalid endpointId" });
      return;
    }
    try {
      const prevRes = await pool.query(
        `SELECT circuit_state FROM webhook_endpoints WHERE id = $1`,
        [endpointId]
      );
      if (prevRes.rows.length === 0) {
        res.status(404).json({ error: "Endpoint not found" });
        return;
      }
      const prevState = String(prevRes.rows[0].circuit_state);

      const updated = await pool.query(
        `UPDATE webhook_endpoints
         SET circuit_state = 'closed',
             consecutive_failures = 0,
             circuit_opened_at = NULL,
             circuit_next_probe_at = NULL,
             last_failure_at = NULL,
             last_error_reason = NULL,
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, url, is_active, circuit_state, consecutive_failures,
                   circuit_failure_threshold, circuit_cooldown_seconds,
                   circuit_opened_at, circuit_next_probe_at,
                   last_failure_at, last_error_reason`,
        [endpointId]
      );
      if (updated.rows.length === 0) {
        res.status(404).json({ error: "Endpoint not found" });
        return;
      }

      const eventsRes = await pool.query(
        `UPDATE webhook_events
         SET next_retry_at = NOW()
         WHERE endpoint_id = $1
           AND status IN ('pending', 'retrying')`,
        [endpointId]
      );

      if (prevState !== "closed") {
        metrics.recordCircuitTransition(prevState, "closed");
        logger.info("circuit_transition", {
          endpointId,
          fromState: prevState,
          toState: "closed",
          reason: "admin_reset_circuit",
        });
      }
      logger.info("admin_action", {
        action: "reset_circuit",
        endpointId,
        previousState: prevState,
        eventsRescheduled: eventsRes.rowCount ?? 0,
      });

      wakeRetryWorker();
      res.status(200).json({
        ok: true,
        endpoint: updated.rows[0],
        eventsRescheduled: eventsRes.rowCount ?? 0,
      });
    } catch (err) {
      console.error("[api/endpoints/:id/reset-circuit] error:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Failed to reset endpoint circuit" });
    }
  }
);

app.post(
  "/api/endpoints",
  auth.requireAuth,
  auth.requireAdmin,
  mutationLimiter,
  async (req: Request, res: Response) => {
    const parsed = createEndpointSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "),
      });
      return;
    }

    const { sourceSlug, sourceName, url, redactionPaths } = parsed.data;
    const urlCheck = await validateWebhookTargetUrl(url);
    if (!urlCheck.ok) {
      res.status(400).json({ error: urlCheck.reason });
      return;
    }

    try {
      const srcRes = await pool.query(
        `INSERT INTO sources (tenant_id, name, slug, redaction_paths)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (slug) DO UPDATE
           SET name = COALESCE($5, sources.name),
               redaction_paths = COALESCE($6::jsonb, sources.redaction_paths),
               updated_at = NOW()
         RETURNING id`,
        [
          "tenant_dev",
          sourceName ?? sourceSlug,
          sourceSlug,
          JSON.stringify(redactionPaths ?? []),
          sourceName ?? null,
          redactionPaths ? JSON.stringify(redactionPaths) : null,
        ]
      );
      const sourceId = String(srcRes.rows[0].id);

      const epRes = await pool.query(
        `INSERT INTO webhook_endpoints (tenant_id, source_id, url)
         VALUES ($1, $2, $3)
         RETURNING id, url`,
        ["tenant_dev", sourceId, urlCheck.normalizedUrl]
      );
      const endpointId = String(epRes.rows[0].id);

      const signingSecret = generateSigningSecret();
      const secretEnc = encryptEndpointSecret(signingSecret, sessionSecret);
      await pool.query(
        `INSERT INTO endpoint_secrets (endpoint_id, secret_enc, version, is_primary)
         VALUES ($1, $2, 1, true)`,
        [endpointId, secretEnc]
      );

      res.status(201).json({
        endpointId,
        sourceId,
        sourceSlug,
        url: String(epRes.rows[0].url),
        signingSecret,
        note: "Store this signingSecret now; it is encrypted at rest and will not be shown again.",
      });
    } catch (err) {
      console.error("[api/endpoints] error:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Failed to create endpoint" });
    }
  }
);

app.post(
  "/api/endpoints/:endpointId/status",
  auth.requireAuth,
  auth.requireAdmin,
  mutationLimiter,
  async (req: Request, res: Response) => {
    const { endpointId } = req.params;
    if (!UUID_RE.test(endpointId)) {
      res.status(400).json({ error: "Invalid endpointId" });
      return;
    }
    const parsed = endpointStatusSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "isActive boolean is required" });
      return;
    }
    try {
      const updated = await pool.query(
        `UPDATE webhook_endpoints
         SET is_active = $2,
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, is_active`,
        [endpointId, parsed.data.isActive]
      );
      if (updated.rows.length === 0) {
        res.status(404).json({ error: "Endpoint not found" });
        return;
      }
      res.status(200).json({
        endpointId: String(updated.rows[0].id),
        isActive: Boolean(updated.rows[0].is_active),
      });
    } catch (err) {
      console.error("[api/endpoints/:id/status] error:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Failed to update endpoint status" });
    }
  }
);

app.post("/internal/ingest/:sourceSlug", ingestLimiter, async (req: Request, res: Response) => {
  if (!internalIngestSecret || internalIngestSecret.length < 16) {
    res.status(503).json({ error: "Ingestion secret not configured" });
    return;
  }

  const presentedSecret = req.header("x-queuepulse-internal-secret") ?? "";
  if (!presentedSecret || !safeEqualString(presentedSecret, internalIngestSecret)) {
    res.status(401).type("text/plain").send("Unauthorized");
    return;
  }

  const { sourceSlug } = req.params;
  if (!SOURCE_SLUG_RE.test(sourceSlug)) {
    res.status(404).json({ error: "Source not found" });
    return;
  }

  const authMethod = (req.header("x-queuepulse-auth-method") ?? "").trim();
  let sourceRow: { id: string; redaction_paths: unknown };

  try {
    if (authMethod === "api_key") {
      const apiKey = (req.header("x-api-key") ?? "").trim();
      const verified = await verifySourceApiKey(apiKey);
      if (!verified) {
        res.status(401).type("text/plain").send("Unauthorized");
        return;
      }
      const srcRes = await pool.query(
        `SELECT id, redaction_paths
         FROM sources
         WHERE slug = $1 AND is_active = TRUE
         LIMIT 1`,
        [sourceSlug]
      );
      if (srcRes.rows.length === 0 || String(srcRes.rows[0].id) !== verified.sourceId) {
        res.status(401).type("text/plain").send("Unauthorized");
        return;
      }
      sourceRow = { id: String(srcRes.rows[0].id), redaction_paths: srcRes.rows[0].redaction_paths };
    } else if (authMethod === "hmac") {
      const srcRes = await pool.query(
        `SELECT id, redaction_paths
         FROM sources
         WHERE slug = $1 AND is_active = TRUE
         LIMIT 1`,
        [sourceSlug]
      );
      if (srcRes.rows.length === 0) {
        res.status(404).json({ error: "Source not found" });
        return;
      }
      sourceRow = { id: String(srcRes.rows[0].id), redaction_paths: srcRes.rows[0].redaction_paths };
    } else {
      res.status(401).type("text/plain").send("Unauthorized");
      return;
    }

    const body = req.body ?? {};
    const bodyRec = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const idempotencyKey =
      (req.header("idempotency-key") ?? "").trim() ||
      (req.header("webhook-id") ?? "").trim() ||
      `auto-${crypto.randomUUID()}`;
    const eventId =
      (req.header("webhook-id") ?? "").trim() ||
      (typeof bodyRec.id === "string" && bodyRec.id.trim() ? bodyRec.id.trim().slice(0, 128) : "") ||
      `evt_${crypto.randomBytes(6).toString("hex")}`;
    const eventType =
      (req.header("x-event-type") ?? "").trim().slice(0, 128) ||
      (req.header("x-github-event") ?? "").trim().slice(0, 128) ||
      (typeof bodyRec.type === "string" && bodyRec.type.trim() ? bodyRec.type.trim().slice(0, 128) : "") ||
      (typeof bodyRec.event === "string" && bodyRec.event.trim() ? bodyRec.event.trim().slice(0, 128) : "") ||
      "generic";

    const payloadBytes = Buffer.byteLength(JSON.stringify(body), "utf8");
    const headersRedacted = redactIncomingHeaders(req.headers);
    const payloadRedacted = redactPayload(body, sourceRow.redaction_paths);
    const payloadRedactedStr = JSON.stringify(payloadRedacted);
    const headersRedactedStr = JSON.stringify(headersRedacted);

    const endpointsRes = await pool.query(
      `SELECT id, url
       FROM webhook_endpoints
       WHERE source_id = $1 AND is_active = TRUE
       ORDER BY created_at ASC
       LIMIT 20`,
      [sourceRow.id]
    );

    if (endpointsRes.rows.length === 0) {
      res.status(202).json({
        accepted: true,
        source: sourceSlug,
        eventId,
        deliveriesQueued: 0,
        deliveryIds: [],
        note: "No active endpoints registered for this source",
      });
      return;
    }

    const insertedIds: string[] = [];
    for (const ep of endpointsRes.rows) {
      const endpointId = String(ep.id);
      const targetUrl = String(ep.url);
      const insertRes = await pool.query(
        `INSERT INTO webhook_events (
          event_id, source_id, endpoint_id, event_type,
          idempotency_key, payload_redacted, headers_redacted,
          payload_bytes, status, attempt_count, max_attempts, next_retry_at
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, 'pending', 0, 5, NOW())
        ON CONFLICT (source_id, endpoint_id, idempotency_key) DO NOTHING
        RETURNING delivery_id`,
        [
          eventId,
          sourceRow.id,
          endpointId,
          eventType,
          idempotencyKey,
          payloadRedactedStr,
          headersRedactedStr,
          payloadBytes,
        ]
      );

      if (insertRes.rows.length > 0) {
        const deliveryId = String(insertRes.rows[0].delivery_id);
        insertedIds.push(deliveryId);
        if (redis) {
          try {
            await redis.lpush(
              "queuepulse:deliveries",
              JSON.stringify({ deliveryId, endpointId, targetUrl })
            );
          } catch (redisErr) {
            console.error(
              "[internal/ingest] redis lpush error:",
              redisErr instanceof Error ? redisErr.message : redisErr
            );
          }
        }
      }
    }

    if (insertedIds.length === 0) {
      res.status(200).json({
        accepted: true,
        duplicate: true,
        source: sourceSlug,
        eventId,
        deliveryIds: [],
      });
      return;
    }

    setImmediate(() => {
      void processDueRetries();
    });
    wakeRetryWorker();

    res.status(202).json({
      accepted: true,
      source: sourceSlug,
      eventId,
      deliveriesQueued: insertedIds.length,
      deliveryIds: insertedIds,
    });
  } catch (err) {
    console.error("[internal/ingest] error:", err instanceof Error ? err.message : err);
    res.status(500).json({ error: "Failed to ingest webhook" });
  }
});

// Explicit catch-all 404 handler for unknown routes
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found" });
});

const IDLE_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];
let idleStep = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let isShuttingDown = false;

function scheduleNextPoll(delayMs: number) {
  if (isShuttingDown) return;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(async () => {
    const processed = await processDueRetries();
    idleStep = processed > 0 ? 0 : Math.min(idleStep + 1, IDLE_DELAYS_MS.length - 1);
    scheduleNextPoll(IDLE_DELAYS_MS[idleStep]);
  }, delayMs);
}

function wakeRetryWorker() {
  idleStep = 0;
  scheduleNextPoll(IDLE_DELAYS_MS[0]);
}

const server = app.listen(port, () => {
  logger.info("worker_started", {
    port,
    rateLimiterMode: endpointRateLimiter.mode,
    metricsConfigured: metricsAuthToken.length > 0,
    upstashConfigured: Boolean(
      parsedEnv.data.UPSTASH_REDIS_REST_URL && parsedEnv.data.UPSTASH_REDIS_REST_TOKEN
    ),
  });
  scheduleNextPoll(IDLE_DELAYS_MS[0]);
});
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;

function shutdown(signal: string) {
  console.log(`[queuepulse-delivery-worker] received ${signal}, shutting down...`);
  isShuttingDown = true;
  if (retryTimer) clearTimeout(retryTimer);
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
