import { lookup } from "node:dns/promises";
import { isBlockedIp, validateWebhookUrl } from "@queuepulse/shared";

export interface DeliveryRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
  timeoutMs?: number;
}

export interface DeliveryResult {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  errorMessage: string | null;
}

export async function sendWebhookSafely(
  req: DeliveryRequest
): Promise<DeliveryResult> {
  const startedAt = Date.now();
  const timeoutMs = req.timeoutMs ?? 10_000;

  let parsedUrl: URL;
  try {
    parsedUrl = validateWebhookUrl(req.url);
    const records = await lookup(parsedUrl.hostname, { all: true });
    if (records.length === 0) {
      return {
        ok: false,
        httpStatus: null,
        latencyMs: Date.now() - startedAt,
        errorMessage: "DNS resolution returned no addresses",
      };
    }
    for (const record of records) {
      if (isBlockedIp(record.address)) {
        return {
          ok: false,
          httpStatus: null,
          latencyMs: Date.now() - startedAt,
          errorMessage: "Blocked destination IP (SSRF guard)",
        };
      }
    }
  } catch (err) {
    return {
      ok: false,
      httpStatus: null,
      latencyMs: Date.now() - startedAt,
      errorMessage: err instanceof Error ? err.message : "URL validation failed",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(parsedUrl.toString(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...req.headers,
      },
      body: req.body,
      redirect: "manual",
      signal: controller.signal,
    });

    const latencyMs = Date.now() - startedAt;

    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        httpStatus: response.status,
        latencyMs,
        errorMessage: "Redirects are disabled for security",
      };
    }

    const ok = response.status >= 200 && response.status < 300;
    return {
      ok,
      httpStatus: response.status,
      latencyMs,
      errorMessage: ok ? null : `HTTP ${response.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: null,
      latencyMs: Date.now() - startedAt,
      errorMessage:
        err instanceof Error && err.name === "AbortError"
          ? `Timeout after ${timeoutMs}ms`
          : err instanceof Error
            ? err.message
            : "Network error",
    };
  } finally {
    clearTimeout(timer);
  }
}
