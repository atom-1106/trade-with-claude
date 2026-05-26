-- P0.2 (audit-fix-plan-may26): freeze R denominator at trigger time.
--
-- Problem (Setup #454 audit): `realized_r` was being divided by
-- `abs(entry - row.stop)` at close time. Since `setups.stop` is updated
-- in place when the SL is trailed, a BE+ trailed exit booked R against
-- a ~0.6-pip "risk" instead of the original 11.9-pip risk — a ~20×
-- inflation that corrupted every downstream report and prompt input.
--
-- Fix: capture |entry - first_stop| once at create time into a dedicated
-- column. Outcome detector / manual-close path read this column as the
-- single source of truth.

BEGIN;

-- 1. Column. Nullable to allow the backfill to populate, then we tighten.
ALTER TABLE setups
  ADD COLUMN IF NOT EXISTS entry_risk_distance NUMERIC;

-- 2. Snapshot pre-backfill realized_r so post-deploy diffs are auditable.
ALTER TABLE setups
  ADD COLUMN IF NOT EXISTS realized_r_pre_p0_2 DOUBLE PRECISION;

UPDATE setups
   SET realized_r_pre_p0_2 = realized_r
 WHERE realized_r IS NOT NULL
   AND realized_r_pre_p0_2 IS NULL;

-- 3. Backfill entry_risk_distance.
--    Priority: payload.originalRisk → first lineage version's stopLoss
--              vs entry → current `stop` column (legacy fallback).
WITH first_stops AS (
  SELECT
    sl.setup_id,
    -- The v1 row carries the create-time entry+stopLoss in payload_json.
    (sl.payload_json->>'entry')::NUMERIC     AS v1_entry,
    (sl.payload_json->>'stopLoss')::NUMERIC  AS v1_stop
  FROM setup_lineage sl
  WHERE sl.version = 1
    AND sl.event_kind = 'created'
)
UPDATE setups s
   SET entry_risk_distance = COALESCE(
         -- 1. payload.originalRisk if persistence layer set it
         NULLIF((s.payload->>'originalRisk')::NUMERIC, 0),
         -- 2. |v1.entry - v1.stopLoss| from lineage if available & sane
         CASE
           WHEN fs.v1_entry IS NOT NULL AND fs.v1_stop IS NOT NULL
            AND ABS(fs.v1_entry - fs.v1_stop) > 0
           THEN ABS(fs.v1_entry - fs.v1_stop)
         END,
         -- 3. abs(entry - current stop) as a last resort. For trailed
         --    closed rows this WILL be wrong (the original bug) but we
         --    have no other source. We at least know v1 lineage exists
         --    for all rows post 2026-05-14.
         CASE
           WHEN s.entry IS NOT NULL AND s.stop IS NOT NULL
            AND ABS(s.entry - s.stop) > 0
           THEN ABS(s.entry - s.stop)
         END
       )
  FROM first_stops fs
 WHERE fs.setup_id = s.id
   AND s.entry_risk_distance IS NULL;

-- Cover the (small) tail of rows that have no v1 lineage row.
UPDATE setups s
   SET entry_risk_distance = ABS(s.entry - s.stop)
 WHERE s.entry_risk_distance IS NULL
   AND s.entry IS NOT NULL
   AND s.stop  IS NOT NULL
   AND ABS(s.entry - s.stop) > 0;

-- 4. Recompute realized_r for closed rows using the frozen denominator
--    AND the original (snapshot) exit_price. For all SL/TP/manual exits
--    R = (exit - entry) * dir_sign / entry_risk_distance.
UPDATE setups s
   SET realized_r = ROUND(
         (
           (s.exit_price - s.entry)
           * CASE WHEN s.direction = 'long' THEN 1 ELSE -1 END
           / s.entry_risk_distance
         )::numeric, 4
       )::double precision
 WHERE s.status = 'closed'
   AND s.exit_price IS NOT NULL
   AND s.entry IS NOT NULL
   AND s.entry_risk_distance IS NOT NULL
   AND s.entry_risk_distance > 0
   AND s.direction IN ('long','short')
   -- Don't touch invalidated rows — those have null R by design.
   AND s.outcome IS DISTINCT FROM 'invalidated';

-- 5. Index for analytics ranking.
CREATE INDEX IF NOT EXISTS setups_realized_r_v2_idx
  ON setups (realized_r)
  WHERE status = 'closed' AND realized_r IS NOT NULL;

COMMIT;
