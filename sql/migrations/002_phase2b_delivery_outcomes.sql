-- Phase 2B: Add nullable outcome tag to delivery_attempts (idempotent)
ALTER TABLE delivery_attempts
    ADD COLUMN IF NOT EXISTS outcome TEXT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'delivery_attempts'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) ILIKE '%outcome%'
    ) THEN
        ALTER TABLE delivery_attempts
            ADD CONSTRAINT delivery_attempts_outcome_check
            CHECK (
                outcome IS NULL OR outcome IN (
                    'delivered',
                    'retry_scheduled',
                    'rate_limited',
                    'circuit_open',
                    'dead_letter_non_retryable',
                    'dead_letter_exhausted'
                )
            );
    END IF;
END $$;
