import crypto from "node:crypto";

export const DEFAULT_LATENCY_BUCKETS_MS = [
  50, 100, 250, 500, 1000, 2500, 5000, 10000,
] as const;

export const EVENT_STATUSES = [
  "pending",
  "retrying",
  "delivered",
  "dead_letter",
] as const;

export const CIRCUIT_STATES = ["closed", "open", "half_open"] as const;

export interface MetricsDbSnapshot {
  eventsByStatus: Record<(typeof EVENT_STATUSES)[number], number>;
  endpointsByCircuitState: Record<(typeof CIRCUIT_STATES)[number], number>;
}

export interface MetricsRegistryConfig {
  dbRefreshIntervalMs?: number;
  latencyBucketsMs?: readonly number[];
}

export function escapePromLabel(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "";
  const inner = entries
    .map(([key, value]) => `${key}="${escapePromLabel(value)}"`)
    .join(",");
  return `{${inner}}`;
}

export function httpStatusClass(httpStatus: number | null): string {
  if (httpStatus === null || !Number.isFinite(httpStatus)) return "network_error";
  if (httpStatus >= 200 && httpStatus < 300) return "2xx";
  if (httpStatus >= 300 && httpStatus < 400) return "3xx";
  if (httpStatus >= 400 && httpStatus < 500) return "4xx";
  if (httpStatus >= 500 && httpStatus < 600) return "5xx";
  return "other";
}

export function verifyMetricsBearerToken(
  authHeader: string | undefined,
  expectedToken: string
): boolean {
  if (!expectedToken || !authHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const presented = match[1].trim();
  if (!presented) return false;
  const hashA = crypto.createHash("sha256").update(presented, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(expectedToken, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function emptyDbSnapshot(): MetricsDbSnapshot {
  return {
    eventsByStatus: {
      pending: 0,
      retrying: 0,
      delivered: 0,
      dead_letter: 0,
    },
    endpointsByCircuitState: {
      closed: 0,
      open: 0,
      half_open: 0,
    },
  };
}

export function createMetricsRegistry(config: MetricsRegistryConfig = {}) {
  const dbRefreshIntervalMs = config.dbRefreshIntervalMs ?? 15_000;
  const latencyBuckets = [...(config.latencyBucketsMs ?? DEFAULT_LATENCY_BUCKETS_MS)].sort(
    (a, b) => a - b
  );

  const deliveryAttempts = new Map<string, { labels: Record<string, string>; value: number }>();
  const circuitTransitions = new Map<string, { labels: Record<string, string>; value: number }>();
  const rateLimitEvents = new Map<string, { labels: Record<string, string>; value: number }>();

  const latencyBucketCounts = new Array<number>(latencyBuckets.length).fill(0);
  let latencySum = 0;
  let latencyCount = 0;

  let dbSnapshot: MetricsDbSnapshot = emptyDbSnapshot();
  let lastDbRefreshMs = 0;
  let dbScrapeErrors = 0;
  let refreshInFlight: Promise<void> | null = null;

  function incMap(
    map: Map<string, { labels: Record<string, string>; value: number }>,
    labels: Record<string, string>
  ) {
    const key = Object.entries(labels)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("|");
    const existing = map.get(key);
    if (existing) {
      existing.value += 1;
    } else {
      map.set(key, { labels, value: 1 });
    }
  }

  function recordDeliveryAttempt(params: {
    outcome: string;
    httpStatus: number | null;
    latencyMs: number;
  }) {
    const statusClass = httpStatusClass(params.httpStatus);
    incMap(deliveryAttempts, {
      outcome: params.outcome,
      http_status_class: statusClass,
    });

    const safeLatency =
      Number.isFinite(params.latencyMs) && params.latencyMs >= 0 ? params.latencyMs : 0;
    latencySum += safeLatency;
    latencyCount += 1;
    for (let i = 0; i < latencyBuckets.length; i++) {
      if (safeLatency <= latencyBuckets[i]) {
        latencyBucketCounts[i] += 1;
      }
    }
  }

  function recordCircuitTransition(fromState: string, toState: string) {
    incMap(circuitTransitions, {
      from_state: fromState,
      to_state: toState,
    });
  }

  function recordRateLimitEvent(
    mode: "upstash" | "memory",
    result: "allowed" | "limited"
  ) {
    incMap(rateLimitEvents, { mode, result });
  }

  async function refreshDbSnapshotIfStale(
    loader: () => Promise<MetricsDbSnapshot>,
    nowMs: number = Date.now()
  ): Promise<void> {
    if (lastDbRefreshMs > 0 && nowMs - lastDbRefreshMs < dbRefreshIntervalMs) {
      return;
    }
    if (refreshInFlight) {
      await refreshInFlight;
      return;
    }
    refreshInFlight = (async () => {
      try {
        const next = await loader();
        dbSnapshot = next;
        lastDbRefreshMs = nowMs;
      } catch {
        dbScrapeErrors += 1;
      } finally {
        refreshInFlight = null;
      }
    })();
    await refreshInFlight;
  }

  function render(params: {
    rateLimiterMode: "upstash" | "memory";
    uptimeSeconds: number;
  }): string {
    const lines: string[] = [];

    lines.push(
      "# HELP queuepulse_delivery_attempts_total Total outbound webhook delivery attempts by outcome and HTTP status class",
      "# TYPE queuepulse_delivery_attempts_total counter"
    );
    for (const entry of deliveryAttempts.values()) {
      lines.push(`queuepulse_delivery_attempts_total${formatLabels(entry.labels)} ${entry.value}`);
    }

    lines.push(
      "# HELP queuepulse_circuit_transitions_total Total endpoint circuit breaker state transitions",
      "# TYPE queuepulse_circuit_transitions_total counter"
    );
    for (const entry of circuitTransitions.values()) {
      lines.push(`queuepulse_circuit_transitions_total${formatLabels(entry.labels)} ${entry.value}`);
    }

    lines.push(
      "# HELP queuepulse_rate_limit_events_total Total outbound endpoint rate limit evaluations",
      "# TYPE queuepulse_rate_limit_events_total counter"
    );
    for (const entry of rateLimitEvents.values()) {
      lines.push(`queuepulse_rate_limit_events_total${formatLabels(entry.labels)} ${entry.value}`);
    }

    lines.push(
      "# HELP queuepulse_delivery_latency_ms Outbound webhook delivery latency in milliseconds",
      "# TYPE queuepulse_delivery_latency_ms histogram"
    );
    for (let i = 0; i < latencyBuckets.length; i++) {
      lines.push(
        `queuepulse_delivery_latency_ms_bucket{le="${latencyBuckets[i]}"} ${latencyBucketCounts[i]}`
      );
    }
    lines.push(`queuepulse_delivery_latency_ms_bucket{le="+Inf"} ${latencyCount}`);
    lines.push(`queuepulse_delivery_latency_ms_sum ${latencySum}`);
    lines.push(`queuepulse_delivery_latency_ms_count ${latencyCount}`);

    lines.push(
      "# HELP queuepulse_events_by_status Current count of webhook events by status (cached up to 15s)",
      "# TYPE queuepulse_events_by_status gauge"
    );
    for (const status of EVENT_STATUSES) {
      lines.push(
        `queuepulse_events_by_status${formatLabels({ status })} ${dbSnapshot.eventsByStatus[status] ?? 0}`
      );
    }

    lines.push(
      "# HELP queuepulse_endpoints_by_circuit_state Current count of webhook endpoints by circuit state (cached up to 15s)",
      "# TYPE queuepulse_endpoints_by_circuit_state gauge"
    );
    for (const state of CIRCUIT_STATES) {
      lines.push(
        `queuepulse_endpoints_by_circuit_state${formatLabels({ state })} ${dbSnapshot.endpointsByCircuitState[state] ?? 0}`
      );
    }

    lines.push(
      "# HELP queuepulse_metrics_db_scrape_errors_total Total errors encountered refreshing cached DB metrics gauges",
      "# TYPE queuepulse_metrics_db_scrape_errors_total counter",
      `queuepulse_metrics_db_scrape_errors_total ${dbScrapeErrors}`
    );

    lines.push(
      "# HELP queuepulse_worker_uptime_seconds Delivery worker process uptime in seconds",
      "# TYPE queuepulse_worker_uptime_seconds gauge",
      `queuepulse_worker_uptime_seconds ${Math.max(0, Math.floor(params.uptimeSeconds))}`
    );

    lines.push(
      "# HELP queuepulse_rate_limiter_mode Active outbound rate limiter backend (1 = active)",
      "# TYPE queuepulse_rate_limiter_mode gauge",
      `queuepulse_rate_limiter_mode{mode="upstash"} ${params.rateLimiterMode === "upstash" ? 1 : 0}`,
      `queuepulse_rate_limiter_mode{mode="memory"} ${params.rateLimiterMode === "memory" ? 1 : 0}`
    );

    return lines.join("\n") + "\n";
  }

  return {
    recordDeliveryAttempt,
    recordCircuitTransition,
    recordRateLimitEvent,
    refreshDbSnapshotIfStale,
    render,
  };
}
