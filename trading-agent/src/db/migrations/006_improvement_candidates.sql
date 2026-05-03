-- Atlas v2 Phase 2.5b — Improvement candidates rollup.
--
-- The post-mortem worker writes structured findings into
-- `setup_postmortems` jsonb columns (mistakes/context_gaps/prompt_issues/
-- tool_gaps/schema_gaps). To turn raw LLM observations into an actionable
-- backlog we (a) explode each jsonb array into one row per `class` and
-- count occurrences, then (b) LEFT JOIN a tiny curation table that lets
-- humans mark a candidate as `investigating`, `shipped`, `rejected`, or
-- `duplicate_of` another one without touching the underlying data.
--
-- The view is stateless — re-runs reflect the latest postmortems. Curation
-- state survives reruns because it lives in a separate table keyed by
-- `(kind, class)`. Idempotent.

CREATE TABLE IF NOT EXISTS improvement_candidates_state (
  kind                  TEXT        NOT NULL,
  class                 TEXT        NOT NULL,
  status                TEXT        NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','investigating','shipped','rejected','duplicate_of')),
  notes                 TEXT,
  duplicate_of_kind     TEXT,
  duplicate_of_class    TEXT,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (kind, class),
  CONSTRAINT improvement_candidates_kind_chk
    CHECK (kind IN ('mistake','context_gap','prompt_issue','tool_gap','schema_gap')),
  CONSTRAINT improvement_candidates_dup_chk
    CHECK (
      status <> 'duplicate_of'
      OR (duplicate_of_kind IS NOT NULL AND duplicate_of_class IS NOT NULL)
    )
);
CREATE INDEX IF NOT EXISTS improvement_candidates_state_status_idx
  ON improvement_candidates_state (status, updated_at DESC);

-- ── View: rollup over setup_postmortems ──────────────────────────────
--
-- One row per (kind, class) with occurrence_count, first_seen, last_seen,
-- avg_confidence + LEFT JOIN-ed curation status/notes. Rows with no
-- curation yet default to status='open'.
--
-- Fully replaces on every migration so column shape changes get picked up
-- without manual DROP-and-recreate. Reads only — no triggers.

CREATE OR REPLACE VIEW improvement_candidates AS
WITH exploded AS (
  SELECT 'mistake'      AS kind, e->>'class' AS class, p.confidence, p.generated_at, p.setup_id
    FROM setup_postmortems p, jsonb_array_elements(p.mistakes_json) e
   WHERE jsonb_typeof(p.mistakes_json) = 'array'
  UNION ALL
  SELECT 'context_gap'  AS kind, e->>'class' AS class, p.confidence, p.generated_at, p.setup_id
    FROM setup_postmortems p, jsonb_array_elements(p.context_gaps_json) e
   WHERE jsonb_typeof(p.context_gaps_json) = 'array'
  UNION ALL
  SELECT 'prompt_issue' AS kind, e->>'class' AS class, p.confidence, p.generated_at, p.setup_id
    FROM setup_postmortems p, jsonb_array_elements(p.prompt_issues_json) e
   WHERE jsonb_typeof(p.prompt_issues_json) = 'array'
  UNION ALL
  SELECT 'tool_gap'     AS kind, e->>'class' AS class, p.confidence, p.generated_at, p.setup_id
    FROM setup_postmortems p, jsonb_array_elements(p.tool_gaps_json) e
   WHERE jsonb_typeof(p.tool_gaps_json) = 'array'
  UNION ALL
  SELECT 'schema_gap'   AS kind, e->>'class' AS class, p.confidence, p.generated_at, p.setup_id
    FROM setup_postmortems p, jsonb_array_elements(p.schema_gaps_json) e
   WHERE jsonb_typeof(p.schema_gaps_json) = 'array'
),
agg AS (
  SELECT
    kind,
    class,
    COUNT(*)                              AS occurrence_count,
    COUNT(DISTINCT setup_id)              AS distinct_setups,
    MIN(generated_at)                     AS first_seen,
    MAX(generated_at)                     AS last_seen,
    AVG(confidence)                       AS avg_confidence
  FROM exploded
  WHERE class IS NOT NULL
  GROUP BY kind, class
)
SELECT
  a.kind,
  a.class,
  a.occurrence_count,
  a.distinct_setups,
  a.first_seen,
  a.last_seen,
  a.avg_confidence,
  COALESCE(s.status, 'open')              AS status,
  s.notes                                 AS curation_notes,
  s.duplicate_of_kind,
  s.duplicate_of_class,
  s.updated_at                            AS curation_updated_at
FROM agg a
LEFT JOIN improvement_candidates_state s
  ON s.kind = a.kind AND s.class = a.class;
