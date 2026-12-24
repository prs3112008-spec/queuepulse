import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { pool } from "./db.js";

export type SessionRole = "admin" | "demo";

export interface SessionPayload {
  role: SessionRole;
  sub: string;
  iat: number;
  exp: number;
}

export interface AuthedRequest extends Request {
  auth?: SessionPayload;
}

function safeEqualString(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export function generateApiKey(): { rawKey: string; hash: string } {
  const rawKey = `qp_live_${crypto.randomBytes(24).toString("base64url")}`;
  return { rawKey, hash: hashApiKey(rawKey) };
}

export async function verifySourceApiKey(
  rawKey: string
): Promise<{ sourceId: string; tenantId: string } | null> {
  if (!rawKey || !rawKey.startsWith("qp_live_")) return null;
  const computedHash = hashApiKey(rawKey);
  const res = await pool.query(
    `SELECT ss.source_id, s.tenant_id, ss.secret_hash
     FROM source_secrets ss
     JOIN sources s ON s.id = ss.source_id
     WHERE ss.secret_hash = $1
       AND s.is_active = TRUE
       AND (ss.expires_at IS NULL OR ss.expires_at > NOW())
     LIMIT 1`,
    [computedHash]
  );
  if (res.rows.length === 0) return null;
  const row = res.rows[0];
  if (!safeEqualString(String(row.secret_hash), computedHash)) return null;
  return { sourceId: String(row.source_id), tenantId: String(row.tenant_id) };
}

export function createAuth(config: {
  adminPassword: string;
  sessionSecret: string;
  demoModeEnabled: boolean;
}) {
  function signSessionToken(role: SessionRole, sub: string, ttlSeconds: number): string {
    const now = Math.floor(Date.now() / 1000);
    const payload: SessionPayload = { role, sub, iat: now, exp: now + ttlSeconds };
    const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = crypto
      .createHmac("sha256", config.sessionSecret)
      .update(encodedPayload)
      .digest("base64url");
    return `${encodedPayload}.${sig}`;
  }

  function verifySessionToken(token: string): SessionPayload | null {
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [encodedPayload, sig] = parts;
    if (!encodedPayload || !sig) return null;

    const expectedSig = crypto
      .createHmac("sha256", config.sessionSecret)
      .update(encodedPayload)
      .digest("base64url");
    const expectedBuf = Buffer.from(expectedSig, "utf8");
    const actualBuf = Buffer.from(sig, "utf8");
    if (expectedBuf.length !== actualBuf.length) return null;
    if (!crypto.timingSafeEqual(expectedBuf, actualBuf)) return null;

    try {
      const decoded = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
      const now = Math.floor(Date.now() / 1000);
      if (
        typeof decoded?.exp !== "number" ||
        decoded.exp <= now ||
        (decoded.role !== "admin" && decoded.role !== "demo") ||
        typeof decoded.sub !== "string"
      ) {
        return null;
      }
      return decoded as SessionPayload;
    } catch {
      return null;
    }
  }

  function verifyAdminPassword(candidate: string): boolean {
    return safeEqualString(candidate, config.adminPassword);
  }

  function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
    const header = req.header("authorization") ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    const payload = verifySessionToken(match[1]);
    if (!payload) {
      res.status(401).json({ error: "Invalid or expired session token" });
      return;
    }
    req.auth = payload;
    next();
  }

  function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
    if (!req.auth || req.auth.role !== "admin") {
      res.status(403).json({ error: "Admin access required (demo mode is read-only)" });
      return;
    }
    next();
  }

  return {
    demoModeEnabled: config.demoModeEnabled,
    signSessionToken,
    verifySessionToken,
    verifyAdminPassword,
    requireAuth,
    requireAdmin,
  };
}
