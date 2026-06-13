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
  RecentRejection,
  RrCeilingByZone,
} from "../../worker/rrSupport.js";
import type {
  AccountState,
  BreakerState,
  EvidenceRef,
  PipelineResultSummary,
  PrecomputedRisk,
} from "../../prompts/tradingAgent.user.js";
import type { MarketContextBlock } from "./marketContextBlock.js";
export type { MarketContextBlock } from "./marketContextBlock.js";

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
  /** Optional raw lifecycle status (armed/triggered_open/closed/expired/cancelled). Helps the LLM distinguish closed from open without re-deriving from outcome. */
  status?: string;
  /** Optional clientSetupId so the LLM can cross-reference this against narrative it may produce. */
  clientSetupId?: string | null;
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
  /**
   * T15 (2026-05-21) — live status projection.
   * T19 (2026-05-22) — gated on actual fill: in-trade metrics
   * (`unrealizedR`/`mfeR`/`maeR`/`pctToTarget`/`breached.target`) are
   * forced to 0/null when `triggered === false`. Armed rows expose
   * `distanceToEntryR` + `entrySideTouched` so the LLM can reason
   * about pre-fill state without being told the pending order is in
   * profit.
   */
  liveStatus?: {
    triggered: boolean;
    currentSpot: number;
    distanceToEntryR: number;
    entrySideTouched: boolean;
    unrealizedR: number;
    mfeR: number;
    maeR: number;
    barsSinceArm: number;
    /** F-4 (2026-06-05) — minutes/bars since FILL + management gate.
     *  `mgmtEligible` is false until >=2 bars AND >=2 min since fill (and
     *  always false for armed rows): the LLM must not apply MFE-giveback
     *  closes, BE trails, or partials while it is false. */
    minutesSinceTrigger: number | null;
    barsSinceTrigger: number | null;
    mgmtEligible: boolean;
    pctToStop: number;
    pctToTarget: number | null;
    breached: { stop: boolean; target: boolean };
    staleness: "fresh" | "aging" | "stale";
    ageMinutes: number;
    /** P0.2 #5: (current_sl - entry) * dirSign / entryRiskDistance.
     *  >0 means trail has locked in profit; 0 when not triggered.
     *  Distinct from `unrealizedR` — never overload onto realized_r. */
    trailLockedR: number;
  } | null;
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
 * Daily-review (2026-05-16): per-symbol mistake-class history.
 * Sourced from setup_postmortems.mistakes_json over a recent window.
 * The agent reads `recurringMistakes[]` to know its own loss patterns
 * on this symbol — so it can self-filter rather than be hard-blocked.
 */
export interface RecurringMistakeStat {
  class: string;
  losses: number;
  wins: number;
  netR: number;
  lastSeen: string;
}
export interface SelfHistory {
  /** Lookback window in days used to compute the stats. */
  windowDays: number;
  /** Top recurring mistake classes for this symbol, occurrence DESC. */
  recurringMistakes: RecurringMistakeStat[];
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
    /** 2026-05-31: HTF range position (premium/equilibrium/discount) mirrored from
     *  `marketContext.range` so the LLM sees range bias alongside the trend bias.
     *  Forensic motivation: BTC/USD S557 lost long in premium because rangePosition
     *  wasn't surfaced at the htfBias layer the agent reads first. */
    rangePosition: "premium" | "equilibrium" | "discount" | null;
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
  /** R1 (2026-05-14): last-N rejections from the persistence guards so the
   *  LLM stops repeating the same low-RR / tight-stop / wrong-direction
   *  geometry tick after tick. Sourced from Redis ring buffer
   *  `setup_rejections:recent`, filtered to this symbol. */
  recentRejections?: RecentRejection[];
  /** R2 (2026-05-14): per-zone maximum-achievable RR pre-computed from
   *  the evidence pool + HTF swings. The LLM should pick a zone whose
   *  `rrCeiling >= profile.rrFloor` rather than discovering the math at
   *  arming time. */
  rrCeilingByZone?: RrCeilingByZone[];
  /** R6 (2026-05-14): the session-adjusted MIN_RR floor the persistence
   *  layer will actually enforce this tick (may differ from
   *  `cfg.MIN_RR` during high-volume sessions). The LLM should treat
   *  this — not `profile.rrFloor` — as the hard reject threshold. */
  effectiveMinRr?: number;
  /** R7 (2026-05-14): the *best structural RR ceiling* across all
   *  pre-computed `rrCeilingByZone[]`. When < `effectiveMinRr` the gate
   *  uses an adaptive floor (down to `absoluteRrFloor`) and applies
   *  proportional sizing — the LLM should arm at the ceiling rather
   *  than abort. `null` when the bundle has no zones. */
  structuralRrCeiling?: number | null;
  /** R7 (2026-05-14): hard absolute RR floor — below this, the gate
   *  always rejects no matter how thin the structural ceiling is. The
   *  LLM should stand aside (return empty arrays) when the structural
   *  ceiling falls beneath this value. */
  absoluteRrFloor?: number;
  /** Daily-review (2026-05-16): per-symbol mistake-class history so the
   *  agent can self-filter the patterns it has historically lost on
   *  instead of being hard-blocked at the persistence layer. */
  selfHistory?: SelfHistory;
  /** Pre-trade situational awareness (2026-05-16): session phase, daily
   *  range usage, HTF range premium/discount, key institutional levels,
   *  liquidity-pool map, momentum (RSI/VWAP), and today's session P&L on
   *  this symbol. The agent is expected to consult these BEFORE arming
   *  any setup. See marketContextBlock.ts. */
  marketContext?: MarketContextBlock;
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
  /** R1 — recent rejections for this symbol (already symbol-filtered). */
  recentRejections?: RecentRejection[];
  /** R2 — pre-computed per-zone RR ceilings. */
  rrCeilingByZone?: RrCeilingByZone[];
  /** R6 — session-adjusted MIN_RR enforced by the persistence layer. */
  effectiveMinRr?: number;
  /** R7 — best structural RR ceiling across all evidence zones. */
  structuralRrCeiling?: number | null;
  /** R7 — absolute floor below which we never trade. */
  absoluteRrFloor?: number;
  /** Self-history block (2026-05-16) — see InitialBundle.selfHistory. */
  selfHistory?: SelfHistory;
  /** Pre-trade market context block (2026-05-16) — see InitialBundle.marketContext. */
  marketContext?: MarketContextBlock;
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
          rangePosition: input.marketContext?.range?.position ?? null,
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
    recentRejections: input.recentRejections ?? [],
    rrCeilingByZone: input.rrCeilingByZone ?? [],
    effectiveMinRr: input.effectiveMinRr,
    structuralRrCeiling: input.structuralRrCeiling ?? null,
    absoluteRrFloor: input.absoluteRrFloor,
    selfHistory: input.selfHistory,
    marketContext: input.marketContext,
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
