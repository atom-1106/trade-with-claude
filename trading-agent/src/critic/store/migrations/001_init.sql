-- Critic worker — initial schema for `critic_db` (H2: ISOLATED Postgres database).
-- Idempotent: safe to re-run.

-- ─── Runs (one row per critic analysis run; A, B, or C layer) ───────────────
CREATE TABLE IF NOT EXISTS monitor_runs (
  run_id      BIGSERIAL  PRIMARY KEY,
  layer       TEXT        NOT NULL,    -- "A" | "B" | "C" | "enricher"
  started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at    TIMESTAMPTZ,
  status      TEXT        NOT NULL DEFAULT 'running',  -- running | ok | failed | partial
  /** Free-form per-layer summary: events scanned, findings produced, etc. */
  summary     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS monitor_runs_layer_started_idx ON monitor_runs (layer, started_at DESC);

-- ─── Findings (the bucket — one row per occurrence) ────────────────────────
-- Cluster grouping uses cluster_id (sha1 over signature components).
-- Parent rows have parent_finding_id IS NULL; children point to parent.
CREATE TABLE IF NOT EXISTS monitor_findings (
  finding_id          BIGSERIAL  PRIMARY KEY,
  run_id              BIGINT      NOT NULL REFERENCES monitor_runs(run_id) ON DELETE CASCADE,
  layer               TEXT        NOT NULL,                 -- A | B | C | enricher
  rule_id             TEXT        NOT NULL,                 -- e.g. "lucky_win"
  /** Resolved at insert time using the rule catalog. Mutable via escalation. */
  severity            TEXT        NOT NULL,                 -- critical | high | medium | low | info
  base_severity       TEXT        NOT NULL,
  category            TEXT        NOT NULL,                 -- pipeline_integrity | risk_hygiene | …
  title               TEXT        NOT NULL,
  /** Full structured report. Schema enforced by IssueReport TypeScript type. */
  body                JSONB       NOT NULL,
  /** Code pointers extracted from body for quick search. */
  code_pointers       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  /** Related runIds in the trading WAL (for evidence). */
  related_run_ids     TEXT[]      NOT NULL DEFAULT ARRAY[]::TEXT[],
  /** Cluster signature (see clustering/signature.ts). */
  cluster_id          TEXT        NOT NULL,
  /** Parent findng for this cluster. NULL = this row IS the parent. */
  parent_finding_id   BIGINT      REFERENCES monitor_findings(finding_id) ON DELETE CASCADE,
  is_parent           BOOLEAN     NOT NULL DEFAULT TRUE,
  occurrence_count    INTEGER     NOT NULL DEFAULT 1,
  /** open | in_progress | resolved | wontfix | snoozed */
  status              TEXT        NOT NULL DEFAULT 'open',
  assignee            TEXT,
  notes               TEXT,
  /** When status = snoozed, suppress until this time. */
  snoozed_until       TIMESTAMPTZ,
  /** When wontfix, fresh parent re-opens after this. (30 days default.) */
  wontfix_until       TIMESTAMPTZ,
  /** Evidence bundle path on disk (relative to evidenceDir). */
  evidence_path       TEXT,
  /** Enrichment status: null | enriched | enrichment_failed */
  enrichment_status   TEXT,
  enrichment_attempts INTEGER     NOT NULL DEFAULT 0,
  enrichment_cost_usd DOUBLE PRECISION DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS monitor_findings_cluster_idx
  ON monitor_findings (cluster_id);
CREATE INDEX IF NOT EXISTS monitor_findings_parent_idx
  ON monitor_findings (is_parent, status, severity)
  WHERE is_parent = TRUE;
CREATE INDEX IF NOT EXISTS monitor_findings_status_severity_idx
  ON monitor_findings (status, severity, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS monitor_findings_rule_idx
  ON monitor_findings (rule_id, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS monitor_findings_enrichment_idx
  ON monitor_findings (enrichment_status)
  WHERE enrichment_status IS NULL OR enrichment_status = 'pending_retry';

-- ─── UI-configurable settings (key/value JSON) ──────────────────────────────
CREATE TABLE IF NOT EXISTS critic_settings (
  key         TEXT        PRIMARY KEY,
  value       JSONB       NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by  TEXT
);

-- ─── Tool ablation metadata (H5) ────────────────────────────────────────────
-- Each tool is tagged once. Layer C only ablates `skip-pass-through` and
-- `skip-bypass-gate`; `untestable` is excluded from sweeps.
CREATE TABLE IF NOT EXISTS tool_ablation_metadata (
  tool_id     TEXT        PRIMARY KEY,
  mode        TEXT        NOT NULL,    -- skip-pass-through | skip-bypass-gate | untestable
  notes       TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Enricher daily spend tracker ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS enricher_daily_spend (
  day         DATE        PRIMARY KEY,
  usd_spent   DOUBLE PRECISION NOT NULL DEFAULT 0,
  call_count  INTEGER     NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Enricher dead-letter (P1) ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS enricher_dead_letter (
  finding_id  BIGINT      PRIMARY KEY REFERENCES monitor_findings(finding_id) ON DELETE CASCADE,
  attempts    INTEGER     NOT NULL,
  last_error  TEXT,
  moved_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Default settings rows ──────────────────────────────────────────────────
INSERT INTO critic_settings (key, value)
  VALUES ('llm_daily_usd_cap', '0.5'::jsonb)
  ON CONFLICT (key) DO NOTHING;

INSERT INTO critic_settings (key, value)
  VALUES ('default_wontfix_days', '30'::jsonb)
  ON CONFLICT (key) DO NOTHING;

INSERT INTO critic_settings (key, value)
  VALUES ('layer_b_baseline_min_n', '30'::jsonb)
  ON CONFLICT (key) DO NOTHING;
