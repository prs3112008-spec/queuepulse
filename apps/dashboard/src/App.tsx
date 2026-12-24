import { useEffect, useState } from "react";

interface Delivery {
  delivery_id: string;
  event_id: string;
  event_type: string;
  status: string;
  attempt_count: number;
  max_attempts?: number;
  next_retry_at?: string | null;
  received_at: string;
  delivered_at: string | null;
  last_error: string | null;
  target_url: string;
  http_status: number | null;
  latency_ms: number | null;
}

interface DeliveryDetail extends Delivery {
  payload_redacted: unknown;
  headers_redacted: unknown;
  payload_bytes: number;
}

interface Attempt {
  id: string;
  attempt_no: number;
  http_status: number | null;
  latency_ms: number | null;
  error_message: string | null;
  attempted_at: string;
}

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:4000";

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 10_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("Request timed out. Please try again.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function getStatusBadgeStyle(status: string) {
  if (status === "delivered") {
    return { background: "#dcfce7", color: "#166534" };
  }
  if (status === "dead_letter") {
    return { background: "#fee2e2", color: "#991b1b" };
  }
  return { background: "#fef3c7", color: "#92400e" };
}

export default function App() {
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<"all" | "delivered" | "dead_letter" | "retrying">("all");
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<DeliveryDetail | null>(null);
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [replaying, setReplaying] = useState(false);

  async function loadDeliveries(showSpinner = false) {
    try {
      if (showSpinner) setRefreshing(true);
      setError(null);
      const res = await fetchWithTimeout(`${API_BASE}/api/deliveries`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setDeliveries(data.deliveries ?? []);
      setLastUpdated(new Date().toLocaleTimeString());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load deliveries");
    } finally {
      setLoading(false);
      if (showSpinner) setRefreshing(false);
    }
  }

  async function sendTestWebhook() {
    try {
      setSending(true);
      setError(null);
      const res = await fetchWithTimeout(`${API_BASE}/internal/test-enqueue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await loadDeliveries(false);
      setNotice("Test webhook sent!");
      setTimeout(() => setNotice(null), 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send test webhook");
    } finally {
      setSending(false);
    }
  }

  async function openDetail(deliveryId: string) {
    setSelectedId(deliveryId);
    setDetail(null);
    setAttempts([]);
    setDetailLoading(true);
    try {
      const res = await fetchWithTimeout(`${API_BASE}/api/deliveries/${deliveryId}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setDetail(data.delivery ?? null);
      setAttempts(data.attempts ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load delivery details");
    } finally {
      setDetailLoading(false);
    }
  }

  async function replayDelivery(deliveryId: string) {
    try {
      setReplaying(true);
      setError(null);
      const res = await fetchWithTimeout(`${API_BASE}/api/deliveries/${deliveryId}/replay`, {
        method: "POST",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await Promise.all([loadDeliveries(false), openDetail(deliveryId)]);
      setNotice("Webhook replayed!");
      setTimeout(() => setNotice(null), 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to replay webhook");
    } finally {
      setReplaying(false);
    }
  }

  function closeDetail() {
    setSelectedId(null);
    setDetail(null);
    setAttempts([]);
  }

  const totalDeliveries = deliveries.length;
  const deliveredCount = deliveries.filter((d) => d.status === "delivered").length;
  const deadLetterCount = deliveries.filter((d) => d.status === "dead_letter").length;
  const successRate = totalDeliveries > 0 ? Math.round((deliveredCount / totalDeliveries) * 100) : 0;
  const retryingCount = deliveries.filter((d) => d.status === "retrying" || d.status === "processing").length;
  const q = searchQuery.trim().toLowerCase();
  const filteredDeliveries = deliveries.filter((d) => {
    const matchesStatus = statusFilter === "all"
      ? true
      : statusFilter === "retrying"
        ? d.status === "retrying" || d.status === "processing"
        : d.status === statusFilter;
    if (!matchesStatus) return false;
    if (!q) return true;
    return (
      d.event_id.toLowerCase().includes(q) ||
      d.event_type.toLowerCase().includes(q) ||
      d.target_url.toLowerCase().includes(q)
    );
  });
  const latencies = deliveries.map((d) => d.latency_ms).filter((v): v is number => v !== null);
  const avgLatency = latencies.length > 0 ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0;

  useEffect(() => {
    loadDeliveries();
  }, []);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(() => {
      if (!document.hidden) {
        loadDeliveries(false);
      }
    }, 5000);
    return () => clearInterval(id);
  }, [autoRefresh]);

  useEffect(() => {
    if (!selectedId) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") closeDetail();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedId]);

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", maxWidth: 1080, margin: "0 auto", padding: "32px 20px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 24 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 28 }}>QueuePulse</h1>
          <p style={{ margin: "4px 0 0", color: "#9ca3af" }}>Webhook Delivery Observability Dashboard</p>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
          <button
            onClick={() => setAutoRefresh((prev) => !prev)}
            style={{
              padding: "8px 14px",
              borderRadius: 6,
              border: autoRefresh ? "1px solid #22c55e" : "1px solid #374151",
              background: autoRefresh ? "#052e16" : "#1f2937",
              color: autoRefresh ? "#4ade80" : "#9ca3af",
              cursor: "pointer",
            }}
          >
            {autoRefresh ? "Auto: ON (5s)" : "Auto: OFF"}
          </button>
          <button
            onClick={() => loadDeliveries(true)} disabled={refreshing}
            style={{
              padding: "8px 14px",
              borderRadius: 6,
              border: "1px solid #374151",
              background: "#1f2937",
              color: "#f9fafb",
              cursor: "pointer",
            }}
          >
            {refreshing ? "Refreshing..." : "Refresh"}
          </button>
          <button
            onClick={sendTestWebhook}
            disabled={sending}
            style={{
              padding: "8px 16px",
              borderRadius: 6,
              border: "none",
              background: sending ? "#6b7280" : "#111827",
              color: "#fff",
              cursor: sending ? "not-allowed" : "pointer",
            }}
          >
            {sending ? "Sending..." : "Send Test Webhook"}
          </button>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 20 }}>
        <div style={{ padding: "14px 16px", borderRadius: 8, background: "#0f172a", border: "1px solid #1e293b" }}>
          <div style={{ fontSize: 12, color: "#94a3b8" }}>Total Deliveries</div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>{totalDeliveries}</div>
        </div>
        <div style={{ padding: "14px 16px", borderRadius: 8, background: "#0f172a", border: "1px solid #1e293b" }}>
          <div style={{ fontSize: 12, color: "#94a3b8" }}>Success Rate</div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4, color: "#4ade80" }}>{successRate}%</div>
        </div>
        <div style={{ padding: "14px 16px", borderRadius: 8, background: "#0f172a", border: "1px solid #1e293b" }}>
          <div style={{ fontSize: 12, color: "#94a3b8" }}>Avg Latency</div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>{avgLatency} ms</div>
        </div>
        <div style={{ padding: "14px 16px", borderRadius: 8, background: "#0f172a", border: "1px solid #1e293b" }}>
          <div style={{ fontSize: 12, color: "#94a3b8" }}>Dead Letter (DLQ)</div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4, color: deadLetterCount > 0 ? "#f87171" : "#f8fafc" }}>{deadLetterCount}</div>
        </div>
      </div>

      <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" }}><div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {[
          { key: "all", label: `All (${totalDeliveries})` },
          { key: "delivered", label: `Delivered (${deliveredCount})` },
          { key: "dead_letter", label: `Dead Letter (${deadLetterCount})` },
          { key: "retrying", label: `Retrying (${retryingCount})` },
        ].map((tab) => {
          const active = statusFilter === tab.key;
          return (
            <button
              key={tab.key}
              onClick={() => setStatusFilter(tab.key as "all" | "delivered" | "dead_letter" | "retrying")}
              style={{
                padding: "6px 12px",
                borderRadius: 999,
                fontSize: 13,
                fontWeight: active ? 600 : 400,
                border: active ? "1px solid #3b82f6" : "1px solid #334155",
                background: active ? "#1e3a8a" : "#0f172a",
                color: active ? "#f8fafc" : "#94a3b8",
                cursor: "pointer",
              }}
            >
              {tab.label}
            </button>
          );
        })}
        </div>
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search event ID, type, or URL..."
          style={{
            padding: "6px 12px",
            borderRadius: 6,
            border: "1px solid #334155",
            background: "#0f172a",
            color: "#f8fafc",
            fontSize: 13,
            minWidth: 240,
            outline: "none",
          }}
        />
      </div>

      {lastUpdated && (
        <div style={{ fontSize: 12, color: "#64748b", marginBottom: 10 }}>
          Last updated: {lastUpdated} • Click any row to inspect payload &amp; retry history
        </div>
      )}

      {notice && (
        <div style={{ padding: 10, marginBottom: 12, borderRadius: 6, background: "#064e3b", color: "#a7f3d0", fontSize: 13 }}>
          {notice}
        </div>
      )}

      {error && (
        <div style={{ padding: 12, marginBottom: 16, borderRadius: 6, background: "#fee2e2", color: "#991b1b" }}>
          {error}
        </div>
      )}

      {loading ? (
        <p>Loading deliveries...</p>
      ) : filteredDeliveries.length === 0 ? (
        <p style={{ color: "#9ca3af" }}>No deliveries match this filter.</p>
      ) : (
        <div style={{ overflowX: "auto", border: "1px solid #374151", borderRadius: 8 }}>
          <table style={{ width: "100%", borderCollapse: "collapse", textAlign: "left", fontSize: 14 }}>
            <thead style={{ background: "#111827", color: "#9ca3af", borderBottom: "1px solid #374151" }}>
              <tr>
                <th style={{ padding: "10px 12px" }}>Event</th>
                <th style={{ padding: "10px 12px" }}>Status</th>
                <th style={{ padding: "10px 12px" }}>HTTP</th>
                <th style={{ padding: "10px 12px" }}>Latency</th>
                <th style={{ padding: "10px 12px" }}>Attempts</th>
                <th style={{ padding: "10px 12px" }}>Target URL</th>
                <th style={{ padding: "10px 12px" }}>Received</th>
              </tr>
            </thead>
            <tbody>
              {filteredDeliveries.map((d) => {
                const badge = getStatusBadgeStyle(d.status);
                return (
                  <tr
                    key={d.delivery_id}
                    onClick={() => openDetail(d.delivery_id)}
                    style={{
                      borderBottom: "1px solid #1f2937",
                      cursor: "pointer",
                      background: selectedId === d.delivery_id ? "#1e293b" : "transparent",
                    }}
                  >
                    <td style={{ padding: "10px 12px", fontFamily: "monospace" }}>
                      <div>{d.event_type}</div>
                      <div style={{ fontSize: 12, color: "#6b7280" }}>{d.event_id}</div>
                    </td>
                    <td style={{ padding: "10px 12px" }}>
                      <span
                        style={{
                          padding: "2px 8px",
                          borderRadius: 999,
                          fontSize: 12,
                          fontWeight: 600,
                          ...badge,
                        }}
                      >
                        {d.status}
                      </span>
                    </td>
                    <td style={{ padding: "10px 12px" }}>{d.http_status ?? "-"}</td>
                    <td style={{ padding: "10px 12px" }}>{d.latency_ms !== null ? `${d.latency_ms} ms` : "-"}</td>
                    <td style={{ padding: "10px 12px" }}>{d.attempt_count}</td>
                    <td style={{ padding: "10px 12px", fontSize: 12, color: "#9ca3af" }}>{d.target_url}</td>
                    <td style={{ padding: "10px 12px", fontSize: 12, color: "#6b7280" }}>
                      {new Date(d.received_at).toLocaleString()}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {selectedId && (
        <div
          onClick={closeDetail}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.55)",
            display: "flex",
            justifyContent: "flex-end",
            zIndex: 50,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "min(520px, 100%)",
              height: "100%",
              background: "#0f172a",
              borderLeft: "1px solid #334155",
              padding: 24,
              overflowY: "auto",
              color: "#f8fafc",
              boxSizing: "border-box",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
              <h2 style={{ margin: 0, fontSize: 18 }}>Delivery Details</h2>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  onClick={() => replayDelivery(selectedId)}
                  disabled={replaying || detailLoading}
                  style={{
                    padding: "4px 10px",
                    borderRadius: 6,
                    border: "1px solid #2563eb",
                    background: replaying ? "#1e3a8a" : "#2563eb",
                    color: "#f8fafc",
                    cursor: replaying ? "not-allowed" : "pointer",
                    fontSize: 13,
                  }}
                >
                  {replaying ? "Replaying..." : "Replay"}
                </button>
                <button
                  onClick={closeDetail}
                style={{
                  padding: "4px 10px",
                  borderRadius: 6,
                  border: "1px solid #334155",
                  background: "#1e293b",
                  color: "#f8fafc",
                  cursor: "pointer",
                }}
              >
                  Close
                </button>
              </div>
            </div>

            {detailLoading || !detail ? (
              <p style={{ color: "#9ca3af" }}>Loading details...</p>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
                <div style={{ fontSize: 13, lineHeight: 1.7, color: "#cbd5e1" }}>
                  <div><strong>Event:</strong> <code>{detail.event_type}</code> ({detail.event_id})</div>
                  <div><strong>Delivery ID:</strong> <code>{detail.delivery_id}</code></div>
                  <div>
                    <strong>Status:</strong>{" "}
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: 999,
                        fontSize: 12,
                        fontWeight: 600,
                        ...getStatusBadgeStyle(detail.status),
                      }}
                    >
                      {detail.status}
                    </span>
                  </div>
                  <div><strong>Target URL:</strong> {detail.target_url}</div>
                  {detail.last_error && (
                    <div style={{ color: "#fca5a5" }}><strong>Last Error:</strong> {detail.last_error}</div>
                  )}
                </div>

                <div>
                  <h3 style={{ margin: "0 0 8px", fontSize: 14, color: "#94a3b8" }}>Attempt History ({attempts.length})</h3>
                  {attempts.length === 0 ? (
                    <p style={{ color: "#64748b", fontSize: 13 }}>No attempts recorded.</p>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      {attempts.map((a) => (
                        <div
                          key={a.id}
                          style={{
                            padding: "10px 12px",
                            borderRadius: 6,
                            border: "1px solid #334155",
                            background: "#1e293b",
                            fontSize: 13,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                            <strong>Attempt #{a.attempt_no}</strong>
                            <span style={{ color: "#94a3b8" }}>
                              {new Date(a.attempted_at).toLocaleTimeString()}
                            </span>
                          </div>
                          <div style={{ color: "#cbd5e1" }}>
                            HTTP {a.http_status ?? "-"} • {a.latency_ms !== null ? `${a.latency_ms} ms` : "-"}
                          </div>
                          {a.error_message && (
                            <div style={{ color: "#fca5a5", marginTop: 4 }}>{a.error_message}</div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <h3 style={{ margin: "0 0 8px", fontSize: 14, color: "#94a3b8" }}>Payload (Redacted)</h3>
                  <pre
                    style={{
                      margin: 0,
                      padding: 12,
                      borderRadius: 6,
                      background: "#020617",
                      border: "1px solid #334155",
                      fontSize: 12,
                      overflowX: "auto",
                    }}
                  >
                    {JSON.stringify(detail.payload_redacted, null, 2)}
                  </pre>
                </div>

                <div>
                  <h3 style={{ margin: "0 0 8px", fontSize: 14, color: "#94a3b8" }}>Headers (Redacted)</h3>
                  <pre
                    style={{
                      margin: 0,
                      padding: 12,
                      borderRadius: 6,
                      background: "#020617",
                      border: "1px solid #334155",
                      fontSize: 12,
                      overflowX: "auto",
                    }}
                  >
                    {JSON.stringify(detail.headers_redacted, null, 2)}
                  </pre>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <footer
        style={{
          marginTop: 32,
          paddingTop: 16,
          borderTop: "1px solid #1e293b",
          display: "flex",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 12,
          fontSize: 12,
          color: "#64748b",
        }}
      >
        <span>QueuePulse — Webhook Delivery Observability</span>
        <div style={{ display: "flex", gap: 16 }}>
          <a href="/privacy-policy" style={{ color: "#94a3b8", textDecoration: "none" }}>
            Privacy Policy
          </a>
          <a href="/terms" style={{ color: "#94a3b8", textDecoration: "none" }}>
            Terms of Service
          </a>
        </div>
      </footer>
    </div>
  );
}
