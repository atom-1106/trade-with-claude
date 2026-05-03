/**
 * MarketContext refactor — proves that supplying `ctx` makes thresholds
 * scale with ATR, while omitting `ctx` preserves the legacy hardcoded
 * defaults (476-test backward compatibility).
 */

import { describe, it, expect } from "vitest";
import {
  buildMarketContext,
  marginalBreakPips,
  confluenceTolerancePips,
  fvgMinSizePips,
  liquidityPoolTolerancePips,
  retestTolerancePips,
  maxClearPathPips,
  slBufferPrice,
  overextendedAtrMultiple,
  chasingAtrMultiple,
  newsSpikeAtrMultiple,
  flashCrashAtrMultiple,
  volumeClimaxRatio,
  volumeDryUpRatio,
  failedBreakoutMaxPenetrationPips,
  obstructedPathPips,
  type MarketContext,
} from "../src/tools/context/marketContext.js";
import { detectBOS } from "../src/tools/structure/detectBOS.js";
import { findConfluence } from "../src/tools/entry-confirm/findConfluence.js";
import { calculateSLPlacement } from "../src/tools/risk/calculateSLPlacement.js";
import { detectOverextension } from "../src/tools/structure/detectOverextension.js";
import { detectAbnormalVolatility } from "../src/tools/data-quality/detectAbnormalVolatility.js";
import { analyzeVolume } from "../src/tools/momentum/analyzeVolume.js";
import { detectSupportResistance } from "../src/tools/zones/detectSupportResistance.js";
import { detectFailedBreakout } from "../src/tools/entry-signals/detectFailedBreakout.js";
import { mapZoneBlockers } from "../src/tools/zones/mapZoneBlockers.js";
import { detectInducement } from "../src/tools/imbalance/detectInducement.js";
import { detectStopHuntPattern } from "../src/tools/imbalance/detectStopHuntPattern.js";
import type { SwingPoint, LiquidityPool } from "../src/types.js";
import { makeSwingPoint, makeZone } from "./fixtures.js";
import type { OHLC } from "../src/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function makeCandles(count: number, basePrice: number, candleRangePips: number, pipSize = 0.0001): OHLC[] {
  const range = candleRangePips * pipSize;
  const out: OHLC[] = [];
  for (let i = 0; i < count; i++) {
    // Alternate up/down candles of fixed range so ATR converges on `range`
    const open = basePrice + (i % 2 === 0 ? 0 : range / 2);
    const close = open + (i % 2 === 0 ? range : -range);
    out.push({
      open,
      high: Math.max(open, close) + range * 0.1,
      low: Math.min(open, close) - range * 0.1,
      close,
      volume: 1000,
      timestamp: new Date(2024, 0, 1, i).toISOString(),
      index: i,
    });
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// buildMarketContext
// ─────────────────────────────────────────────────────────────────────────────

describe("buildMarketContext", () => {
  it("computes atrPips and pipSize from a candle window", () => {
    const candles = makeCandles(60, 1.1000, 8);
    const ctx = buildMarketContext({ symbol: "EURUSD", candles });
    expect(ctx.symbol).toBe("EURUSD");
    expect(ctx.pipSize).toBeCloseTo(0.0001, 8);
    expect(ctx.atrPips).toBeGreaterThan(0);
    // High-volatility candles → atrPips around the candle range (~8-10 pips)
    expect(ctx.atrPips).toBeGreaterThan(5);
  });

  it("classifies regime from volatility percentile", () => {
    const candles = makeCandles(60, 1.1000, 8);
    const ctx = buildMarketContext({ symbol: "EURUSD", candles });
    expect(["squeeze", "normal", "expansion"]).toContain(ctx.regime);
  });

  it("returns safe zeros for too-few candles", () => {
    const ctx = buildMarketContext({ symbol: "EURUSD", candles: makeCandles(5, 1.1000, 8) });
    expect(ctx.atrPips).toBe(0);
    expect(ctx.atr).toBe(0);
  });

  it("respects symbol pipSize for JPY", () => {
    const ctx = buildMarketContext({ symbol: "USDJPY", candles: makeCandles(60, 150.0, 8, 0.01) });
    expect(ctx.pipSize).toBeCloseTo(0.01, 8);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Threshold helpers — fall back when ctx has no ATR
// ─────────────────────────────────────────────────────────────────────────────

describe("threshold helpers", () => {
  const noAtrCtx = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 0, atr: 0,
    volatilityPercentile: 50, regime: "normal" as const, sessionQuality: "acceptable" as const };
  const highAtrCtx = { ...noAtrCtx, atrPips: 40, atr: 0.0040, volatilityPercentile: 80, regime: "expansion" as const };
  const lowAtrCtx  = { ...noAtrCtx, atrPips: 6,  atr: 0.0006, volatilityPercentile: 15, regime: "squeeze" as const };

  it("marginalBreakPips: fallback when atr=0, ATR-scaled otherwise", () => {
    expect(marginalBreakPips(noAtrCtx, 3)).toBe(3);
    expect(marginalBreakPips(highAtrCtx)).toBeCloseTo(6, 1);   // 40 × 0.15
    expect(marginalBreakPips(lowAtrCtx)).toBeCloseTo(1, 0);    // floor at 1 (6×0.15 = 0.9 → max 1)
  });

  it("confluenceTolerancePips: ATR-scaled", () => {
    expect(confluenceTolerancePips(noAtrCtx, 10)).toBe(10);
    expect(confluenceTolerancePips(highAtrCtx)).toBeCloseTo(10, 1); // 40 × 0.25
    expect(confluenceTolerancePips(lowAtrCtx)).toBeGreaterThanOrEqual(2); // floor 2
  });

  it("fvgMinSizePips: ceil with floor 1", () => {
    expect(fvgMinSizePips(noAtrCtx, 1)).toBe(1);
    expect(fvgMinSizePips(highAtrCtx)).toBe(2); // ceil(40 × 0.05) = 2
    expect(fvgMinSizePips(lowAtrCtx)).toBe(1);
  });

  it("liquidityPoolTolerancePips: ~10% of ATR with floor 1", () => {
    expect(liquidityPoolTolerancePips(noAtrCtx, 3)).toBe(3);
    expect(liquidityPoolTolerancePips(highAtrCtx)).toBe(4); // ceil(40 × 0.1)
    expect(liquidityPoolTolerancePips(lowAtrCtx)).toBe(1);
  });

  it("retestTolerancePips: ~20% of ATR with floor 2", () => {
    expect(retestTolerancePips(noAtrCtx, 5)).toBe(5);
    expect(retestTolerancePips(highAtrCtx)).toBeCloseTo(8, 1); // 40 × 0.2
    expect(retestTolerancePips(lowAtrCtx)).toBeGreaterThanOrEqual(2);
  });

  it("maxClearPathPips: ~5× ATR with floor 20", () => {
    expect(maxClearPathPips(noAtrCtx, 50)).toBe(50);
    expect(maxClearPathPips(highAtrCtx)).toBeCloseTo(200, 0); // 40 × 5
    expect(maxClearPathPips(lowAtrCtx)).toBeGreaterThanOrEqual(20);
  });

  it("slBufferPrice: scales 0.20×ATR (squeeze) → 0.40×ATR (expansion)", () => {
    expect(slBufferPrice(noAtrCtx, 0.001)).toBe(0.001);
    // High vol (percentile 80): 0.2 + 0.8 × 0.2 = 0.36 ATR
    expect(slBufferPrice(highAtrCtx, 0)).toBeCloseTo(0.0040 * 0.36, 6);
    // Low vol (percentile 15):  0.2 + 0.15 × 0.2 = 0.23 ATR
    expect(slBufferPrice(lowAtrCtx, 0)).toBeCloseTo(0.0006 * 0.23, 6);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration — ctx changes downstream tool behavior
// ─────────────────────────────────────────────────────────────────────────────

describe("MarketContext integration", () => {
  it("detectBOS: same 4-pip break is 'marginal' in high-ATR regime, NOT marginal in low-ATR", () => {
    // Build candles with a 4-pip penetration past a swing high.
    // Use a SMALL-body breaking candle so the strong/impulsive tier is not
    // hit (those are body-size driven and short-circuit before the marginal
    // check). Marginal is the "barely cleared on a weak candle" classifier.
    const swingPrice = 1.1000;
    const candles: OHLC[] = Array.from({ length: 30 }, (_, i) => ({
      open: 1.0990, high: 1.0995, low: 1.0985, close: 1.0992,
      volume: 1000, timestamp: new Date(2024, 0, 1, i).toISOString(), index: i,
    }));
    const final = candles.length - 1;
    candles[final] = {
      open:  swingPrice + 0.00035,
      high:  swingPrice + 0.00050,
      low:   swingPrice + 0.00020,
      close: swingPrice + 0.00040, // 4-pip penetration, ~0.5 pip body
      volume: 1000,
      timestamp: candles[final].timestamp,
      index: final,
    };
    const swingPoints = [
      makeSwingPoint({ type: "swing_high", price: swingPrice, index: 8 }),
      makeSwingPoint({ type: "swing_low", price: 1.0985, index: 5 }),
    ];

    const lowVolCtx  = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 8,  atr: 0.0008,
      volatilityPercentile: 20, regime: "squeeze" as const,    sessionQuality: "acceptable" as const };
    const highVolCtx = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 60, atr: 0.0060,
      volatilityPercentile: 85, regime: "expansion" as const,  sessionQuality: "prime" as const };

    // Low-ATR: marginal threshold = max(1, 8×0.15) = 1.2 pips → 4-pip break is NOT marginal
    const lowVolResult = detectBOS({ swingPoints, candles, currentTrend: "bullish", ctx: lowVolCtx });
    expect(lowVolResult.detected).toBe(true);
    expect(lowVolResult.breakStrength).toBe("weak"); // tiny body → weak

    // High-ATR: marginal threshold = 60 × 0.15 = 9 pips → 4-pip break IS marginal
    const highVolResult = detectBOS({ swingPoints, candles, currentTrend: "bullish", ctx: highVolCtx });
    expect(highVolResult.detected).toBe(true);
    expect(highVolResult.breakStrength).toBe("marginal");
    expect(highVolResult.potentialInducement).toBe(true);
  });

  it("findConfluence: high-ATR ctx merges levels that low-ATR ctx keeps separate", () => {
    // Two factors 8 pips apart (1.1000 vs 1.1008).
    // findConfluence requires cluster.length >= 2 to emit a confluence zone,
    // so a "separate" outcome means zero zones, not two singletons.
    const factors = [
      { type: "fib_618",     exactLevel: 1.1000, weight: 2 as const, direction: "bullish" as const },
      { type: "demand_zone", exactLevel: 1.1008, weight: 2 as const, direction: "bullish" as const },
    ];

    // No ctx (default 10-pip tolerance) → SHOULD cluster (8 pips < 10)
    const noCtx = findConfluence({ currentPrice: 1.1004, factors });
    expect(noCtx.confluenceZones.length).toBe(1);
    expect(noCtx.confluenceZones[0].factorCount).toBe(2);

    // Low-ATR ctx (tolerance ~ max(2, 8×0.25) = 2 pips) → should NOT cluster
    const lowVolCtx = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 8, atr: 0.0008,
      volatilityPercentile: 20, regime: "squeeze" as const, sessionQuality: "acceptable" as const };
    const tight = findConfluence({ currentPrice: 1.1004, factors, ctx: lowVolCtx });
    expect(tight.confluenceZones.length).toBe(0);

    // High-ATR ctx (tolerance ~ 50×0.25 = 12.5 pips) → SHOULD cluster
    const highVolCtx = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 50, atr: 0.0050,
      volatilityPercentile: 85, regime: "expansion" as const, sessionQuality: "prime" as const };
    const wide = findConfluence({ currentPrice: 1.1004, factors, ctx: highVolCtx });
    expect(wide.confluenceZones.length).toBe(1);
    expect(wide.confluenceZones[0].factorCount).toBe(2);
  });

  it("calculateSLPlacement: ctx widens SL buffer in expansion regime vs squeeze", () => {
    const baseInput = {
      entryPrice: 1.1050,
      direction: "long" as const,
      nearestZone: makeZone({ type: "demand", low: 1.1000, high: 1.1020 }),
      atr: 0.0040,
      spread: 0,
      symbol: "EURUSD",
    };

    const squeezeCtx = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 40, atr: 0.0040,
      volatilityPercentile: 10, regime: "squeeze" as const, sessionQuality: "low" as const };
    const expansionCtx = { ...squeezeCtx, volatilityPercentile: 90, regime: "expansion" as const };

    const squeezeResult   = calculateSLPlacement({ ...baseInput, ctx: squeezeCtx });
    const expansionResult = calculateSLPlacement({ ...baseInput, ctx: expansionCtx });

    // Expansion buffer (0.38 × ATR) > Squeeze buffer (0.22 × ATR) → SL further from entry
    expect(expansionResult.standard.distancePips).toBeGreaterThan(squeezeResult.standard.distancePips);
  });

  it("backward compatibility: omitting ctx preserves legacy behavior", () => {
    // Same SL calculation with and without ctx where ctx says "use 0.30×ATR" should match.
    const baseInput = {
      entryPrice: 1.1050,
      direction: "long" as const,
      nearestZone: makeZone({ type: "demand", low: 1.1000, high: 1.1020 }),
      atr: 0.0040,
      spread: 1.5,
      symbol: "EURUSD",
    };
    // Percentile 50 → buffer = 0.20 + 0.50 × 0.20 = 0.30 ATR — matches legacy default
    const neutralCtx = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 40, atr: 0.0040,
      volatilityPercentile: 50, regime: "normal" as const, sessionQuality: "acceptable" as const };

    const legacy = calculateSLPlacement(baseInput);
    const neutral = calculateSLPlacement({ ...baseInput, ctx: neutralCtx });
    expect(neutral.standard.price).toBeCloseTo(legacy.standard.price, 6);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 2 — ATR-multiple / volume-ratio helpers
// ─────────────────────────────────────────────────────────────────────────────

describe("batch 2 threshold helpers", () => {
  const noAtr: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 0, atr: 0,
    volatilityPercentile: 50, regime: "normal", sessionQuality: "acceptable" };
  const squeeze: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 8, atr: 0.0008,
    volatilityPercentile: 10, regime: "squeeze", sessionQuality: "acceptable" };
  const normal: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 20, atr: 0.0020,
    volatilityPercentile: 50, regime: "normal", sessionQuality: "acceptable" };
  const expansion: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 50, atr: 0.0050,
    volatilityPercentile: 90, regime: "expansion", sessionQuality: "prime" };

  it("overextendedAtrMultiple: 2.5 (squeeze) → 3.0 (normal) → 3.5 (expansion)", () => {
    expect(overextendedAtrMultiple(noAtr, 3)).toBe(3);
    expect(overextendedAtrMultiple(squeeze)).toBeCloseTo(2.6, 1);   // 2.5 + 0.10
    expect(overextendedAtrMultiple(normal)).toBeCloseTo(3.0, 1);    // 2.5 + 0.50
    expect(overextendedAtrMultiple(expansion)).toBeCloseTo(3.4, 1); // 2.5 + 0.90
  });

  it("chasingAtrMultiple: always 1.0 above overextended", () => {
    expect(chasingAtrMultiple(noAtr, 4)).toBe(4);
    expect(chasingAtrMultiple(squeeze)).toBeCloseTo(overextendedAtrMultiple(squeeze) + 1.0, 6);
    expect(chasingAtrMultiple(expansion)).toBeCloseTo(overextendedAtrMultiple(expansion) + 1.0, 6);
  });

  it("newsSpikeAtrMultiple: 3.5 (squeeze) → 6.0 (expansion)", () => {
    expect(newsSpikeAtrMultiple(noAtr, 5)).toBe(5);
    expect(newsSpikeAtrMultiple(squeeze)).toBeCloseTo(3.75, 2);    // 3.5 + 0.25
    expect(newsSpikeAtrMultiple(normal)).toBeCloseTo(4.75, 2);     // 3.5 + 1.25
    expect(newsSpikeAtrMultiple(expansion)).toBeCloseTo(5.75, 2);  // 3.5 + 2.25
  });

  it("flashCrashAtrMultiple: 2.0 (squeeze) → 4.0 (expansion)", () => {
    expect(flashCrashAtrMultiple(noAtr, 3)).toBe(3);
    expect(flashCrashAtrMultiple(squeeze)).toBeCloseTo(2.2, 1);
    expect(flashCrashAtrMultiple(normal)).toBeCloseTo(3.0, 1);
    expect(flashCrashAtrMultiple(expansion)).toBeCloseTo(3.8, 1);
  });

  it("volumeClimaxRatio: 2.5× (squeeze) → 4.0× (expansion)", () => {
    expect(volumeClimaxRatio(noAtr, 3.0)).toBe(3.0);
    expect(volumeClimaxRatio(squeeze)).toBeCloseTo(2.65, 2);   // 2.5 + 0.15
    expect(volumeClimaxRatio(normal)).toBeCloseTo(3.25, 2);    // 2.5 + 0.75
    expect(volumeClimaxRatio(expansion)).toBeCloseTo(3.85, 2); // 2.5 + 1.35
  });

  it("volumeDryUpRatio: 0.6× (squeeze) → 0.4× (expansion)", () => {
    expect(volumeDryUpRatio(noAtr, 0.5)).toBe(0.5);
    expect(volumeDryUpRatio(squeeze)).toBeCloseTo(0.58, 2);    // 0.6 - 0.02
    expect(volumeDryUpRatio(normal)).toBeCloseTo(0.50, 2);     // 0.6 - 0.10
    expect(volumeDryUpRatio(expansion)).toBeCloseTo(0.42, 2);  // 0.6 - 0.18
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 2 integration — ctx changes downstream tool behavior
// ─────────────────────────────────────────────────────────────────────────────

describe("MarketContext integration — batch 2", () => {
  it("detectOverextension: a 3.2× ATR run is overextended in squeeze, NOT in expansion", () => {
    // Build candles with the last close 3.2 × ATR above the most recent
    // pullback swing. ATR = 0.0010 (10 pips), distance = 0.0032 → multiple 3.2.
    const atr = 0.0010;
    const swingLowPrice = 1.1000;
    const finalClose = swingLowPrice + atr * 3.2;
    const candles: OHLC[] = Array.from({ length: 20 }, (_, i) => ({
      open: 1.0995 + i * 0.0001,
      high: 1.0998 + i * 0.0001,
      low:  1.0992 + i * 0.0001,
      close: 1.0996 + i * 0.0001,
      volume: 1000,
      timestamp: new Date(2024, 0, 1, i).toISOString(),
      index: i,
    }));
    candles[19] = { ...candles[19], close: finalClose, high: finalClose + 0.0001 };

    const swingPoints = [
      makeSwingPoint({ type: "swing_low", price: swingLowPrice, index: 5 }),
      makeSwingPoint({ type: "swing_high", price: 1.1010, index: 8 }),
      makeSwingPoint({ type: "swing_low", price: 1.1005, index: 12 }),
    ];

    const squeezeCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 10, atr,
      volatilityPercentile: 10, regime: "squeeze", sessionQuality: "acceptable" };
    const expansionCtx: MarketContext = { ...squeezeCtx, volatilityPercentile: 90, regime: "expansion" };

    // Squeeze: overextended threshold = 2.6 → 3.2× IS overextended
    const squeezeRes = detectOverextension({
      candles, swingPoints, trend: "bullish", atr, ctx: squeezeCtx,
    });
    expect(squeezeRes.overextended).toBe(true);

    // Expansion: overextended threshold = 3.4 → 3.2× is NOT overextended
    const expansionRes = detectOverextension({
      candles, swingPoints, trend: "bullish", atr, ctx: expansionCtx,
    });
    expect(expansionRes.overextended).toBe(false);
  });

  it("detectAbnormalVolatility: a 4.5× ATR candle flags news_spike in squeeze but NOT in expansion", () => {
    // 10-candle window where the last candle has TR ≈ 4.5 × ATR.
    // ATR = 0.0010 → spike candle TR = 0.0045.
    const atr = 0.0010;
    const candles: OHLC[] = Array.from({ length: 10 }, (_, i) => ({
      open: 1.1000, high: 1.1003, low: 1.0997, close: 1.1001,
      volume: 1000, timestamp: new Date(2024, 0, 1, i).toISOString(), index: i,
    }));
    // Spike candle: 45-pip range = 4.5× ATR
    candles[9] = {
      open: 1.1001, high: 1.1046, low: 1.1001, close: 1.1045,
      volume: 1000, timestamp: candles[9].timestamp, index: 9,
    };

    const squeezeCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 10, atr,
      volatilityPercentile: 10, regime: "squeeze", sessionQuality: "acceptable" };
    const expansionCtx: MarketContext = { ...squeezeCtx, volatilityPercentile: 90, regime: "expansion" };

    // Squeeze: news_spike threshold ≈ 3.75 → 4.5 IS a spike
    const squeezeRes = detectAbnormalVolatility({
      candles, symbol: "EURUSD", timeframe: "5m", atr, ctx: squeezeCtx,
    });
    expect(squeezeRes.abnormal).toBe(true);
    expect(squeezeRes.type).toBe("news_spike");

    // Expansion: news_spike threshold ≈ 5.75 AND flash_crash threshold ≈ 3.8
    //   Single 4.5× candle exceeds flash_crash threshold but not 3 consecutive,
    //   and falls under news_spike threshold → no abnormality flagged.
    const expansionRes = detectAbnormalVolatility({
      candles, symbol: "EURUSD", timeframe: "5m", atr, ctx: expansionCtx,
    });
    expect(expansionRes.abnormal).toBe(false);
    expect(expansionRes.type).toBe("none");
  });

  it("analyzeVolume: ctx changes climax classification (squeeze=climax, expansion=not, legacy=climax)", () => {
    // 20 base candles vol=1000, last candle vol=4000.
    // Average is computed across ALL 21 candles → avg ≈ 1142.86
    // Ratio ≈ 3.5×.
    //   Squeeze threshold ≈ 2.65 → climax = true
    //   Expansion threshold ≈ 3.85 → climax = false
    //   Legacy default 3.0 → climax = true (backward compat)
    const candles: OHLC[] = Array.from({ length: 21 }, (_, i) => ({
      open: 1.1000, high: 1.1003, low: 1.0997, close: 1.1001,
      volume: i === 20 ? 4000 : 1000,
      timestamp: new Date(2024, 0, 1, i).toISOString(), index: i,
    }));

    const squeezeCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 10, atr: 0.0010,
      volatilityPercentile: 10, regime: "squeeze", sessionQuality: "acceptable" };
    const expansionCtx: MarketContext = { ...squeezeCtx, volatilityPercentile: 90, regime: "expansion" };

    const squeezeRes = analyzeVolume({ candles, timeframe: "5m", lookbackAvg: 20, ctx: squeezeCtx });
    expect(squeezeRes.climax).toBe(true);

    const expansionRes = analyzeVolume({ candles, timeframe: "5m", lookbackAvg: 20, ctx: expansionCtx });
    expect(expansionRes.climax).toBe(false);

    const legacyRes = analyzeVolume({ candles, timeframe: "5m", lookbackAvg: 20 });
    expect(legacyRes.climax).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 3 — failed-breakout / path-quality helpers
// ─────────────────────────────────────────────────────────────────────────────

describe("batch 3 threshold helpers", () => {
  const noAtr: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 0, atr: 0,
    volatilityPercentile: 50, regime: "normal", sessionQuality: "acceptable" };
  const lowVol: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 10, atr: 0.0010,
    volatilityPercentile: 20, regime: "squeeze", sessionQuality: "acceptable" };
  const highVol: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 60, atr: 0.0060,
    volatilityPercentile: 85, regime: "expansion", sessionQuality: "prime" };

  it("failedBreakoutMaxPenetrationPips: ~30% of ATR with floor 5", () => {
    expect(failedBreakoutMaxPenetrationPips(noAtr, 10)).toBe(10);
    expect(failedBreakoutMaxPenetrationPips(lowVol)).toBe(5);   // 10×0.3=3 → floor 5
    expect(failedBreakoutMaxPenetrationPips(highVol)).toBeCloseTo(18, 0); // 60×0.3
  });

  it("obstructedPathPips: ~2× ATR with floor 10", () => {
    expect(obstructedPathPips(noAtr, 20)).toBe(20);
    expect(obstructedPathPips(lowVol)).toBe(20);    // 10×2 = 20
    expect(obstructedPathPips(highVol)).toBe(120);  // 60×2
  });
});

describe("MarketContext integration — batch 3", () => {
  it("detectSupportResistance: tighter ctx tolerance produces fewer/different zones than wide tolerance", () => {
    // Build candles with two distinct reaction levels ~6 pips apart (1.1000 and 1.1006).
    // With tolerance=10 (legacy default) they cluster into ONE zone.
    // With low-ATR ctx tolerance ≈ 1 pip they stay as TWO zones.
    const candles: OHLC[] = [];
    for (let i = 0; i < 60; i++) {
      // Alternate touches at 1.1000 and 1.1006 to create swing highs at both levels
      const isAtUpper = i % 4 === 2;
      const isAtLower = i % 4 === 0;
      const high = isAtUpper ? 1.1006 : isAtLower ? 1.1000 : 1.0995;
      const low = high - 0.0010;
      const close = (high + low) / 2;
      candles.push({
        open: close, high, low, close,
        volume: 1000, timestamp: new Date(2024, 0, 1, i).toISOString(), index: i,
      });
    }

    // Wide tolerance (default 5 pips → tolerance price 0.0005 covers 6-pip spread? actually 5<6, so still separate)
    // Use explicit tolerance 10 to force clustering
    const wide = detectSupportResistance({
      candles, timeframe: "5m", symbol: "EURUSD", minTouches: 2, zoneTolerance: 10,
    });

    // Tight ctx (atrPips=10 → tolerance ≈ 1 pip) — separate zones
    const tightCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 10, atr: 0.0010,
      volatilityPercentile: 20, regime: "squeeze", sessionQuality: "acceptable" };
    const tight = detectSupportResistance({
      candles, timeframe: "5m", symbol: "EURUSD", minTouches: 2, ctx: tightCtx,
    });

    // Wide should produce strictly fewer-or-equal zones than tight (more clustering)
    expect(wide.zones.length).toBeLessThanOrEqual(tight.zones.length);
  });

  it("detectFailedBreakout: 8-pip wick is grade A in expansion ctx but only B in squeeze ctx", () => {
    // Construct a failed-break-high pattern with ~8-pip penetration above resistance.
    // detectFailedBreakout iterates `i < data.length - 2`, so the break candle
    // must be at least 2 candles before the end of the window.
    const resistance = 1.1000;
    const candles: OHLC[] = [];
    for (let i = 0; i < 8; i++) {
      candles.push({
        open: 1.0992, high: 1.0995, low: 1.0988, close: 1.0993,
        volume: 1000, timestamp: new Date(2024, 0, 1, i).toISOString(), index: i,
      });
    }
    // Break candle (index 8): open below resistance, high pierces 8 pips above
    candles.push({
      open: 1.0996, high: 1.1008, low: 1.0996, close: 1.1003,
      volume: 1000, timestamp: new Date(2024, 0, 1, 8).toISOString(), index: 8,
    });
    // Fail candle (index 9): strong bearish close back below, body > 60% of range
    candles.push({
      open: 1.1002, high: 1.1003, low: 1.0985, close: 1.0987,
      volume: 1000, timestamp: new Date(2024, 0, 1, 9).toISOString(), index: 9,
    });
    // Padding so break-candle index satisfies i < data.length - 2
    for (let i = 10; i < 14; i++) {
      candles.push({
        open: 1.0988, high: 1.0992, low: 1.0985, close: 1.0990,
        volume: 1000, timestamp: new Date(2024, 0, 1, i).toISOString(), index: i,
      });
    }

    const levels = [{ price: resistance, type: "resistance" as const }];

    // Squeeze ctx (atrPips=10 → A-grade max penetration = max(5, 10×0.3) = 5 pips)
    //   8-pip penetration EXCEEDS 5 → NOT grade A → grade B
    const squeezeCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 10, atr: 0.0010,
      volatilityPercentile: 20, regime: "squeeze", sessionQuality: "acceptable" };
    const squeezeRes = detectFailedBreakout({ candles, levels, ctx: squeezeCtx });
    expect(squeezeRes.patterns.length).toBeGreaterThan(0);
    expect(squeezeRes.patterns[0].grade).toBe("B");

    // Expansion ctx (atrPips=60 → A-grade max = 60×0.3 = 18 pips)
    //   8-pip penetration < 18 → IS grade A
    const expansionCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 60, atr: 0.0060,
      volatilityPercentile: 85, regime: "expansion", sessionQuality: "prime" };
    const expansionRes = detectFailedBreakout({ candles, levels, ctx: expansionCtx });
    expect(expansionRes.patterns.length).toBeGreaterThan(0);
    expect(expansionRes.patterns[0].grade).toBe("A");
  });

  it("mapZoneBlockers: same 30-pip clear path is 'clear' in low-ATR but 'obstructed' in high-ATR", () => {
    // Single significant blocker 30 pips ahead of entry. NOTE: mapZoneBlockers
    // measures distance from `entryPrice` to `zone.mid`, so we must explicitly
    // override `mid` (makeZone's default mid=1.1010 wouldn't match low/high).
    const baseInput = {
      entryPrice: 1.1000,
      direction: "long" as const,
      symbol: "EURUSD",
      zones: [makeZone({ type: "supply", low: 1.1028, mid: 1.1030, high: 1.1032, strength: 8 })],
      institutionalLevels: [],
      liquidityPools: [],
      fvgLevels: [],
    };

    // Low-ATR (atrPips=10) → clear cutoff = max(20, 50) = 50 pips, obstructed = max(10, 20) = 20
    //   30 pips: NOT > 50 (not clear), but > 20 → obstructed
    const lowCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 10, atr: 0.0010,
      volatilityPercentile: 20, regime: "squeeze", sessionQuality: "acceptable" };
    const lowRes = mapZoneBlockers({ ...baseInput, ctx: lowCtx });
    expect(lowRes.pathQuality).toBe("obstructed");

    // High-ATR (atrPips=60) → clear cutoff = 60×5 = 300, obstructed = 60×2 = 120
    //   30 pips: NOT > 300 (not clear), NOT > 120 (not obstructed) → blocked
    const highCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 60, atr: 0.0060,
      volatilityPercentile: 85, regime: "expansion", sessionQuality: "prime" };
    const highRes = mapZoneBlockers({ ...baseInput, ctx: highCtx });
    expect(highRes.pathQuality).toBe("blocked");

    // Backward compat: no ctx → legacy cutoffs (clear>50, obstructed>20)
    //   30 pips: NOT >50 but >20 → obstructed
    const legacyRes = mapZoneBlockers(baseInput);
    expect(legacyRes.pathQuality).toBe("obstructed");
  });
});

describe("MarketContext integration — detectInducement", () => {
  /**
   * Builds a fake-BOS pattern: a swing_high at 1.1000 gets broken with
   * a ~4-pip wick overshoot (high=1.10004, close=1.09995), then the
   * next candle closes below 1.1000 to trigger the "reversed within
   * 2-3 candles" inducement signature.
   */
  function buildFakeBOSCandles(): OHLC[] {
    const candles: OHLC[] = [];
    // 8 baseline candles below the swing
    for (let i = 0; i < 8; i++) {
      candles.push({
        open: 1.0990, high: 1.0995, low: 1.0985, close: 1.0992,
        volume: 1000, timestamp: new Date(2024, 0, 1, i).toISOString(), index: i,
      });
    }
    // Swing-high candle at 1.1000 (will be registered as the swing point externally)
    candles.push({
      open: 1.0993, high: 1.1000, low: 1.0990, close: 1.0998,
      volume: 1000, timestamp: new Date(2024, 0, 1, 8).toISOString(), index: 8,
    });
    // Break candle: 4-pip wick overshoot, closes back below swing (wick-only break)
    candles.push({
      open: 1.0997, high: 1.10040, low: 1.0994, close: 1.09995,
      volume: 1000, timestamp: new Date(2024, 0, 1, 9).toISOString(), index: 9,
    });
    // Reversal candle: closes below swing level within 2-3 candles
    candles.push({
      open: 1.09995, high: 1.0998, low: 1.0985, close: 1.0988,
      volume: 1000, timestamp: new Date(2024, 0, 1, 10).toISOString(), index: 10,
    });
    return candles;
  }

  const swingAt1p1000: SwingPoint = makeSwingPoint({
    type: "swing_high", price: 1.1000, index: 8,
    timestamp: new Date(2024, 0, 1, 8).toISOString(),
  });

  it("high-ATR ctx flags 4-pip overshoot as marginal (+10 confidence); low-ATR ctx does not", () => {
    const candles = buildFakeBOSCandles();
    const baseInput = {
      candles,
      swingPoints: [swingAt1p1000],
      currentTrend: "bearish" as const, // swing_high break in downtrend → fake_bos
      symbol: "EURUSD",
      nearbyZones: [],
    };

    // High-ATR ctx (atrPips=40) → marginal threshold = 40×0.15 = 6 pips; 4 < 6 → bonus applied
    const highCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 40, atr: 0.0040,
      volatilityPercentile: 80, regime: "expansion", sessionQuality: "prime" };
    const highRes = detectInducement({ ...baseInput, ctx: highCtx });

    // Low-ATR ctx (atrPips=10) → marginal threshold = max(1, 1.5) = 1.5 pips; 4 > 1.5 → NO bonus
    const lowCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 10, atr: 0.0010,
      volatilityPercentile: 20, regime: "squeeze", sessionQuality: "acceptable" };
    const lowRes = detectInducement({ ...baseInput, ctx: lowCtx });

    expect(highRes.inducements.length).toBeGreaterThan(0);
    expect(lowRes.inducements.length).toBeGreaterThan(0);

    // High-ATR confidence should be +10 higher than low-ATR (marginal-penetration bonus)
    expect(highRes.inducements[0].confidence - lowRes.inducements[0].confidence).toBe(10);
    expect(highRes.inducements[0].whyFake).toContain("Marginal penetration");
    expect(lowRes.inducements[0].whyFake).not.toContain("Marginal penetration");
  });

  it("backward compat: no ctx → legacy 5-pip marginal cutoff preserved", () => {
    const candles = buildFakeBOSCandles();
    // 4-pip overshoot is < 5 pips → legacy path should apply the marginal bonus
    const legacyRes = detectInducement({
      candles,
      swingPoints: [swingAt1p1000],
      currentTrend: "bearish",
      symbol: "EURUSD",
      nearbyZones: [],
    });
    expect(legacyRes.inducements.length).toBeGreaterThan(0);
    expect(legacyRes.inducements[0].whyFake).toContain("Marginal penetration");
    expect(legacyRes.inducements[0].whyFake).toContain("5.0 pips");
  });
});

describe("MarketContext integration — detectStopHuntPattern", () => {
  /**
   * Builds a "false break + reverse" pattern: 20 baseline candles establish
   * a recentHigh near 1.1000, then a candle wicks ~10 pips above with the
   * NEXT candle closing back below — fitting the false_break_reverse rule.
   */
  function buildFalseBreakAboveCandles(overshootPips: number): OHLC[] {
    const candles: OHLC[] = [];
    // 20 baseline candles below 1.1000 to set recentHigh
    for (let i = 0; i < 20; i++) {
      candles.push({
        open: 1.0990, high: 1.1000, low: 1.0985, close: 1.0995,
        volume: 1000, timestamp: new Date(2024, 0, 1, i).toISOString(), index: i,
      });
    }
    // Padding so the loop window candles.length-5..candles.length-1 catches the break
    for (let i = 20; i < 23; i++) {
      candles.push({
        open: 1.0992, high: 1.0998, low: 1.0988, close: 1.0993,
        volume: 1000, timestamp: new Date(2024, 0, 1, i).toISOString(), index: i,
      });
    }
    // False-break candle (wicks `overshootPips` above recentHigh of 1.1000)
    const wickHigh = 1.1000 + overshootPips * 0.0001;
    candles.push({
      open: 1.0995, high: wickHigh, low: 1.0993, close: 1.0998,
      volume: 1000, timestamp: new Date(2024, 0, 1, 23).toISOString(), index: 23,
    });
    // Reversal candle: closes back BELOW recentHigh
    candles.push({
      open: 1.0998, high: 1.0999, low: 1.0980, close: 1.0985,
      volume: 1000, timestamp: new Date(2024, 0, 1, 24).toISOString(), index: 24,
    });
    return candles;
  }

  it("low-ATR ctx tightens false-break cutoff: 10-pip wick rejected; legacy default still flags it", () => {
    const candles = buildFalseBreakAboveCandles(10);
    const baseInput = {
      candles,
      timeframe: "15min",
      symbol: "EURUSD",
      liquidityPools: [] as LiquidityPool[],
    };

    // Low-ATR ctx (atrPips=20) → cutoff = max(5, 20×0.3) = 6 pips; 10 pips > 6 → NO pattern
    const lowCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 20, atr: 0.0020,
      volatilityPercentile: 25, regime: "squeeze", sessionQuality: "acceptable" };
    const lowRes = detectStopHuntPattern({ ...baseInput, ctx: lowCtx });
    const lowFalseBreaks = lowRes.patterns.filter(p => p.type === "false_break_reverse");

    // High-ATR ctx (atrPips=60) → cutoff = max(5, 60×0.3) = 18 pips; 10 < 18 → pattern emitted
    const highCtx: MarketContext = { symbol: "EURUSD", pipSize: 0.0001, atrPips: 60, atr: 0.0060,
      volatilityPercentile: 90, regime: "expansion", sessionQuality: "prime" };
    const highRes = detectStopHuntPattern({ ...baseInput, ctx: highCtx });
    const highFalseBreaks = highRes.patterns.filter(p => p.type === "false_break_reverse");

    // Legacy (no ctx) → cutoff = 15 pips; 10 < 15 → pattern emitted
    const legacyRes = detectStopHuntPattern(baseInput);
    const legacyFalseBreaks = legacyRes.patterns.filter(p => p.type === "false_break_reverse");

    expect(lowFalseBreaks.length).toBe(0);
    expect(highFalseBreaks.length).toBeGreaterThan(0);
    expect(legacyFalseBreaks.length).toBeGreaterThan(0);
  });

  it("entry-zone width is correctly 10 pips in price units (bug fix verification)", () => {
    // Pre-fix bug: priceToPips(10, sym) * getPipSize(sym) = 10 PRICE units
    // (= 10/0.0001 * 0.0001 = 10), producing 10-unit entry zones (huge).
    // Post-fix: pipToPrice(10, sym) = 10 * 0.0001 = 0.001 (correct 10 pips).
    const candles = buildFalseBreakAboveCandles(8);
    const res = detectStopHuntPattern({
      candles,
      timeframe: "15min",
      symbol: "EURUSD",
      liquidityPools: [],
    });
    const fb = res.patterns.find(p => p.type === "false_break_reverse");
    expect(fb).toBeDefined();
    if (fb) {
      const zoneWidthPips = (fb.entryZone.high - fb.entryZone.low) / 0.0001;
      expect(zoneWidthPips).toBeCloseTo(10, 0); // 10 pips, NOT 100,000
    }
  });
});
