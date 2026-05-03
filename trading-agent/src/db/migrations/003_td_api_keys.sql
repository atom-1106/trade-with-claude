-- TwelveData multi-key pool — credit-aware routing.
--
-- `td_api_keys` stores user-managed API keys with per-key rate limits and
-- enable switches. The runtime pool builds an in-memory TokenBucket per row
-- and picks the best-fit key for each outbound request.
--
-- `td_key_usage` is a Timescale hypertable that rolls up per-minute usage
-- (credits, requests, rate-limit hits, errors) for each key, retained for
-- 90 days. Populated by `twelvedataKeyPool.flushUsage()` every 30s and on
-- shutdown.
CREATE TABLE IF NOT EXISTS td_api_keys (
  id           BIGSERIAL    PRIMARY KEY,
  label        TEXT         NOT NULL UNIQUE,
  api_key      TEXT         NOT NULL,
  enabled      BOOLEAN      NOT NULL DEFAULT TRUE,
  rate_per_min INT          NOT NULL DEFAULT 8 CHECK (rate_per_min > 0),
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS td_api_keys_enabled_idx ON td_api_keys (enabled);

CREATE TABLE IF NOT EXISTS td_key_usage (
  key_id       BIGINT       NOT NULL REFERENCES td_api_keys(id) ON DELETE CASCADE,
  bucket_ts    TIMESTAMPTZ  NOT NULL,                -- minute-aligned
  credits_used INT          NOT NULL DEFAULT 0,      -- successful API calls weighted by cost
  requests     INT          NOT NULL DEFAULT 0,      -- total acquire() calls served
  rate_limited INT          NOT NULL DEFAULT 0,      -- 429 hits
  errors       INT          NOT NULL DEFAULT 0,      -- non-429 errors
  PRIMARY KEY (key_id, bucket_ts)
);

-- Hypertable + retention. Wrapped in DO blocks so the migration is
-- idempotent and tolerant of TimescaleDB not being installed (in which
-- case the table behaves as a regular table — usage history still works,
-- just without auto-chunking + retention).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') THEN
    PERFORM create_hypertable('td_key_usage', 'bucket_ts',
      chunk_time_interval => INTERVAL '7 days',
      if_not_exists => TRUE);
    PERFORM add_retention_policy('td_key_usage', INTERVAL '90 days',
      if_not_exists => TRUE);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS td_key_usage_bucket_ts_idx ON td_key_usage (bucket_ts DESC);
