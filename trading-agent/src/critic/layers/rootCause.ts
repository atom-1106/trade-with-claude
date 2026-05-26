/**
 * Atlas v2 Phase 2.5c — Hybrid root-cause critic layer.
 *
 * For any high-severity finding tied to a specific setup, this layer
 * synthesises:
 *   - **rootCause** (Postgres) — exact per-setup explanation from
 *     setup_lineage + setup_postmortems. Always present.
 *   - **pattern** (Graphiti) — cross-setup pattern context (occurrence
 *     count, co-occurring classes, similar setups). Optional; falls back
 *     gracefully when the projector sidecar is unreachable.
 *   - **recommendation** — auto-promoted improvement candidate text
 *     (kind+class), so the user has one click to record the action.
 *   - **pattern_lookup_unavailable** — true if the Graphiti step degraded.
 *
 * Pure synthesis function: all I/O is dependency-injected via `RootCauseDeps`
 * so unit tests need no DB and no live sidecar.
 *
 * This module does NOT decide which findings are "high-severity" — that's
 * the runner's job. It just enriches whatever finding it's handed.
 */
import { getSetupLineage, getSetupPostmortem, type SetupLineageRow, type SetupPostmortemRow } from "../../db/queries.js";
import { searchGraphiti, type GraphitiSearchResult } from "../clients/graphitiClient.js";
import { log } from "../../utils/log.js";

export interface RootCauseInput {
  /** The setup we're explaining. */
  setupId: number;
  /** Optional: the originating finding's ruleId/clusterSig for traceability. */
  ruleId?: string;
  clusterSig?: string;
}

export interface RootCausePostgres {
  setupId: number;
  /** Instrument symbol (e.g. "BTC/USD"). Pulled from the lineage payload
   *  so the Graphiti search can scope to the per-symbol KG group. */
  symbol: string | null;
  /** post_mortem lineage row's payload (closed-vocab classes + narrative). */
  postmortem: Record<string, unknown> | null;
  /** Outcome row from the closed event ('tp_hit' | 'sl_hit' | 'closed_other' | 'tp_then_sl'). */
  outcome: string | null;
  realizedR: number | null;
  /** Distilled cause text — "premature_entry mistake; daily_vwap_not_in_bundle". */
  causeText: string;
  /** Promoted classes for the recommendation step. */
  mistakes: string[];
  contextGaps: string[];
  promptIssues: string[];
  toolGaps: string[];
  schemaGaps: string[];
}

export interface RootCausePattern {
  occurrenceCount: number;
  results: GraphitiSearchResult[];
}

export interface RootCauseRecommendation {
  /** First non-empty class group, in priority order:
   *  context_gap > tool_gap > schema_gap > mistake > prompt_issue. */
  kind: "mistake" | "context_gap" | "prompt_issue" | "tool_gap" | "schema_gap" | null;
  class: string | null;
  text: string;
}

export interface RootCauseSynthesis {
  rootCause: RootCausePostgres;
  pattern: RootCausePattern;
  recommendation: RootCauseRecommendation;
  pattern_lookup_unavailable: boolean;
}

export interface RootCauseDeps {
  loadLineage: typeof getSetupLineage;
  loadPostmortem: typeof getSetupPostmortem;
  searchPattern: typeof searchGraphiti;
}

let depsOverride: RootCauseDeps | null = null;
export function _setRootCauseDeps(d: RootCauseDeps | null): void {
  depsOverride = d;
}
function getDeps(): RootCauseDeps {
  return depsOverride ?? {
    loadLineage: getSetupLineage,
    loadPostmortem: getSetupPostmortem,
    searchPattern: searchGraphiti,
  };
}

function findClosedRow(rows: SetupLineageRow[]): SetupLineageRow | null {
  // Most recent close wins (typically there's only one).
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].event_kind === "closed") return rows[i];
  }
  return null;
}

function findPostmortemRow(rows: SetupLineageRow[]): SetupLineageRow | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].event_kind === "post_mortem") return rows[i];
  }
  return null;
}

/** Pull a JSON-array of `{ class: string }` objects out of a payload key,
 *  returning just the class names. Tolerant: returns [] for any malformed shape. */
function extractClasses(payload: Record<string, unknown> | null, key: string): string[] {
  if (!payload) return [];
  const arr = payload[key];
  if (!Array.isArray(arr)) return [];
  const out: string[] = [];
  for (const item of arr) {
    if (item && typeof item === "object" && typeof (item as { class?: unknown }).class === "string") {
      out.push((item as { class: string }).class);
    }
  }
  return out;
}

function buildCauseText(
  outcome: string | null,
  realizedR: number | null,
  mistakes: string[],
  contextGaps: string[],
  toolGaps: string[],
  schemaGaps: string[],
): string {
  const parts: string[] = [];
  if (outcome) parts.push(`outcome=${outcome}`);
  if (realizedR != null) parts.push(`R=${realizedR.toFixed(2)}`);
  const classes: string[] = [];
  if (mistakes.length) classes.push(`mistakes:${mistakes.join("|")}`);
  if (contextGaps.length) classes.push(`context_gaps:${contextGaps.join("|")}`);
  if (toolGaps.length) classes.push(`tool_gaps:${toolGaps.join("|")}`);
  if (schemaGaps.length) classes.push(`schema_gaps:${schemaGaps.join("|")}`);
  if (classes.length) parts.push(classes.join("; "));
  return parts.length ? parts.join(" — ") : "no post-mortem yet";
}

function pickRecommendation(rc: Omit<RootCausePostgres, "causeText">): RootCauseRecommendation {
  // Priority: context_gap > tool_gap > schema_gap > mistake > prompt_issue.
  // Rationale: gaps are usually the cheapest to fix (add a field, add a tool,
  // tighten a schema). Mistakes and prompt issues need more thought.
  type Pair = [RootCauseRecommendation["kind"], string[]];
  const order: Pair[] = [
    ["context_gap", rc.contextGaps],
    ["tool_gap", rc.toolGaps],
    ["schema_gap", rc.schemaGaps],
    ["mistake", rc.mistakes],
    ["prompt_issue", rc.promptIssues],
  ];
  for (const [kind, classes] of order) {
    if (classes && classes.length) {
      return {
        kind,
        class: classes[0],
        text: `Open improvement candidate: ${kind}=${classes[0]} (auto-promoted from setup #${rc.setupId} root cause).`,
      };
    }
  }
  return { kind: null, class: null, text: "No actionable class extracted; leave as observation." };
}

/** Build the per-setup Postgres half of the synthesis. */
function buildPostgresRootCause(
  setupId: number,
  rows: SetupLineageRow[],
  pmRow: SetupPostmortemRow | null,
): RootCausePostgres {
  const closed = findClosedRow(rows);
  const pm = findPostmortemRow(rows);
  const pmPayload = pm ? pm.payload_json : null;
  const closedPayload = closed ? closed.payload_json : null;
  // Symbol is denormalised onto every lineage payload by appendSetupLineage;
  // walk newest→oldest and take the first one we find.
  let symbol: string | null = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const s = rows[i].payload_json?.symbol;
    if (typeof s === "string" && s.length > 0) {
      symbol = s;
      break;
    }
  }
  // Outcome / realizedR: prefer the closed event, fall back to postmortem
  // payload (lineage), fall back to the postmortem table row.
  const outcome = (closedPayload?.outcome as string | undefined) ??
    (pmPayload?.outcome as string | undefined) ??
    (pmRow?.outcome ?? null);
  const realizedR = typeof closedPayload?.realized_r === "number"
    ? (closedPayload.realized_r as number)
    : (typeof pmPayload?.realized_r === "number"
        ? (pmPayload.realized_r as number)
        : (pmRow?.realized_r ?? null));
  // 2026-05-15: structured class arrays live in `setup_postmortems.*_json`,
  // NOT in the lineage payload (lineage only stores *_count for size). Read
  // the postmortem row directly so the dashboard's Root Cause panel actually
  // surfaces "ignored_htf_bias" etc. Lineage payload is kept as a *fallback*
  // for legacy rows that were written before the postmortem table existed.
  const pmAsPayload: Record<string, unknown> | null = pmRow
    ? {
        mistakes: pmRow.mistakes,
        context_gaps: pmRow.context_gaps,
        prompt_issues: pmRow.prompt_issues,
        tool_gaps: pmRow.tool_gaps,
        schema_gaps: pmRow.schema_gaps,
      }
    : null;
  const fromPm = (key: string): string[] => {
    const a = extractClasses(pmAsPayload, key);
    return a.length ? a : extractClasses(pmPayload, key);
  };
  const mistakes = fromPm("mistakes");
  const contextGaps = fromPm("context_gaps");
  const promptIssues = fromPm("prompt_issues");
  const toolGaps = fromPm("tool_gaps");
  const schemaGaps = fromPm("schema_gaps");
  return {
    setupId,
    symbol,
    postmortem: pmPayload ?? pmAsPayload,
    outcome,
    realizedR,
    causeText: buildCauseText(outcome, realizedR, mistakes, contextGaps, toolGaps, schemaGaps),
    mistakes,
    contextGaps,
    promptIssues,
    toolGaps,
    schemaGaps,
  };
}

/** Build a Graphiti search query from the Postgres half — looks up
 *  cross-setup occurrences of the same class signatures. */
function buildPatternQuery(rc: RootCausePostgres): { query: string; filters: Record<string, unknown> } {
  // Free-text query gives semantic recall; structured filters give precision.
  const queryParts: string[] = [];
  const filters: Record<string, unknown> = {};
  if (rc.symbol) {
    // Scopes the search to the per-symbol KG group on the projector side
    // (with shared bucket fallback) — the projector pops `symbol` from
    // filters before applying the metadata post-filter.
    filters.symbol = rc.symbol;
  }
  if (rc.mistakes.length) {
    queryParts.push(...rc.mistakes);
    filters.mistake_class = rc.mistakes[0];
  }
  if (rc.contextGaps.length) {
    queryParts.push(...rc.contextGaps);
    filters.context_gap_class = rc.contextGaps[0];
  }
  if (rc.outcome) filters.outcome = rc.outcome;
  return {
    query: queryParts.length ? queryParts.join(" ") : `setup_${rc.setupId}`,
    filters,
  };
}

/** Enrich a finding with hybrid root-cause + pattern + recommendation.
 *
 * Always resolves; never throws. Logs degradation and returns
 * `pattern_lookup_unavailable=true` when Graphiti is down. */
export async function buildRootCauseSynthesis(input: RootCauseInput): Promise<RootCauseSynthesis> {
  const deps = getDeps();
  const [lineageRows, pmRow] = await Promise.all([
    deps.loadLineage(input.setupId).catch((err: Error) => {
      log.warn("rootCause: lineage load failed", { setupId: input.setupId, err: err.message });
      return [] as SetupLineageRow[];
    }),
    deps.loadPostmortem(input.setupId).catch((err: Error) => {
      log.warn("rootCause: postmortem load failed", { setupId: input.setupId, err: err.message });
      return null;
    }),
  ]);
  const rootCause = buildPostgresRootCause(input.setupId, lineageRows, pmRow);
  const recommendation = pickRecommendation(rootCause);
  const patternQuery = buildPatternQuery(rootCause);
  const patternRes = await deps.searchPattern({
    query: patternQuery.query,
    filters: patternQuery.filters,
    limit: 10,
  });
  const pattern: RootCausePattern = {
    occurrenceCount: patternRes.results.length,
    results: patternRes.results,
  };
  return {
    rootCause,
    pattern,
    recommendation,
    pattern_lookup_unavailable: patternRes.pattern_lookup_unavailable,
  };
}

// Internal exports for unit tests.
export const _internal = {
  extractClasses,
  pickRecommendation,
  buildCauseText,
  buildPostgresRootCause,
  buildPatternQuery,
};
