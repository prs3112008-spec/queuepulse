-- Phase 2A: Endpoint Circuit Breaker columns (idempotent)
ALTER TABLE webhook_endpoints
    ADD COLUMN IF NOT EXISTS circuit_state TEXT NOT NULL DEFAULT 'closed',
    ADD COLUMN IF NOT EXISTS consecutive_failures INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS circuit_failure_threshold INTEGER NOT NULL DEFAULT 5,
    ADD COLUMN IF NOT EXISTS circuit_cooldown_seconds INTEGER NOT NULL DEFAULT 60,
    ADD COLUMN IF NOT EXISTS circuit_opened_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS circuit_next_probe_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS last_failure_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS last_error_reason TEXT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'webhook_endpoints'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) ILIKE '%circuit_state%'
    ) THEN
        ALTER TABLE webhook_endpoints
            ADD CONSTRAINT webhook_endpoints_circuit_state_check
            CHECK (circuit_state IN ('closed', 'open', 'half_open'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_circuit_state
    ON webhook_endpoints (circuit_state, circuit_next_probe_at)
    WHERE circuit_state <> 'closed';
