-- 012_setups_cancelled_invariants.sql
-- Phase 5 / B2 — enforce that cancelled atlas setups never carry a
-- `realized_r` or `outcome`. Postmortem #300 surfaced a row where
-- status='cancelled' AND realized_r was non-null (silent inconsistency
-- between the cancel branch and the closer). This migration:
--   1. Backfills offending rows to NULL (idempotent).
--   2. Adds a CHECK constraint scoped to status='cancelled' so the
--      bug class can never recur in production.
-- Both steps are idempotent and safe to re-run.

-- ─── Step 1: backfill ───────────────────────────────────────────────────
UPDATE setups
   SET realized_r = NULL,
       outcome    = NULL
 WHERE status = 'cancelled'
   AND (realized_r IS NOT NULL OR outcome IS NOT NULL);

-- ─── Step 2: CHECK constraint (idempotent via catalog probe) ────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'setups_cancelled_no_realized'
       AND conrelid = 'setups'::regclass
  ) THEN
    ALTER TABLE setups
      ADD CONSTRAINT setups_cancelled_no_realized
      CHECK (
        status <> 'cancelled'
        OR (realized_r IS NULL AND outcome IS NULL)
      );
  END IF;
END
$$;
