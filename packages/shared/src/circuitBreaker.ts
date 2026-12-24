export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitBreakerSnapshot {
  circuitState: CircuitState;
  consecutiveFailures: number;
  failureThreshold: number;
  cooldownSeconds: number;
  openedAt: Date | null;
  nextProbeAt: Date | null;
  lastFailureAt: Date | null;
  lastErrorReason: string | null;
}

export interface DeliveryOutcomeInput {
  ok: boolean;
  httpStatus: number | null;
  errorMessage?: string | null;
}

export type CircuitPreflightResult =
  | { action: "send" }
  | { action: "skip"; rescheduleAt: Date }
  | { action: "probe" };

export interface CircuitTransitionResult {
  shouldUpdateDb: boolean;
  next: CircuitBreakerSnapshot;
}

export type ManualReplayCheckResult =
  | { allowed: true }
  | { allowed: false; retryAt: Date; message: string };

export interface CircuitAfterDeliveryOptions {
  isManualBypass?: boolean;
}

export function isCircuitBreakerFailure(httpStatus: number | null): boolean {
  if (httpStatus === null) return true; // Network, DNS, or timeout error
  if (httpStatus === 408) return true;  // Request Timeout
  if (httpStatus === 429) return true;  // Rate Limited
  if (httpStatus >= 500) return true;   // Server errors
  return false;
}

export function computeCircuitPreflight(
  snapshot: CircuitBreakerSnapshot,
  now: Date = new Date(),
  jitterMs = Math.floor(Math.random() * 2_000)
): CircuitPreflightResult {
  if (snapshot.circuitState !== "open") {
    return { action: "send" };
  }

  if (snapshot.nextProbeAt && now.getTime() < snapshot.nextProbeAt.getTime()) {
    const safeJitterMs = Math.max(0, Math.floor(jitterMs));
    return {
      action: "skip",
      rescheduleAt: new Date(snapshot.nextProbeAt.getTime() + safeJitterMs),
    };
  }

  return { action: "probe" };
}

export function evaluateManualReplay(
  snapshot: CircuitBreakerSnapshot,
  now: Date = new Date(),
  force = false
): ManualReplayCheckResult {
  if (
    !force &&
    snapshot.circuitState === "open" &&
    snapshot.nextProbeAt &&
    now.getTime() < snapshot.nextProbeAt.getTime()
  ) {
    return {
      allowed: false,
      retryAt: snapshot.nextProbeAt,
      message: `Endpoint circuit is paused until ${snapshot.nextProbeAt.toISOString()}. Click Reset Circuit first or pass force=true to bypass.`,
    };
  }
  return { allowed: true };
}

export function computeCircuitAfterDelivery(
  snapshot: CircuitBreakerSnapshot,
  outcome: DeliveryOutcomeInput,
  now: Date = new Date(),
  options: CircuitAfterDeliveryOptions = {}
): CircuitTransitionResult {
  if (outcome.ok) {
    if (snapshot.circuitState === "closed" && snapshot.consecutiveFailures === 0) {
      return { shouldUpdateDb: false, next: snapshot };
    }
    return {
      shouldUpdateDb: true,
      next: {
        ...snapshot,
        circuitState: "closed",
        consecutiveFailures: 0,
        openedAt: null,
        nextProbeAt: null,
        lastFailureAt: null,
        lastErrorReason: null,
      },
    };
  }

  if (!isCircuitBreakerFailure(outcome.httpStatus)) {
    // Non-breaker 4xx (e.g. 400/404): leave failure streak untouched.
    // If this was a half_open probe, the endpoint answered promptly so close the breaker.
    if (snapshot.circuitState === "half_open") {
      return {
        shouldUpdateDb: true,
        next: {
          ...snapshot,
          circuitState: "closed",
          consecutiveFailures: 0,
          openedAt: null,
          nextProbeAt: null,
          lastFailureAt: null,
          lastErrorReason: null,
        },
      };
    }
    return { shouldUpdateDb: false, next: snapshot };
  }

  if (options.isManualBypass && snapshot.circuitState === "open") {
    // Forced manual replay while already open: do not inflate consecutiveFailures
    // or extend the existing cooldown timestamp endlessly.
    return { shouldUpdateDb: false, next: snapshot };
  }

  const threshold = Math.max(1, snapshot.failureThreshold);
  const cooldownMs = Math.max(1, snapshot.cooldownSeconds) * 1_000;
  const reason = (
    outcome.errorMessage ??
    (outcome.httpStatus !== null ? `HTTP ${outcome.httpStatus}` : "Network error")
  ).slice(0, 500);
  const nextFailures = snapshot.consecutiveFailures + 1;

  if (snapshot.circuitState === "half_open" || snapshot.circuitState === "open") {
    return {
      shouldUpdateDb: true,
      next: {
        ...snapshot,
        circuitState: "open",
        consecutiveFailures: nextFailures,
        openedAt: now,
        nextProbeAt: new Date(now.getTime() + cooldownMs),
        lastFailureAt: now,
        lastErrorReason: reason,
      },
    };
  }

  const shouldOpen = nextFailures >= threshold;
  return {
    shouldUpdateDb: true,
    next: {
      ...snapshot,
      circuitState: shouldOpen ? "open" : "closed",
      consecutiveFailures: nextFailures,
      openedAt: shouldOpen ? now : snapshot.openedAt,
      nextProbeAt: shouldOpen ? new Date(now.getTime() + cooldownMs) : snapshot.nextProbeAt,
      lastFailureAt: now,
      lastErrorReason: reason,
    },
  };
}
