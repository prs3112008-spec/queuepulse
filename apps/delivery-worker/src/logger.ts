export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  ts: string;
  level: LogLevel;
  event: string;
  [key: string]: unknown;
}

export function formatLogLine(
  level: LogLevel,
  event: string,
  meta: Record<string, unknown> = {}
): string {
  const entry: LogEntry = {
    ts: new Date().toISOString(),
    level,
    event,
  };
  for (const [key, value] of Object.entries(meta)) {
    if (value !== undefined) {
      entry[key] = value;
    }
  }
  return JSON.stringify(entry);
}

export const logger = {
  info(event: string, meta?: Record<string, unknown>) {
    console.log(formatLogLine("info", event, meta));
  },
  warn(event: string, meta?: Record<string, unknown>) {
    console.warn(formatLogLine("warn", event, meta));
  },
  error(event: string, meta?: Record<string, unknown>) {
    console.error(formatLogLine("error", event, meta));
  },
};
