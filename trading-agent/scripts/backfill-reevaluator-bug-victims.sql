-- ─────────────────────────────────────────────────────────────────────
-- Backfill: reevaluator cancel-bypass bug victims (setups 319..331)
-- ─────────────────────────────────────────────────────────────────────
-- Bug:
--   agentSetupReevaluator.listActive() filtered armed rows via
--     `payload->>'cancelled' <> 'true'`
--   but the tools-mode cancel path (proposeMutate.ts) only flipped the
--   `status` column to 'cancelled' and never patched the legacy payload
--   flag. Under Stage 0.4e (tools-mode globally active), every agent-
--   cancelled setup remained visible to the reevaluator and was re-
--   triggered on the next entry-touch, then either hit SL organically
--   or remained falsely `triggered_open`.
--
-- Victims (cancelled-then-retriggered, identified via setup_lineage):
--   #319 USD/JPY short  – cancelled "Price broke above z_1, invalidating
--                         short"     → retriggered → closed sl_hit / -1R
--   #320 GBP/USD long   – cancelled "late session, drifting to sweep
--                         sellside"  → retriggered → closed sl_hit / -1R
--   #327 GBP/USD short  – cancelled "S/R zones flipped, SL on wrong
--                         side"      → retriggered → closed sl_hit / -1R
--   #329 USD/JPY long   – cancelled "target reached before entry; premise
--                         invalidated" → retriggered → still
--                         triggered_open (open!)
--   #331 GBP/USD short  – cancelled "stacking same-direction with #327"
--                                   → retriggered → still triggered_open
--
-- Fix (per migration 012 `setups_cancelled_no_realized` invariant):
--   Revert each row to status='cancelled' with realized_r=NULL,
--   outcome=NULL, close_source=NULL, exit_price=NULL, exit_ts=NULL.
--   `setup_lineage` is append-only and is left untouched — the bogus
--   trigger/close/post_mortem events stay as a permanent audit trail of
--   what the buggy reevaluator actually did. The dashboard reads the
--   `setups` row for current state, so user-visible history is restored.
--
-- Reevaluator fix shipped in same commit: agentSetupReevaluator.ts now
-- filters by `status='armed'` (authoritative state machine column),
-- removing dependence on the legacy payload flags.
-- ─────────────────────────────────────────────────────────────────────

BEGIN;

-- Snapshot before
SELECT id, status, outcome, realized_r, close_source, exit_price, exit_ts
  FROM setups
 WHERE id IN (319, 320, 327, 329, 331)
 ORDER BY id;

UPDATE setups
   SET status       = 'cancelled',
       outcome      = NULL,
       realized_r   = NULL,
       close_source = NULL,
       exit_price   = NULL,
       exit_ts      = NULL
 WHERE id IN (319, 320, 327, 329, 331);

-- Verify invariant compliance
SELECT id, status, outcome, realized_r, close_source, exit_price, exit_ts
  FROM setups
 WHERE id IN (319, 320, 327, 329, 331)
 ORDER BY id;

-- Sanity: confirm `setups_cancelled_no_realized` not violated.
SELECT id FROM setups
 WHERE id IN (319, 320, 327, 329, 331)
   AND status = 'cancelled'
   AND (realized_r IS NOT NULL OR outcome IS NOT NULL);
-- expect: 0 rows

COMMIT;
