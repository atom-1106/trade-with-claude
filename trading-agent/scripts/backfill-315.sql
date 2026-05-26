BEGIN;

-- Backfill setup #315 (BTC/USD short, triggered 2026-05-17 23:42, agent
-- M9_MutateSetup(cancel) at 2026-05-18 00:48). Forensics: 1m high at
-- 00:38 reached 78260.55 ≥ stop 78260, so SL was already hit before the
-- agent's cancel. The tools-mode cancel path silently let it through,
-- leaving exit_price/realized_r NULL. Correct treatment: closed/sl_hit
-- at the breach candle, realized_r=-1.0. The new reconciliation in
-- proposeMutate.ts would have rejected this cancel going forward.
UPDATE setups
   SET status       = 'closed',
       outcome      = 'sl_hit',
       exit_price   = 78260,
       exit_ts      = '2026-05-18 00:38:00+05:30',
       realized_r   = -1.0,
       close_source = 'manual'
 WHERE id = 315;

INSERT INTO setup_lineage (setup_id, version, event_kind, at, source, payload_json, valid_from)
SELECT
  315,
  COALESCE(MAX(version), 0) + 1,
  'closed',
  '2026-05-18 00:38:00+05:30'::timestamptz,
  'manual',
  jsonb_build_object(
    'reason',     'backfill_315: SL hit at 00:38 before agent cancel at 00:48 (see migration 012 invariant)',
    'exitPrice',  78260,
    'realizedR', -1.0,
    'outcome',    'sl_hit'
  ),
  '2026-05-18 00:38:00+05:30'::timestamptz
  FROM setup_lineage WHERE setup_id = 315;

COMMIT;

SELECT id, status, outcome, exit_price, exit_ts, realized_r, close_source
  FROM setups WHERE id = 315;
