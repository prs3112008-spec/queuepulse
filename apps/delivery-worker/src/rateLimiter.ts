import {
  buildEndpointRateLimitKey,
  computeRateLimitWindow,
  evaluateFixedWindowLimit,
  type RateLimitDecision,
} from "@queuepulse/shared";

export type RateLimiterMode = "upstash" | "memory";

export interface EndpointRateLimiter {
  readonly mode: RateLimiterMode;
  checkEndpointRateLimit(
    endpointId: string,
    limitRpm: number,
    nowMs?: number
  ): Promise<RateLimitDecision & { backend: RateLimiterMode }>;
}

const WINDOW_SECONDS = 60;
const KEY_TTL_SECONDS = 120;
const UPSTASH_TIMEOUT_MS = 2_000;
const MAX_MEMORY_ENTRIES = 5_000;

interface MemoryEntry {
  count: number;
  expiresAtMs: number;
}

class MemoryFixedWindowStore {
  private readonly store = new Map<string, MemoryEntry>();

  private prune(nowMs: number) {
    for (const [key, entry] of this.store) {
      if (entry.expiresAtMs <= nowMs) {
        this.store.delete(key);
      }
    }
    if (this.store.size > MAX_MEMORY_ENTRIES) {
      const excess = this.store.size - MAX_MEMORY_ENTRIES;
      let removed = 0;
      for (const key of this.store.keys()) {
        this.store.delete(key);
        removed++;
        if (removed >= excess) break;
      }
    }
  }

  increment(key: string, ttlMs: number, nowMs: number): number {
    if (this.store.size > 500) {
      this.prune(nowMs);
    }
    const existing = this.store.get(key);
    if (!existing || existing.expiresAtMs <= nowMs) {
      this.store.set(key, { count: 1, expiresAtMs: nowMs + ttlMs });
      return 1;
    }
    existing.count += 1;
    return existing.count;
  }
}

export function createEndpointRateLimiter(config: {
  redisUrl?: string;
  redisToken?: string;
}): EndpointRateLimiter {
  const baseUrl = config.redisUrl?.trim().replace(/\/+$/, "") ?? "";
  const token = config.redisToken?.trim() ?? "";
  const mode: RateLimiterMode = baseUrl && token ? "upstash" : "memory";
  const memory = new MemoryFixedWindowStore();

  if (mode === "memory") {
    console.warn(
      "[rate-limiter] Upstash Redis REST env vars not configured; falling back to bounded in-memory fixed-window limiter."
    );
  }

  async function incrementUpstash(
    key: string
  ): Promise<{ count: number; pttlMs: number | null } | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTASH_TIMEOUT_MS);
    try {
      const res = await fetch(`${baseUrl}/pipeline`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify([
          ["INCR", key],
          ["EXPIRE", key, KEY_TTL_SECONDS],
          ["PTTL", key],
        ]),
        signal: controller.signal,
      });
      if (!res.ok) {
        console.warn(`[rate-limiter] Upstash REST returned HTTP ${res.status}; falling back to memory.`);
        return null;
      }
      const data = (await res.json()) as Array<{ result?: unknown; error?: string }>;
      if (!Array.isArray(data) || data.length < 3 || data[0]?.error) {
        console.warn("[rate-limiter] Unexpected Upstash pipeline response; falling back to memory.");
        return null;
      }
      const rawCount = Number(data[0]?.result);
      if (!Number.isFinite(rawCount) || rawCount <= 0) {
        return null;
      }
      const rawPttl = Number(data[2]?.result);
      return {
        count: rawCount,
        pttlMs: Number.isFinite(rawPttl) && rawPttl > 0 ? rawPttl : null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[rate-limiter] Upstash REST error (${msg}); falling back to memory.`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    mode,
    async checkEndpointRateLimit(endpointId: string, limitRpm: number, nowMs = Date.now()) {
      const { windowStartSec, resetAtMs } = computeRateLimitWindow(nowMs, WINDOW_SECONDS);
      const key = buildEndpointRateLimitKey(endpointId, windowStartSec);

      if (mode === "upstash") {
        const upstashRes = await incrementUpstash(key);
        if (upstashRes !== null) {
          const decision = evaluateFixedWindowLimit(upstashRes.count, limitRpm, resetAtMs, nowMs);
          return { ...decision, backend: "upstash" };
        }
      }

      const memCount = memory.increment(key, KEY_TTL_SECONDS * 1_000, nowMs);
      const decision = evaluateFixedWindowLimit(memCount, limitRpm, resetAtMs, nowMs);
      return { ...decision, backend: "memory" };
    },
  };
}
