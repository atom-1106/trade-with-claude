-- MT5 live execution session tracking + broker action audit log.

CREATE TABLE IF NOT EXISTS broker_exec_session (
  id              SERIAL PRIMARY KEY,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at        TIMESTAMPTZ,
  ended_reason    TEXT,
  loss_cap_usd    NUMERIC NOT NULL,
  peak_loss_usd   NUMERIC NOT NULL DEFAULT 0,
  enabled_by      TEXT NOT NULL DEFAULT 'dashboard'
);

CREATE INDEX IF NOT EXISTS broker_exec_session_active_idx
  ON broker_exec_session (started_at DESC)
  WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS broker_action_log (
  id          SERIAL PRIMARY KEY,
  ts          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  setup_id    INT REFERENCES setups(id) ON DELETE SET NULL,
  session_id  INT REFERENCES broker_exec_session(id) ON DELETE SET NULL,
  action      TEXT NOT NULL,
  ticket      BIGINT,
  result      TEXT,
  error_code  TEXT,
  payload     JSONB
);

CREATE INDEX IF NOT EXISTS broker_action_log_setup_ts_idx
  ON broker_action_log (setup_id, ts DESC);
