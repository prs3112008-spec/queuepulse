import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MAX_RETRY_DELAY_MS,
  classifyDeliveryResponse,
  parseRetryAfterMs,
  computeSmartBackoffMs,
} from "../src/index.js";

describe("smart retries (Phase 2B)", () => {
  it("classifies 2xx as success", () => {
    assert.equal(classifyDeliveryResponse(200), "success");
    assert.equal(classifyDeliveryResponse(201), "success");
    assert.equal(classifyDeliveryResponse(204), "success");
  });

  it("classifies 408, 429, 5xx, and null/network errors as retryable", () => {
    assert.equal(classifyDeliveryResponse(null, "Timeout after 10000ms"), "retryable");
    assert.equal(classifyDeliveryResponse(null, "dummy-network-error"), "retryable");
    assert.equal(classifyDeliveryResponse(408), "retryable");
    assert.equal(classifyDeliveryResponse(429), "retryable");
    assert.equal(classifyDeliveryResponse(500), "retryable");
    assert.equal(classifyDeliveryResponse(502), "retryable");
    assert.equal(classifyDeliveryResponse(503), "retryable");
  });

  it("classifies permanent 4xx statuses as non_retryable", () => {
    for (const status of [400, 401, 403, 404, 410, 422]) {
      assert.equal(
        classifyDeliveryResponse(status),
        "non_retryable",
        `Expected HTTP ${status} to be non_retryable`
      );
    }
  });

  it("parses Retry-After delta-seconds and HTTP-date formats with clamping", () => {
    const nowMs = Date.parse("2026-01-01T00:00:00.000Z");

    assert.equal(parseRetryAfterMs("30", nowMs), 30_000);
    assert.equal(parseRetryAfterMs(" 0 ", nowMs), 0);
    assert.equal(parseRetryAfterMs("3600", nowMs), DEFAULT_MAX_RETRY_DELAY_MS);
    assert.equal(parseRetryAfterMs("120", nowMs, 60_000), 60_000);

    const futureDate = new Date(nowMs + 45_000).toUTCString();
    assert.equal(parseRetryAfterMs(futureDate, nowMs), 45_000);

    const farFutureDate = new Date(nowMs + 3_600_000).toUTCString();
    assert.equal(parseRetryAfterMs(farFutureDate, nowMs), DEFAULT_MAX_RETRY_DELAY_MS);

    const pastDate = new Date(nowMs - 10_000).toUTCString();
    assert.equal(parseRetryAfterMs(pastDate, nowMs), null);

    assert.equal(parseRetryAfterMs("-5", nowMs), null);
    assert.equal(parseRetryAfterMs("invalid-header", nowMs), null);
    assert.equal(parseRetryAfterMs("", nowMs), null);
    assert.equal(parseRetryAfterMs(null, nowMs), null);
    assert.equal(parseRetryAfterMs(undefined, nowMs), null);
  });

  it("computes bounded jitter, honors larger Retry-After, and clamps to maxMs", () => {
    // Attempt 1 base is 10_000ms; ±20% jitter gives [8_000, 12_000]
    assert.equal(computeSmartBackoffMs(1, { random: () => 0 }), 8_000);
    assert.equal(computeSmartBackoffMs(1, { random: () => 0.5 }), 10_000);
    assert.equal(computeSmartBackoffMs(1, { random: () => 1 }), 12_000);

    // Honors larger Retry-After
    assert.equal(
      computeSmartBackoffMs(1, { retryAfterMs: 30_000, random: () => 0.5 }),
      30_000
    );

    // Keeps base delay when Retry-After is smaller
    assert.equal(
      computeSmartBackoffMs(2, { retryAfterMs: 5_000, random: () => 0.5 }),
      30_000
    );

    // Clamps to maxMs even when exponential base or Retry-After exceeds maxMs
    assert.equal(
      computeSmartBackoffMs(5, { random: () => 1 }),
      DEFAULT_MAX_RETRY_DELAY_MS
    );
    assert.equal(
      computeSmartBackoffMs(1, { retryAfterMs: 2_000_000, maxMs: 900_000 }),
      900_000
    );
  });
});
