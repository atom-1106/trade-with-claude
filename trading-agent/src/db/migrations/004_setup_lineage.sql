-- Atlas v2 Phase 2.5a — Continuous setup lineage.
--
-- Append-only audit log of every event that touches a setup. Each row
-- captures one mutation/state-change with full bitemporal validity bounds
-- so we can reconstruct "what did the agent believe about setup X at
-- time T?" later. Idempotent.
--
-- event_kind values (closed-vocab; expand deliberately):
--   created                — first row written when setup is armed
--   revalidated_unchanged  — agent saw the setup this tick but left it as-is
--   updated                — payload/cols mutated (envelope or tool call)
--   cancelled              — explicitly cancelled
--   triggered              — trigger fired (re-evaluator)
--   expired                — expiresAt elapsed before trigger
--   closed                 — TP/SL hit or manual close (Phase 2.5b)
--   post_mortem            — post-mortem LLM job completed (Phase 2.5b)
--
-- `version` is monotonic per setup_id (auto-incremented at insert time via
-- a trigger). `valid_from`/`valid_to` describe when the setup state this
-- row represents was effective; `valid_to` is set when the next row is
-- written for the same setup_id, leaving the latest row open-ended.
--
-- The full row payload (snapshot of setups.payload after the change, plus
-- per-event extra fields like trigger candle, mutation patch, post-mortem
-- summary) lives in `payload_json` so consumers don't need to re-read the
-- live setups row to replay history.

CREATE TABLE IF NOT EXISTS setup_lineage (
  id           BIGSERIAL  PRIMARY KEY,
  setup_id     BIGINT      NOT NULL REFERENCES setups(id) ON DELETE CASCADE,
  version      INT         NOT NULL,           -- 1-based, monotonic per setup_id
  event_kind   TEXT        NOT NULL,
  at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  run_id       TEXT,                           -- correlation id (tick-${symbol}-${start} etc.)
  source       TEXT,                           -- llm_agent | llm_agent_tool | reevaluator | outcome_job | manual
  payload_json JSONB       NOT NULL,           -- snapshot + event-specific extras
  valid_from   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  valid_to     TIMESTAMPTZ,                    -- NULL while this is the latest row
  UNIQUE (setup_id, version),
  CONSTRAINT setup_lineage_event_kind_chk CHECK (event_kind IN (
    'created','revalidated_unchanged','updated','cancelled','triggered','expired','closed','post_mortem'
  ))
);

CREATE INDEX IF NOT EXISTS setup_lineage_setup_at_idx ON setup_lineage (setup_id, at DESC);
CREATE INDEX IF NOT EXISTS setup_lineage_kind_at_idx  ON setup_lineage (event_kind, at DESC);
CREATE INDEX IF NOT EXISTS setup_lineage_run_id_idx   ON setup_lineage (run_id);
-- Speeds up "latest row per setup" lookups.
CREATE INDEX IF NOT EXISTS setup_lineage_open_idx     ON setup_lineage (setup_id) WHERE valid_to IS NULL;

-- ─── Status state-machine column on setups ─────────────────────────────
-- Phase 2.5a extends the implicit payload-flag scheme (atlas, cancelled,
-- triggered, expired) with an explicit `status` column. The first set of
-- valid values is: armed | triggered_open | closed | cancelled | expired.
-- Backfilled from existing payload flags below.

ALTER TABLE setups ADD COLUMN IF NOT EXISTS status TEXT;
-- Backfill: rows tagged atlas + a terminal payload flag map to closed-state
-- equivalents; otherwise atlas rows become 'armed'. Non-atlas rows get NULL
-- (status only applies to atlas-tracked setups so legacy pipeline rows are
-- left untouched).
UPDATE setups SET status = CASE
  WHEN payload->>'atlas' <> 'true'                  THEN status
  WHEN COALESCE(payload->>'cancelled','')='true'    THEN 'cancelled'
  WHEN COALESCE(payload->>'expired','')  ='true'    THEN 'expired'
  WHEN COALESCE(payload->>'triggered','')='true'    THEN 'triggered_open'
  ELSE                                                   'armed'
END
WHERE status IS NULL;

CREATE INDEX IF NOT EXISTS setups_status_symbol_idx ON setups (status, symbol)
  WHERE status IN ('armed','triggered_open');
