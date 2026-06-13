/**
 * Postgres query helpers used by worker, backfill, and future dashboard.
 */
import { getPool } from "./timescale.js";
import type { Timeframe } from "../types.js";
import { TIMEFRAME_MINUTES } from "../types.js";

export interface CandleGap {
  from: Date;   // inclusive — first missing bar timestamp
  to: Date;     // exclusive — "now"
  reason: "cold_start" | "gap";
}

/**
 * Returns the time window we still need to fetch from upstream.
 * - If table is empty → from = now - lookbackDays.
 * - If latest bar is older than 1 timeframe interval → from = latest + interval.
 * - Otherwise → null (already current).
 */
export async function getCandleGap(
  symbol: string,
  tf: Timeframe,
  lookbackDays: number,
  now: Date = new Date(),
): Promise<CandleGap | null> {
  const { rows } = await getPool().query(
    "SELECT ts FROM candles WHERE symbol=$1 AND tf=$2 ORDER BY ts DESC LIMIT 1",
    [symbol, tf],
  );
  if (!rows.length) {
    return { from: new Date(now.getTime() - lookbackDays * 86_400_000), to: now, reason: "cold_start" };
  }
  const latest: Date = rows[0].ts;
  const intervalMs = TIMEFRAME_MINUTES[tf] * 60_000;
  if (now.getTime() - latest.getTime() < intervalMs) return null;
  return { from: new Date(latest.getTime() + intervalMs), to: now, reason: "gap" };
}

export async function insertAnalysis(row: {
  symbol: string;
  profile: string;
  verdict: string;
  grade?: string | null;
  score?: number | null;
  trade_class?: string | null;
  htf_bias?: string | null;
  payload: unknown;
  error?: string | null;
}): Promise<number> {
  const { rows } = await getPool().query(
    `INSERT INTO analyses (symbol, profile, verdict, grade, score, trade_class, htf_bias, payload, error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [
      row.symbol, row.profile, row.verdict,
      row.grade ?? null, row.score ?? null, row.trade_class ?? null, row.htf_bias ?? null,
      JSON.stringify(row.payload), row.error ?? null,
    ],
  );
  return rows[0].id as number;
}

export async function insertSetup(row: {
  symbol: string;
  grade: string;
  direction: "long" | "short";
  entry?: number | null;
  stop?: number | null;
  target?: number | null;
  rr?: number | null;
  trade_class?: string | null;
  payload: unknown;
}): Promise<number> {
  // P1-3 (2026-05-14): also seed rr_planned/rr_current with the arming RR
  // so the dashboard can show "planned X / current Y" without back-filling.
  // 2026-05-15: cast `$7::numeric` because reusing the same placeholder
  // across three columns with a NULL value triggers Postgres
  // "inconsistent types deduced for parameter $7" — explicit cast pins
  // the type and lets nulls flow through cleanly.
  // 2026-05-15 (b): if `rr` wasn't supplied but entry/stop/target are all
  // present and the geometry is sane, derive it. Most agent payloads omit
  // the explicit `rr` field and rely on the persistence layer to compute
  // reward / risk from the price levels. Without this fallback every such
  // setup landed with NULL RR (and was hidden from RR-sorted views).
  const rrInput = row.rr ?? null;
  let rrFinal: number | null = rrInput;
  if (
    rrFinal == null &&
    typeof row.entry === "number" && Number.isFinite(row.entry) &&
    typeof row.stop === "number" && Number.isFinite(row.stop) &&
    typeof row.target === "number" && Number.isFinite(row.target)
  ) {
    const risk = Math.abs(row.entry - row.stop);
    const reward = Math.abs(row.target - row.entry);
    if (risk > 0 && reward > 0) {
      // Round to 4dp — matches downstream display precision.
      rrFinal = Math.round((reward / risk) * 10_000) / 10_000;
    }
  }
  const { rows } = await getPool().query(
    `INSERT INTO setups (symbol, grade, direction, entry, stop, target, rr, rr_planned, rr_current, trade_class, payload, entry_risk_distance)
     VALUES ($1,$2,$3,$4,$5,$6,$7::numeric,$7::numeric,$7::numeric,$8,$9,$10::numeric) RETURNING id`,
    [
      row.symbol, row.grade, row.direction,
      row.entry ?? null, row.stop ?? null, row.target ?? null, rrFinal,
      row.trade_class ?? null, JSON.stringify(row.payload),
      // P0.2 (audit-fix-plan-may26): freeze |entry-stop| at create time.
      // Both create paths (agentSetupPersistence, proposeMutate) already
      // pass `stop = original armed stopLoss`, so this captures the true
      // risk distance regardless of subsequent trail mutations.
      typeof row.entry === "number" && Number.isFinite(row.entry)
        && typeof row.stop === "number" && Number.isFinite(row.stop)
        && Math.abs(row.entry - row.stop) > 0
          ? Math.abs(row.entry - row.stop)
          : null,
    ],
  );
  return rows[0].id as number;
}

export interface RecentSetupRow {
  id: number;
  symbol: string;
  ts: string; // ISO
  grade: string | null;
  direction: string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  rr: number | null;
  trade_class: string | null;
  payload: Record<string, unknown> | null;
}

/**
 * List the most recent setups, optionally filtered by symbol.
 * Used by the LLM-led agent's `get_recent_setups` data tool. Errors
 * (e.g. DB unavailable) are swallowed and an empty array returned so
 * the agent never crashes on infrastructure hiccups.
 */
export async function listRecentSetups(
  limit: number,
  symbol?: string,
): Promise<RecentSetupRow[]> {
  try {
    const { rows } = symbol
      ? await getPool().query(
          "SELECT id, symbol, ts, grade, direction, entry, stop, target, rr, trade_class, payload FROM setups WHERE symbol=$1 ORDER BY ts DESC LIMIT $2",
          [symbol, limit],
        )
      : await getPool().query(
          "SELECT id, symbol, ts, grade, direction, entry, stop, target, rr, trade_class, payload FROM setups ORDER BY ts DESC LIMIT $1",
          [limit],
        );
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as number,
      symbol: r.symbol as string,
      ts: (r.ts instanceof Date ? r.ts : new Date(r.ts as string)).toISOString(),
      grade: (r.grade as string | null) ?? null,
      direction: (r.direction as string | null) ?? null,
      entry: (r.entry as number | null) ?? null,
      stop: (r.stop as number | null) ?? null,
      target: (r.target as number | null) ?? null,
      rr: (r.rr as number | null) ?? null,
      trade_class: (r.trade_class as string | null) ?? null,
      payload: (r.payload as Record<string, unknown> | null) ?? null,
    }));
  } catch {
    return [];
  }
}

/* ── Atlas v2 active watchlist ─────────────────────────────────────────
 * Phase 2.5a item 11: bundle source for "what setups are still in play?"
 *
 * Filters by the new `setups.status` column (driven by the lineage
 * helper's state machine) so we never accidentally include a row that
 * was already cancelled / expired / closed. We additionally exclude rows
 * whose latest lineage event is `post_mortem` — once the post-mortem job
 * has run on a closed/cancelled setup, it's done with for the agent's
 * purposes (Phase 2.5b will surface those separately).
 *
 * Errors are swallowed → []; this is a context-builder primitive and
 * should never crash a tick.
 */
export interface ActiveWatchlistSetupRow {
  id: number;
  symbol: string;
  ts: string;
  status: "armed" | "triggered_open";
  direction: string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  rr: number | null;
  payload: Record<string, unknown> | null;
  /** P0.2 (audit-fix-plan-may26): frozen |entry-stop| at create time. */
  entryRiskDistance?: number | null;
}

export async function listActiveAtlasWatchlist(
  symbol: string,
  limit = 50,
): Promise<ActiveWatchlistSetupRow[]> {
  const clamped = Math.max(1, Math.min(200, Math.floor(limit) || 50));
  try {
    const { rows } = await getPool().query(
      `SELECT s.id, s.symbol, s.ts, s.status, s.direction,
              s.entry, s.stop, s.target, s.rr, s.payload, s.entry_risk_distance
         FROM setups s
        WHERE s.symbol = $1
          AND s.status IN ('armed','triggered_open')
          AND COALESCE(s.payload->>'cancelled', '') <> 'true'
          AND COALESCE(s.payload->>'expired', '') <> 'true'
          AND NOT EXISTS (
            SELECT 1 FROM setup_lineage l
             WHERE l.setup_id = s.id
               AND l.event_kind = 'post_mortem'
          )
        ORDER BY s.ts DESC
        LIMIT $2`,
      [symbol, clamped],
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as number,
      symbol: r.symbol as string,
      ts: (r.ts instanceof Date ? r.ts : new Date(r.ts as string)).toISOString(),
      status: r.status as "armed" | "triggered_open",
      direction: (r.direction as string | null) ?? null,
      entry: (r.entry as number | null) ?? null,
      stop: (r.stop as number | null) ?? null,
      target: (r.target as number | null) ?? null,
      rr: (r.rr as number | null) ?? null,
      payload: (r.payload as Record<string, unknown> | null) ?? null,
      entryRiskDistance: r.entry_risk_distance == null ? null : Number(r.entry_risk_distance),
    }));
  } catch {
    return [];
  }
}

export async function insertHtfBiasHistory(row: {
  symbol: string;
  ts: Date;
  bias_4h?: string | null;
  bias_1h?: string | null;
  combined?: string | null;
  exhaustion: boolean;
  payload: unknown;
}): Promise<void> {
  await getPool().query(
    `INSERT INTO htf_bias_history (symbol, ts, bias_4h, bias_1h, combined, exhaustion, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (symbol, ts) DO NOTHING`,
    [row.symbol, row.ts, row.bias_4h ?? null, row.bias_1h ?? null, row.combined ?? null, row.exhaustion, JSON.stringify(row.payload)],
  );
}

/* ── Phase 2.5b — post-mortem queries ─────────────────────────────── */

export interface ClosedSetupRow {
  id: number;
  symbol: string;
  ts: string;
  direction: string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  rr: number | null;
  outcome: string | null;
  exit_price: number | null;
  exit_ts: string | null;
  realized_r: number | null;
  payload: Record<string, unknown> | null;
}

/**
 * Closed atlas setups that don't yet have a post_mortem lineage row.
 * Used by the post-mortem worker to find work.
 */
export async function listClosedSetupsAwaitingPostmortem(
  limit = 10,
): Promise<ClosedSetupRow[]> {
  const clamped = Math.max(1, Math.min(100, Math.floor(limit) || 10));
  try {
    const { rows } = await getPool().query(
      `SELECT s.id, s.symbol, s.ts, s.direction, s.entry, s.stop, s.target, s.rr,
              s.outcome, s.exit_price, s.exit_ts, s.realized_r, s.payload
         FROM setups s
        WHERE s.status = 'closed'
          AND NOT EXISTS (
            SELECT 1 FROM setup_postmortems p WHERE p.setup_id = s.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM setup_lineage l
             WHERE l.setup_id = s.id
               AND l.event_kind = 'post_mortem'
          )
        ORDER BY s.exit_ts ASC NULLS LAST, s.ts ASC
        LIMIT $1`,
      [clamped],
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as number,
      symbol: r.symbol as string,
      ts: (r.ts instanceof Date ? r.ts : new Date(r.ts as string)).toISOString(),
      direction: (r.direction as string | null) ?? null,
      entry: (r.entry as number | null) ?? null,
      stop: (r.stop as number | null) ?? null,
      target: (r.target as number | null) ?? null,
      rr: (r.rr as number | null) ?? null,
      outcome: (r.outcome as string | null) ?? null,
      exit_price: (r.exit_price as number | null) ?? null,
      exit_ts: r.exit_ts == null ? null : (r.exit_ts instanceof Date ? r.exit_ts : new Date(r.exit_ts as string)).toISOString(),
      realized_r: (r.realized_r as number | null) ?? null,
      payload: (r.payload as Record<string, unknown> | null) ?? null,
    }));
  } catch {
    return [];
  }
}

export interface SetupLineageRow {
  id: number;
  version: number;
  event_kind: string;
  at: string;
  run_id: string | null;
  source: string | null;
  payload_json: Record<string, unknown>;
}

/** Full lineage history for one setup, ordered oldest-first. */
export async function getSetupLineage(setupId: number): Promise<SetupLineageRow[]> {
  try {
    const { rows } = await getPool().query(
      `SELECT id, version, event_kind, at, run_id, source, payload_json
         FROM setup_lineage
        WHERE setup_id = $1
        ORDER BY version ASC`,
      [setupId],
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as number,
      version: r.version as number,
      event_kind: r.event_kind as string,
      at: (r.at instanceof Date ? r.at : new Date(r.at as string)).toISOString(),
      run_id: (r.run_id as string | null) ?? null,
      source: (r.source as string | null) ?? null,
      payload_json: (r.payload_json as Record<string, unknown>) ?? {},
    }));
  } catch {
    return [];
  }
}

export interface InsertSetupPostmortemInput {
  setup_id: number;
  outcome: string;
  realized_r: number | null;
  hold_minutes: number | null;
  mfe: number | null;
  mae: number | null;
  mistakes: unknown;
  context_gaps: unknown;
  prompt_issues: unknown;
  tool_gaps: unknown;
  schema_gaps: unknown;
  what_went_right: unknown;
  counterfactual: string | null;
  confidence: number;
  generated_by_model: string;
  prompt_version: string;
  generated_at: Date;
}

/** Insert one post-mortem row. Returns true on success, false on conflict (PK). */
export async function insertSetupPostmortem(row: InsertSetupPostmortemInput): Promise<boolean> {
  const res = await getPool().query(
    `INSERT INTO setup_postmortems
       (setup_id, outcome, realized_r, hold_minutes, mfe, mae,
        mistakes_json, context_gaps_json, prompt_issues_json, tool_gaps_json, schema_gaps_json,
        what_went_right_json, counterfactual, confidence,
        generated_by_model, prompt_version, generated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     ON CONFLICT (setup_id) DO NOTHING`,
    [
      row.setup_id,
      row.outcome,
      row.realized_r,
      row.hold_minutes,
      row.mfe,
      row.mae,
      JSON.stringify(row.mistakes),
      JSON.stringify(row.context_gaps),
      JSON.stringify(row.prompt_issues),
      JSON.stringify(row.tool_gaps),
      JSON.stringify(row.schema_gaps),
      JSON.stringify(row.what_went_right),
      row.counterfactual,
      row.confidence,
      row.generated_by_model,
      row.prompt_version,
      row.generated_at,
    ],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Per-setup row from `setup_postmortems` with the JSON columns parsed.
 *  Returns null when no postmortem exists yet (closed setup not analysed). */
export interface SetupPostmortemRow {
  setup_id: number;
  outcome: string;
  realized_r: number | null;
  hold_minutes: number | null;
  mfe: number | null;
  mae: number | null;
  mistakes: unknown;
  context_gaps: unknown;
  prompt_issues: unknown;
  tool_gaps: unknown;
  schema_gaps: unknown;
  what_went_right: unknown;
  counterfactual: string | null;
  confidence: number | null;
  generated_by_model: string | null;
  prompt_version: string | null;
  generated_at: string;
}

/** Read the postmortem row for a setup. Errors swallowed → returns null. */
export async function getSetupPostmortem(setupId: number): Promise<SetupPostmortemRow | null> {
  try {
    const { rows } = await getPool().query(
      `SELECT setup_id, outcome, realized_r, hold_minutes, mfe, mae,
              mistakes_json, context_gaps_json, prompt_issues_json,
              tool_gaps_json, schema_gaps_json, what_went_right_json,
              counterfactual, confidence, generated_by_model, prompt_version,
              generated_at
         FROM setup_postmortems
        WHERE setup_id = $1`,
      [setupId],
    );
    if (!rows.length) return null;
    const r = rows[0] as Record<string, unknown>;
    return {
      setup_id: r.setup_id as number,
      outcome: r.outcome as string,
      realized_r: (r.realized_r as number | null) ?? null,
      hold_minutes: (r.hold_minutes as number | null) ?? null,
      mfe: (r.mfe as number | null) ?? null,
      mae: (r.mae as number | null) ?? null,
      mistakes: r.mistakes_json,
      context_gaps: r.context_gaps_json,
      prompt_issues: r.prompt_issues_json,
      tool_gaps: r.tool_gaps_json,
      schema_gaps: r.schema_gaps_json,
      what_went_right: r.what_went_right_json,
      counterfactual: (r.counterfactual as string | null) ?? null,
      confidence: (r.confidence as number | null) ?? null,
      generated_by_model: (r.generated_by_model as string | null) ?? null,
      prompt_version: (r.prompt_version as string | null) ?? null,
      generated_at: (r.generated_at instanceof Date
        ? r.generated_at
        : new Date(r.generated_at as string)).toISOString(),
    };
  } catch {
    return null;
  }
}

// ── Self-history: recurring mistakes per symbol ────────────────────
//
// Surfaces "your last 14d on this symbol shows mistake-class X cost N losses
// totalling −KR." Designed to flow into `bundle.selfHistory.recurringMistakes`
// so the LLM can self-filter the patterns it has historically lost on,
// without the persistence layer having to hard-block them.

export interface RecurringMistakeStat {
  /** Mistake class string (e.g. "ignored_htf_bias", "premature_entry"). */
  class: string;
  /** Number of closed losing setups whose postmortem listed this class. */
  losses: number;
  /** Number of closed winning setups whose postmortem listed this class. */
  wins: number;
  /** Sum of realized_r across all setups (negative for net-losing classes). */
  netR: number;
  /** ISO timestamp of the most-recent setup with this class. */
  lastSeen: string;
}

/**
 * Aggregate mistake-class stats from `setup_postmortems` for a symbol over
 * the last `windowDays` days. Returns top `limit` classes ordered by total
 * occurrences (losses+wins) DESC. Errors → empty array (best-effort).
 */
export async function listRecurringMistakes(
  symbol: string,
  opts: { windowDays?: number; limit?: number } = {},
): Promise<RecurringMistakeStat[]> {
  const windowDays = opts.windowDays ?? 14;
  const limit = opts.limit ?? 8;
  try {
    const { rows } = await getPool().query<{
      class: string;
      losses: string;
      wins: string;
      net_r: string | null;
      last_seen: Date | string;
    }>(
      `SELECT (m.elem->>'class')::text AS class,
              COUNT(*) FILTER (WHERE p.outcome = 'sl_hit') AS losses,
              COUNT(*) FILTER (WHERE p.outcome = 'tp_hit') AS wins,
              COALESCE(SUM(p.realized_r), 0)::text AS net_r,
              MAX(p.generated_at) AS last_seen
         FROM setup_postmortems p
         JOIN setups s ON s.id = p.setup_id
         CROSS JOIN LATERAL jsonb_array_elements(p.mistakes_json) AS m(elem)
        WHERE s.symbol = $1
          AND p.generated_at >= NOW() - ($2 || ' days')::interval
          AND m.elem->>'class' IS NOT NULL
        GROUP BY (m.elem->>'class')
        ORDER BY COUNT(*) DESC, MAX(p.generated_at) DESC
        LIMIT $3`,
      [symbol, String(windowDays), limit],
    );
    return rows.map((r) => ({
      class: r.class,
      losses: Number(r.losses) || 0,
      wins: Number(r.wins) || 0,
      netR: Number.parseFloat(String(r.net_r ?? "0")) || 0,
      lastSeen: (typeof r.last_seen === "string"
        ? new Date(r.last_seen)
        : r.last_seen).toISOString(),
    }));
  } catch {
    return [];
  }
}

// ── Recent loss count for a symbol (circuit breaker E2) ───────────
//
// Returns the number of `sl_hit` outcomes on a symbol within the last
// `windowHours` hours. Used by the symbol_circuit_breaker gate (P1.5)
// to pause new arming after consecutive losses. Best-effort: errors
// → 0 (fail-open, don't block on infra hiccups).

export async function getRecentLossCountForSymbol(
  symbol: string,
  windowHours: number,
): Promise<number> {
  if (!Number.isFinite(windowHours) || windowHours <= 0) return 0;
  try {
    const { rows } = await getPool().query<{ losses: string }>(
      `SELECT COUNT(*)::text AS losses
         FROM setups
        WHERE symbol = $1
          AND outcome = 'sl_hit'
          AND exit_ts IS NOT NULL
          AND exit_ts >= NOW() - ($2 || ' hours')::interval`,
      [symbol, String(windowHours)],
    );
    return Number(rows[0]?.losses ?? 0) || 0;
  } catch {
    return 0;
  }
}

// ── Session P&L for a symbol (today UTC) ──────────────────────────
//
// Surfaces "what has this symbol done for me today?" — closed wins/losses,
// realized R sum, and the count + R-at-risk of still-open atlas setups.
// Designed to flow into `bundle.marketContext.sessionPnl` so the LLM can
// detect tilt / drawdown days and self-throttle without a hard breaker.

export interface SessionPnlForSymbol {
  /** Number of setups closed today on this symbol with outcome=tp_hit. */
  closedWins: number;
  /** Number of setups closed today on this symbol with outcome=sl_hit. */
  closedLosses: number;
  /** Sum of realized_r across all closed setups today on this symbol. */
  realizedR: number;
  /** Count of currently armed/triggered_open setups for this symbol. */
  openCount: number;
}

/**
 * Aggregate today's (UTC midnight → now) closed P&L for a symbol plus
 * the count of still-open setups. Best-effort: errors → zeros.
 */
export async function getSessionPnlForSymbol(
  symbol: string,
): Promise<SessionPnlForSymbol> {
  try {
    const { rows } = await getPool().query<{
      closed_wins: string;
      closed_losses: string;
      realized_r: string | null;
      open_count: string;
    }>(
      `WITH today AS (
         SELECT * FROM setups
          WHERE symbol = $1
            AND ts >= date_trunc('day', NOW() AT TIME ZONE 'UTC')
       )
       SELECT
         COUNT(*) FILTER (WHERE status='closed' AND outcome='tp_hit') AS closed_wins,
         COUNT(*) FILTER (WHERE status='closed' AND outcome='sl_hit') AS closed_losses,
         COALESCE(SUM(realized_r) FILTER (WHERE status='closed'), 0)::text AS realized_r,
         COUNT(*) FILTER (WHERE status IN ('armed','triggered_open')) AS open_count
       FROM today`,
      [symbol],
    );
    const r = rows[0];
    if (!r) return { closedWins: 0, closedLosses: 0, realizedR: 0, openCount: 0 };
    return {
      closedWins: Number(r.closed_wins) || 0,
      closedLosses: Number(r.closed_losses) || 0,
      realizedR: Number.parseFloat(String(r.realized_r ?? "0")) || 0,
      openCount: Number(r.open_count) || 0,
    };
  } catch {
    return { closedWins: 0, closedLosses: 0, realizedR: 0, openCount: 0 };
  }
}

// ── Recent setups (with outcome) for bundle.recentSetups ──────────
//
// The bundle's `recentSetups[]` needs the outcome/status so the LLM can
// see which past setups are closed (sl_hit / tp_hit / cancelled / expired)
// and which are still open. Without this the agent has been observed to
// hallucinate that a closed setup is still "active" (e.g. quoting its
// clientSetupId in `analysis` despite activeWatchlist being empty).

export interface RecentSetupForBundle {
  id: number;
  symbol: string;
  ts: string;
  direction: "long" | "short" | null;
  grade: string | null;
  status: string;
  outcome: "tp_hit" | "sl_hit" | "expired" | "cancelled" | "pending" | null;
  clientSetupId: string | null;
}

/**
 * Last N setups for `symbol`, ordered ts DESC. Returns the fields the
 * bundle's RecentSetupRef shape needs PLUS `status` and `clientSetupId`
 * so the LLM cannot mistake a closed row for an active one. Best-effort:
 * errors → empty array.
 */
export async function listRecentSetupsForBundle(
  symbol: string,
  limit = 10,
): Promise<RecentSetupForBundle[]> {
  const clamped = Math.max(1, Math.min(50, Math.floor(limit) || 10));
  try {
    const { rows } = await getPool().query(
      `SELECT id, symbol, ts, direction, grade, status, outcome,
              payload->>'clientSetupId' AS client_setup_id
         FROM setups
        WHERE symbol = $1
        ORDER BY ts DESC
        LIMIT $2`,
      [symbol, clamped],
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as number,
      symbol: r.symbol as string,
      ts: (r.ts instanceof Date ? r.ts : new Date(r.ts as string)).toISOString(),
      direction: (r.direction as "long" | "short" | null) ?? null,
      grade: (r.grade as string | null) ?? null,
      status: String(r.status ?? "unknown"),
      outcome: (r.outcome as RecentSetupForBundle["outcome"]) ?? null,
      clientSetupId: (r.client_setup_id as string | null) ?? null,
    }));
  } catch {
    return [];
  }
}



export type ImprovementCandidateKind =
  | "mistake"
  | "context_gap"
  | "prompt_issue"
  | "tool_gap"
  | "schema_gap"
  // Phase 6 C6/E4 (2026-05-17): positive-signal kinds rolled up from
  // deterministic sources (cancelled setups + winning tp_hit lineage),
  // not from the LLM postmortem arrays. See migration 014.
  | "positive_self_correction"
  | "positive_active_mgmt";

export type ImprovementCandidateStatus =
  | "open"
  | "investigating"
  | "shipped"
  | "rejected"
  | "duplicate_of";

export interface ImprovementCandidateRow {
  kind: ImprovementCandidateKind;
  class: string;
  occurrence_count: number;
  distinct_setups: number;
  first_seen: string;
  last_seen: string;
  avg_confidence: number | null;
  status: ImprovementCandidateStatus;
  curation_notes: string | null;
  duplicate_of_kind: ImprovementCandidateKind | null;
  duplicate_of_class: string | null;
  curation_updated_at: string | null;
}

export interface ListImprovementCandidatesInput {
  kind?: ImprovementCandidateKind;
  status?: ImprovementCandidateStatus;
  limit?: number;
}

/**
 * Reads the improvement_candidates view. Filters are optional; results
 * default-sort by occurrence_count DESC then last_seen DESC so the
 * highest-impact items surface first.
 */
export async function listImprovementCandidates(
  input: ListImprovementCandidatesInput = {},
): Promise<ImprovementCandidateRow[]> {
  const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 100) || 100));
  const where: string[] = [];
  const args: unknown[] = [];
  if (input.kind) { args.push(input.kind);   where.push(`kind = $${args.length}`); }
  if (input.status) { args.push(input.status); where.push(`status = $${args.length}`); }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  args.push(limit);
  try {
    const { rows } = await getPool().query(
      `SELECT kind, class, occurrence_count, distinct_setups,
              first_seen, last_seen, avg_confidence,
              status, curation_notes, duplicate_of_kind, duplicate_of_class,
              curation_updated_at
         FROM improvement_candidates
         ${whereSql}
        ORDER BY occurrence_count DESC, last_seen DESC
        LIMIT $${args.length}`,
      args,
    );
    return rows.map((r: Record<string, unknown>) => ({
      kind: r.kind as ImprovementCandidateKind,
      class: r.class as string,
      occurrence_count: Number(r.occurrence_count),
      distinct_setups: Number(r.distinct_setups),
      first_seen: (r.first_seen instanceof Date ? r.first_seen : new Date(r.first_seen as string)).toISOString(),
      last_seen: (r.last_seen instanceof Date ? r.last_seen : new Date(r.last_seen as string)).toISOString(),
      avg_confidence: r.avg_confidence == null ? null : Number(r.avg_confidence),
      status: (r.status as ImprovementCandidateStatus) ?? "open",
      curation_notes: (r.curation_notes as string | null) ?? null,
      duplicate_of_kind: (r.duplicate_of_kind as ImprovementCandidateKind | null) ?? null,
      duplicate_of_class: (r.duplicate_of_class as string | null) ?? null,
      curation_updated_at: r.curation_updated_at == null
        ? null
        : (r.curation_updated_at instanceof Date ? r.curation_updated_at : new Date(r.curation_updated_at as string)).toISOString(),
    }));
  } catch {
    return [];
  }
}

export interface UpsertImprovementCandidateStateInput {
  kind: ImprovementCandidateKind;
  class: string;
  status: ImprovementCandidateStatus;
  notes?: string | null;
  duplicate_of_kind?: ImprovementCandidateKind | null;
  duplicate_of_class?: string | null;
}

/**
 * Upserts curation state for one (kind, class). When status='duplicate_of',
 * `duplicate_of_kind` AND `duplicate_of_class` MUST be provided (DB CHECK
 * mirrors this; we throw early for a clearer error).
 */
export async function upsertImprovementCandidateState(
  input: UpsertImprovementCandidateStateInput,
): Promise<void> {
  if (input.status === "duplicate_of"
      && (!input.duplicate_of_kind || !input.duplicate_of_class)) {
    throw new Error(
      "upsertImprovementCandidateState: duplicate_of requires duplicate_of_{kind,class}",
    );
  }
  await getPool().query(
    `INSERT INTO improvement_candidates_state
       (kind, class, status, notes, duplicate_of_kind, duplicate_of_class, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6, NOW())
     ON CONFLICT (kind, class) DO UPDATE
       SET status = EXCLUDED.status,
           notes = EXCLUDED.notes,
           duplicate_of_kind = EXCLUDED.duplicate_of_kind,
           duplicate_of_class = EXCLUDED.duplicate_of_class,
           updated_at = NOW()`,
    [
      input.kind,
      input.class,
      input.status,
      input.notes ?? null,
      input.duplicate_of_kind ?? null,
      input.duplicate_of_class ?? null,
    ],
  );
}

// ── Dashboard panel helpers (Phase 2.5 dashboard pages) ──────────────

export interface ActiveWatchlistRow {
  id: number;
  symbol: string;
  ts: string;
  status: "armed" | "triggered_open";
  direction: string | null;
  grade: string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  rr: number | null;
  /** Most recent lineage event_kind, if any (post_mortem rows are excluded
   *  by status). NULL when no lineage yet (purely armed state). */
  last_event_kind: string | null;
  last_event_at: string | null;
}

/**
 * All armed / triggered_open setups across all symbols. Joins the latest
 * lineage row for "last reasoning" preview. Used by the dashboard
 * Active Watchlist panel.
 */
export async function listActiveWatchlist(limit = 100): Promise<ActiveWatchlistRow[]> {
  const clamped = Math.max(1, Math.min(500, Math.floor(limit) || 100));
  try {
    const { rows } = await getPool().query(
      `SELECT s.id, s.symbol, s.ts, s.status, s.direction, s.grade,
              s.entry, s.stop, s.target, s.rr,
              l.event_kind AS last_event_kind,
              l.at         AS last_event_at
         FROM setups s
         LEFT JOIN LATERAL (
           SELECT event_kind, at
             FROM setup_lineage
            WHERE setup_id = s.id
            ORDER BY version DESC
            LIMIT 1
         ) l ON TRUE
        WHERE s.status IN ('armed','triggered_open')
          AND COALESCE(s.payload->>'cancelled', '') <> 'true'
          AND COALESCE(s.payload->>'expired', '') <> 'true'
        ORDER BY s.ts DESC
        LIMIT $1`,
      [clamped],
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as number,
      symbol: r.symbol as string,
      ts: (r.ts instanceof Date ? r.ts : new Date(r.ts as string)).toISOString(),
      status: r.status as "armed" | "triggered_open",
      direction: (r.direction as string | null) ?? null,
      grade: (r.grade as string | null) ?? null,
      entry: (r.entry as number | null) ?? null,
      stop: (r.stop as number | null) ?? null,
      target: (r.target as number | null) ?? null,
      rr: (r.rr as number | null) ?? null,
      last_event_kind: (r.last_event_kind as string | null) ?? null,
      last_event_at: r.last_event_at == null
        ? null
        : (r.last_event_at instanceof Date ? r.last_event_at : new Date(r.last_event_at as string)).toISOString(),
    }));
  } catch {
    return [];
  }
}

export interface ClosedSetupReviewRow {
  setup_id: number;
  symbol: string;
  ts: string;
  direction: string | null;
  outcome: string;
  realized_r: number | null;
  hold_minutes: number | null;
  mfe: number | null;
  mae: number | null;
  generated_at: string;
  /** Truthy if at least one mistake/context_gap/etc. was recorded. */
  has_mistakes: boolean;
  has_context_gaps: boolean;
}

export interface ListClosedSetupReviewsInput {
  outcome?: string;
  /** Filter setups whose `mistakes` array contains an element with `class = mistake`. */
  mistake?: string;
  /** Filter setups whose `context_gaps` array contains an element with `class = contextGap`. */
  context_gap?: string;
  limit?: number;
}

/**
 * Closed setups that already have a post-mortem. Joined for the Setup
 * Reviews dashboard panel. Filters via JSONB containment for mistake /
 * context_gap class filters (works against the `class` field in each
 * array element).
 */
export async function listClosedSetupsWithPostmortems(
  input: ListClosedSetupReviewsInput = {},
): Promise<ClosedSetupReviewRow[]> {
  const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 100) || 100));
  const where: string[] = [];
  const args: unknown[] = [];
  if (input.outcome) { args.push(input.outcome); where.push(`p.outcome = $${args.length}`); }
  if (input.mistake) {
    args.push(JSON.stringify([{ class: input.mistake }]));
    where.push(`p.mistakes @> $${args.length}::jsonb`);
  }
  if (input.context_gap) {
    args.push(JSON.stringify([{ class: input.context_gap }]));
    where.push(`p.context_gaps @> $${args.length}::jsonb`);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  args.push(limit);
  try {
    const { rows } = await getPool().query(
      `SELECT s.id AS setup_id, s.symbol, s.ts, s.direction,
              p.outcome, p.realized_r, p.hold_minutes, p.mfe, p.mae,
              p.generated_at,
              (jsonb_typeof(p.mistakes) = 'array' AND jsonb_array_length(p.mistakes) > 0)
                AS has_mistakes,
              (jsonb_typeof(p.context_gaps) = 'array' AND jsonb_array_length(p.context_gaps) > 0)
                AS has_context_gaps
         FROM setup_postmortems p
         JOIN setups s ON s.id = p.setup_id
         ${whereSql}
        ORDER BY p.generated_at DESC
        LIMIT $${args.length}`,
      args,
    );
    return rows.map((r: Record<string, unknown>) => ({
      setup_id: r.setup_id as number,
      symbol: r.symbol as string,
      ts: (r.ts instanceof Date ? r.ts : new Date(r.ts as string)).toISOString(),
      direction: (r.direction as string | null) ?? null,
      outcome: r.outcome as string,
      realized_r: (r.realized_r as number | null) ?? null,
      hold_minutes: (r.hold_minutes as number | null) ?? null,
      mfe: (r.mfe as number | null) ?? null,
      mae: (r.mae as number | null) ?? null,
      generated_at: (r.generated_at instanceof Date ? r.generated_at : new Date(r.generated_at as string)).toISOString(),
      has_mistakes: Boolean(r.has_mistakes),
      has_context_gaps: Boolean(r.has_context_gaps),
    }));
  } catch {
    return [];
  }
}


// ── Setup summary + history (timeline header + History page) ──────────

export interface SetupSummary {
  id: number;
  symbol: string;
  status: string;
  direction: string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  rr: number | null;
  /** Latest values after applying any payload mutations (falls back to
   *  the columns above when no patches have been recorded). */
  currentEntry: number | null;
  currentStop: number | null;
  currentTarget: number | null;
  currentRR: number | null;
  rationale: string | null;
  trigger: Record<string, unknown> | null;
  expiresAt: string | null;
  armedAt: string | null;
  triggeredAt: string | null;
  closedAt: string | null;
  outcome: string | null;
  exitPrice: number | null;
  realizedR: number | null;
  eventCount: number;
}

/**
 * One-row summary for the timeline header card. Joins setups +
 * earliest/latest lineage timestamps + post-mortem outcome (if any).
 * Returns null when the setup id does not exist.
 */
export async function getSetupSummary(setupId: number): Promise<SetupSummary | null> {
  try {
    const { rows } = await getPool().query(
      `SELECT
         s.id, s.symbol, s.status, s.direction,
         s.entry, s.stop, s.target, s.rr,
         s.outcome, s.exit_price, s.exit_ts, s.realized_r,
         s.payload,
         (SELECT MIN(at) FROM setup_lineage l WHERE l.setup_id = s.id AND l.event_kind = 'created')   AS armed_at,
         (SELECT MIN(at) FROM setup_lineage l WHERE l.setup_id = s.id AND l.event_kind = 'triggered') AS triggered_at,
         (SELECT MIN(at) FROM setup_lineage l WHERE l.setup_id = s.id AND l.event_kind IN ('closed','cancelled','expired')) AS closed_at,
         (SELECT COUNT(*) FROM setup_lineage l WHERE l.setup_id = s.id) AS event_count
       FROM setups s
       WHERE s.id = $1`,
      [setupId],
    );
    if (rows.length === 0) return null;
    const r = rows[0] as Record<string, unknown>;
    const payload = (r.payload as Record<string, unknown> | null) ?? {};
    const lastMutation = (payload.lastMutation as Record<string, unknown> | undefined) ?? {};
    const patch = (lastMutation.patch as Record<string, unknown> | undefined) ?? {};
    const num = (v: unknown): number | null => {
      if (v == null) return null;
      const n = typeof v === "number" ? v : Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const baseEntry  = num(r.entry);
    const baseStop   = num(r.stop);
    const baseTarget = num(r.target);
    const baseRR     = num(r.rr);
    const isoOrNull = (v: unknown): string | null => {
      if (v == null) return null;
      if (v instanceof Date) return v.toISOString();
      const d = new Date(String(v));
      return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    };
    return {
      id: r.id as number,
      symbol: r.symbol as string,
      status: (r.status as string | null) ?? "armed",
      direction: (r.direction as string | null) ?? null,
      entry: baseEntry,
      stop: baseStop,
      target: baseTarget,
      rr: baseRR,
      currentEntry:  num(patch.entry)      ?? baseEntry,
      currentStop:   num(patch.stopLoss)   ?? num(patch.stop)   ?? baseStop,
      currentTarget: num(patch.takeProfit) ?? num(patch.target) ?? baseTarget,
      currentRR:     num(patch.riskRewardR) ?? baseRR,
      rationale: typeof payload.rationale === "string" ? (payload.rationale as string) : null,
      trigger: (payload.trigger as Record<string, unknown> | null) ?? null,
      expiresAt: typeof payload.expiresAt === "string" ? (payload.expiresAt as string) : null,
      armedAt: isoOrNull(r.armed_at),
      triggeredAt: isoOrNull(r.triggered_at),
      closedAt: isoOrNull(r.closed_at) ?? isoOrNull(r.exit_ts),
      outcome: (r.outcome as string | null) ?? null,
      exitPrice: num(r.exit_price),
      realizedR: num(r.realized_r),
      eventCount: Number(r.event_count) || 0,
    };
  } catch {
    return null;
  }
}

export interface SetupHistoryFilters {
  symbol?: string;
  outcome?: string; // tp_hit | sl_hit | expired | manual_close | invalidated
  status?: string;  // armed | triggered_open | closed | cancelled | expired
  dateFrom?: Date;
  dateTo?: Date;
  limit?: number;
  offset?: number;
  /**
   * When true, include setups whose payload is flagged as faulty
   * (`payload.faultyData = 'true'`, written by `db:validate-setups`).
   * Defaults to false so analytics (winRate, expectancy, sumR, etc.)
   * exclude rows we already know are bad data.
   */
  includeFaulty?: boolean;
}

export interface SetupHistorySummary {
  total: number;
  wins: number;
  losses: number;
  breakeven: number;
  expired: number;
  cancelled: number;
  invalidated: number;
  open: number;
  winRate: number | null;
  avgRealizedR: number | null;
  sumRealizedR: number;
}

export interface SetupHistoryRow {
  id: number;
  symbol: string;
  direction: string | null;
  status: string;
  outcome: string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  rr: number | null;
  realizedR: number | null;
  holdMinutes: number | null;
  armedAt: string | null;
  triggeredAt: string | null;
  closedAt: string | null;
}

export interface SetupHistoryResult {
  summary: SetupHistorySummary;
  rows: SetupHistoryRow[];
}

/**
 * Setup History page — flat list of setups with KPI summary header.
 * Filters by symbol / outcome / status / date range. Date range applies
 * to closedAt for closed setups, armedAt otherwise.
 */
export async function listSetupHistory(filters: SetupHistoryFilters = {}): Promise<SetupHistoryResult> {
  const limit = Math.max(1, Math.min(500, Math.floor(filters.limit ?? 100) || 100));
  const offset = Math.max(0, Math.floor(filters.offset ?? 0) || 0);
  const where: string[] = [];
  const args: unknown[] = [];
  if (filters.symbol)  { args.push(filters.symbol);  where.push(`s.symbol = $${args.length}`); }
  if (filters.outcome) { args.push(filters.outcome); where.push(`s.outcome = $${args.length}`); }
  if (filters.status)  { args.push(filters.status);  where.push(`s.status = $${args.length}`); }
  if (filters.dateFrom) {
    args.push(filters.dateFrom);
    where.push(`COALESCE(s.exit_ts, s.ts) >= $${args.length}`);
  }
  if (filters.dateTo) {
    args.push(filters.dateTo);
    where.push(`COALESCE(s.exit_ts, s.ts) <= $${args.length}`);
  }
  if (!filters.includeFaulty) {
    where.push(`(s.payload->>'faultyData') IS DISTINCT FROM 'true'`);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  try {
    // ── Win/loss classification ────────────────────────────────────────
    // A `sl_hit` row with realized_r > 0 means the stop was trailed past
    // entry and the trade exited in profit on the trail — that's a WIN,
    // not a loss. realized_r ≈ 0 means the stop was moved to break-even
    // and the trade closed flat — that's BREAKEVEN, not a loss. Only
    // realized_r < 0 counts as a loss. Same logic applies to
    // `manual_close` rows so trailed manual exits are accounted correctly.
    // The epsilon (1e-6) absorbs floating-point noise around exact BE.
    const summarySql = `
      SELECT
        COUNT(*)::int                                                       AS total,
        COUNT(*) FILTER (
          WHERE s.outcome = 'tp_hit'
             OR (s.outcome IN ('sl_hit','manual_close') AND s.realized_r >  1e-6)
        )::int                                                              AS wins,
        COUNT(*) FILTER (
          WHERE s.outcome IN ('sl_hit','manual_close') AND s.realized_r < -1e-6
        )::int                                                              AS losses,
        COUNT(*) FILTER (
          WHERE s.outcome IN ('sl_hit','manual_close')
            AND s.realized_r IS NOT NULL
            AND ABS(s.realized_r) <= 1e-6
        )::int                                                              AS breakeven,
        COUNT(*) FILTER (WHERE s.status  = 'expired')::int                  AS expired,
        COUNT(*) FILTER (WHERE s.status  = 'cancelled')::int                AS cancelled,
        COUNT(*) FILTER (WHERE s.outcome = 'invalidated')::int              AS invalidated,
        COUNT(*) FILTER (WHERE s.status IN ('armed','triggered_open'))::int AS open,
        AVG(s.realized_r) FILTER (WHERE s.realized_r IS NOT NULL)           AS avg_r,
        COALESCE(SUM(s.realized_r), 0)::float8                              AS sum_r
      FROM setups s
      ${whereSql}
    `;
    const summaryRes = await getPool().query(summarySql, args);
    const sr = summaryRes.rows[0] as Record<string, unknown>;
    const total = Number(sr.total) || 0;
    const wins = Number(sr.wins) || 0;
    const losses = Number(sr.losses) || 0;
    const decided = wins + losses;
    const summary: SetupHistorySummary = {
      total,
      wins,
      losses,
      breakeven: Number(sr.breakeven) || 0,
      expired: Number(sr.expired) || 0,
      cancelled: Number(sr.cancelled) || 0,
      invalidated: Number(sr.invalidated) || 0,
      open: Number(sr.open) || 0,
      winRate: decided > 0 ? wins / decided : null,
      avgRealizedR: sr.avg_r == null ? null : Number(sr.avg_r),
      sumRealizedR: Number(sr.sum_r) || 0,
    };

    const rowsArgs = args.slice();
    rowsArgs.push(limit);
    rowsArgs.push(offset);
    const limitIdx = rowsArgs.length - 1;
    const rowsSql = `
      SELECT
        s.id, s.symbol, s.direction, s.status, s.outcome,
        s.entry, s.stop, s.target, s.rr, s.realized_r, s.exit_ts, s.ts,
        (SELECT MIN(at) FROM setup_lineage l WHERE l.setup_id = s.id AND l.event_kind = 'created')   AS armed_at,
        (SELECT MIN(at) FROM setup_lineage l WHERE l.setup_id = s.id AND l.event_kind = 'triggered') AS triggered_at,
        (SELECT MIN(at) FROM setup_lineage l WHERE l.setup_id = s.id AND l.event_kind IN ('closed','cancelled','expired')) AS closed_at
      FROM setups s
      ${whereSql}
      ORDER BY COALESCE(s.exit_ts, s.ts) DESC
      LIMIT $${limitIdx}
      OFFSET $${limitIdx + 1}
    `;
    const rowsRes = await getPool().query(rowsSql, rowsArgs);
    const isoOrNull = (v: unknown): string | null => {
      if (v == null) return null;
      if (v instanceof Date) return v.toISOString();
      const d = new Date(String(v));
      return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    };
    const rows: SetupHistoryRow[] = rowsRes.rows.map((r: Record<string, unknown>) => {
      const armedAt = isoOrNull(r.armed_at) ?? isoOrNull(r.ts);
      const closedAt = isoOrNull(r.closed_at) ?? isoOrNull(r.exit_ts);
      let holdMinutes: number | null = null;
      const triggeredAt = isoOrNull(r.triggered_at);
      if (triggeredAt && closedAt) {
        const diffMs = Date.parse(closedAt) - Date.parse(triggeredAt);
        if (Number.isFinite(diffMs) && diffMs >= 0) holdMinutes = Math.round(diffMs / 60000);
      }
      const num = (v: unknown): number | null => {
        if (v == null) return null;
        const n = typeof v === "number" ? v : Number(v);
        return Number.isFinite(n) ? n : null;
      };
      return {
        id: r.id as number,
        symbol: r.symbol as string,
        direction: (r.direction as string | null) ?? null,
        status: (r.status as string | null) ?? "armed",
        outcome: (r.outcome as string | null) ?? null,
        entry: num(r.entry),
        stop: num(r.stop),
        target: num(r.target),
        rr: num(r.rr),
        realizedR: num(r.realized_r),
        holdMinutes,
        armedAt,
        triggeredAt,
        closedAt,
      };
    });

    return { summary, rows };
  } catch {
    return {
      summary: {
        total: 0, wins: 0, losses: 0, breakeven: 0, expired: 0, cancelled: 0,
        invalidated: 0, open: 0, winRate: null, avgRealizedR: null, sumRealizedR: 0,
      },
      rows: [],
    };
  }
}


/* ── Decision graphs ─────────────────────────────────────────────────── */

import type { DecisionGraph } from "../workflow/decisionGraph.js";

export interface DecisionGraphRow {
  id: number;
  analysis_id: number;
  setup_id: number | null;
  symbol: string;
  ts: string;
  run_id: string | null;
  profile: string;
  entry_tf: string;
  final_verdict: string;
  aborted_at: string | null;
  abort_reason: string | null;
  steps_completed: number;
  total_steps: number;
  total_ms: number;
  nodes: unknown;
  edges: unknown;
  step_traces: unknown;
  gate_log: unknown;
  scores: unknown;
  summary: unknown;
}

export async function insertDecisionGraph(row: {
  analysis_id: number;
  setup_id?: number | null;
  symbol: string;
  run_id?: string | null;
  profile: string;
  entry_tf: string;
  graph: DecisionGraph;
}): Promise<number> {
  const g = row.graph;
  const { rows } = await getPool().query(
    `INSERT INTO decision_graphs (
       analysis_id, setup_id, symbol, run_id, profile, entry_tf,
       final_verdict, aborted_at, abort_reason,
       steps_completed, total_steps, total_ms,
       nodes, edges, step_traces, gate_log, scores, summary
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     RETURNING id`,
    [
      row.analysis_id,
      row.setup_id ?? null,
      row.symbol,
      row.run_id ?? g.runId ?? null,
      row.profile,
      row.entry_tf,
      g.finalVerdict,
      g.abortedAt ?? null,
      g.abortReason ?? null,
      g.stepsCompleted,
      g.totalSteps,
      g.totalDurationMs,
      JSON.stringify(g.nodes),
      JSON.stringify(g.edges),
      JSON.stringify(g.stepTraces),
      JSON.stringify(g.gateLog),
      JSON.stringify(g.scores),
      JSON.stringify(g.summary),
    ],
  );
  return rows[0].id as number;
}

export async function getDecisionGraphByAnalysis(analysisId: number): Promise<DecisionGraphRow | null> {
  const { rows } = await getPool().query(
    "SELECT * FROM decision_graphs WHERE analysis_id=$1 ORDER BY id DESC LIMIT 1",
    [analysisId],
  );
  return rows[0] ?? null;
}

export async function getDecisionGraphBySetup(setupId: number): Promise<DecisionGraphRow | null> {
  const { rows } = await getPool().query(
    "SELECT * FROM decision_graphs WHERE setup_id=$1 ORDER BY id DESC LIMIT 1",
    [setupId],
  );
  return rows[0] ?? null;
}

export async function getDecisionGraph(id: number): Promise<DecisionGraphRow | null> {
  const { rows } = await getPool().query(
    "SELECT * FROM decision_graphs WHERE id=$1",
    [id],
  );
  return rows[0] ?? null;
}

export async function listRecentDecisionGraphs(opts: { symbol?: string; limit?: number } = {}): Promise<DecisionGraphRow[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 200));
  if (opts.symbol) {
    const { rows } = await getPool().query(
      `SELECT id, analysis_id, setup_id, symbol, ts, run_id, profile, entry_tf,
              final_verdict, aborted_at, abort_reason, steps_completed, total_steps, total_ms
       FROM decision_graphs WHERE symbol=$1 ORDER BY id DESC LIMIT $2`,
      [opts.symbol, limit],
    );
    return rows as DecisionGraphRow[];
  }
  const { rows } = await getPool().query(
    `SELECT id, analysis_id, setup_id, symbol, ts, run_id, profile, entry_tf,
            final_verdict, aborted_at, abort_reason, steps_completed, total_steps, total_ms
     FROM decision_graphs ORDER BY id DESC LIMIT $1`,
    [limit],
  );
  return rows as DecisionGraphRow[];
}

// ─── TwelveData API key pool ─────────────────────────────────────────────────

export interface TdApiKeyRow {
  id: number;
  label: string;
  api_key: string;
  enabled: boolean;
  rate_per_min: number;
  created_at: Date;
  updated_at: Date;
}

export interface TdKeyUsageRow {
  key_id: number;
  bucket_ts: Date;
  credits_used: number;
  requests: number;
  rate_limited: number;
  errors: number;
}

export async function listTdApiKeys(): Promise<TdApiKeyRow[]> {
  const { rows } = await getPool().query(
    `SELECT id, label, api_key, enabled, rate_per_min, created_at, updated_at
     FROM td_api_keys ORDER BY id ASC`,
  );
  return rows as TdApiKeyRow[];
}

export async function getTdApiKey(id: number): Promise<TdApiKeyRow | null> {
  const { rows } = await getPool().query(
    `SELECT id, label, api_key, enabled, rate_per_min, created_at, updated_at
     FROM td_api_keys WHERE id=$1`,
    [id],
  );
  return (rows[0] as TdApiKeyRow | undefined) ?? null;
}

export async function createTdApiKey(row: {
  label: string;
  apiKey: string;
  enabled?: boolean;
  ratePerMin?: number;
}): Promise<TdApiKeyRow> {
  const { rows } = await getPool().query(
    `INSERT INTO td_api_keys (label, api_key, enabled, rate_per_min)
     VALUES ($1,$2,$3,$4)
     RETURNING id, label, api_key, enabled, rate_per_min, created_at, updated_at`,
    [row.label, row.apiKey, row.enabled ?? true, row.ratePerMin ?? 8],
  );
  return rows[0] as TdApiKeyRow;
}

export async function updateTdApiKey(
  id: number,
  patch: { label?: string; apiKey?: string; enabled?: boolean; ratePerMin?: number },
): Promise<TdApiKeyRow | null> {
  const sets: string[] = [];
  const vals: unknown[] = [];
  let i = 1;
  if (patch.label !== undefined) { sets.push(`label=$${i++}`); vals.push(patch.label); }
  if (patch.apiKey !== undefined) { sets.push(`api_key=$${i++}`); vals.push(patch.apiKey); }
  if (patch.enabled !== undefined) { sets.push(`enabled=$${i++}`); vals.push(patch.enabled); }
  if (patch.ratePerMin !== undefined) { sets.push(`rate_per_min=$${i++}`); vals.push(patch.ratePerMin); }
  if (!sets.length) return getTdApiKey(id);
  sets.push(`updated_at=NOW()`);
  vals.push(id);
  const { rows } = await getPool().query(
    `UPDATE td_api_keys SET ${sets.join(", ")} WHERE id=$${i}
     RETURNING id, label, api_key, enabled, rate_per_min, created_at, updated_at`,
    vals,
  );
  return (rows[0] as TdApiKeyRow | undefined) ?? null;
}

export async function deleteTdApiKey(id: number): Promise<boolean> {
  const res = await getPool().query(`DELETE FROM td_api_keys WHERE id=$1`, [id]);
  return (res.rowCount ?? 0) > 0;
}

/**
 * Bulk UPSERT minute-bucket usage rows. Idempotent — repeated flushes for
 * the same `(key_id, bucket_ts)` accumulate into the existing row.
 */
export async function flushTdKeyUsage(rows: Array<{
  keyId: number;
  bucketTs: Date;
  creditsUsed: number;
  requests: number;
  rateLimited: number;
  errors: number;
}>): Promise<number> {
  if (!rows.length) return 0;
  const values: unknown[] = [];
  const tuples: string[] = [];
  rows.forEach((r, i) => {
    const o = i * 6;
    tuples.push(`($${o+1},$${o+2},$${o+3},$${o+4},$${o+5},$${o+6})`);
    values.push(r.keyId, r.bucketTs, r.creditsUsed, r.requests, r.rateLimited, r.errors);
  });
  const sql = `
    INSERT INTO td_key_usage (key_id, bucket_ts, credits_used, requests, rate_limited, errors)
    VALUES ${tuples.join(",")}
    ON CONFLICT (key_id, bucket_ts) DO UPDATE SET
      credits_used = td_key_usage.credits_used + EXCLUDED.credits_used,
      requests     = td_key_usage.requests     + EXCLUDED.requests,
      rate_limited = td_key_usage.rate_limited + EXCLUDED.rate_limited,
      errors       = td_key_usage.errors       + EXCLUDED.errors
  `;
  const res = await getPool().query(sql, values);
  return res.rowCount ?? 0;
}

/** Per-minute usage rows for one key in a time window — for sparkline charts. */
export async function getTdKeyUsage(
  keyId: number,
  since: Date,
  until: Date = new Date(),
): Promise<TdKeyUsageRow[]> {
  const { rows } = await getPool().query(
    `SELECT key_id, bucket_ts, credits_used, requests, rate_limited, errors
     FROM td_key_usage
     WHERE key_id=$1 AND bucket_ts >= $2 AND bucket_ts <= $3
     ORDER BY bucket_ts ASC`,
    [keyId, since, until],
  );
  return rows as TdKeyUsageRow[];
}

/**
 * Aggregate sums across all keys (or one specific key) since `since`.
 * Used by the dashboard panel header.
 */
export async function getTdKeyUsageSummary(
  since: Date,
  keyId?: number,
): Promise<{ creditsUsed: number; requests: number; rateLimited: number; errors: number }> {
  const params: unknown[] = [since];
  let where = `bucket_ts >= $1`;
  if (keyId !== undefined) { where += ` AND key_id=$2`; params.push(keyId); }
  const { rows } = await getPool().query(
    `SELECT
       COALESCE(SUM(credits_used), 0)::int AS credits_used,
       COALESCE(SUM(requests), 0)::int     AS requests,
       COALESCE(SUM(rate_limited), 0)::int AS rate_limited,
       COALESCE(SUM(errors), 0)::int       AS errors
     FROM td_key_usage WHERE ${where}`,
    params,
  );
  const r = rows[0] ?? {};
  return {
    creditsUsed: Number(r.credits_used ?? 0),
    requests: Number(r.requests ?? 0),
    rateLimited: Number(r.rate_limited ?? 0),
    errors: Number(r.errors ?? 0),
  };
}

// ─── Symbol Profiles ─────────────────────────────────────────────────────────
// Named watchlists managed from the dashboard. Activating a profile writes
// its CSV symbol list into `app_config.SYMBOLS` and flips the is_active flag.

export interface SymbolProfileRow {
  id: number;
  name: string;
  symbols: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

function rowToSymbolProfile(r: any): SymbolProfileRow {
  return {
    id: Number(r.id),
    name: String(r.name),
    symbols: String(r.symbols),
    isActive: !!r.is_active,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
  };
}

/** Normalize a CSV symbol list: trim whitespace, drop empties, dedupe in order. */
export function normalizeSymbolsCsv(input: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(input || "").split(",")) {
    const s = part.trim();
    if (!s) continue;
    const key = s.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out.join(",");
}

export async function listSymbolProfiles(): Promise<SymbolProfileRow[]> {
  const { rows } = await getPool().query(
    `SELECT id, name, symbols, is_active, created_at, updated_at
       FROM symbol_profiles
       ORDER BY is_active DESC, created_at DESC`,
  );
  return rows.map(rowToSymbolProfile);
}

export async function createSymbolProfile(
  name: string,
  symbols: string,
): Promise<SymbolProfileRow> {
  const cleanName = String(name || "").trim();
  const cleanSyms = normalizeSymbolsCsv(symbols);
  if (!cleanName) throw new Error("name_required");
  if (!cleanSyms) throw new Error("symbols_required");
  const { rows } = await getPool().query(
    `INSERT INTO symbol_profiles (name, symbols)
       VALUES ($1, $2)
       RETURNING id, name, symbols, is_active, created_at, updated_at`,
    [cleanName, cleanSyms],
  );
  return rowToSymbolProfile(rows[0]);
}

export async function updateSymbolProfile(
  id: number,
  patch: { name?: string; symbols?: string },
): Promise<SymbolProfileRow | null> {
  const sets: string[] = [];
  const vals: unknown[] = [];
  let i = 1;
  if (patch.name !== undefined) {
    const n = String(patch.name).trim();
    if (!n) throw new Error("name_required");
    sets.push(`name=$${i++}`);
    vals.push(n);
  }
  if (patch.symbols !== undefined) {
    const s = normalizeSymbolsCsv(patch.symbols);
    if (!s) throw new Error("symbols_required");
    sets.push(`symbols=$${i++}`);
    vals.push(s);
  }
  if (!sets.length) {
    const { rows } = await getPool().query(
      `SELECT id, name, symbols, is_active, created_at, updated_at FROM symbol_profiles WHERE id=$1`,
      [id],
    );
    return rows[0] ? rowToSymbolProfile(rows[0]) : null;
  }
  sets.push(`updated_at=NOW()`);
  vals.push(id);
  const { rows } = await getPool().query(
    `UPDATE symbol_profiles SET ${sets.join(", ")} WHERE id=$${i}
       RETURNING id, name, symbols, is_active, created_at, updated_at`,
    vals,
  );
  return rows[0] ? rowToSymbolProfile(rows[0]) : null;
}

export async function deleteSymbolProfile(id: number): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `DELETE FROM symbol_profiles WHERE id=$1`,
    [id],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Atomically activate a profile: clear is_active on all rows, set it on the
 * target row, and return the row's symbol list. The caller is responsible
 * for writing the CSV to `app_config.SYMBOLS` (via writeOverlay) and
 * triggering a worker restart, so audit + Redis pub/sub flow through the
 * existing config-change pipeline.
 */
export async function activateSymbolProfile(
  id: number,
): Promise<SymbolProfileRow | null> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: target } = await client.query(
      `SELECT id, name, symbols, is_active, created_at, updated_at
         FROM symbol_profiles WHERE id=$1 FOR UPDATE`,
      [id],
    );
    if (!target.length) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `UPDATE symbol_profiles SET is_active=FALSE, updated_at=NOW() WHERE is_active=TRUE AND id<>$1`,
      [id],
    );
    const { rows } = await client.query(
      `UPDATE symbol_profiles SET is_active=TRUE, updated_at=NOW() WHERE id=$1
         RETURNING id, name, symbols, is_active, created_at, updated_at`,
      [id],
    );
    await client.query("COMMIT");
    return rowToSymbolProfile(rows[0]);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

