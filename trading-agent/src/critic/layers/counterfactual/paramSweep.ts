/**
 * Layer C — Score-threshold parameter sweep (PURE).
 *
 * Given a set of WAL trade events (both completed and skipped with
 * forward-candle simulations), sweep a candidate `score_threshold` and
 * project what the aggregate outcome WOULD HAVE BEEN at each threshold.
 *
 * Signal:
 *   - Completed trade with `score >= threshold_alt` → still taken, use real outcome.
 *   - Completed trade with `score <  threshold_alt` → NOT taken (remove from PnL).
 *   - Skipped trade with `score >= threshold_alt` AND `nextCandles` present
 *     → simulate: direction + proposedEntry + next candles. Outcome =
 *       first candle that closes +/- 10 pips of entry; defaults to
 *       candle-0 close if no touch within the window. (Deliberately
 *       coarse — we're looking for *aggregate* signal, not backtest fidelity.)
 *
 * We emit a finding when a DIFFERENT threshold beats the current one by a
 * meaningful margin (default +2 expectancy pips per trade AND ≥ 10 sim trades).
 *
 * Design notes:
 *   - Pure: no I/O, no clock. All randomness comes from input.
 *   - The simulator is deliberately primitive so this module has no
 *     dependency on the trading-agent runtime. Layer C v2 can swap in the
 *     real pipeline by sourcing outcomes from `replayCtx`.
 */
import type {
  WalEvent,
  WalTradeCompleted,
  WalTradeSkipped,
} from "../../wal/types.js";
import { clusterSigLayerC } from "../../clustering/signature.js";
import type { InvariantRule } from "../invariants/rule.js";
import { pipSize } from "./pipSize.js";
import type { ReplayContext } from "./replay.js";

export interface SweepOptions {
  /** Step between threshold candidates. Default 0.05. */
  step?: number;
  /** Lowest candidate threshold. Default 0.3. */
  min?: number;
  /** Highest candidate threshold. Default 0.95. */
  max?: number;
  /** Current production threshold (for uplift comparison). Default 0.5. */
  current?: number;
  /**
   * Minimum sim-tradecount for a candidate threshold to be considered. Below
   * this we ignore the bucket to avoid spurious "optimal" thresholds. Default 10.
   */
  minTrades?: number;
  /** Minimum expectancy (pips) uplift to emit a finding. Default 2.0. */
  minUpliftPips?: number;
  /**
   * Take-profit / stop-loss distance in PIPS for simulating skipped trades.
   * Default 10 pips. Converted to price units per-event using the WAL
   * event's `symbol` (JPY crosses get 0.01, others 0.0001).
   */
  tpSlDistancePips?: number;
  /**
   * Optional higher-fidelity replay harness. When present and its
   * `resolveSkipped` returns a non-null outcome for an event, that
   * outcome is used instead of the built-in TP/SL candle walk.
   */
  replay?: ReplayContext;
  /**
   * Cap on candidate threshold count. The grid `[min, max]` step `step`
   * is truncated to at most `maxTrials` evenly-spaced values when this
   * cap is set. The current threshold is always preserved. H6 budget
   * control. Default Infinity.
   */
  maxTrials?: number;
  /**
   * Selection rule for `bestAltByExpectancy` (kept name for backwards
   * compat). "expectancy" picks the highest expectancyPips (current
   * default). "pareto" picks the largest-trades candidate on the
   * Pareto frontier whose expectancy is within `paretoExpectancyTolerance`
   * of the best. Default "expectancy".
   */
  selectBy?: "expectancy" | "pareto";
  /**
   * When `selectBy === "pareto"`, allow this much expectancy give-up
   * (in pips) versus the best to favour a higher-trade-count pick.
   * Default 0.5 pips.
   */
  paretoExpectancyTolerance?: number;
}

export interface ThresholdOutcome {
  threshold: number;
  trades: number;
  wins: number;
  winRate: number;
  totalPips: number;
  expectancyPips: number;
}

export interface SweepResult {
  current: number;
  candidates: ThresholdOutcome[];
  /** Pareto-frontier subset of `candidates` on (expectancyPips, trades). */
  paretoFrontier: ThresholdOutcome[];
  /**
   * The selected counterfactual. Despite the name, this respects
   * `SweepOptions.selectBy`: in `"pareto"` mode it may be a non-maximum
   * expectancy point that the frontier prefers for trade-count.
   */
  bestAltByExpectancy?: ThresholdOutcome;
  currentOutcome?: ThresholdOutcome;
  upliftPips: number;
  /** True when `maxTrials` truncated the candidate grid. */
  trialsTruncated?: boolean;
}

function isCompleted(e: WalEvent): e is WalTradeCompleted {
  return e.kind === "trade_completed";
}
function isSkipped(e: WalEvent): e is WalTradeSkipped {
  return e.kind === "trade_skipped";
}

/**
 * Simulate a single skipped trade over its captured `nextCandles`.
 * Returns `null` if we lack enough data to simulate.
 *
 * `tpSlDistancePips` is in pip units; the per-symbol pip size is derived
 * from the event itself so JPY crosses (0.01) and 4-dp majors (0.0001)
 * both get a correct price-unit TP/SL.
 */
export function simulateSkipped(
  s: WalTradeSkipped,
  tpSlDistancePips: number,
): { outcome: "win" | "loss"; pnlPips: number } | null {
  if (!s.nextCandles || s.nextCandles.length === 0) return null;
  if (s.proposedEntry == null || s.proposedDirection == null || s.proposedDirection === "none") return null;

  const ps = pipSize(s.symbol);
  const tpSlPrice = tpSlDistancePips * ps;
  const entry = s.proposedEntry;
  const dir = s.proposedDirection;
  const tp = dir === "long" ? entry + tpSlPrice : entry - tpSlPrice;
  const sl = dir === "long" ? entry - tpSlPrice : entry + tpSlPrice;

  for (const c of s.nextCandles) {
    if (dir === "long") {
      if (c.h >= tp) return { outcome: "win", pnlPips: tpSlDistancePips };
      if (c.l <= sl) return { outcome: "loss", pnlPips: -tpSlDistancePips };
    } else {
      if (c.l <= tp) return { outcome: "win", pnlPips: tpSlDistancePips };
      if (c.h >= sl) return { outcome: "loss", pnlPips: -tpSlDistancePips };
    }
  }
  // No touch → close at last candle's close.
  const last = s.nextCandles[s.nextCandles.length - 1];
  const exit = last.c;
  const pnl = dir === "long" ? exit - entry : entry - exit;
  return {
    outcome: pnl >= 0 ? "win" : "loss",
    pnlPips: pnl / ps,
  };
}

/**
 * Pure utility: compute the Pareto frontier of candidate outcomes maximised
 * jointly on (expectancyPips, trades). Returned in ascending-threshold order.
 *
 * A candidate `c` is dominated when some other candidate `d` has both
 * `d.expectancyPips >= c.expectancyPips` and `d.trades >= c.trades` with
 * strict inequality on at least one.
 */
export function paretoFrontier(candidates: ThresholdOutcome[]): ThresholdOutcome[] {
  const out: ThresholdOutcome[] = [];
  for (const c of candidates) {
    let dominated = false;
    for (const d of candidates) {
      if (d === c) continue;
      const ge = d.expectancyPips >= c.expectancyPips && d.trades >= c.trades;
      const strict = d.expectancyPips > c.expectancyPips || d.trades > c.trades;
      if (ge && strict) { dominated = true; break; }
    }
    if (!dominated) out.push(c);
  }
  out.sort((a, b) => a.threshold - b.threshold);
  return out;
}

/**
 * Pure sweep: for each candidate threshold, compute ThresholdOutcome.
 */
export function sweepScoreThreshold(events: WalEvent[], opts: SweepOptions = {}): SweepResult {
  const step = opts.step ?? 0.05;
  const min = opts.min ?? 0.3;
  const max = opts.max ?? 0.95;
  const current = opts.current ?? 0.5;
  const minTrades = opts.minTrades ?? 10;
  const tpSlPips = opts.tpSlDistancePips ?? 10;
  const maxTrials = opts.maxTrials ?? Infinity;
  const selectBy = opts.selectBy ?? "expectancy";
  const paretoTol = opts.paretoExpectancyTolerance ?? 0.5;

  const completed = events.filter(isCompleted);
  const skipped = events.filter(isSkipped);

  // Pre-simulate every skipped trade once (independent of threshold).
  const simmedSkipped: Array<{ score: number; pnlPips: number; outcome: "win" | "loss" }> = [];
  for (const s of skipped) {
    if (s.score == null) continue;
    const replayed = opts.replay?.resolveSkipped(s) ?? null;
    const sim = replayed ?? simulateSkipped(s, tpSlPips);
    if (!sim) continue;
    simmedSkipped.push({ score: s.score, ...sim });
  }

  // Build the candidate threshold grid, optionally down-sampled to `maxTrials`.
  let thresholds: number[] = [];
  for (let t = min; t <= max + 1e-9; t += step) thresholds.push(Number(t.toFixed(4)));
  let trialsTruncated = false;
  if (Number.isFinite(maxTrials) && thresholds.length > (maxTrials as number)) {
    trialsTruncated = true;
    const stride = thresholds.length / (maxTrials as number);
    const downsampled: number[] = [];
    for (let i = 0; i < (maxTrials as number); i++) {
      downsampled.push(thresholds[Math.min(thresholds.length - 1, Math.floor(i * stride))]);
    }
    thresholds = downsampled;
  }
  // Ensure the current threshold is in the candidate set so callers can
  // always find `currentOutcome` even if it doesn't fall on `step`.
  if (!thresholds.some((t) => Math.abs(t - current) < 1e-9)) thresholds.push(current);
  thresholds.sort((a, b) => a - b);

  const candidates: ThresholdOutcome[] = [];
  for (const th of thresholds) {
    let trades = 0, wins = 0, pips = 0;
    for (const c of completed) {
      if (c.score < th) continue;
      trades += 1;
      if (c.outcome === "win") wins += 1;
      pips += c.pnlPips;
    }
    for (const s of simmedSkipped) {
      if (s.score < th) continue;
      trades += 1;
      if (s.outcome === "win") wins += 1;
      pips += s.pnlPips;
    }
    candidates.push({
      threshold: th,
      trades,
      wins,
      winRate: trades > 0 ? wins / trades : 0,
      totalPips: Number(pips.toFixed(2)),
      expectancyPips: trades > 0 ? Number((pips / trades).toFixed(3)) : 0,
    });
  }

  const currentOutcome = candidates.find((c) => Math.abs(c.threshold - current) < 1e-9);
  const eligible = candidates.filter((c) => c.trades >= minTrades);
  const frontier = paretoFrontier(eligible);

  let best: ThresholdOutcome | undefined;
  if (selectBy === "pareto" && frontier.length > 0) {
    // Among the frontier, pick the highest-trades candidate whose
    // expectancy is within `paretoTol` of the maximum expectancy.
    const maxExp = frontier.reduce((m, c) => Math.max(m, c.expectancyPips), -Infinity);
    const acceptable = frontier.filter((c) => c.expectancyPips >= maxExp - paretoTol);
    acceptable.sort((a, b) => b.trades - a.trades || b.expectancyPips - a.expectancyPips);
    best = acceptable[0];
  } else {
    const ranked = eligible.slice().sort((a, b) => b.expectancyPips - a.expectancyPips);
    best = ranked[0];
  }

  const uplift = (best && currentOutcome)
    ? best.expectancyPips - currentOutcome.expectancyPips
    : 0;

  return {
    current,
    candidates,
    paretoFrontier: frontier,
    bestAltByExpectancy: best,
    currentOutcome,
    upliftPips: Number(uplift.toFixed(3)),
    trialsTruncated,
  };
}

/** Layer C rule helper: produces an InvariantRule-compatible finding. */
export function buildSweepFinding(
  result: SweepResult,
  bucket: Record<string, string>,
  opts: SweepOptions = {},
): ReturnType<InvariantRule["detect"]>[number] | null {
  const minUplift = opts.minUpliftPips ?? 2.0;
  if (!result.bestAltByExpectancy || !result.currentOutcome) return null;
  if (result.upliftPips < minUplift) return null;
  if (Math.abs(result.bestAltByExpectancy.threshold - result.current) < 1e-9) return null;

  const b = result.bestAltByExpectancy;
  const cur = result.currentOutcome;
  return {
    ruleId: "score_threshold_sweep",
    title: "Score threshold sweep reveals better expectancy",
    oneLine:
      `score_threshold ${b.threshold.toFixed(2)} beats ${cur.threshold.toFixed(2)} ` +
      `by ${result.upliftPips.toFixed(2)} pips/trade`,
    detailed:
      `At current threshold ${cur.threshold.toFixed(2)}: ${cur.trades} trades, ` +
      `win-rate ${(cur.winRate * 100).toFixed(1)}%, expectancy ${cur.expectancyPips.toFixed(2)} pips.\n` +
      `At candidate threshold ${b.threshold.toFixed(2)}: ${b.trades} trades, ` +
      `win-rate ${(b.winRate * 100).toFixed(1)}%, expectancy ${b.expectancyPips.toFixed(2)} pips.\n` +
      `Uplift of ${result.upliftPips.toFixed(2)} pips/trade on ${b.trades} simulated trades. ` +
      `Consider rolling the threshold forward on a protected fraction of traffic to confirm.`,
    severity: "medium",
    codePointers: [
      {
        file: "src/critic/layers/counterfactual/paramSweep.ts",
        symbol_name: "sweepScoreThreshold",
        line_start: 1,
        line_end: 1,
      },
    ],
    acceptanceCriteria: [
      {
        label: "Rolling replay",
        command:
          `Re-run Layer C weekly; confirm uplift persists on rolling windows`,
        expect:
          `expectancy(alt) - expectancy(current) ≥ ${minUplift} pips for ≥ 3 weeks`,
      },
    ],
    clusterSig: clusterSigLayerC({ parameter: "score_threshold", bucket }),
    extra: {
      current: cur,
      best: b,
      upliftPips: result.upliftPips,
    },
  };
}
