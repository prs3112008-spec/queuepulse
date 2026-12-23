import { verifyWebhookSignature } from "@queuepulse/shared";

export interface Env {
  MAX_BODY_BYTES?: string;
  // Comma-separated active secrets for zero-downtime dual-secret rotation
  INBOUND_SECRETS?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ status: "ok", service: "queuepulse-edge-ingest" });
    }

    if (request.method !== "POST" || !url.pathname.startsWith("/ingest/")) {
      return new Response("Not Found", { status: 404 });
    }

    const sourceSlug = url.pathname.slice("/ingest/".length).trim();
    if (!sourceSlug) {
      return new Response("Not Found", { status: 404 });
    }

    const maxBytes = Number(env.MAX_BODY_BYTES ?? 1_048_576);
    const rawBuffer = await request.arrayBuffer();
    if (rawBuffer.byteLength > maxBytes) {
      return new Response("Payload Too Large", { status: 413 });
    }

    const webhookId = request.headers.get("webhook-id") ?? "";
    const webhookTimestamp = request.headers.get("webhook-timestamp") ?? "";
    const webhookSignature = request.headers.get("webhook-signature") ?? "";

    const secrets = (env.INBOUND_SECRETS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    if (secrets.length === 0) {
      return new Response("Unauthorized", { status: 401 });
    }

    const isValid = await verifyWebhookSignature(
      secrets,
      { webhookId, webhookTimestamp, webhookSignature },
      new Uint8Array(rawBuffer),
      300
    );

    if (!isValid) {
      // Bare 401 — do not leak why verification failed
      return new Response("Unauthorized", { status: 401 });
    }

    return Response.json(
      {
        accepted: true,
        source: sourceSlug,
        webhookId,
      },
      { status: 202 }
    );
  },
};
