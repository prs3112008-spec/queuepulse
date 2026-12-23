import { useEffect, useState } from "react";

interface Delivery {
  delivery_id: string;
  event_id: string;
  event_type: string;
  status: string;
  attempt_count: number;
  received_at: string;
  delivered_at: string | null;
  last_error: string | null;
  target_url: string;
  http_status: number | null;
  latency_ms: number | null;
}

const API_BASE = "http://localhost:4000";

export default function App() {
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadDeliveries() {
    try {
      setError(null);
      const res = await fetch(`${API_BASE}/api/deliveries`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setDeliveries(data.deliveries ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load deliveries");
    } finally {
      setLoading(false);
    }
  }

  async function sendTestWebhook() {
    try {
      setSending(true);
      setError(null);
      const res = await fetch(`${API_BASE}/internal/test-enqueue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await loadDeliveries();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send test webhook");
    } finally {
      setSending(false);
    }
  }

  useEffect(() => {
    loadDeliveries();
  }, []);

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", maxWidth: 1080, margin: "0 auto", padding: "32px 20px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 24 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 28 }}>QueuePulse</h1>
          <p style={{ margin: "4px 0 0", color: "#9ca3af" }}>Webhook Delivery Observability Dashboard</p>
        </div>
        <div style={{ display: "flex", gap: 10 }}>
          <button
            onClick={loadDeliveries}
            style={{ padding: "8px 14px", borderRadius: 6, border: "1px solid #374151", background: "#1f2937", color: "#f9fafb", cursor: "pointer" }}
          >
            Refresh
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

      {error && (
        <div style={{ padding: 12, marginBottom: 16, borderRadius: 6, background: "#fee2e2", color: "#991b1b" }}>
          {error}
        </div>
      )}

      {loading ? (
        <p>Loading deliveries...</p>
      ) : deliveries.length === 0 ? (
        <p style={{ color: "#9ca3af" }}>No deliveries yet. Click "Send Test Webhook" to trigger one.</p>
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
              {deliveries.map((d) => (
                <tr key={d.delivery_id} style={{ borderBottom: "1px solid #1f2937" }}>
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
                        background: d.status === "delivered" ? "#dcfce7" : "#fef3c7",
                        color: d.status === "delivered" ? "#166534" : "#92400e",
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
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
