const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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
    if (keys.some((k) => FORBIDDEN_KEYS.has(k))) continue;

    let cursor: Record<string, unknown> = cloned;
    let found = true;

    for (let i = 0; i < keys.length - 1; i++) {
      const key = keys[i];
      if (!Object.prototype.hasOwnProperty.call(cursor, key)) {
        found = false;
        break;
      }
      const next = cursor[key];
      if (!next || typeof next !== "object") {
        found = false;
        break;
      }
      cursor = next as Record<string, unknown>;
    }

    if (!found) continue;
    const lastKey = keys[keys.length - 1];
    if (Object.prototype.hasOwnProperty.call(cursor, lastKey)) {
      cursor[lastKey] = "[REDACTED]";
    }
  }

  return cloned;
}
