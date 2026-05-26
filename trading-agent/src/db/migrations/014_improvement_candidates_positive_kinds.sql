-- Migration 014 — Improvement candidates: positive-signal kinds
-- (Phase 6 C6 + E4, 2026-05-17)
--
-- Extends the `improvement_candidates_kind_chk` CHECK to allow two new
-- positive-signal kinds and rebuilds the `improvement_candidates` view
-- to roll them up alongside the existing negative-signal kinds.
--
--   positive_self_correction — agent cancelled its own armed setup before
--     fill (close_source='manual' AND outcome IS NULL AND status='cancelled').
--     Class is hardcoded 'early_cancel_before_fill'; the per-row reason
--     lives in payload but isn't aggregated here.
--
--   positive_active_mgmt    — winning setup (outcome='tp_hit') that had
--     at least one mid-flight `updated` lineage event mutating the entry,
--     stop, or take-profit. Distinct classes per dimension so we can spot
--     which lever drove the win:
--       tp_adjustment_to_winner       — target moved before TP hit
--       entry_adjustment_to_winner    — entry deepened/raised before fill
--       stop_adjustment_to_winner     — stop trailed/widened before TP hit
--
-- Idempotent: drops + recreates the constraint and view in-place; the
-- curation table is preserved.

BEGIN;

-- 1) Drop the existing kind CHECK and add an expanded one.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'improvement_candidates_kind_chk'
       AND conrelid = 'improvement_candidates_state'::regclass
  ) THEN
    ALTER TABLE improvement_candidates_state
      DROP CONSTRAINT improvement_candidates_kind_chk;
  END IF;
END $$;

ALTER TABLE improvement_candidates_state
  ADD CONSTRAINT improvement_candidates_kind_chk
  CHECK (kind IN (
    'mistake',
    'context_gap',
    'prompt_issue',
    'tool_gap',
    'schema_gap',
    'positive_self_correction',
    'positive_active_mgmt'
  ));

-- 2) Rebuild the view with the two new UNION ALL branches.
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
  -- ── Phase 6 C6: positive_self_correction ─────────────────────────
  UNION ALL
  SELECT
    'positive_self_correction'              AS kind,
    'early_cancel_before_fill'              AS class,
    1.0::double precision                   AS confidence,  -- deterministic signal
    COALESCE(s.exit_ts, s.ts)               AS generated_at,
    s.id                                    AS setup_id
   FROM setups s
   WHERE s.status = 'cancelled'
     AND s.close_source = 'manual'
     AND s.outcome IS NULL
  -- ── Phase 6 E4: positive_active_mgmt (per-dimension classes) ─────
  UNION ALL
  SELECT
    'positive_active_mgmt'                  AS kind,
    'tp_adjustment_to_winner'               AS class,
    1.0::double precision                   AS confidence,
    s.exit_ts                               AS generated_at,
    s.id                                    AS setup_id
   FROM setups s
   WHERE s.outcome = 'tp_hit'
     AND EXISTS (
       SELECT 1 FROM setup_lineage l
        WHERE l.setup_id = s.id
          AND l.event_kind = 'updated'
          AND l.payload_json ? 'target'
     )
  UNION ALL
  SELECT
    'positive_active_mgmt'                  AS kind,
    'entry_adjustment_to_winner'            AS class,
    1.0::double precision                   AS confidence,
    s.exit_ts                               AS generated_at,
    s.id                                    AS setup_id
   FROM setups s
   WHERE s.outcome = 'tp_hit'
     AND EXISTS (
       SELECT 1 FROM setup_lineage l
        WHERE l.setup_id = s.id
          AND l.event_kind = 'updated'
          AND l.payload_json ? 'entry'
     )
  UNION ALL
  SELECT
    'positive_active_mgmt'                  AS kind,
    'stop_adjustment_to_winner'             AS class,
    1.0::double precision                   AS confidence,
    s.exit_ts                               AS generated_at,
    s.id                                    AS setup_id
   FROM setups s
   WHERE s.outcome = 'tp_hit'
     AND EXISTS (
       SELECT 1 FROM setup_lineage l
        WHERE l.setup_id = s.id
          AND l.event_kind = 'updated'
          AND l.payload_json ? 'stop'
     )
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

COMMIT;
