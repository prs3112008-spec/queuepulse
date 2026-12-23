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

function ipv4MappedHexToInt(rest: string): number | null {
  const parts = rest.split(":");
  if (parts.length !== 2) return null;
  if (!/^[0-9a-f]{1,4}$/.test(parts[0]) || !/^[0-9a-f]{1,4}$/.test(parts[1])) {
    return null;
  }
  const hi = parseInt(parts[0], 16);
  const lo = parseInt(parts[1], 16);
  return ((hi << 16) | lo) >>> 0;
}

const BLOCKED_IPV4_CIDRS: Array<{ base: number; mask: number }> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
].map(([cidr, prefix]) => {
  const base = ipv4ToInt(cidr as string) ?? 0;
  const mask = prefix === 0 ? 0 : (~0 << (32 - (prefix as number))) >>> 0;
  return { base: base & mask, mask };
});

function isBlockedIpv4Int(v4: number): boolean {
  return BLOCKED_IPV4_CIDRS.some(({ base, mask }) => (v4 & mask) === base);
}

export function isBlockedIp(ip: string): boolean {
  const clean = ip
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/^(0+:){5}ffff:/, "::ffff:");

  // IPv4 check
  const v4 = ipv4ToInt(clean);
  if (v4 !== null) {
    return isBlockedIpv4Int(v4);
  }

  // IPv4-mapped IPv6 (dotted ::ffff:127.0.0.1 and WHATWG-normalized hex ::ffff:7f00:1)
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    const mappedV4 = ipv4ToInt(mapped) ?? ipv4MappedHexToInt(mapped);
    if (mappedV4 !== null) {
      return isBlockedIpv4Int(mappedV4);
    }
    return true; // Reject malformed ::ffff: forms conservatively
  }

  // IPv6 loopback, unspecified
  if (clean === "::1" || clean === "::") return true;

  // Deprecated IPv4-compatible IPv6 (e.g. ::127.0.0.1 or ::7f00:1)
  if (clean.startsWith("::")) {
    const tail = clean.slice(2);
    const compatV4 = ipv4ToInt(tail) ?? ipv4MappedHexToInt(tail);
    if (compatV4 !== null && isBlockedIpv4Int(compatV4)) {
      return true;
    }
  }

  // IPv6 ULA (fc00::/7), link-local (fe80::/10)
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

  if (isBlockedIp(host)) {
    throw new Error("Blocked IP address");
  }

  return parsed;
}
