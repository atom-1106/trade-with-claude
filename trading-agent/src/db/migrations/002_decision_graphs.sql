-- Decision graphs — full per-trade reasoning lineage.
--
-- Each row captures the complete decision tree the pipeline walked for a
-- single tick: every step, gate result, scoring contribution, and branch
-- reason. Linked to both the parent analysis (always) and to the emitted
-- setup (only when verdict=TRADE).
--
-- The shape is normalised in `nodes`/`edges` (graph-friendly) AND in
-- `step_traces` (tabular per-step ordered list), so consumers can pick the
-- representation that suits them without re-deriving.
CREATE TABLE IF NOT EXISTS decision_graphs (
  id              BIGSERIAL   PRIMARY KEY,
  analysis_id     BIGINT      NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
  setup_id        BIGINT      REFERENCES setups(id) ON DELETE SET NULL,
  symbol          TEXT        NOT NULL,
  ts              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  run_id          TEXT,                              -- critic correlation id (nullable)
  profile         TEXT        NOT NULL,
  entry_tf        TEXT        NOT NULL,

  final_verdict   TEXT        NOT NULL,              -- TRADE | BLOCK | ABORTED | error
  aborted_at      TEXT,                              -- step name (when ABORTED)
  abort_reason    TEXT,
  steps_completed INT         NOT NULL DEFAULT 0,
  total_steps     INT         NOT NULL DEFAULT 0,
  total_ms        INT         NOT NULL DEFAULT 0,

  nodes           JSONB       NOT NULL,              -- DecisionNode[]
  edges           JSONB       NOT NULL,              -- DecisionEdge[]
  step_traces     JSONB       NOT NULL,              -- ordered StepTrace[]
  gate_log        JSONB       NOT NULL DEFAULT '[]'::jsonb,
  scores          JSONB       NOT NULL DEFAULT '{}'::jsonb,
  summary         JSONB       NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS decision_graphs_analysis_idx ON decision_graphs (analysis_id);
CREATE INDEX IF NOT EXISTS decision_graphs_setup_idx    ON decision_graphs (setup_id);
CREATE INDEX IF NOT EXISTS decision_graphs_symbol_ts_idx ON decision_graphs (symbol, ts DESC);
CREATE INDEX IF NOT EXISTS decision_graphs_run_id_idx   ON decision_graphs (run_id);
CREATE INDEX IF NOT EXISTS decision_graphs_verdict_idx  ON decision_graphs (final_verdict);
