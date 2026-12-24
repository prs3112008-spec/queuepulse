CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE sources (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       TEXT NOT NULL,
    name            TEXT NOT NULL,
    slug            TEXT NOT NULL UNIQUE,
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    redaction_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE source_secrets (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id   UUID NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    secret_hash TEXT NOT NULL,
    version     INT NOT NULL,
    is_primary  BOOLEAN NOT NULL DEFAULT TRUE,
    expires_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (source_id, version)
);

CREATE TABLE webhook_endpoints (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         TEXT NOT NULL,
    source_id         UUID NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    url               TEXT NOT NULL,
    is_active         BOOLEAN NOT NULL DEFAULT TRUE,
    delivery_mode     TEXT NOT NULL DEFAULT 'fat' CHECK (delivery_mode IN ('fat', 'thin')),
    circuit_state             TEXT NOT NULL DEFAULT 'closed' CHECK (circuit_state IN ('closed', 'open', 'half_open')),
    consecutive_fails         INT NOT NULL DEFAULT 0,
    consecutive_failures      INTEGER NOT NULL DEFAULT 0,
    circuit_failure_threshold INTEGER NOT NULL DEFAULT 5,
    circuit_cooldown_seconds  INTEGER NOT NULL DEFAULT 60,
    circuit_opened_at         TIMESTAMPTZ NULL,
    circuit_next_probe_at     TIMESTAMPTZ NULL,
    last_failure_at           TIMESTAMPTZ NULL,
    last_error_reason         TEXT NULL,
    rate_limit_rpm            INTEGER NOT NULL DEFAULT 60 CHECK (rate_limit_rpm BETWEEN 1 AND 10000),
    paused_reason             TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE endpoint_secrets (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    endpoint_id UUID NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
    secret_enc  TEXT NOT NULL,
    version     INT NOT NULL,
    is_primary  BOOLEAN NOT NULL DEFAULT TRUE,
    expires_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (endpoint_id, version)
);

CREATE TABLE webhook_events (
    delivery_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id         TEXT NOT NULL,
    source_id        UUID NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    endpoint_id      UUID NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
    event_type       TEXT NOT NULL DEFAULT 'generic',
    idempotency_key  TEXT NOT NULL,
    payload_redacted JSONB NOT NULL,
    headers_redacted JSONB NOT NULL DEFAULT '{}'::jsonb,
    payload_bytes    INT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'processing', 'delivered', 'retrying', 'dead_letter')),
    attempt_count    INT NOT NULL DEFAULT 0,
    max_attempts     INT NOT NULL DEFAULT 5,
    next_retry_at    TIMESTAMPTZ,
    last_error       TEXT,
    received_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    delivered_at     TIMESTAMPTZ,
    UNIQUE (source_id, endpoint_id, idempotency_key)
);

CREATE INDEX idx_webhook_events_pending_retry
    ON webhook_events (status, next_retry_at)
    WHERE status IN ('pending', 'retrying');

CREATE INDEX idx_webhook_events_endpoint_status
    ON webhook_events (endpoint_id, status, received_at DESC);

CREATE TABLE delivery_attempts (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    delivery_id   UUID NOT NULL REFERENCES webhook_events(delivery_id) ON DELETE CASCADE,
    attempt_no    INT NOT NULL,
    http_status   INT,
    latency_ms    INT NOT NULL,
    error_message TEXT,
    outcome       TEXT NULL
                  CHECK (outcome IS NULL OR outcome IN (
                      'delivered',
                      'retry_scheduled',
                      'rate_limited',
                      'circuit_open',
                      'dead_letter_non_retryable',
                      'dead_letter_exhausted'
                  )),
    attempted_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_delivery_attempts_delivery_id
    ON delivery_attempts (delivery_id, attempt_no);

CREATE INDEX idx_delivery_attempts_attempted_at
    ON delivery_attempts (attempted_at DESC);

CREATE INDEX IF NOT EXISTS idx_source_secrets_source_id
    ON source_secrets (source_id);

CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_source_id
    ON webhook_endpoints (source_id);

CREATE INDEX IF NOT EXISTS idx_webhook_events_source_id
    ON webhook_events (source_id);

CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_circuit_state
    ON webhook_endpoints (circuit_state, circuit_next_probe_at)
    WHERE circuit_state <> 'closed';
