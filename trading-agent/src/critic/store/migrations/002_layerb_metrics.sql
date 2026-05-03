-- Layer B — drift metrics snapshots.
-- One row per (day, metric, bucket). Buckets are JSONB sorted-key maps.

CREATE TABLE IF NOT EXISTS critic_metrics (
  day         DATE             NOT NULL,
  metric      TEXT             NOT NULL,
  bucket      JSONB            NOT NULL DEFAULT '{}'::jsonb,
  value       DOUBLE PRECISION NOT NULL,
  n           INTEGER          NOT NULL,
  created_at  TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  PRIMARY KEY (day, metric, bucket)
);

CREATE INDEX IF NOT EXISTS critic_metrics_metric_day_idx
  ON critic_metrics (metric, day DESC);

CREATE INDEX IF NOT EXISTS critic_metrics_day_idx
  ON critic_metrics (day DESC);
