-- Atlas v2 Phase 3 — Agent Python script audit log.
--
-- Every invocation of the `write_and_run_python` tool creates one row.
-- The agent uses these scripts for one-shot data analyses (e.g. "compute
-- the win-rate distribution for setups tagged 'breakout' over the last
-- 30 days") that don't justify a permanent indicator. Rows preserve:
--
--   * the exact script source (for replay / version diff)
--   * declared purpose + provided inputs (so the dashboard can show
--     "what did the agent ask?" alongside the output)
--   * structured execution result (exit_code, stdout/stderr tails,
--     duration_ms, oom/timeout/killed flags)
--   * provenance: run_id (per-tick correlation) + symbol + status
--
-- The script files themselves live under AGENT_SCRIPTS_DIR/<id>.py for
-- post-hoc inspection; this table is the canonical audit log and does
-- NOT depend on the file existing (the script is also stored inline in
-- `source` for replay even if disk gc'd it).

CREATE TABLE IF NOT EXISTS agent_script_runs (
  id              BIGSERIAL   PRIMARY KEY,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  run_id          TEXT,                              -- per-tick correlation id
  symbol          TEXT,                              -- caller's symbol context
  filename        TEXT        NOT NULL,              -- caller-provided label
  purpose         TEXT        NOT NULL,              -- "why this script"
  source          TEXT        NOT NULL,              -- the python code itself
  inputs_json     JSONB       NOT NULL DEFAULT '{}'::jsonb, -- key/value pairs piped to script as JSON on stdin
  status          TEXT        NOT NULL,              -- ok | error | timeout | killed | rejected
  exit_code       INT,                               -- nullable (may not have run)
  duration_ms     INT,                               -- wall-clock
  stdout_tail     TEXT,                              -- last AGENT_SCRIPT_MAX_BYTES of stdout
  stderr_tail     TEXT,                              -- last AGENT_SCRIPT_MAX_BYTES of stderr
  output_json     JSONB,                             -- parsed stdout if stdout starts with `{` and parses
  error_message   TEXT,                              -- one-line summary on failure
  CONSTRAINT agent_script_runs_status_chk CHECK (status IN (
    'ok','error','timeout','killed','rejected'
  ))
);

CREATE INDEX IF NOT EXISTS agent_script_runs_created_at_idx
  ON agent_script_runs (created_at DESC);
CREATE INDEX IF NOT EXISTS agent_script_runs_status_idx
  ON agent_script_runs (status, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_script_runs_run_id_idx
  ON agent_script_runs (run_id);
