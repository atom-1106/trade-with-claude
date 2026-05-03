-- Trading Agent — initial schema
-- Idempotent: safe to re-run.

CREATE EXTENSION IF NOT EXISTS timescaledb;

-- ─── Candles ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS candles (
  symbol     TEXT        NOT NULL,
  tf         TEXT        NOT NULL,
  ts         TIMESTAMPTZ NOT NULL,
  open       DOUBLE PRECISION NOT NULL,
  high       DOUBLE PRECISION NOT NULL,
  low        DOUBLE PRECISION NOT NULL,
  close      DOUBLE PRECISION NOT NULL,
  volume     DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (symbol, tf, ts)
);

SELECT create_hypertable('candles', 'ts', if_not_exists => TRUE, chunk_time_interval => INTERVAL '7 days');
CREATE INDEX IF NOT EXISTS candles_symbol_tf_ts_idx ON candles (symbol, tf, ts DESC);

-- ─── Pipeline analyses (one row per tick per symbol) ─────────────────────────
CREATE TABLE IF NOT EXISTS analyses (
  id          BIGSERIAL  PRIMARY KEY,
  symbol      TEXT        NOT NULL,
  profile     TEXT        NOT NULL,
  ts          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  verdict     TEXT        NOT NULL,         -- TRADE | NO_TRADE | gate_blocked | error
  grade       TEXT,                          -- A+, A, B, C
  score       DOUBLE PRECISION,
  trade_class TEXT,                          -- continuation | reversal
  htf_bias    TEXT,                          -- bullish | bearish | neutral
  payload     JSONB       NOT NULL,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS analyses_symbol_ts_idx ON analyses (symbol, ts DESC);
CREATE INDEX IF NOT EXISTS analyses_verdict_idx   ON analyses (verdict);

-- ─── Setups (only A+/A/B grade actionable outputs) ───────────────────────────
CREATE TABLE IF NOT EXISTS setups (
  id          BIGSERIAL  PRIMARY KEY,
  symbol      TEXT        NOT NULL,
  ts          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  grade       TEXT        NOT NULL,
  direction   TEXT        NOT NULL,         -- long | short
  entry       DOUBLE PRECISION,
  stop        DOUBLE PRECISION,
  target      DOUBLE PRECISION,
  rr          DOUBLE PRECISION,
  trade_class TEXT,
  payload     JSONB       NOT NULL,
  notified    BOOLEAN     NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS setups_symbol_ts_idx ON setups (symbol, ts DESC);

-- ─── HTF bias history (for back-testing context decay) ──────────────────────
CREATE TABLE IF NOT EXISTS htf_bias_history (
  symbol      TEXT        NOT NULL,
  ts          TIMESTAMPTZ NOT NULL,
  bias_4h     TEXT,
  bias_1h     TEXT,
  combined    TEXT,
  exhaustion  BOOLEAN     NOT NULL DEFAULT FALSE,
  payload     JSONB       NOT NULL,
  PRIMARY KEY (symbol, ts)
);
SELECT create_hypertable('htf_bias_history', 'ts', if_not_exists => TRUE, chunk_time_interval => INTERVAL '30 days');
