-- 011_backfill_setup_rr.sql — Phase 1 / C2 (2026-05-17).
--
-- One-off backfill of NULL `setups.rr` rows. The setups table has carried
-- a nullable `rr` column since 001_init.sql; rows inserted before the
-- agentSetupPersistence layer started populating it (Atlas v2 rollout)
-- left it NULL. C2 asks for zero NULL `rr` rows so downstream backtests
-- (which group by RR bucket) don't silently exclude the missing rows.
--
-- Formula matches the runtime computation in `worker/gateChain.ts`:
--   long:  rr = (target - entry) / (entry - stop)
--   short: rr = (entry - target) / (stop - entry)
--   round(rr, 2)
--
-- Rows are updated only when ALL three legs are non-null, finite, and
-- produce a positive risk denominator. Rows that don't satisfy these
-- constraints stay NULL (they have no defensible RR — usually pre-Atlas
-- manual setups with placeholder prices).
--
-- Idempotent: only touches `rr IS NULL` rows. Safe to re-run.

UPDATE setups
SET rr = ROUND(
  CASE
    WHEN direction = 'long'  AND entry > stop AND target > entry
      THEN (target - entry) / NULLIF(entry - stop, 0)
    WHEN direction = 'short' AND stop > entry AND entry > target
      THEN (entry - target) / NULLIF(stop - entry, 0)
    ELSE NULL
  END::numeric,
  2
)
WHERE rr IS NULL
  AND entry  IS NOT NULL
  AND stop   IS NOT NULL
  AND target IS NOT NULL
  AND direction IN ('long','short')
  AND CASE
    WHEN direction = 'long'  THEN entry > stop AND target > entry
    WHEN direction = 'short' THEN stop > entry AND entry > target
    ELSE false
  END;

-- Audit query (uncomment to run manually):
--   SELECT COUNT(*) AS rows_still_null FROM setups WHERE rr IS NULL;
