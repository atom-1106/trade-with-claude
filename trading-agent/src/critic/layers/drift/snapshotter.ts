/**
 * Layer B — Daily metric snapshotter.
 *
 * PURE compute: given WAL events for a UTC day, emit a list of metric
 * snapshots. The runner persists them via `upsertMetrics()`.
 *
 * Metrics produced (MVP):
 *   1. win_rate                bucket { setupType, symbol }
 *   2. avg_pnl_pips            bucket { setupType, symbol }
 *   3. mfe_realised_ratio      bucket { setupType }       (wins only)
 *   4. avg_slippage_pips       bucket { symbol }          (requires M2 fields)
 *
 * Each bucket combination is aggregated only when n ≥ 1 for the day. The
 * drift detector re-filters on n at read time (via `minDailyN`).
 */
import { getCriticPool } from "../../store/db.js";
import type { WalEvent, WalTradeCompleted } from "../../wal/types.js";

export interface MetricSnapshot {
  day: string;           // yyyy-mm-dd
  metric: string;
  bucket: Record<string, string>;
  value: number;
  n: number;
}

function isTradeCompleted(e: WalEvent): e is WalTradeCompleted {
  return e.kind === "trade_completed";
}

function round(n: number, digits = 6): number {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

/** Group trades by a stringified bucket key and aggregate via `reducer`. */
function aggregate<T>(
  trades: WalTradeCompleted[],
  bucketFn: (t: WalTradeCompleted) => Record<string, string> | null,
  predicate: (t: WalTradeCompleted) => boolean,
  reducer: (group: WalTradeCompleted[]) => { value: number; n: number } | null,
  metric: string,
  day: string,
): MetricSnapshot[] {
  const groups = new Map<string, { bucket: Record<string, string>; items: WalTradeCompleted[] }>();
  for (const t of trades) {
    if (!predicate(t)) continue;
    const b = bucketFn(t);
    if (!b) continue;
    const key = JSON.stringify(
      Object.keys(b).sort().reduce<Record<string, string>>((acc, k) => { acc[k] = b[k]; return acc; }, {}),
    );
    let g = groups.get(key);
    if (!g) { g = { bucket: b, items: [] }; groups.set(key, g); }
    g.items.push(t);
  }
  const out: MetricSnapshot[] = [];
  for (const g of groups.values()) {
    const agg = reducer(g.items);
    if (!agg) continue;
    out.push({ day, metric, bucket: g.bucket, value: round(agg.value), n: agg.n });
  }
  return out;
}

/**
 * Compute daily snapshots from a flat event list. The caller decides what
 * "day" this is for (usually derived from event ts, but computed once
 * upstream so mixed-day inputs don't silently merge).
 */
export function computeDailyMetrics(day: string, events: WalEvent[]): MetricSnapshot[] {
  const trades = events.filter(isTradeCompleted);
  const out: MetricSnapshot[] = [];

  // 1. Win rate
  out.push(...aggregate(
    trades,
    (t) => ({ setupType: t.setupType, symbol: t.symbol }),
    () => true,
    (group) => {
      const wins = group.filter((t) => t.outcome === "win").length;
      return { value: wins / group.length, n: group.length };
    },
    "win_rate", day,
  ));

  // 2. Avg PnL (pips)
  out.push(...aggregate(
    trades,
    (t) => ({ setupType: t.setupType, symbol: t.symbol }),
    () => true,
    (group) => {
      const sum = group.reduce((a, t) => a + t.pnlPips, 0);
      return { value: sum / group.length, n: group.length };
    },
    "avg_pnl_pips", day,
  ));

  // 2b. Total daily PnL (pips). Used by the rolling-metrics rollup as the
  // per-period return when computing Sharpe/Sortino/Calmar/Ulcer.
  out.push(...aggregate(
    trades,
    (t) => ({ setupType: t.setupType, symbol: t.symbol }),
    () => true,
    (group) => {
      const sum = group.reduce((a, t) => a + t.pnlPips, 0);
      return { value: sum, n: group.length };
    },
    "daily_pnl_pips", day,
  ));

  // 3. MFE / realised ratio on wins
  out.push(...aggregate(
    trades,
    (t) => ({ setupType: t.setupType }),
    (t) => t.outcome === "win" && t.maxFavorableExcursion > 0
      && Math.abs(t.exitPrice - t.entryPrice) > 0,
    (group) => {
      const ratios = group.map((t) =>
        Math.abs(t.exitPrice - t.entryPrice) / t.maxFavorableExcursion);
      const sum = ratios.reduce((a, r) => a + r, 0);
      return { value: sum / ratios.length, n: ratios.length };
    },
    "mfe_realised_ratio", day,
  ));

  // 4. Avg absolute slippage in pips (M2). Pips = |filled - requested| * 10000
  // for 4-digit symbols, but this snapshotter reports price units and lets
  // the UI format — keeps us symbol-agnostic.
  out.push(...aggregate(
    trades,
    (t) => ({ symbol: t.symbol }),
    (t) => t.filledPrice != null && t.requestedPrice != null,
    (group) => {
      const abs = group.map((t) =>
        Math.abs((t.filledPrice as number) - (t.requestedPrice as number)));
      const sum = abs.reduce((a, v) => a + v, 0);
      return { value: sum / abs.length, n: abs.length };
    },
    "avg_slippage_abs", day,
  ));

  return out;
}

/** UPSERT snapshots into `critic_metrics`. Idempotent per (day, metric, bucket). */
export async function upsertMetrics(rows: MetricSnapshot[]): Promise<void> {
  if (rows.length === 0) return;
  const pool = getCriticPool();
  // One-by-one UPSERT keeps SQL trivial and keeps conflict handling
  // bucket-shape-agnostic. Volume is small (tens of rows / day).
  for (const r of rows) {
    await pool.query(
      `INSERT INTO critic_metrics (day, metric, bucket, value, n)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       ON CONFLICT (day, metric, bucket)
       DO UPDATE SET value = EXCLUDED.value,
                     n     = EXCLUDED.n,
                     created_at = NOW()`,
      [r.day, r.metric, JSON.stringify(r.bucket), r.value, r.n],
    );
  }
}

/** Load the recent time-series for a specific (metric, bucket) pair. */
export async function loadMetricSeries(
  metric: string,
  bucket: Record<string, string>,
  windowDays: number,
): Promise<Array<{ day: string; value: number; n: number }>> {
  const pool = getCriticPool();
  const { rows } = await pool.query<{ day: string | Date; value: number; n: number }>(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, value, n
       FROM critic_metrics
      WHERE metric = $1
        AND bucket = $2::jsonb
        AND day >= (CURRENT_DATE - ($3::int || ' days')::interval)
      ORDER BY day ASC`,
    [metric, JSON.stringify(bucket), windowDays],
  );
  return rows.map((r) => ({ day: String(r.day), value: Number(r.value), n: Number(r.n) }));
}

/** List every (metric, bucket) pair that has at least one row within the window. */
export async function listActiveSeries(
  windowDays: number,
): Promise<Array<{ metric: string; bucket: Record<string, string> }>> {
  const pool = getCriticPool();
  const { rows } = await pool.query<{ metric: string; bucket: Record<string, string> }>(
    `SELECT DISTINCT metric, bucket
       FROM critic_metrics
      WHERE day >= (CURRENT_DATE - ($1::int || ' days')::interval)`,
    [windowDays],
  );
  return rows.map((r) => ({ metric: r.metric, bucket: r.bucket }));
}

/**
 * Roll up daily_pnl_pips into M6 metrics (sharpe / sortino / calmar /
 * ulcer / max_consec_losses) for every active bucket. Writes one row per
 * metric × bucket dated `day`. Returns the rows that were upserted so the
 * caller can log / count.
 */
export async function snapshotRollingMetrics(
  day: string,
  windowDays = 30,
): Promise<MetricSnapshot[]> {
  const { rollingStats } = await import("./rollingMetrics.js");
  const pool = getCriticPool();
  const { rows } = await pool.query<{ bucket: Record<string, string> }>(
    `SELECT DISTINCT bucket FROM critic_metrics
      WHERE metric = 'daily_pnl_pips'
        AND day >= ($1::date - ($2::int || ' days')::interval)
        AND day <= $1::date`,
    [day, windowDays],
  );

  const out: MetricSnapshot[] = [];
  for (const r of rows) {
    const series = await loadMetricSeries("daily_pnl_pips", r.bucket, windowDays);
    if (series.length === 0) continue;
    const stats = rollingStats(series.map((p) => p.value));
    if (stats.n === 0) continue;
    const push = (metric: string, value: number) =>
      out.push({ day, metric, bucket: r.bucket, value: round(value), n: stats.n });
    push(`sharpe_${windowDays}d`, stats.sharpe);
    push(`sortino_${windowDays}d`, stats.sortino);
    push(`calmar_${windowDays}d`, stats.calmar);
    push(`ulcer_${windowDays}d`, stats.ulcerIndex);
    push(`max_consec_losses_${windowDays}d`, stats.maxConsecutiveLosses);
    push(`max_drawdown_${windowDays}d`, stats.maxDrawdown);
  }

  await upsertMetrics(out);
  return out;
}
