import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  escapePromLabel,
  httpStatusClass,
  verifyMetricsBearerToken,
  createMetricsRegistry,
  emptyDbSnapshot,
} from "../src/metrics.js";
import { formatLogLine } from "../src/logger.js";

describe("observability (Phase 3)", () => {
  it("escapes Prometheus label values safely", () => {
    assert.equal(
      escapePromLabel('a\\b"c\nd'),
      'a\\\\b\\"c\\nd'
    );
  });

  it("maps HTTP statuses to clean status classes", () => {
    assert.equal(httpStatusClass(null), "network_error");
    assert.equal(httpStatusClass(200), "2xx");
    assert.equal(httpStatusClass(204), "2xx");
    assert.equal(httpStatusClass(302), "3xx");
    assert.equal(httpStatusClass(404), "4xx");
    assert.equal(httpStatusClass(429), "4xx");
    assert.equal(httpStatusClass(503), "5xx");
  });

  it("validates metrics bearer tokens in constant time", () => {
    const expected = "dummy-metrics-token-for-unit-tests";
    assert.equal(verifyMetricsBearerToken(`Bearer ${expected}`, expected), true);
    assert.equal(verifyMetricsBearerToken(`bearer ${expected}`, expected), true);
    assert.equal(verifyMetricsBearerToken("Bearer wrong-dummy-token", expected), false);
    assert.equal(verifyMetricsBearerToken(expected, expected), false);
    assert.equal(verifyMetricsBearerToken(undefined, expected), false);
    assert.equal(verifyMetricsBearerToken(`Bearer ${expected}`, ""), false);
  });

  it("renders counters, histogram buckets, runtime gauges, and rate limiter mode", () => {
    const registry = createMetricsRegistry({ latencyBucketsMs: [50, 100, 500] });
    registry.recordDeliveryAttempt({ outcome: "delivered", httpStatus: 200, latencyMs: 42 });
    registry.recordDeliveryAttempt({ outcome: "retry_scheduled", httpStatus: 503, latencyMs: 250 });
    registry.recordDeliveryAttempt({ outcome: "dead_letter_non_retryable", httpStatus: 404, latencyMs: 1000 });
    registry.recordCircuitTransition("closed", "open");
    registry.recordRateLimitEvent("upstash", "allowed");
    registry.recordRateLimitEvent("memory", "limited");

    const text = registry.render({ rateLimiterMode: "upstash", uptimeSeconds: 123.8 });
    assert.match(text, /queuepulse_delivery_attempts_total\{outcome="delivered",http_status_class="2xx"\} 1/);
    assert.match(text, /queuepulse_delivery_attempts_total\{outcome="retry_scheduled",http_status_class="5xx"\} 1/);
    assert.match(text, /queuepulse_delivery_attempts_total\{outcome="dead_letter_non_retryable",http_status_class="4xx"\} 1/);
    assert.match(text, /queuepulse_circuit_transitions_total\{from_state="closed",to_state="open"\} 1/);
    assert.match(text, /queuepulse_rate_limit_events_total\{mode="upstash",result="allowed"\} 1/);
    assert.match(text, /queuepulse_rate_limit_events_total\{mode="memory",result="limited"\} 1/);
    assert.match(text, /queuepulse_delivery_latency_ms_bucket\{le="50"\} 1/);
    assert.match(text, /queuepulse_delivery_latency_ms_bucket\{le="100"\} 1/);
    assert.match(text, /queuepulse_delivery_latency_ms_bucket\{le="500"\} 2/);
    assert.match(text, /queuepulse_delivery_latency_ms_bucket\{le="\+Inf"\} 3/);
    assert.match(text, /queuepulse_delivery_latency_ms_sum 1292/);
    assert.match(text, /queuepulse_delivery_latency_ms_count 3/);
    assert.match(text, /queuepulse_worker_uptime_seconds 123/);
    assert.match(text, /queuepulse_rate_limiter_mode\{mode="upstash"\} 1/);
    assert.match(text, /queuepulse_rate_limiter_mode\{mode="memory"\} 0/);
  });

  it("caches DB gauges for 15s and preserves last snapshot on DB error", async () => {
    const registry = createMetricsRegistry({ dbRefreshIntervalMs: 15_000 });
    let calls = 0;

    const okSnap = emptyDbSnapshot();
    okSnap.eventsByStatus.delivered = 7;
    okSnap.eventsByStatus.dead_letter = 2;
    okSnap.endpointsByCircuitState.open = 1;

    await registry.refreshDbSnapshotIfStale(async () => {
      calls++;
      return okSnap;
    }, 10_000);
    // Within 15s -> must use cache
    await registry.refreshDbSnapshotIfStale(async () => {
      calls++;
      return emptyDbSnapshot();
    }, 20_000);
    assert.equal(calls, 1);

    // After 15s -> fails, keeps last snapshot and increments error counter
    await registry.refreshDbSnapshotIfStale(async () => {
      calls++;
      throw new Error("dummy-db-timeout");
    }, 26_000);
    assert.equal(calls, 2);

    const text = registry.render({ rateLimiterMode: "memory", uptimeSeconds: 5 });
    assert.match(text, /queuepulse_events_by_status\{status="delivered"\} 7/);
    assert.match(text, /queuepulse_events_by_status\{status="dead_letter"\} 2/);
    assert.match(text, /queuepulse_endpoints_by_circuit_state\{state="open"\} 1/);
    assert.match(text, /queuepulse_metrics_db_scrape_errors_total 1/);
  });

  it("formats single-line structured JSON logs and omits undefined fields", () => {
    const line = formatLogLine("info", "delivery_attempt", {
      deliveryId: "dummy-id",
      httpStatus: 200,
      omitted: undefined,
    });
    assert.equal(line.includes("\n"), false);
    const parsed = JSON.parse(line);
    assert.equal(parsed.level, "info");
    assert.equal(parsed.event, "delivery_attempt");
    assert.equal(parsed.deliveryId, "dummy-id");
    assert.equal(parsed.httpStatus, 200);
    assert.equal("omitted" in parsed, false);
    assert.equal(typeof parsed.ts, "string");
  });
});
