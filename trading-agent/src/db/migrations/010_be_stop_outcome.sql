-- 010_be_stop_outcome.sql
--
-- 2026-05-14 forensic fix: BE-trailed exits were being mis-classified as
-- `sl_hit` because the `setup_postmortems.outcome` check constraint had
-- no class for them. Concrete examples from that day's data:
--   - setup #221 (USD/JPY long): SL trailed to 157.875 above entry 157.866
--     after price hit +1.5R; price retraced and stopped \u2192 +0.56R booked
--     but tagged `sl_hit`.
--   - setup #255 (EUR/USD long): SL trailed to entry (1.17062 == 1.17062)
--     at the 1.5R mark; price retraced \u2192 0R booked but tagged `sl_hit`.
--
-- Fix is three-part:
--   1) Replace the outcome check constraint to include 'be_stop'.
--   2) Add rr_planned (snapshot at create) + rr_current (live, updated on
--      every lineage 'updated' event) on `setups` so dashboards can show
--      "planned 2.18R / current 0.4R / locked +0.5R" without DB queries.
--   3) Audit-preserving backfill: add `original_outcome` so we never lose
--      the historical mis-classification, then update the two known rows.
--
-- Idempotent: safe to re-apply.

BEGIN;

-- ───────────────────────────────────────────────────────────────────────
-- 1. Outcome class: add 'be_stop'
-- ───────────────────────────────────────────────────────────────────────

ALTER TABLE setup_postmortems
  DROP CONSTRAINT IF EXISTS setup_postmortems_outcome_chk;

ALTER TABLE setup_postmortems
  ADD CONSTRAINT setup_postmortems_outcome_chk CHECK (outcome IN (
    'tp_hit','sl_hit','expired','manual_close','invalidated','be_stop'
  ));

-- ───────────────────────────────────────────────────────────────────────
-- 2. rr_planned (immutable snapshot) + rr_current (live)
-- ───────────────────────────────────────────────────────────────────────

ALTER TABLE setups ADD COLUMN IF NOT EXISTS rr_planned NUMERIC;
ALTER TABLE setups ADD COLUMN IF NOT EXISTS rr_current NUMERIC;

-- Backfill from the existing `rr` column so old rows have a planned R.
UPDATE setups
   SET rr_planned = rr
 WHERE rr_planned IS NULL
   AND rr IS NOT NULL;

-- Initialise rr_current = rr_planned for already-armed/triggered rows so
-- the dashboard has a non-null value to display until the next mutation.
UPDATE setups
   SET rr_current = COALESCE(rr_current, rr_planned, rr)
 WHERE rr_current IS NULL;

-- ───────────────────────────────────────────────────────────────────────
-- 3. Audit-preserving backfill of known mis-classifications
-- ───────────────────────────────────────────────────────────────────────

-- Forensic column \u2014 holds the pre-migration outcome string forever.
-- Never mutated by application code; only the migration writes here.
ALTER TABLE setup_postmortems
  ADD COLUMN IF NOT EXISTS original_outcome TEXT;

-- Backfill rule: any setup whose realized_r is strictly above the
-- "real loss" threshold (-0.5R) and whose payload shows the SL was
-- trailed to or past entry (slLocked OR be_trailed_at present, OR the
-- live `stop` equals `entry`) is a `be_stop`, not an `sl_hit`. Captures
-- #221 and #255 exactly without hard-coding ids.
WITH candidates AS (
  SELECT
    p.setup_id,
    p.outcome AS old_outcome,
    p.realized_r,
    s.entry,
    s.stop,
    s.payload->>'slLocked'    AS sl_locked,
    s.payload->>'beTrailedAt' AS be_trailed_at
  FROM setup_postmortems p
  JOIN setups s ON s.id = p.setup_id
  WHERE p.outcome = 'sl_hit'
    AND (p.realized_r IS NULL OR p.realized_r > -0.5)
    AND (
         (s.payload->>'slLocked')::boolean IS TRUE
      OR  s.payload ? 'beTrailedAt'
      OR  (s.entry IS NOT NULL AND s.stop IS NOT NULL
           AND ABS(s.entry - s.stop) < GREATEST(s.entry, ABS(s.entry)) * 0.0001)
    )
)
UPDATE setup_postmortems p
   SET outcome = 'be_stop',
       original_outcome = COALESCE(p.original_outcome, c.old_outcome)
  FROM candidates c
 WHERE p.setup_id = c.setup_id;

COMMIT;
