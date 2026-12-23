# QueuePulse

A webhook delivery queue and observability platform with automatic retries, dead-letter queue (DLQ) replay, payload redaction, and live delivery metrics.

## Live Demo
- **Dashboard:** https://queuepulse-dashboard.patelrudra.workers.dev
- **API Worker:** https://queuepulse-worker.onrender.com

## Key Features
- **Live Observability Dashboard:** Real-time metrics for total deliveries, success rate, average latency, and DLQ count.
- **Filtering & Search:** Filter by status (`All`, `Delivered`, `Dead Letter`, `Retrying`), search by event ID, event type, or target URL, and toggle 5-second auto-refresh.
- **Delivery Inspector & Manual Replay:** Inspect full retry attempt history, HTTP status codes, latencies, errors, and redacted JSON payloads—with one-click **Replay** for failed events.
- **Reliable Queue & Security:** Backed by Postgres and Redis with SSRF protection, secret redaction, and signing helpers in `packages/shared`.
- **Infrastructure as Code:** Terraform configuration included under `infra/terraform`.

## Tech Stack
- **Frontend (`apps/dashboard`):** React, Vite, TypeScript — deployed on **Cloudflare Workers**
- **Delivery Worker (`apps/delivery-worker`):** Node.js, Express, TypeScript — deployed on **Render**
- **Database & Queue:** **Neon** (PostgreSQL) & **Upstash** (Redis)
- **Monorepo & IaC:** `pnpm` workspaces, **Terraform**

## Project Structure
```text
├── apps/
│   ├── dashboard/         # React + Vite observability UI
│   ├── delivery-worker/   # Express API & retry worker
│   └── edge-ingest/       # Cloudflare Worker ingestion endpoint
├── packages/
│   └── shared/            # Crypto, SSRF checks, redactor & shared tests
├── infra/terraform/       # Infrastructure configuration
└── sql/                   # PostgreSQL schema                                                                                                                                                                                      
Local Development-pnpm install
pnpm --filter @queuepulse/dashboard dev 
