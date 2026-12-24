import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";

const REDACTED_VALUE = "[REDACTED]";

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-queuepulse-internal-secret",
  "webhook-signature",
  "x-hub-signature",
  "x-hub-signature-256",
  "stripe-signature",
]);

const SENSITIVE_BODY_KEYS = new Set([
  "password",
  "passwd",
  "secret",
  "token",
  "access_token",
  "refresh_token",
  "api_key",
  "apikey",
  "authorization",
  "cookie",
  "client_secret",
  "private_key",
  "credit_card",
  "card_number",
  "cvv",
  "ssn",
]);

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export function safeEqualString(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function generateSigningSecret(): string {
  return ["wh", "sec_"].join("") + crypto.randomBytes(24).toString("base64url");
}

function deriveEncryptionKey(masterSecret: string): Buffer {
  return crypto
    .createHash("sha256")
    .update(`queuepulse:endpoint-secret-v1:${masterSecret}`, "utf8")
    .digest();
}

export function encryptEndpointSecret(plaintext: string, masterSecret: string): string {
  const key = deriveEncryptionKey(masterSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptEndpointSecret(encoded: string, masterSecret: string): string | null {
  try {
    const parts = encoded.split(":");
    if (parts.length !== 4 || parts[0] !== "v1") return null;
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const ciphertext = Buffer.from(parts[3], "base64url");
    const key = deriveEncryptionKey(masterSecret);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString("utf8");
  } catch {
    return null;
  }
}

function isBlockedIpv4(ip: string): boolean {
  const octets = ip.split(".").map((part) => Number(part));
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  const ipVersion = net.isIP(ip);
  if (ipVersion === 4) return isBlockedIpv4(ip);
  if (ipVersion !== 6) return true;

  if (ip === "::" || ip === "::1") return true;
  if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(ip)) return true; // Link-local fe80::/10

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith("::ffff:")) {
    const tail = ip.slice("::ffff:".length);
    if (net.isIP(tail) === 4) return isBlockedIpv4(tail);
    const hexParts = tail.split(":");
    if (hexParts.length === 2) {
      const high = parseInt(hexParts[0], 16);
      const low = parseInt(hexParts[1], 16);
      if (!Number.isNaN(high) && !Number.isNaN(low)) {
        const mappedIpv4 = `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
        return isBlockedIpv4(mappedIpv4);
      }
    }
    return true;
  }

  return false;
}

export async function validateWebhookTargetUrl(
  rawUrl: string
): Promise<{ ok: true; normalizedUrl: string } | { ok: false; reason: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid URL format" };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "Only http and https URLs are allowed" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "URL credentials are not allowed" };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    return { ok: false, reason: "Target host is not permitted" };
  }

  if (net.isIP(hostname) !== 0) {
    if (isBlockedIpAddress(hostname)) {
      return { ok: false, reason: "Private, loopback, or reserved IP targets are not permitted" };
    }
    return { ok: true, normalizedUrl: parsed.toString() };
  }

  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    if (records.length === 0) {
      return { ok: false, reason: "Target hostname did not resolve" };
    }
    for (const record of records) {
      if (isBlockedIpAddress(record.address)) {
        return { ok: false, reason: "Target resolves to a blocked private or reserved IP" };
      }
    }
  } catch {
    return { ok: false, reason: "Unable to resolve target hostname" };
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}

export function redactIncomingHeaders(
  headers: Record<string, string | string[] | undefined>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.toLowerCase();
    if (key === "x-queuepulse-internal-secret" || key === "host" || key === "content-length") {
      continue;
    }
    if (SENSITIVE_HEADER_NAMES.has(key)) {
      out[key] = REDACTED_VALUE;
      continue;
    }
    if (typeof rawVal === "string") {
      out[key] = rawVal.slice(0, 512);
    } else if (Array.isArray(rawVal)) {
      out[key] = rawVal.join(", ").slice(0, 512);
    }
  }
  return out;
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 12 || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(k)) continue;
    copy[k] = SENSITIVE_BODY_KEYS.has(k.toLowerCase()) ? REDACTED_VALUE : redactValue(v, depth + 1);
  }
  return copy;
}

function applyDotPathRedaction(obj: unknown, segments: string[], idx: number): void {
  if (!obj || typeof obj !== "object" || idx >= segments.length) return;
  const seg = segments[idx];
  if (!seg || FORBIDDEN_PATH_SEGMENTS.has(seg)) return;

  if (Array.isArray(obj)) {
    for (const item of obj) {
      applyDotPathRedaction(item, segments, idx);
    }
    return;
  }

  const rec = obj as Record<string, unknown>;
  if (!(seg in rec)) return;
  if (idx === segments.length - 1) {
    rec[seg] = REDACTED_VALUE;
  } else {
    applyDotPathRedaction(rec[seg], segments, idx + 1);
  }
}

export function redactPayload(payload: unknown, customPaths: unknown): unknown {
  const cloned = redactValue(payload, 0);
  if (Array.isArray(customPaths)) {
    for (const entry of customPaths) {
      if (typeof entry !== "string") continue;
      const segments = entry
        .trim()
        .split(".")
        .map((s) => s.trim())
        .filter(Boolean);
      if (segments.length > 0) {
        applyDotPathRedaction(cloned, segments, 0);
      }
    }
  }
  return cloned;
}
