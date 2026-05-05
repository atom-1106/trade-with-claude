/**
 * Initial context bundle for the LLM-led agent (atlas.v2).
 *
 * Built once per tick *before* the model is called. Acts as a head-start —
 * pre-computed HTF/MTF/LTF technical snapshots, deterministic verdict (panic
 * floor), recent setups, account & risk state. The LLM still has full tool
 * flexibility; the bundle just removes the need to re-derive obvious things
 * on every tick.
 *
 * Design contracts:
 *   - Pure: deterministic for a given input snapshot.
 *   - Safe to truncate: the trim() helper drops layers in priority order
 *     (LTF candles → MTF order blocks → HTF S/R) but never the summary
 *     gates or panic floor.
 *   - JSON-serialisable end-to-end so it can be embedded in the first
 *     model turn verbatim.
 */

import type { OHLC, Timeframe } from "../../types.js";
import type { HTFContext } from "../../workflow/htfContext.js";
import { identifySwingPoints } from "../../tools/structure/identifySwingPoints.js";
import type {
  AccountState,
  BreakerState,
  EvidenceRef,
  PipelineResultSummary,
  PrecomputedRisk,
} from "../../prompts/tradingAgent.user.js";

/** Tag for the layer a candle slice belongs to. */
export type BundleTfLayer = "HTF" | "MTF" | "LTF";

export interface BundleTimeframeSlice {
  layer: BundleTfLayer;
  timeframe: Timeframe;
  /** Last N candles tail. May be trimmed by trimBundleForBudget. */
  candles: OHLC[];
  /** True if `candles` was truncated from a longer original. */
  truncated: boolean;
  /** Candle count BEFORE any truncation. */
  originalCount: number;
}

export interface RecentSetupRef {
  id: number | string;
  symbol: string;
  ts: string;
  direction: "long" | "short";
  grade: string | null;
  outcome: "won" | "lost" | "expired" | "pending" | "cancelled" | null;
}

/**
 * Phase 2.5a item 11 — active watchlist entry surfaced to the agent so it
 * always sees its own armed/triggered-open setups before deciding whether
 * to mutate, leave alone, or arm new ones. Sourced from
 * `listActiveAtlasWatchlist` (filters by `setups.status` and excludes
 * post-mortem'd rows).
 */
export interface ActiveWatchlistSetup {
  id: number;
  symbol: string;
  ts: string;
  status: "armed" | "triggered_open";
  direction: string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  rr: number | null;
  clientSetupId: string | null;
  trigger: unknown;
  expiresAt: string | null;
  rationale: string | null;
}

export interface PanicFloor {
  /** Deterministic verdict from the existing pipeline. The LLM may diverge,
   *  but BLOCK from this floor must never be silently overridden — the
   *  envelope explicit-override rules apply. */
  verdict: PipelineResultSummary["finalVerdict"];
  /** Tripped breakers from the deterministic risk gate. */
  breakers: BreakerState[];
  /** Computed risk parameters (entry/SL/TP/sizing) the model may adopt verbatim. */
  risk: PrecomputedRisk;
}

/**
 * Top-level volatility/spread snapshot. Promoted out of the opaque
 * `evidence[]` array so the LLM cannot miss it. Drives the
 * `minStopDistance` floor that prevents noise-stop-out setups
 * (Improvement Backlog issue: stop_too_tight + atr_missing +
 * spread_state_missing).
 */
export interface VolatilityBlock {
  /** LTF Average True Range (Wilder, period=14) in price units. */
  ltfAtr: number;
  /** Same, expressed in pips (instrument-aware). */
  ltfAtrPips: number;
  /** ATR percentile inside its rolling history (0–100). */
  ltfAtrPercentile: number;
  /** Volatility regime label derived from percentile. */
  regime: "squeeze" | "normal" | "expansion";
  /** Most recent observed spread (price units), if known. */
  currentSpread: number | null;
  /** Trailing average spread (price units), if known. */
  averageSpread: number | null;
  /** True iff `currentSpread > 1.5 × averageSpread` (and both > 0). */
  spreadWidening: boolean;
  /**
   * Recommended **minimum** distance between entry and stopLoss in price
   * units. Computed as `max((currentSpread || avg) × 3, 0.5 × ltfAtr)`.
   * The agent MUST respect this; the persistence layer rejects setups
   * whose `abs(entry - stopLoss) < minStopDistance`.
   */
  minStopDistance: number;
  /** Same value expressed in pips for human-readable rationale. */
  minStopPips: number;
}

export interface InitialBundle {
  schemaVersion: "atlas.bundle.v1";
  symbol: string;
  builtAt: string;
  /** UTC date string (YYYY-MM-DD) — useful for date-aware prompts. */
  utcDate: string;
  profile: {
    name: string;
    riskPercent: number;
    maxOpenPositions?: number;
    /** LLM-facing: explicit entry timeframe so the model doesn't have to infer. */
    entryTimeframe?: string;
    /** LLM-facing: HTF timeframes used for bias context. */
    htfTimeframes?: string[];
    /** LLM-facing: trading style hint (scalp | intraday | swing | position). */
    style?: "scalp" | "intraday" | "swing" | "position";
    /** LLM-facing: realistic hold-time window in minutes [min, max]. */
    expectedHoldMinutes?: [number, number];
    /** LLM-facing: profile-specific RR floor for armed setups. */
    rrFloor?: number;
    /** LLM-facing: default expiresAt horizon in hours. */
    expiryHoursDefault?: number;
  };
  htfBias?: {
    bias: HTFContext["bias"];
    strength: HTFContext["strength"];
    alignment: HTFContext["alignment"];
    tradableDirections: HTFContext["tradableDirections"];
    exhaustion: boolean;
    bias4h: string;
    bias1h: string;
    /** Top HTF swing-high price levels (4h major swings, nearest-to-price first). */
    keySwingHighs: number[];
    /** Top HTF swing-low price levels (4h major swings, nearest-to-price first). */
    keySwingLows: number[];
  };
  /** Stratified candle slices: HTF (1d/4h), MTF (1h/30m), LTF (15m/5m/1m). */
  layers: BundleTimeframeSlice[];
  account: AccountState;
  panicFloor: PanicFloor;
  /** Top-level volatility snapshot (see VolatilityBlock). Optional only
   *  for backwards-compat with bundles built before the field existed. */
  volatility?: VolatilityBlock;
  /** Compact evidence ids the deterministic pipeline already established;
   *  the LLM may reference these by id when arguing for a setup. */
  evidence: EvidenceRef[];
  recentSetups: RecentSetupRef[];
  /** Phase 2.5a: still-in-play atlas setups for this symbol (status-filtered). */
  activeWatchlist: ActiveWatchlistSetup[];
  /** Truthy when trimBundleForBudget removed entries to fit a token budget. */
  trimmed: boolean;
  /** Notes about what was dropped during trimming, in order of removal. */
  trimNotes: string[];
}

/** Classify a timeframe into HTF / MTF / LTF layer. */
export function classifyLayer(tf: Timeframe): BundleTfLayer {
  switch (tf) {
    case "1day":
    case "4h":
      return "HTF";
    case "1h":
    case "30min":
      return "MTF";
    case "15min":
    case "5min":
    case "1min":
      return "LTF";
    default:
      return "MTF";
  }
}

export interface BuildBundleInput {
  symbol: string;
  builtAt?: Date;
  profile: {
    name: string;
    riskPercent: number;
    maxOpenPositions?: number;
    /** LLM-facing optional fields — see InitialBundle.profile. */
    entryTimeframe?: string;
    htfTimeframes?: string[];
    style?: "scalp" | "intraday" | "swing" | "position";
    expectedHoldMinutes?: [number, number];
    rrFloor?: number;
    expiryHoursDefault?: number;
  };
  htfContext?: HTFContext;
  /** Map of timeframe → tail candles already hydrated by the worker. */
  candlesByTf: Partial<Record<Timeframe, OHLC[]>>;
  account: AccountState;
  pipeline: PipelineResultSummary;
  risk: PrecomputedRisk;
  breakers: BreakerState[];
  evidence: EvidenceRef[];
  recentSetups?: RecentSetupRef[];
  activeWatchlist?: ActiveWatchlistSetup[];
  /** Optional pre-computed volatility block. When omitted the bundle
   *  exposes no `volatility` field and the persistence guardrail is
   *  bypassed (legacy fallback). */
  volatility?: VolatilityBlock;
}

/** Pretty-stable timeframe ordering for layer slices. */
const TF_ORDER: Timeframe[] = ["1day", "4h", "1h", "30min", "15min", "5min", "1min"];

/**
 * Phase B fix for `htf_swing_levels_missing` (Improvement Backlog).
 * Computes top HTF swing-high and swing-low **price levels** so the LLM
 * sees concrete numbers instead of having to re-derive them from the
 * raw 4h candle slice each tick. Prefers 4h major swings; falls back to
 * 1h then to whatever HTF candles are present. Up to 3 highs + 3 lows,
 * deduplicated and ordered by proximity to the most recent close.
 */
function computeKeySwingLevels(
  _htf: HTFContext,
  candlesByTf: Partial<Record<Timeframe, OHLC[]>>,
): { keySwingHighs: number[]; keySwingLows: number[] } {
  const candidates: Array<{ tf: Timeframe; candles: OHLC[] }> = [];
  if (candlesByTf["4h"]?.length) candidates.push({ tf: "4h", candles: candlesByTf["4h"]! });
  if (candlesByTf["1h"]?.length) candidates.push({ tf: "1h", candles: candlesByTf["1h"]! });

  if (candidates.length === 0) return { keySwingHighs: [], keySwingLows: [] };

  const { tf, candles } = candidates[0];
  if (candles.length < 7) return { keySwingHighs: [], keySwingLows: [] };

  let highs: number[] = [];
  let lows: number[] = [];
  try {
    const result = identifySwingPoints({ candles, timeframe: tf, strength: 3, classifySwingType: true });
    const pool = result.majorSwings.length >= 4 ? result.majorSwings : result.swings;
    highs = pool.filter((s) => s.type === "swing_high").map((s) => s.price);
    lows = pool.filter((s) => s.type === "swing_low").map((s) => s.price);
  } catch {
    return { keySwingHighs: [], keySwingLows: [] };
  }

  const lastClose = candles[candles.length - 1].close;
  const dedupe = (arr: number[]): number[] => Array.from(new Set(arr.map((n) => Math.round(n * 1e5) / 1e5)));
  const byProximity = (a: number, b: number): number => Math.abs(a - lastClose) - Math.abs(b - lastClose);

  return {
    keySwingHighs: dedupe(highs).sort(byProximity).slice(0, 3),
    keySwingLows: dedupe(lows).sort(byProximity).slice(0, 3),
  };
}

export function buildInitialBundle(input: BuildBundleInput): InitialBundle {
  const builtAt = input.builtAt ?? new Date();
  const layers: BundleTimeframeSlice[] = [];
  for (const tf of TF_ORDER) {
    const candles = input.candlesByTf[tf];
    if (!candles || candles.length === 0) continue;
    layers.push({
      layer: classifyLayer(tf),
      timeframe: tf,
      candles,
      truncated: false,
      originalCount: candles.length,
    });
  }

  return {
    schemaVersion: "atlas.bundle.v1",
    symbol: input.symbol,
    builtAt: builtAt.toISOString(),
    utcDate: builtAt.toISOString().slice(0, 10),
    profile: input.profile,
    htfBias: input.htfContext
      ? {
          bias: input.htfContext.bias,
          strength: input.htfContext.strength,
          alignment: input.htfContext.alignment,
          tradableDirections: input.htfContext.tradableDirections,
          exhaustion: input.htfContext.exhaustion,
          bias4h: input.htfContext.bias4h,
          bias1h: input.htfContext.bias1h,
          ...computeKeySwingLevels(input.htfContext, input.candlesByTf),
        }
      : undefined,
    layers,
    account: input.account,
    panicFloor: {
      verdict: input.pipeline.finalVerdict,
      breakers: input.breakers,
      risk: input.risk,
    },
    volatility: input.volatility,
    evidence: input.evidence,
    recentSetups: input.recentSetups ?? [],
    activeWatchlist: input.activeWatchlist ?? [],
    trimmed: false,
    trimNotes: [],
  };
}

/** Approximate JSON-byte size; cheap proxy for token budget. */
export function approximateBundleBytes(b: InitialBundle): number {
  return JSON.stringify(b).length;
}

/**
 * Trim layers in priority order (LTF candles first → MTF → HTF) until the
 * serialised bundle fits within `maxBytes`. Never touches summary gates,
 * panic floor, or evidence — those are non-negotiable.
 *
 * Returns a new bundle (does not mutate input).
 */
export function trimBundleForBudget(b: InitialBundle, maxBytes: number): InitialBundle {
  if (approximateBundleBytes(b) <= maxBytes) return b;

  const next: InitialBundle = {
    ...b,
    layers: b.layers.map((l) => ({ ...l, candles: [...l.candles] })),
    trimNotes: [...b.trimNotes],
    trimmed: b.trimmed,
  };

  // Trim order: LTF first (most volatile, least HTF value), then MTF, then HTF.
  // Within a layer, halve candle count repeatedly until either the budget is
  // met or we hit a floor of 20 candles per slice.
  const order: BundleTfLayer[] = ["LTF", "MTF", "HTF"];
  const FLOOR = 20;

  for (const layer of order) {
    while (approximateBundleBytes(next) > maxBytes) {
      const slice = next.layers
        .filter((l) => l.layer === layer)
        .sort((a, b2) => b2.candles.length - a.candles.length)[0];
      if (!slice || slice.candles.length <= FLOOR) break;
      const targetLen = Math.max(FLOOR, Math.floor(slice.candles.length / 2));
      const dropped = slice.candles.length - targetLen;
      slice.candles = slice.candles.slice(-targetLen);
      slice.truncated = true;
      next.trimmed = true;
      next.trimNotes.push(
        `trimmed ${slice.timeframe} (${layer}): -${dropped} candles → ${targetLen}`,
      );
    }
    if (approximateBundleBytes(next) <= maxBytes) break;
  }

  // Last-resort: drop entire LTF layers if still too large.
  if (approximateBundleBytes(next) > maxBytes) {
    const before = next.layers.length;
    next.layers = next.layers.filter((l) => l.layer !== "LTF");
    if (next.layers.length < before) {
      next.trimmed = true;
      next.trimNotes.push(`dropped all LTF layers (${before - next.layers.length} removed)`);
    }
  }

  return next;
}
