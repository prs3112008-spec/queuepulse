import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isCircuitBreakerFailure,
  computeCircuitPreflight,
  computeCircuitAfterDelivery,
  evaluateManualReplay,
  type CircuitBreakerSnapshot,
} from "../src/index.js";

function makeSnapshot(overrides: Partial<CircuitBreakerSnapshot> = {}): CircuitBreakerSnapshot {
  return {
    circuitState: "closed",
    consecutiveFailures: 0,
    failureThreshold: 3,
    cooldownSeconds: 60,
    openedAt: null,
    nextProbeAt: null,
    lastFailureAt: null,
    lastErrorReason: null,
    ...overrides,
  };
}

describe("circuitBreaker", () => {
  it("classifies breaker vs non-breaker HTTP statuses", () => {
    assert.equal(isCircuitBreakerFailure(null), true);
    assert.equal(isCircuitBreakerFailure(408), true);
    assert.equal(isCircuitBreakerFailure(429), true);
    assert.equal(isCircuitBreakerFailure(500), true);
    assert.equal(isCircuitBreakerFailure(502), true);
    assert.equal(isCircuitBreakerFailure(503), true);

    assert.equal(isCircuitBreakerFailure(200), false);
    assert.equal(isCircuitBreakerFailure(302), false);
    assert.equal(isCircuitBreakerFailure(400), false);
    assert.equal(isCircuitBreakerFailure(401), false);
    assert.equal(isCircuitBreakerFailure(403), false);
    assert.equal(isCircuitBreakerFailure(404), false);
  });

  it("skips DB write on healthy closed delivery when consecutiveFailures is 0", () => {
    const snap = makeSnapshot();
    const res = computeCircuitAfterDelivery(
      snap,
      { ok: true, httpStatus: 200, errorMessage: null },
      new Date("2026-01-01T00:00:00Z")
    );
    assert.equal(res.shouldUpdateDb, false);
    assert.equal(res.next.circuitState, "closed");
    assert.equal(res.next.consecutiveFailures, 0);
  });

  it("resets streak on closed success when consecutiveFailures > 0", () => {
    const snap = makeSnapshot({
      consecutiveFailures: 2,
      lastFailureAt: new Date("2026-01-01T00:00:00Z"),
      lastErrorReason: "HTTP 502",
    });
    const res = computeCircuitAfterDelivery(
      snap,
      { ok: true, httpStatus: 200, errorMessage: null },
      new Date("2026-01-01T00:01:00Z")
    );
    assert.equal(res.shouldUpdateDb, true);
    assert.equal(res.next.circuitState, "closed");
    assert.equal(res.next.consecutiveFailures, 0);
    assert.equal(res.next.lastFailureAt, null);
    assert.equal(res.next.lastErrorReason, null);
  });

  it("does not count non-breaker 4xx toward closed failure streak", () => {
    const snap = makeSnapshot({ consecutiveFailures: 2 });
    const res400 = computeCircuitAfterDelivery(
      snap,
      { ok: false, httpStatus: 400, errorMessage: "HTTP 400" },
      new Date("2026-01-01T00:00:00Z")
    );
    assert.equal(res400.shouldUpdateDb, false);
    assert.equal(res400.next.consecutiveFailures, 2);
    assert.equal(res400.next.circuitState, "closed");

    const res404 = computeCircuitAfterDelivery(
      snap,
      { ok: false, httpStatus: 404, errorMessage: "HTTP 404" },
      new Date("2026-01-01T00:00:00Z")
    );
    assert.equal(res404.shouldUpdateDb, false);
    assert.equal(res404.next.consecutiveFailures, 2);
    assert.equal(res404.next.circuitState, "closed");
  });

  it("transitions closed -> open once failure threshold is reached", () => {
    const t0 = new Date("2026-01-01T00:00:00Z");
    const t1 = new Date("2026-01-01T00:00:10Z");
    const t2 = new Date("2026-01-01T00:00:20Z");

    const step1 = computeCircuitAfterDelivery(
      makeSnapshot({ failureThreshold: 3, cooldownSeconds: 60 }),
      { ok: false, httpStatus: 500, errorMessage: "HTTP 500" },
      t0
    );
    assert.equal(step1.shouldUpdateDb, true);
    assert.equal(step1.next.circuitState, "closed");
    assert.equal(step1.next.consecutiveFailures, 1);

    const step2 = computeCircuitAfterDelivery(
      step1.next,
      { ok: false, httpStatus: 429, errorMessage: "HTTP 429" },
      t1
    );
    assert.equal(step2.shouldUpdateDb, true);
    assert.equal(step2.next.circuitState, "closed");
    assert.equal(step2.next.consecutiveFailures, 2);

    const step3 = computeCircuitAfterDelivery(
      step2.next,
      { ok: false, httpStatus: null, errorMessage: "Timeout after 10000ms" },
      t2
    );
    assert.equal(step3.shouldUpdateDb, true);
    assert.equal(step3.next.circuitState, "open");
    assert.equal(step3.next.consecutiveFailures, 3);
    assert.deepEqual(step3.next.openedAt, t2);
    assert.deepEqual(step3.next.nextProbeAt, new Date("2026-01-01T00:01:20Z"));
    assert.equal(step3.next.lastErrorReason, "Timeout after 10000ms");
  });

  it("skips sends while open before nextProbeAt and triggers probe once cooldown elapses", () => {
    const nextProbeAt = new Date("2026-01-01T00:01:00Z");
    const openSnap = makeSnapshot({
      circuitState: "open",
      consecutiveFailures: 5,
      openedAt: new Date("2026-01-01T00:00:00Z"),
      nextProbeAt,
    });

    const before = computeCircuitPreflight(openSnap, new Date("2026-01-01T00:00:30Z"), 1250);
    assert.equal(before.action, "skip");
    if (before.action === "skip") {
      assert.deepEqual(before.rescheduleAt, new Date("2026-01-01T00:01:01.250Z"));
    }

    const atCooldown = computeCircuitPreflight(openSnap, new Date("2026-01-01T00:01:00Z"));
    assert.equal(atCooldown.action, "probe");

    const afterCooldown = computeCircuitPreflight(openSnap, new Date("2026-01-01T00:02:00Z"));
    assert.equal(afterCooldown.action, "probe");
  });

  it("transitions half_open -> closed on success and clears failure state", () => {
    const halfOpenSnap = makeSnapshot({
      circuitState: "half_open",
      consecutiveFailures: 5,
      openedAt: new Date("2026-01-01T00:00:00Z"),
      nextProbeAt: new Date("2026-01-01T00:01:00Z"),
      lastFailureAt: new Date("2026-01-01T00:00:00Z"),
      lastErrorReason: "HTTP 503",
    });

    const res = computeCircuitAfterDelivery(
      halfOpenSnap,
      { ok: true, httpStatus: 200, errorMessage: null },
      new Date("2026-01-01T00:01:05Z")
    );
    assert.equal(res.shouldUpdateDb, true);
    assert.equal(res.next.circuitState, "closed");
    assert.equal(res.next.consecutiveFailures, 0);
    assert.equal(res.next.openedAt, null);
    assert.equal(res.next.nextProbeAt, null);
    assert.equal(res.next.lastFailureAt, null);
    assert.equal(res.next.lastErrorReason, null);
  });

  it("transitions half_open -> open with fresh cooldown on breaker failure", () => {
    const now = new Date("2026-01-01T00:01:05Z");
    const halfOpenSnap = makeSnapshot({
      circuitState: "half_open",
      consecutiveFailures: 5,
      cooldownSeconds: 90,
      openedAt: new Date("2026-01-01T00:00:00Z"),
      nextProbeAt: new Date("2026-01-01T00:01:00Z"),
      lastFailureAt: new Date("2026-01-01T00:00:00Z"),
      lastErrorReason: "HTTP 503",
    });

    const res = computeCircuitAfterDelivery(
      halfOpenSnap,
      { ok: false, httpStatus: 408, errorMessage: "HTTP 408" },
      now
    );
    assert.equal(res.shouldUpdateDb, true);
    assert.equal(res.next.circuitState, "open");
    assert.equal(res.next.consecutiveFailures, 6);
    assert.deepEqual(res.next.openedAt, now);
    assert.deepEqual(res.next.nextProbeAt, new Date("2026-01-01T00:02:35Z"));
    assert.equal(res.next.lastErrorReason, "HTTP 408");
  });

  it("closes half_open without counting 404 as a failure", () => {
    const halfOpenSnap = makeSnapshot({
      circuitState: "half_open",
      consecutiveFailures: 5,
      openedAt: new Date("2026-01-01T00:00:00Z"),
      nextProbeAt: new Date("2026-01-01T00:01:00Z"),
      lastFailureAt: new Date("2026-01-01T00:00:00Z"),
      lastErrorReason: "HTTP 500",
    });

    const res = computeCircuitAfterDelivery(
      halfOpenSnap,
      { ok: false, httpStatus: 404, errorMessage: "HTTP 404" },
      new Date("2026-01-01T00:01:05Z")
    );
    assert.equal(res.shouldUpdateDb, true);
    assert.equal(res.next.circuitState, "closed");
    assert.equal(res.next.consecutiveFailures, 0);
    assert.equal(res.next.lastErrorReason, null);
  });

  it("blocks manual replay while open before nextProbeAt unless force=true", () => {
    const nextProbeAt = new Date("2026-01-01T00:05:00Z");
    const openSnap = makeSnapshot({
      circuitState: "open",
      consecutiveFailures: 5,
      openedAt: new Date("2026-01-01T00:04:00Z"),
      nextProbeAt,
    });

    const blocked = evaluateManualReplay(openSnap, new Date("2026-01-01T00:04:30Z"), false);
    assert.equal(blocked.allowed, false);
    if (!blocked.allowed) {
      assert.deepEqual(blocked.retryAt, nextProbeAt);
      assert.match(blocked.message, /2026-01-01T00:05:00\.000Z/);
      assert.match(blocked.message, /force=true/);
    }

    assert.deepEqual(
      evaluateManualReplay(openSnap, new Date("2026-01-01T00:04:30Z"), true),
      { allowed: true }
    );
    assert.deepEqual(
      evaluateManualReplay(openSnap, new Date("2026-01-01T00:05:00Z"), false),
      { allowed: true }
    );
    assert.deepEqual(
      evaluateManualReplay(makeSnapshot({ circuitState: "closed" }), new Date("2026-01-01T00:04:30Z"), false),
      { allowed: true }
    );
    assert.deepEqual(
      evaluateManualReplay(makeSnapshot({ circuitState: "half_open" }), new Date("2026-01-01T00:04:30Z"), false),
      { allowed: true }
    );
  });

  it("does not inflate failures or extend cooldown on forced manual replay failure, but closes on success", () => {
    const openedAt = new Date("2026-01-01T00:04:00Z");
    const nextProbeAt = new Date("2026-01-01T00:05:00Z");
    const openSnap = makeSnapshot({
      circuitState: "open",
      consecutiveFailures: 5,
      cooldownSeconds: 60,
      openedAt,
      nextProbeAt,
      lastFailureAt: openedAt,
      lastErrorReason: "HTTP 500",
    });

    const failBypass = computeCircuitAfterDelivery(
      openSnap,
      { ok: false, httpStatus: 500, errorMessage: "HTTP 500" },
      new Date("2026-01-01T00:04:45Z"),
      { isManualBypass: true }
    );
    assert.equal(failBypass.shouldUpdateDb, false);
    assert.equal(failBypass.next.consecutiveFailures, 5);
    assert.deepEqual(failBypass.next.nextProbeAt, nextProbeAt);

    const okBypass = computeCircuitAfterDelivery(
      openSnap,
      { ok: true, httpStatus: 200, errorMessage: null },
      new Date("2026-01-01T00:04:45Z"),
      { isManualBypass: true }
    );
    assert.equal(okBypass.shouldUpdateDb, true);
    assert.equal(okBypass.next.circuitState, "closed");
    assert.equal(okBypass.next.consecutiveFailures, 0);
    assert.equal(okBypass.next.nextProbeAt, null);
  });
});
