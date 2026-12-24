-- Phase 2C: Per-endpoint outbound rate limit (idempotent)
ALTER TABLE webhook_endpoints
    ADD COLUMN IF NOT EXISTS rate_limit_rpm INTEGER NOT NULL DEFAULT 60;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'webhook_endpoints'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) ILIKE '%rate_limit_rpm%'
    ) THEN
        ALTER TABLE webhook_endpoints
            ADD CONSTRAINT webhook_endpoints_rate_limit_rpm_check
            CHECK (rate_limit_rpm BETWEEN 1 AND 10000);
    END IF;
END $$;
