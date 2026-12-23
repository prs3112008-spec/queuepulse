// Base delays in seconds for 5 retry attempts: ~10s, 30s, 2m, 10m, 30m
export const RETRY_DELAYS_SECONDS = [10, 30, 120, 600, 1800] as const;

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
