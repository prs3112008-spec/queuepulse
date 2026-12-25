# QueuePulse Observability Guide

QueuePulse exposes a protected Prometheus endpoint (`GET /metrics`) and emits single-line structured JSON logs from `@queuepulse/delivery-worker` with zero extra paid services or sidecar containers.

## 1. Generate and Set `METRICS_AUTH_TOKEN`

Generate a random 64-character hex token locally (do **not** commit or paste it into chat):

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Set it in:
- Local untracked `apps/delivery-worker/.env`:
  ```env
  METRICS_AUTH_TOKEN=<generated-token>
  ```
- Render → `queuepulse-worker` → **Environment** → add `METRICS_AUTH_TOKEN` and save.

If `METRICS_AUTH_TOKEN` is unset, `GET /metrics` fails closed with HTTP `503` so operational metrics are never exposed publicly. If the bearer token is missing or invalid, it returns HTTP `401`.

DB-backed gauges (`queuepulse_events_by_status`, `queuepulse_endpoints_by_circuit_state`) are cached in memory for up to **15 seconds** so scraping does not hammer Neon free-tier compute.

## 2. Verify `/metrics` Manually

```powershell
curl.exe -i -H "Authorization: Bearer <METRICS_AUTH_TOKEN>" "https://queuepulse-worker.onrender.com/metrics"
```

*(Note: on Render's free tier, the first request after idle may take ~30–60s to wake the worker.)*

## 3. Configure Grafana Cloud Free Tier (Prometheus Scrape / Alloy)

### Option A — Grafana Cloud Synthetic / Hosted Scrape Job or Grafana Alloy
Add a Prometheus scrape config pointing at `https://queuepulse-worker.onrender.com/metrics` using Bearer auth:

```yaml
scrape_configs:
  - job_name: queuepulse-delivery-worker
    scheme: https
    metrics_path: /metrics
    scrape_interval: 60s
    scrape_timeout: 15s
    authorization:
      type: Bearer
      credentials: "<METRICS_AUTH_TOKEN>"
    static_configs:
      - targets: ["queuepulse-worker.onrender.com"]
```

In **Grafana Alloy**, wrap it in a `prometheus.scrape` block forwarding to your Grafana Cloud `prometheus.remote_write` endpoint:

```river
prometheus.scrape "queuepulse_worker" {
  targets = [
    { "__address__" = "queuepulse-worker.onrender.com" },
  ]
  scheme          = "https"
  metrics_path    = "/metrics"
  scrape_interval = "60s"
  scrape_timeout  = "15s"
  authorization {
    type        = "Bearer"
    credentials = env("METRICS_AUTH_TOKEN")
  }
  forward_to = [prometheus.remote_write.grafana_cloud.receiver]
}
```

## 4. Starter PromQL Queries

- **Delivery success rate (last 5m):**
  ```promql
  sum(rate(queuepulse_delivery_attempts_total{outcome="delivered"}[5m]))
    /
  clamp_min(sum(rate(queuepulse_delivery_attempts_total[5m])), 0.0001)
  ```
- **Outbound delivery latency p95 (ms):**
  ```promql
  histogram_quantile(0.95, sum(rate(queuepulse_delivery_latency_ms_bucket[5m])) by (le))
  ```
- **Dead-letter queue (DLQ) growth (last 15m):**
  ```promql
  increase(queuepulse_delivery_attempts_total{outcome=~"dead_letter_.*"}[15m])
  ```
- **Currently open / half-open circuits:**
  ```promql
  sum(queuepulse_endpoints_by_circuit_state{state=~"open|half_open"})
  ```
- **Rate-limited deferrals (last 5m):**
  ```promql
  sum(rate(queuepulse_rate_limit_events_total{result="limited"}[5m])) by (mode)
  ```

## 5. Recommended Alert Rules

1. **DLQ Spike**
   - **Condition:** `increase(queuepulse_delivery_attempts_total{outcome=~"dead_letter_.*"}[15m]) > 5`
   - **For:** `5m`
   - **Action:** Inspect the **Deliveries** tab filtered to **Dead Letter** and check whether failures are `Permanent Error — skipped retries` (4xx) or `Max Retries Reached` (5xx/timeout).

2. **Open Circuit > 5 Minutes**
   - **Condition:** `sum(queuepulse_endpoints_by_circuit_state{state="open"}) > 0`
   - **For:** `5m`
   - **Action:** Open the **Endpoints & Health** tab to inspect `last_error_reason`, verify the downstream target, and click **Reset Circuit** once recovered.

3. **High Outbound p95 Latency (> 2s)**
   - **Condition:** `histogram_quantile(0.95, sum(rate(queuepulse_delivery_latency_ms_bucket[5m])) by (le)) > 2000`
   - **For:** `5m`
   - **Action:** Check downstream endpoint response times and confirm whether the worker is approaching its 10s outbound timeout.
