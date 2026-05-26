-- ─────────────────────────────────────────────────────────────────────
-- Backfill: setups #335 & #337 (SL hit but never booked due to stale
-- pre-fix tsx dev worker racing with prod worker)
-- ─────────────────────────────────────────────────────────────────────
-- #335 EUR/USD short:
--   entry=1.16326, stop (widened by agent at 13:37 v7) = 1.16405,
--   target=1.16214. After widen, first candle with high>=1.16405 was
--   14:03 (high=1.16428). SL hit. Realized R = -1.
--   NOTE: The widened stop changes the R unit: |1.16326 - 1.16405| = 79 ticks
--   (was 51 ticks pre-widen). Loss in price = 79 ticks. We book -1.0R
--   relative to the *active* (widened) stop, consistent with how the
--   outcome_job calculates it.
--
-- #337 GBP/USD short:
--   entry=1.33555, stop=1.33615, target=1.3335. Triggered 13:50 IST.
--   First candle with high>=1.33615 was 13:56 (high=1.33632). SL hit.
--   Realized R = -1.
-- ─────────────────────────────────────────────────────────────────────

BEGIN;

SELECT id, status, outcome, realized_r, close_source, exit_price, exit_ts, stop
  FROM setups WHERE id IN (335, 337) ORDER BY id;

UPDATE setups
   SET status       = 'closed',
       outcome      = 'sl_hit',
       realized_r   = -1,
       close_source = 'sl_organic',
       exit_price   = 1.16405,
       exit_ts      = '2026-05-18 14:03:00+05:30'
 WHERE id = 335;

UPDATE setups
   SET status       = 'closed',
       outcome      = 'sl_hit',
       realized_r   = -1,
       close_source = 'sl_organic',
       exit_price   = 1.33615,
       exit_ts      = '2026-05-18 13:56:00+05:30'
 WHERE id = 337;

-- Append lineage events (append-only audit). Manual backfill source
-- distinguishes from outcome_job-booked closes.
INSERT INTO setup_lineage (setup_id, version, event_kind, at, valid_from, source, payload_json)
SELECT 335,
       COALESCE((SELECT MAX(version) FROM setup_lineage WHERE setup_id=335), 0) + 1,
       'closed',
       NOW(),
       NOW(),
       'manual_backfill',
       jsonb_build_object(
         'stop', 1.16405,
         'entry', 1.16326,
         'exitTs', '2026-05-18T08:33:00.000Z',
         'symbol', 'EUR/USD',
         'target', 1.16214,
         'outcome', 'sl_hit',
         'candleTs', '2026-05-18T08:33:00.000Z',
         'direction', 'short',
         'exitPrice', 1.16405,
         'realizedR', -1,
         'backfillReason', 'outcome_job missed booking due to stale tsx dev worker race; price hit widened SL 1.16405 at 14:03 IST (candle high 1.16428)'
       );

INSERT INTO setup_lineage (setup_id, version, event_kind, at, valid_from, source, payload_json)
SELECT 337,
       COALESCE((SELECT MAX(version) FROM setup_lineage WHERE setup_id=337), 0) + 1,
       'closed',
       NOW(),
       NOW(),
       'manual_backfill',
       jsonb_build_object(
         'stop', 1.33615,
         'entry', 1.33555,
         'exitTs', '2026-05-18T08:26:00.000Z',
         'symbol', 'GBP/USD',
         'target', 1.3335,
         'outcome', 'sl_hit',
         'candleTs', '2026-05-18T08:26:00.000Z',
         'direction', 'short',
         'exitPrice', 1.33615,
         'realizedR', -1,
         'backfillReason', 'outcome_job missed booking due to stale tsx dev worker race; price hit SL 1.33615 at 13:56 IST (candle high 1.33632)'
       );

SELECT id, status, outcome, realized_r, close_source, exit_price, exit_ts
  FROM setups WHERE id IN (335, 337) ORDER BY id;

-- Verify invariant compliance
SELECT id FROM setups
 WHERE id IN (335, 337)
   AND status = 'cancelled'
   AND (realized_r IS NOT NULL OR outcome IS NOT NULL);

COMMIT;
