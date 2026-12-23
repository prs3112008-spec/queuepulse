const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
]);

export function redactHeaders(
  headers: Record<string, string>
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    clean[key] = SENSITIVE_HEADERS.has(key.toLowerCase()) ? "[REDACTED]" : value;
  }
  return clean;
}

export function redactJsonPaths(
  payload: unknown,
  paths: string[]
): unknown {
  if (!payload || typeof payload !== "object" || paths.length === 0) {
    return payload;
  }
  const cloned = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;

  for (const rawPath of paths) {
    const cleanPath = rawPath.replace(/^\$\.?/, "");
    if (!cleanPath) continue;
    const keys = cleanPath.split(".");
    let cursor: Record<string, unknown> = cloned;

    for (let i = 0; i < keys.length - 1; i++) {
      const next = cursor[keys[i]];
      if (!next || typeof next !== "object") {
        cursor = {} as Record<string, unknown>;
        break;
      }
      cursor = next as Record<string, unknown>;
    }

    const lastKey = keys[keys.length - 1];
    if (lastKey in cursor) {
      cursor[lastKey] = "[REDACTED]";
    }
  }

  return cloned;
}
