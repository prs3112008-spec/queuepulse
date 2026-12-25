# QueuePulse

A webhook delivery queue and observability platform built on free-tier infrastructure, featuring edge HMAC ingestion, atomic circuit breakers, smart retries with `Retry-After` handling, per-endpoint rate limiting, protected Prometheus metrics, and an Admin / Read-Only Demo React dashboard.

## Live Demo

- **Dashboard (Cloudflare Workers):** https://queuepulse-dashboard.patelrudra.workers.dev
- **Delivery Worker API (Render):** https://queuepulse-worker.onrender.com

> **Note:** Render's free tier spins down after ~15 minutes of inactivity. The first request or retry tick after idle may take ~30–60 seconds to wake the worker.

## Architecture

```text
Producer
  │
  ▼
Cloudflare Edge Ingest (apps/edge-ingest)
  • HMAC signature check (dual-secret rotation) / qp_live_ API key format check
  • 1 MB body limit + optional Upstash Redis edge dedup
  │  (X-QueuePulse-Internal-Secret)
  ▼
Render Delivery Worker (apps/delivery-worker)
  • Timing-safe internal secret check & SHA-256 API key lookup
  • Header/payload redaction + SSRF validation (URL + DNS)
  • Persists events & attempts in Neon PostgreSQL
  • Outbound Loop: FOR UPDATE SKIP LOCKED
      ├── Circuit Breaker (5-fail default, 60s cooldown, atomic half_open probe)
      ├── Rate Limiter (60 req/min default, Upstash REST + memory fallback)
      └── Smart Retries (10s–30m ±20% jitter, Retry-After, outcome tags)
  • Protected GET /metrics (Prometheus v0.0.4) + structured JSON logs
  │
  ├──▶ Target Webhook Endpoint (HMAC signed, 10s AbortController timeout, no redirects)
  └──▶ React Dashboard (apps/dashboard — Admin & Read-Only Demo)
```

## Features (Phases 0–3)

- **Edge Ingestion & Persistence (`apps/edge-ingest`, `apps/delivery-worker`):**
  - Accepts Standard Webhooks HMAC signatures (with dual-secret rotation) or `qp_live_*` source API keys hashed with SHA-256 in `source_secrets`.
  - Redacts sensitive headers and JSON body keys/paths before storage; idempotency enforced via `(source_id, endpoint_id, idempotency_key)` unique constraint and optional edge Redis dedup.
  - Persistent per-endpoint outbound signing secrets encrypted at rest with AES-256-GCM (`endpoint_secrets`).
- **Endpoint Circuit Breaker (Phase 2A):**
  - Defaults to opening after **5** consecutive breaker failures (`5xx`, `408`, `429`, timeout, network error) with a **60-second** cooldown.
  - Leaves non-breaker `4xx` responses (e.g., `400`, `404`) out of the failure streak.
  - Skips sends while `open` without incrementing `attempt_count`, guards `open → half_open` transitions atomically so only one probe fires, and guards manual Replay with HTTP `409` unless `?force=true` is passed.
  - Skips DB writes to `webhook_endpoints` on healthy `2xx` deliveries when `closed` with `0` failures.
- **Smart Retries & Attempt Outcome Tags (Phase 2B):**
  - Classifies responses as `success`, `retryable`, or `non_retryable`; permanent `4xx` responses go straight to `dead_letter` with `outcome = 'dead_letter_non_retryable'`.
  - Parses `Retry-After` headers (delta-seconds and HTTP-date, clamped to 15 min) and applies bounded ±20% jitter on top of the `[10s, 30s, 120s, 600s, 1800s]` backoff schedule.
  - Displays clear outcome badges (`Delivered`, `Retry Scheduled`, `Rate Limited`, `Circuit Paused`, `Permanent Error — skipped retries`, `Max Retries Reached`) in the Delivery Details drawer.
- **Per-Endpoint Outbound Rate Limiting (Phase 2C):**
  - Default **60 req/min** per endpoint (configurable `1..10000` via Admin-only `PATCH /api/endpoints/:endpointId/rate-limit`).
  - Uses Upstash Redis REST `/pipeline` (`INCR`, `EXPIRE`, `PTTL`, 2s timeout) with automatic fallback to a bounded in-memory fixed-window limiter (max 5,000 entries) when Upstash env vars are unset or unreachable.
- **Observability (Phase 3):**
  - Protected `GET /metrics` endpoint (Prometheus text v0.0.4) exposing counters, outbound latency histogram (`[50, 100, 250, 500, 1000, 2500, 5000, 10000]` ms buckets), runtime gauges, and **15s-cached** DB gauges (`queuepulse_events_by_status`, `queuepulse_endpoints_by_circuit_state`).
  - Single-line structured JSON logging for worker startup, delivery attempts, circuit transitions, rate-limit deferrals, and admin actions (no secrets, payloads, or tokens logged).
  - See [docs/OBSERVABILITY.md](docs/OBSERVABILITY.md) for Grafana Cloud Free Tier / Alloy setup, PromQL queries, and alert rules.
- **Dashboard (`apps/dashboard`):**
  - **Deliveries** tab (status filters, search, 5s auto-refresh paused on hidden tabs, Delivery Details drawer with `Escape` close, redacted payload/headers, attempt history, and Replay).
  - **Endpoints & Health** tab (health badge, failure streak, inline rate-limit editor for Admins, next probe time, last error, and **Reset Circuit** button).
  - React `ErrorBoundary`, `AbortController` fetch timeouts, Render wake-up error messaging, CSP/HSTS `_headers`, `robots.txt`, `sitemap.xml`, and `.well-known/security.txt`.

## Security Model

- **Inbound auth:** Constant-time HMAC verification (`webhook-id`, `webhook-timestamp`, `webhook-signature`) with 300s replay tolerance and dual-secret rotation; SHA-256 hashed `qp_live_*` API keys bound to their source.
- **Internal boundary:** `POST /internal/ingest/:sourceSlug` requires `X-QueuePulse-Internal-Secret` compared with SHA-256 `crypto.timingSafeEqual` and fails closed with HTTP `503` when unset or under 16 chars.
- **SSRF & redirect protection:** Validates protocol (`http`/`https`), rejects URL credentials, local/internal hostnames, private/loopback/reserved IPv4 & IPv6 literals (including IPv4-mapped hex forms), and resolves DNS both at endpoint registration and send time. Outbound requests use `redirect: "manual"` and a 10s `AbortController` timeout.
- **Redaction:** Strips sensitive headers (`authorization`, `cookie`, `x-api-key`, signature headers) and sensitive JSON keys/custom dot-paths before persisting.
- **Dashboard RBAC:** HMAC-SHA256 bearer session tokens distinguishing `admin` (full mutations) and `demo` (read-only; mutation routes return HTTP `403`).
- **HTTP hardening:** `helmet` (HSTS, `X-Frame-Options: DENY`, strict CSP), explicit `ALLOWED_ORIGINS` CORS allowlist (`GET,POST,PATCH,OPTIONS`), `trust proxy`, per-route rate limiters, and route-scoped JSON limits (`256kb` default, `1mb` for `/internal/ingest/`).
- **Metrics auth:** `GET /metrics` uses SHA-256 `crypto.timingSafeEqual` against `METRICS_AUTH_TOKEN` and fails closed with HTTP `503` when unset or empty.

## Tech Stack & Project Structure

- **Frontend (`apps/dashboard`):** React 19, Vite 6, TypeScript, Tailwind CSS — deployed on **Cloudflare Workers**
- **Delivery Worker (`apps/delivery-worker`):** Node.js, Express 4, TypeScript, `pg`, `helmet`, `zod` — deployed on **Render**
- **Edge Ingest (`apps/edge-ingest`):** Cloudflare Workers (`wrangler` 3)
- **Shared Library (`packages/shared`):** Compiled ESM library (`dist/`) for crypto, SSRF, backoff/smart retries, redaction, circuit breaker, and rate-limit helpers
- **Database & Queue:** **Neon** (PostgreSQL) & **Upstash** (Redis REST)

```text
├── apps/
│   ├── dashboard/         # React + Vite observability UI
│   ├── delivery-worker/   # Express API, retry/delivery loop, /metrics, JSON logger
│   └── edge-ingest/       # Cloudflare Worker ingestion gateway
├── packages/
│   └── shared/            # Compiled ESM helpers & unit tests
├── docs/
│   └── OBSERVABILITY.md   # Grafana Cloud / Alloy scrape guide & PromQL alerts
├── sql/
│   ├── schema.sql         # Full baseline schema for fresh installs
│   └── migrations/        # Idempotent incremental SQL migrations (001–003)
├── infra/terraform/       # Terraform provider configuration
└── docker-compose.yml     # Local Postgres 16 + Redis 7 stack
```

## Local Development

1. **Install dependencies:**
   ```bash
   pnpm install
   ```
2. **Start local Postgres 16 + Redis 7** (auto-loads `sql/schema.sql` on first boot):
   ```bash
   docker compose up -d
   ```
3. **Configure environment variables** (copy placeholders from [`.env.example`](.env.example) — never commit real `.env` or `.dev.vars` files):
   - `apps/delivery-worker/.env`: `PORT`, `DATABASE_URL`, `ADMIN_PASSWORD`, `SESSION_SECRET`, `DEMO_MODE_ENABLED=true`, plus optional `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `ALLOWED_ORIGINS`, `INTERNAL_INGEST_SECRET`, `METRICS_AUTH_TOKEN`.
   - `apps/edge-ingest/.dev.vars`: `DELIVERY_WORKER_URL`, `INTERNAL_INGEST_SECRET`, `INBOUND_SECRETS`, plus optional Upstash vars.
4. **Database migrations (for existing databases):**
   Apply idempotently in order in Postgres / Neon SQL Editor:
   1. `sql/migrations/001_phase2a_circuit_breaker.sql`
   2. `sql/migrations/002_phase2b_delivery_outcomes.sql`
   3. `sql/migrations/003_phase2c_rate_limiting.sql`
5. **Run dev servers:**
   ```bash
   pnpm --filter @queuepulse/delivery-worker dev
   pnpm --filter @queuepulse/dashboard dev
   pnpm --filter @queuepulse/edge-ingest dev
   ```

## Tests & Builds

Current unit test suite: **31** tests in `@queuepulse/shared` + **6** tests in `@queuepulse/delivery-worker`.

```bash
pnpm --filter @queuepulse/shared build
pnpm --filter @queuepulse/shared test
pnpm --filter @queuepulse/delivery-worker test
pnpm -r typecheck
pnpm --filter @queuepulse/delivery-worker build
pnpm --filter @queuepulse/dashboard build
```

## Use Cases & Integration

QueuePulse can sit in front of any app that needs durable outbound webhook delivery with inspection and replay — for example:
- Email bounce / delivery status event pipelines
- CI/CD build and deployment notifications
- LLM guardrail or security alert fan-out to Slack, PagerDuty, or internal services

## Further Reading

- [docs/OBSERVABILITY.md](docs/OBSERVABILITY.md) — `METRICS_AUTH_TOKEN` setup, Grafana Cloud / Alloy scrape config, PromQL queries, and alert rules
