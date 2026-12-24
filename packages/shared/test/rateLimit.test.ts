import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RATE_LIMIT_RPM,
  buildEndpointRateLimitKey,
  computeRateLimitWindow,
  evaluateFixedWindowLimit,
} from "../src/index.js";

describe("rateLimit (Phase 2C)", () => {
  it("computes aligned fixed-window boundaries", () => {
    const nowMs = Date.parse("2026-01-01T00:05:37.500Z");
    const win = computeRateLimitWindow(nowMs, 60);
    assert.equal(win.windowStartSec, Date.parse("2026-01-01T00:05:00.000Z") / 1_000);
    assert.equal(win.resetAtMs, Date.parse("2026-01-01T00:06:00.000Z"));
  });

  it("builds deterministic endpoint rate-limit keys", () => {
    const key = buildEndpointRateLimitKey("dummy-endpoint-123", 1767225900);
    assert.equal(key, "qp:rl:ep:dummy-endpoint-123:1767225900");
  });

  it("allows under-limit and exact-limit counts, blocks over-limit counts", () => {
    assert.equal(DEFAULT_RATE_LIMIT_RPM, 60);
    const nowMs = Date.parse("2026-01-01T00:05:20.000Z");
    const resetAtMs = Date.parse("2026-01-01T00:06:00.000Z");

    const under = evaluateFixedWindowLimit(2, 5, resetAtMs, nowMs);
    assert.deepEqual(under, { allowed: true, remaining: 3, resetAtMs });

    const exact = evaluateFixedWindowLimit(5, 5, resetAtMs, nowMs);
    assert.deepEqual(exact, { allowed: true, remaining: 0, resetAtMs });

    const over = evaluateFixedWindowLimit(6, 5, resetAtMs, nowMs);
    assert.deepEqual(over, {
      allowed: false,
      retryAtMs: resetAtMs,
      retryAfterMs: 40_000,
    });
  });

  it("clamps invalid limitRpm values safely", () => {
    const nowMs = 1_000;
    const resetAtMs = 60_000;
    const resZero = evaluateFixedWindowLimit(1, 0, resetAtMs, nowMs);
    assert.equal(resZero.allowed, true);
    const resZeroOver = evaluateFixedWindowLimit(2, 0, resetAtMs, nowMs);
    assert.equal(resZeroOver.allowed, false);
  });
});
