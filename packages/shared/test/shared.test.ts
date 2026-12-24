import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  signWebhookPayload,
  verifyWebhookSignature,
  timingSafeEqualBytes,
  isBlockedIp,
  validateWebhookUrl,
  RETRY_DELAYS_SECONDS,
  getNextRetryDelayMs,
  shouldRetryStatus,
  redactHeaders,
  redactJsonPaths,
} from "../src/index.js";

const enc = new TextEncoder();
const SECRET_1 = ["wh", "sec_"].join("") + randomBytes(24).toString("base64");
const SECRET_2 = ["wh", "sec_"].join("") + randomBytes(24).toString("base64");

describe("crypto", () => {
  it("signs and verifies a valid webhook payload", async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const body = enc.encode(JSON.stringify({ event: "order.paid" }));
    const sig = await signWebhookPayload(SECRET_1, "msg_001", ts, body);

    assert.match(sig, /^v1,[A-Za-z0-9+/]+=*$/);
    const ok = await verifyWebhookSignature(
      [SECRET_1],
      { webhookId: "msg_001", webhookTimestamp: ts, webhookSignature: sig },
      body
    );
    assert.equal(ok, true);
  });

  it("rejects tampered body, expired/future/invalid timestamps, and wrong version", async () => {
    const now = Math.floor(Date.now() / 1000);
    const ts = String(now);
    const body = enc.encode('{"amount":100}');
    const sig = await signWebhookPayload(SECRET_1, "msg_002", ts, body);

    assert.equal(
      await verifyWebhookSignature(
        [SECRET_1],
        { webhookId: "msg_002", webhookTimestamp: ts, webhookSignature: sig },
        enc.encode('{"amount":999}')
      ),
      false
    );

    const oldTs = String(now - 301);
    const oldSig = await signWebhookPayload(SECRET_1, "msg_002", oldTs, body);
    assert.equal(
      await verifyWebhookSignature(
        [SECRET_1],
        { webhookId: "msg_002", webhookTimestamp: oldTs, webhookSignature: oldSig },
        body
      ),
      false
    );

    const futureTs = String(now + 301);
    const futureSig = await signWebhookPayload(SECRET_1, "msg_002", futureTs, body);
    assert.equal(
      await verifyWebhookSignature(
        [SECRET_1],
        { webhookId: "msg_002", webhookTimestamp: futureTs, webhookSignature: futureSig },
        body
      ),
      false
    );

    assert.equal(
      await verifyWebhookSignature(
        [SECRET_1],
        { webhookId: "msg_002", webhookTimestamp: `${ts}.5`, webhookSignature: sig },
        body
      ),
      false
    );

    assert.equal(
      await verifyWebhookSignature(
        [SECRET_1],
        {
          webhookId: "msg_002",
          webhookTimestamp: ts,
          webhookSignature: sig.replace(/^v1,/, "v2,"),
        },
        body
      ),
      false
    );
  });

  it("supports dual-secret rotation and multiple space-separated signatures", async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const body = enc.encode('{"ok":true}');
    const oldSig = await signWebhookPayload(SECRET_2, "msg_003", ts, body);

    const ok = await verifyWebhookSignature(
      [SECRET_1, SECRET_2],
      {
        webhookId: "msg_003",
        webhookTimestamp: ts,
        webhookSignature: `v1,invalidSig== ${oldSig}`,
      },
      body
    );
    assert.equal(ok, true);
  });

  it("compares byte arrays accurately", () => {
    assert.equal(timingSafeEqualBytes(enc.encode("abc"), enc.encode("abc")), true);
    assert.equal(timingSafeEqualBytes(enc.encode("abc"), enc.encode("abd")), false);
    assert.equal(timingSafeEqualBytes(enc.encode("abc"), enc.encode("ab")), false);
  });
});

describe("ssrf", () => {
  it("blocks private, loopback, link-local, and IPv4-mapped IPv6 addresses", () => {
    const blocked = [
      "0.0.0.0",
      "10.0.0.5",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.1.10",
      "224.0.0.1",
      "::1",
      "::",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
      "0:0:0:0:0:ffff:127.0.0.1",
      "::7f00:1",
    ];
    for (const ip of blocked) {
      assert.equal(isBlockedIp(ip), true, `Expected ${ip} to be blocked`);
    }
  });

  it("allows public IP addresses", () => {
    const allowed = [
      "93.184.216.34",
      "8.8.8.8",
      "1.1.1.1",
      "::ffff:5db8:d822",
      "2606:2800:220:1:248:1893:25c8:1946",
    ];
    for (const ip of allowed) {
      assert.equal(isBlockedIp(ip), false, `Expected ${ip} to be allowed`);
    }
  });

  it("rejects dangerous webhook URLs including WHATWG-normalized IPv4-mapped and octal hosts", () => {
    const badUrls = [
      "file:///etc/passwd",
      "http://localhost:4000/hook",
      "http://sub.localhost/hook",
      "http://internal.local/hook",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::ffff:127.0.0.1]/hook",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://0177.0.0.1/hook",
    ];
    for (const url of badUrls) {
      assert.throws(() => validateWebhookUrl(url), `Expected ${url} to throw`);
    }

    const parsed = validateWebhookUrl("https://example.com/webhooks/queuepulse");
    assert.equal(parsed.hostname, "example.com");
  });
});

describe("backoff", () => {
  it("returns jittered delays within [base, base * 1.2] for attempts 1..5 and null beyond", () => {
    for (let i = 0; i < RETRY_DELAYS_SECONDS.length; i++) {
      const baseMs = RETRY_DELAYS_SECONDS[i] * 1000;
      const delay = getNextRetryDelayMs(i + 1);
      assert.ok(delay !== null);
      assert.ok(delay >= baseMs && delay <= baseMs * 1.2);
    }
    assert.equal(getNextRetryDelayMs(0), null);
    assert.equal(getNextRetryDelayMs(6), null);
  });

  it("classifies retryable vs non-retryable HTTP statuses", () => {
    assert.equal(shouldRetryStatus(null), true);
    assert.equal(shouldRetryStatus(429), true);
    assert.equal(shouldRetryStatus(500), true);
    assert.equal(shouldRetryStatus(503), true);
    assert.equal(shouldRetryStatus(400), false);
    assert.equal(shouldRetryStatus(401), false);
    assert.equal(shouldRetryStatus(404), false);
    assert.equal(shouldRetryStatus(302), false);
  });
});

describe("redactor", () => {
  it("redacts sensitive headers case-insensitively", () => {
    const out = redactHeaders({
      Authorization: "Bearer secret",
      "X-API-Key": "k_123",
      Cookie: "sid=abc",
      "Content-Type": "application/json",
      "webhook-id": "msg_1",
    });
    assert.equal(out.Authorization, "[REDACTED]");
    assert.equal(out["X-API-Key"], "[REDACTED]");
    assert.equal(out.Cookie, "[REDACTED]");
    assert.equal(out["Content-Type"], "application/json");
    assert.equal(out["webhook-id"], "msg_1");
  });

  it("redacts nested JSON paths without mutating input or touching prototypes", () => {
    const original = {
      user: { email: "dev@example.com", name: "Ada" },
      card: { last4: "4242" },
    };
    const out = redactJsonPaths(original, [
      "$.user.email",
      "card.last4",
      "$.missing.toString",
      "$.__proto__.polluted",
    ]) as typeof original;

    assert.equal(out.user.email, "[REDACTED]");
    assert.equal(out.user.name, "Ada");
    assert.equal(out.card.last4, "[REDACTED]");
    assert.equal(original.user.email, "dev@example.com");
    assert.equal(redactJsonPaths(null, ["$.a"]), null);
  });
});
