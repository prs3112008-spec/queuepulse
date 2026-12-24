import { verifyWebhookSignature } from "@queuepulse/shared";

export interface Env {
  MAX_BODY_BYTES?: string;
  // Comma-separated active secrets for zero-downtime dual-secret HMAC rotation
  INBOUND_SECRETS?: string;
  // Upstream delivery worker base URL (e.g. https://queuepulse-worker.onrender.com)
  DELIVERY_WORKER_URL?: string;
  // Shared secret proving the request passed through edge-ingest
  INTERNAL_INGEST_SECRET?: string;
  // Optional Upstash Redis REST credentials for fast edge deduplication
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
}

type AuthMethod = "hmac" | "api_key";

const SOURCE_SLUG_RE = /^[a-z0-9-]{2,64}$/;
const DEDUP_TTL_SECONDS = 86_400; // 24 hours
const REDIS_TIMEOUT_MS = 3_000;
const UPSTREAM_TIMEOUT_MS = 30_000;

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function bareUnauthorized(): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function redisCommand(
  env: Env,
  command: (string | number)[]
): Promise<unknown | undefined> {
  const baseUrl = env.UPSTASH_REDIS_REST_URL?.trim().replace(/\/+$/, "");
  const token = env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!baseUrl || !token) return undefined;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REDIS_TIMEOUT_MS);
  try {
    const res = await fetch(baseUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(command),
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { result?: unknown };
    return data.result;
  } catch {
    // Fail open on transient Redis errors; Postgres UNIQUE constraint is authoritative
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function tryReserveDedupKey(
  env: Env,
  dedupKey: string
): Promise<{ reserved: boolean; duplicate: boolean }> {
  const result = await redisCommand(env, [
    "SET",
    dedupKey,
    "1",
    "NX",
    "EX",
    DEDUP_TTL_SECONDS,
  ]);
  if (result === null) {
    return { reserved: false, duplicate: true };
  }
  if (result === "OK") {
    return { reserved: true, duplicate: false };
  }
  return { reserved: false, duplicate: false };
}

async function releaseDedupKey(env: Env, dedupKey: string): Promise<void> {
  await redisCommand(env, ["DEL", dedupKey]);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ status: "ok", service: "queuepulse-edge-ingest" }, 200);
    }

    if (request.method !== "POST" || !url.pathname.startsWith("/ingest/")) {
      return new Response("Not Found", {
        status: 404,
        headers: { "x-content-type-options": "nosniff" },
      });
    }

    const sourceSlug = url.pathname.slice("/ingest/".length).trim();
    if (!SOURCE_SLUG_RE.test(sourceSlug)) {
      return new Response("Not Found", {
        status: 404,
        headers: { "x-content-type-options": "nosniff" },
      });
    }

    const maxBytes = Number(env.MAX_BODY_BYTES ?? 1_048_576);
    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        return new Response("Payload Too Large", { status: 413 });
      }
    }

    const rawBuffer = await request.arrayBuffer();
    if (rawBuffer.byteLength > maxBytes) {
      return new Response("Payload Too Large", { status: 413 });
    }
    const rawBytes = new Uint8Array(rawBuffer);

    const webhookId = request.headers.get("webhook-id") ?? "";
    const webhookTimestamp = request.headers.get("webhook-timestamp") ?? "";
    const webhookSignature = request.headers.get("webhook-signature") ?? "";
    const apiKey = (request.headers.get("x-api-key") ?? "").trim();

    let authMethod: AuthMethod;

    if (webhookSignature.length > 0) {
      const secrets = (env.INBOUND_SECRETS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      if (secrets.length === 0) {
        return bareUnauthorized();
      }

      const isValid = await verifyWebhookSignature(
        secrets,
        { webhookId, webhookTimestamp, webhookSignature },
        rawBytes,
        300
      );

      if (!isValid) {
        // Bare 401 — do not leak why verification failed
        return bareUnauthorized();
      }

      authMethod = "hmac";
    } else if (apiKey.length > 0) {
      if (!apiKey.startsWith("qp_live_") || apiKey.length < 24 || apiKey.length > 128) {
        return bareUnauthorized();
      }
      // Verified against source_secrets SHA-256 hash in delivery-worker
      authMethod = "api_key";
    } else {
      return bareUnauthorized();
    }

    // Parse JSON only after auth check (for HMAC, signature covered exact raw bytes)
    let rawText: string;
    try {
      rawText = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
      if (!rawText.trim()) {
        return jsonResponse({ error: "Request body must be valid JSON" }, 400);
      }
      JSON.parse(rawText);
    } catch {
      return jsonResponse({ error: "Request body must be valid JSON" }, 400);
    }

    const upstreamBase = (env.DELIVERY_WORKER_URL ?? "").trim().replace(/\/+$/, "");
    const internalSecret = (env.INTERNAL_INGEST_SECRET ?? "").trim();
    if (!upstreamBase || !internalSecret) {
      return jsonResponse({ error: "Ingestion upstream not configured" }, 503);
    }

    const idempotencyKey =
      request.headers.get("idempotency-key")?.trim() || webhookId.trim();

    // Only reserve Redis dedup keys at the edge after cryptographic HMAC verification
    // so unauthenticated API key probes cannot poison legitimate event IDs.
    let dedupKey = "";
    let reservedDedup = false;
    if (authMethod === "hmac" && idempotencyKey) {
      dedupKey = `qp:dedup:${sourceSlug}:${idempotencyKey}`;
      const dedup = await tryReserveDedupKey(env, dedupKey);
      if (dedup.duplicate) {
        return jsonResponse(
          {
            accepted: true,
            duplicate: true,
            source: sourceSlug,
            eventId: idempotencyKey,
          },
          200
        );
      }
      reservedDedup = dedup.reserved;
    }

    const forwardHeaders = new Headers();
    forwardHeaders.set("content-type", "application/json");
    forwardHeaders.set("x-queuepulse-internal-secret", internalSecret);
    forwardHeaders.set("x-queuepulse-auth-method", authMethod);

    if (webhookId) forwardHeaders.set("webhook-id", webhookId);
    if (webhookTimestamp) forwardHeaders.set("webhook-timestamp", webhookTimestamp);
    if (idempotencyKey) forwardHeaders.set("idempotency-key", idempotencyKey);
    if (authMethod === "api_key") forwardHeaders.set("x-api-key", apiKey);

    const passThroughHeaders = ["user-agent", "x-event-type", "x-github-event"] as const;
    for (const name of passThroughHeaders) {
      const value = request.headers.get(name);
      if (value) {
        forwardHeaders.set(name, value.slice(0, 256));
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const upstreamRes = await fetch(
        `${upstreamBase}/internal/ingest/${encodeURIComponent(sourceSlug)}`,
        {
          method: "POST",
          headers: forwardHeaders,
          body: rawText,
          signal: controller.signal,
        }
      );

      if (upstreamRes.status === 401) {
        if (reservedDedup && dedupKey) await releaseDedupKey(env, dedupKey);
        return bareUnauthorized();
      }

      const upstreamText = await upstreamRes.text();
      let upstreamJson: Record<string, unknown> | null = null;
      try {
        upstreamJson = JSON.parse(upstreamText) as Record<string, unknown>;
      } catch {
        upstreamJson = null;
      }

      if (upstreamRes.ok) {
        return jsonResponse(
          upstreamJson ?? {
            accepted: true,
            source: sourceSlug,
            eventId: idempotencyKey || undefined,
          },
          upstreamRes.status
        );
      }

      // Release edge dedup lock on non-duplicate errors so sender retries succeed
      if (reservedDedup && dedupKey && upstreamRes.status !== 409) {
        await releaseDedupKey(env, dedupKey);
      }

      if (
        upstreamRes.status === 400 ||
        upstreamRes.status === 403 ||
        upstreamRes.status === 404 ||
        upstreamRes.status === 409 ||
        upstreamRes.status === 422 ||
        upstreamRes.status === 429
      ) {
        return jsonResponse(
          upstreamJson ?? { error: "Upstream rejected request" },
          upstreamRes.status
        );
      }

      return jsonResponse({ error: "Upstream delivery worker unavailable" }, 502);
    } catch {
      if (reservedDedup && dedupKey) {
        await releaseDedupKey(env, dedupKey);
      }
      return jsonResponse({ error: "Upstream delivery worker unavailable" }, 502);
    } finally {
      clearTimeout(timer);
    }
  },
};
