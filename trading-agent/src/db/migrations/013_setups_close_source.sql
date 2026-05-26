-- 013_setups_close_source.sql
-- Phase 5 / B3 — add a `close_source` column to `setups` so the
-- daily review can distinguish organic SL/TP exits from forced
-- (manual, scheduled, session-boundary) closes. Without it, the
-- 2026-05-15 same-second-close investigation could not tell whether
-- #292+#293 11:50:00 closes were organic price-touches or a forced
-- batch job. Allowed values:
--   'sl_organic'              — outcome_job detected SL touch in candle stream
--   'tp_organic'              — outcome_job detected TP touch in candle stream
--   'manual'                  — operator/agent issued M9 cancel against live row
--   'scheduled'               — future scheduled-close job (not yet wired)
--   'forced_session_boundary' — future session-flat job (not yet wired)
-- Idempotent: column add, CHECK constraint via catalog probe, no backfill
-- (historical rows stay NULL — no way to retroactively distinguish).

ALTER TABLE setups ADD COLUMN IF NOT EXISTS close_source TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'setups_close_source_enum'
       AND conrelid = 'setups'::regclass
  ) THEN
    ALTER TABLE setups
      ADD CONSTRAINT setups_close_source_enum
      CHECK (
        close_source IS NULL
        OR close_source IN (
          'sl_organic',
          'tp_organic',
          'manual',
          'scheduled',
          'forced_session_boundary'
        )
      );
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS setups_close_source_idx ON setups (close_source)
  WHERE close_source IS NOT NULL;
