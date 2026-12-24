export const DEFAULT_RATE_LIMIT_RPM = 60;
export const MIN_RATE_LIMIT_RPM = 1;
export const MAX_RATE_LIMIT_RPM = 10_000;

export interface RateLimitWindow {
  windowStartSec: number;
  resetAtMs: number;
}

export type RateLimitDecision =
  | { allowed: true; remaining: number; resetAtMs: number }
  | { allowed: false; retryAtMs: number; retryAfterMs: number };

export function buildEndpointRateLimitKey(
  endpointId: string,
  windowStartSec: number
): string {
  return `qp:rl:ep:${endpointId}:${windowStartSec}`;
}

export function computeRateLimitWindow(
  nowMs: number = Date.now(),
  windowSeconds = 60
): RateLimitWindow {
  const safeWindowSec = Math.max(1, Math.floor(windowSeconds));
  const nowSec = Math.floor(nowMs / 1_000);
  const windowStartSec = Math.floor(nowSec / safeWindowSec) * safeWindowSec;
  const resetAtMs = (windowStartSec + safeWindowSec) * 1_000;
  return { windowStartSec, resetAtMs };
}

export function evaluateFixedWindowLimit(
  currentCount: number,
  limitRpm: number,
  resetAtMs: number,
  nowMs: number = Date.now()
): RateLimitDecision {
  const safeLimit = Math.max(MIN_RATE_LIMIT_RPM, Math.min(MAX_RATE_LIMIT_RPM, Math.floor(limitRpm)));
  if (currentCount <= safeLimit) {
    return {
      allowed: true,
      remaining: Math.max(0, safeLimit - currentCount),
      resetAtMs,
    };
  }
  return {
    allowed: false,
    retryAtMs: resetAtMs,
    retryAfterMs: Math.max(0, resetAtMs - nowMs),
  };
}
