-- Atlas v2 Phase 2.5b — Setup post-mortems.
--
-- One row per closed/cancelled/expired setup, written by the post-mortem
-- LLM worker (`src/agent/postmortem/postmortemJob.ts`). Captures:
--   * outcome bucket (tp_hit | sl_hit | expired | manual_close | invalidated)
--   * realized R-multiple, hold time, MFE/MAE
--   * structured class-tagged retrospectives (mistakes, context_gaps,
--     prompt_issues, tool_gaps, schema_gaps) — closed-vocab enums enforced
--     in the Zod schema (src/agent/postmortem/postmortemSchema.ts), NOT
--     in SQL: keeping the DB string-typed lets us add classes without
--     migrations, while the Zod layer rejects unknown values at write
--     time.
--   * what_went_right_json + counterfactual + confidence
--   * provenance: model + prompt_version + generated_at
--
-- One post_mortem row → one `setup_lineage` row with event_kind='post_mortem'
-- (written in the same transaction by the worker). Once present, the
-- watchlist filter (Phase 2.5a) drops the setup forever.

CREATE TABLE IF NOT EXISTS setup_postmortems (
  setup_id           BIGINT      PRIMARY KEY REFERENCES setups(id) ON DELETE CASCADE,
  outcome            TEXT        NOT NULL,
  realized_r         DOUBLE PRECISION,
  hold_minutes       INT,
  mfe                DOUBLE PRECISION,            -- max favourable excursion (R)
  mae                DOUBLE PRECISION,            -- max adverse excursion (R)
  mistakes_json      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  context_gaps_json  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  prompt_issues_json JSONB       NOT NULL DEFAULT '[]'::jsonb,
  tool_gaps_json     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  schema_gaps_json   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  what_went_right_json JSONB     NOT NULL DEFAULT '[]'::jsonb,
  counterfactual     TEXT,
  confidence         DOUBLE PRECISION,            -- 0..1
  generated_by_model TEXT,
  prompt_version     TEXT,
  generated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT setup_postmortems_outcome_chk CHECK (outcome IN (
    'tp_hit','sl_hit','expired','manual_close','invalidated'
  ))
);

CREATE INDEX IF NOT EXISTS setup_postmortems_outcome_idx
  ON setup_postmortems (outcome, generated_at DESC);
CREATE INDEX IF NOT EXISTS setup_postmortems_generated_at_idx
  ON setup_postmortems (generated_at DESC);

-- ─── Outcome metadata snapshot on setups ───────────────────────────────
-- The outcome job records the closing candle + realized R on the live
-- setup row before flipping status to 'closed'. The post-mortem worker
-- reads these to ground its retrospective. Nullable so non-atlas rows are
-- unaffected.

ALTER TABLE setups ADD COLUMN IF NOT EXISTS outcome      TEXT;
ALTER TABLE setups ADD COLUMN IF NOT EXISTS exit_price   DOUBLE PRECISION;
ALTER TABLE setups ADD COLUMN IF NOT EXISTS exit_ts      TIMESTAMPTZ;
ALTER TABLE setups ADD COLUMN IF NOT EXISTS realized_r   DOUBLE PRECISION;
