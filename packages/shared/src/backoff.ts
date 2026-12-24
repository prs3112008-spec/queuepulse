// Base delays in seconds for 5 retry attempts: ~10s, 30s, 2m, 10m, 30m
export const RETRY_DELAYS_SECONDS = [10, 30, 120, 600, 1800] as const;

export const DEFAULT_MAX_RETRY_DELAY_MS = 900_000; // 15 minutes

export type DeliveryClassification = "success" | "retryable" | "non_retryable";

export type DeliveryAttemptOutcome =
  | "delivered"
  | "retry_scheduled"
  | "rate_limited"
  | "circuit_open"
  | "dead_letter_non_retryable"
  | "dead_letter_exhausted";

export interface SmartBackoffOptions {
  retryAfterMs?: number | null;
  jitterRatio?: number;
  random?: () => number;
  maxMs?: number;
}

export function getNextRetryDelayMs(attemptNo: number): number | null {
  const index = attemptNo - 1;
  if (index < 0 || index >= RETRY_DELAYS_SECONDS.length) {
    return null; // Max retries reached -> dead_letter
  }
  const baseMs = RETRY_DELAYS_SECONDS[index] * 1000;
  // Add up to 20% random jitter to prevent retry storms
  const jitterMs = Math.floor(Math.random() * baseMs * 0.2);
  return baseMs + jitterMs;
}

export function shouldRetryStatus(httpStatus: number | null): boolean {
  if (httpStatus === null) return true; // Network / timeout / DNS error
  if (httpStatus === 429) return true;  // Rate limited
  if (httpStatus >= 500) return true;   // Server errors
  return false;                         // Other 4xx -> straight to dead_letter
}

export function classifyDeliveryResponse(
  httpStatus: number | null,
  _errorMessage?: string | null
): DeliveryClassification {
  if (httpStatus !== null && httpStatus >= 200 && httpStatus < 300) {
    return "success";
  }
  if (
    httpStatus === null ||
    httpStatus === 408 ||
    httpStatus === 429 ||
    httpStatus >= 500
  ) {
    return "retryable";
  }
  return "non_retryable";
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  maxMs: number = DEFAULT_MAX_RETRY_DELAY_MS
): number | null {
  if (!headerValue || typeof headerValue !== "string") return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  const safeMax = Math.max(0, maxMs);

  // Delta-seconds format
  if (/^-?\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(seconds * 1_000, safeMax);
  }

  // HTTP-date format
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedDateMs)) return null;
  const deltaMs = parsedDateMs - nowMs;
  if (deltaMs < 0) return null;
  return Math.min(deltaMs, safeMax);
}

export function computeSmartBackoffMs(
  attemptCount: number,
  options: SmartBackoffOptions = {}
): number {
  const maxMs = Math.max(0, options.maxMs ?? DEFAULT_MAX_RETRY_DELAY_MS);
  const jitterRatio = Math.max(0, Math.min(1, options.jitterRatio ?? 0.2));
  const rng = options.random ?? Math.random;

  const idx = Math.max(0, Math.min(attemptCount - 1, RETRY_DELAYS_SECONDS.length - 1));
  const baseMs = RETRY_DELAYS_SECONDS[idx] * 1_000;

  // Bounded symmetric jitter: base * [1 - jitterRatio, 1 + jitterRatio]
  const jitterFactor = 1 + (rng() * 2 - 1) * jitterRatio;
  const jitteredBaseMs = Math.max(0, Math.round(baseMs * jitterFactor));

  const retryAfterMs =
    typeof options.retryAfterMs === "number" &&
    Number.isFinite(options.retryAfterMs) &&
    options.retryAfterMs > 0
      ? Math.round(options.retryAfterMs)
      : 0;

  return Math.min(Math.max(jitteredBaseMs, retryAfterMs), maxMs);
}
