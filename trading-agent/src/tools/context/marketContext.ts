/**
 * MarketContext — regime-adaptive parameter source.
 *
 * Most professional trading systems make threshold decisions in units of
 * recent volatility (ATR), not fixed pip counts. A 5-pip "marginal" break
 * on EURUSD during Asian session (ATR ≈ 8 pips) is meaningful; the same
 * 5 pips on GBPJPY during London open (ATR ≈ 40 pips) is noise.
 *
 * MarketContext bundles the volatility/session/regime facts every tool
 * needs, computed once per pipeline tick and threaded through to consumers.
 *
 * Tools accept `ctx?: MarketContext` and use ATR-relative defaults when
 * provided; otherwise fall back to legacy hardcoded values for backward
 * compatibility with callers that haven't adopted ctx yet.
 */

import type { OHLC, SessionQuality } from "../../types.js";
import { calculateATR } from "../momentum/calculateATR.js";
import { getPipSize } from "../../utils.js";

export type VolatilityRegime = "squeeze" | "normal" | "expansion";

export interface MarketContext {
  symbol: string;
  pipSize: number;
  /** Current ATR in pips (Wilder, period=14 by default). */
  atrPips: number;
  /** Current ATR as a price-units value. */
  atr: number;
  /** 0–100. Where current ATR sits in its rolling history. */
  volatilityPercentile: number;
  /** Coarse classification derived from `volatilityPercentile`. */
  regime: VolatilityRegime;
  /** Trading session at the time `ctx` was built. */
  sessionQuality: SessionQuality;
}

export interface BuildMarketContextInput {
  symbol: string;
  candles: OHLC[];
  atrPeriod?: number;
  sessionQuality?: SessionQuality;
}

/**
 * Build a MarketContext from a candle window.
 *
 * Caller should pass the SAME candle window the downstream tools operate on
 * (typically LTF — 5m or 15m). Returns a context with `atrPips=0` &
 * `volatilityPercentile=50` if there isn't enough data; consumers must
 * tolerate that and fall back to defaults.
 */
export function buildMarketContext(input: BuildMarketContextInput): MarketContext {
  const { symbol, candles, atrPeriod = 14, sessionQuality = "acceptable" } = input;
  const pipSize = getPipSize(symbol);

  const atr = calculateATR({ candles, period: atrPeriod, symbol });

  const volatilityPercentile = atr.percentile;
  let regime: VolatilityRegime;
  if (volatilityPercentile <= 25) regime = "squeeze";
  else if (volatilityPercentile >= 75) regime = "expansion";
  else regime = "normal";

  return {
    symbol,
    pipSize,
    atrPips: atr.atrPips,
    atr: atr.atr,
    volatilityPercentile,
    regime,
    sessionQuality,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers — derive specific thresholds from a context. Centralising these
// keeps the "magic multiplier" knowledge in one place rather than scattering
// `ctx.atrPips * 0.15` throughout 30 files.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pip distance below which a structure break should be treated as marginal
 * (likely inducement). Roughly 15% of one ATR — 4.5 pips on a 30-pip ATR
 * regime, but only 1.2 pips when ATR collapses to 8 pips.
 */
export function marginalBreakPips(ctx: MarketContext, fallback = 3): number {
  if (ctx.atrPips <= 0) return fallback;
  return Math.max(1, ctx.atrPips * 0.15);
}

/**
 * Confluence clustering tolerance — how close two signals must be before
 * they're treated as the same level. Default is ~25% of ATR.
 */
export function confluenceTolerancePips(ctx: MarketContext, fallback = 10): number {
  if (ctx.atrPips <= 0) return fallback;
  return Math.max(2, ctx.atrPips * 0.25);
}

/**
 * Minimum FVG size to be considered tradable (filters intrabar noise).
 * Default is ~5% of ATR with a 1-pip floor.
 */
export function fvgMinSizePips(ctx: MarketContext, fallback = 1): number {
  if (ctx.atrPips <= 0) return fallback;
  return Math.max(1, Math.ceil(ctx.atrPips * 0.05));
}

/**
 * Equal-high/equal-low tolerance for liquidity pool detection.
 * Default is ~10% of ATR.
 */
export function liquidityPoolTolerancePips(ctx: MarketContext, fallback = 3): number {
  if (ctx.atrPips <= 0) return fallback;
  return Math.max(1, Math.ceil(ctx.atrPips * 0.1));
}

/**
 * Acceptable wick tolerance when a broken level is retested.
 * Default is ~20% of ATR.
 */
export function retestTolerancePips(ctx: MarketContext, fallback = 5): number {
  if (ctx.atrPips <= 0) return fallback;
  return Math.max(2, ctx.atrPips * 0.2);
}

/**
 * Maximum "clear path" distance a target can be before we consider the path
 * suspiciously empty (likely missing zones). Default is ~5× ATR.
 */
export function maxClearPathPips(ctx: MarketContext, fallback = 50): number {
  if (ctx.atrPips <= 0) return fallback;
  return Math.max(20, ctx.atrPips * 5);
}

/**
 * SL buffer beyond a zone edge (price-units, not pips).
 * Default is ~30% of ATR — wider in expansion, tighter in squeeze.
 */
export function slBufferPrice(ctx: MarketContext, fallbackPrice: number): number {
  if (ctx.atr <= 0) return fallbackPrice;
  // Range: 0.20 ATR (squeeze) → 0.40 ATR (expansion)
  const mult = 0.2 + (ctx.volatilityPercentile / 100) * 0.2;
  return ctx.atr * mult;
}

/**
 * ATR-multiple at which a directional run is considered "overextended"
 * (entries chase price). In a squeeze regime moves are smaller, so 2.5×ATR
 * already feels stretched; in expansion regimes runs of 4×ATR are routine.
 */
export function overextendedAtrMultiple(ctx: MarketContext, fallback = 3): number {
  if (ctx.atrPips <= 0) return fallback;
  // squeeze (pct=0)   → 2.5
  // normal  (pct=50)  → 3.0
  // expansion (pct=100) → 3.5
  return 2.5 + (ctx.volatilityPercentile / 100) * 1.0;
}

/**
 * ATR-multiple beyond which we say "price is chasing — do not enter".
 * One full ATR wider than `overextendedAtrMultiple`.
 */
export function chasingAtrMultiple(ctx: MarketContext, fallback = 4): number {
  if (ctx.atrPips <= 0) return fallback;
  return overextendedAtrMultiple(ctx) + 1.0;
}

/**
 * Single-candle TR multiple that should be treated as a news spike (one
 * candle "abnormal volatility" event). Default is 5×ATR; in low-vol regimes
 * a 3.5×ATR candle is already news-driven, while in expansion 6×ATR is the
 * realistic floor (otherwise we'd flag every London open as a news spike).
 */
export function newsSpikeAtrMultiple(ctx: MarketContext, fallback = 5): number {
  if (ctx.atrPips <= 0) return fallback;
  return 3.5 + (ctx.volatilityPercentile / 100) * 2.5;
}

/**
 * Per-candle TR multiple inside a flash-crash run (3+ consecutive same-side
 * candles each above this multiple). Slightly tighter than `newsSpike`.
 */
export function flashCrashAtrMultiple(ctx: MarketContext, fallback = 3): number {
  if (ctx.atrPips <= 0) return fallback;
  return 2.0 + (ctx.volatilityPercentile / 100) * 2.0;
}

/**
 * Volume-ratio threshold above which we call a candle a volume "climax"
 * (price exhaustion / institutional fill). Default 3.0×; expansion regimes
 * raise the bar (4.0×) and squeeze regimes lower it (2.5×).
 */
export function volumeClimaxRatio(ctx: MarketContext, fallback = 3.0): number {
  if (ctx.atrPips <= 0) return fallback;
  return 2.5 + (ctx.volatilityPercentile / 100) * 1.5;
}

/**
 * Volume-ratio threshold below which we call the market "dried up" (no
 * participation). Default 0.5×; in expansion regimes the bar is harsher (0.4)
 * because even quiet pockets carry more flow.
 */
export function volumeDryUpRatio(ctx: MarketContext, fallback = 0.5): number {
  if (ctx.atrPips <= 0) return fallback;
  return 0.6 - (ctx.volatilityPercentile / 100) * 0.2;
}

/**
 * Maximum penetration (in pips) for a failed-breakout pattern to qualify as
 * grade "A" (clean wick, small overshoot). Default ~30% of ATR with a 5-pip
 * floor — a 10-pip wick on a 20-pip-ATR market is huge, but on a 60-pip-ATR
 * market it's a routine probe and should still grade A.
 */
export function failedBreakoutMaxPenetrationPips(ctx: MarketContext, fallback = 10): number {
  if (ctx.atrPips <= 0) return fallback;
  return Math.max(5, ctx.atrPips * 0.3);
}

/**
 * Pip distance below which a path to target is "obstructed" (some blockers
 * present but not too far). Default ~2× ATR with a 10-pip floor. Used in
 * conjunction with `maxClearPathPips` (~5× ATR) for the "clear" cutoff.
 */
export function obstructedPathPips(ctx: MarketContext, fallback = 20): number {
  if (ctx.atrPips <= 0) return fallback;
  return Math.max(10, ctx.atrPips * 2);
}
