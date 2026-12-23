function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    result = (result << 8) | n;
  }
  return result >>> 0;
}

const BLOCKED_IPV4_CIDRS: Array<{ base: number; mask: number }> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
].map(([cidr, prefix]) => {
  const base = ipv4ToInt(cidr as string) ?? 0;
  const mask = prefix === 0 ? 0 : (~0 << (32 - (prefix as number))) >>> 0;
  return { base: base & mask, mask };
});

export function isBlockedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");

  // IPv4 check
  const v4 = ipv4ToInt(clean);
  if (v4 !== null) {
    return BLOCKED_IPV4_CIDRS.some(({ base, mask }) => (v4 & mask) === base);
  }

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    const mappedV4 = ipv4ToInt(mapped);
    if (mappedV4 !== null) {
      return BLOCKED_IPV4_CIDRS.some(({ base, mask }) => (mappedV4 & mask) === base);
    }
  }

  // IPv6 loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10)
  if (clean === "::1" || clean === "::") return true;
  if (clean.startsWith("fc") || clean.startsWith("fd")) return true;
  if (/^fe[89ab]/i.test(clean)) return true;

  return false;
}

export function validateWebhookUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Blocked URL protocol");
  }

  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error("Blocked hostname");
  }

  // If URL uses an IP literal directly, validate it right away
  if (isBlockedIp(host)) {
    throw new Error("Blocked IP address");
  }

  return parsed;
}
