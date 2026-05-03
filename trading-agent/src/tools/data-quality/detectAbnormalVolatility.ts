/**
 * A4. DetectAbnormalVolatility
 *
 * Detects flash crashes, news spikes, or market dislocations that make
 * technical analysis unreliable. When the market goes haywire, all tools
 * see massive signals that are really just chaos.
 *
 * Detection criteria:
 *   - Single candle move > 5× ATR → "news_spike"
 *   - 3+ candles same direction each > 3× ATR → "flash_crash"
 *   - Candle with body < 10% of range after huge move → "liquidity_void"
 */

import type { OHLC } from "../../types.js";
import { trueRange, bodyPercent, isBullish, isBearish } from "../../utils.js";
import { MarketContext, newsSpikeAtrMultiple, flashCrashAtrMultiple } from "../context/marketContext.js";

export interface DetectAbnormalVolatilityInput {
  candles: OHLC[];
  symbol: string;
  timeframe: string;
  atr: number;
  /** Optional regime-adaptive parameter source. When provided, the
   *  news-spike threshold scales 3.5–60×ATR by regime, and the flash-crash
   *  consecutive-candle multiple scales 2–4×ATR (squeeze→expansion). This
   *  prevents false positives during normally-volatile sessions. */
  ctx?: MarketContext;
}

export interface DetectAbnormalVolatilityOutput {
  abnormal: boolean;
  type: "flash_crash" | "news_spike" | "liquidity_void" | "none";
  magnitude: number;
  affectedCandles: number[];
  recoveryLikelihood: "high" | "medium" | "low";
  recommendation: "freeze_analysis" | "wait_N_candles" | "proceed";
  waitCandles: number;
}

export function detectAbnormalVolatility(input: DetectAbnormalVolatilityInput): DetectAbnormalVolatilityOutput {
  const { candles, atr, ctx } = input;
  const newsSpikeMult = ctx ? newsSpikeAtrMultiple(ctx) : 5;
  const flashCrashMult = ctx ? flashCrashAtrMultiple(ctx) : 3;

  if (candles.length < 3 || atr <= 0) {
    return {
      abnormal: false,
      type: "none",
      magnitude: 0,
      affectedCandles: [],
      recoveryLikelihood: "high",
      recommendation: "proceed",
      waitCandles: 0,
    };
  }

  const affectedCandles: number[] = [];
  let maxMagnitude = 0;

  // Check last 10 candles for abnormality
  const start = Math.max(0, candles.length - 10);

  // ──────────────────────────────────────────────────────────────────────
  // Check 1: News spike (single candle > 5× ATR)
  // ──────────────────────────────────────────────────────────────────────
  for (let i = Math.max(1, start); i < candles.length; i++) {
    const tr = trueRange(candles[i], candles[i - 1].close);
    const magnitude = tr / atr;
    if (magnitude > newsSpikeMult) {
      affectedCandles.push(i);
      maxMagnitude = Math.max(maxMagnitude, magnitude);
    }
  }

  if (affectedCandles.length > 0 && affectedCandles.length < 3) {
    const recovery = checkRecovery(candles, affectedCandles, atr);
    return {
      abnormal: true,
      type: "news_spike",
      magnitude: Math.round(maxMagnitude * 10) / 10,
      affectedCandles,
      recoveryLikelihood: recovery,
      recommendation: "freeze_analysis",
      waitCandles: recovery === "high" ? 3 : recovery === "medium" ? 5 : 10,
    };
  }

  // ──────────────────────────────────────────────────────────────────────
  // Check 2: Flash crash (3+ candles same direction, each > 3× ATR)
  // ──────────────────────────────────────────────────────────────────────
  let consecutiveBearish = 0;
  let consecutiveBullish = 0;
  const crashCandles: number[] = [];

  for (let i = Math.max(1, start); i < candles.length; i++) {
    const tr = trueRange(candles[i], candles[i - 1].close);
    const magnitude = tr / atr;

    if (magnitude > flashCrashMult && isBearish(candles[i])) {
      consecutiveBearish++;
      consecutiveBullish = 0;
      crashCandles.push(i);
    } else if (magnitude > flashCrashMult && isBullish(candles[i])) {
      consecutiveBullish++;
      consecutiveBearish = 0;
      crashCandles.push(i);
    } else {
      consecutiveBearish = 0;
      consecutiveBullish = 0;
    }

    if (consecutiveBearish >= 3 || consecutiveBullish >= 3) {
      return {
        abnormal: true,
        type: "flash_crash",
        magnitude: Math.round(magnitude * 10) / 10,
        affectedCandles: crashCandles,
        recoveryLikelihood: "low",
        recommendation: "freeze_analysis",
        waitCandles: 15,
      };
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Check 3: Liquidity void (huge wick, tiny body after big move)
  // ──────────────────────────────────────────────────────────────────────
  for (let i = Math.max(2, start); i < candles.length; i++) {
    const prevTR = i > 0 ? trueRange(candles[i - 1], candles[i - 2]?.close) : 0;
    const currBP = bodyPercent(candles[i]);
    const currTR = trueRange(candles[i], candles[i - 1].close);

    // Previous candle was huge AND current candle has tiny body (all wick)
    if (prevTR > atr * 3 && currBP < 10 && currTR > atr * 2) {
      return {
        abnormal: true,
        type: "liquidity_void",
        magnitude: Math.round((prevTR / atr) * 10) / 10,
        affectedCandles: [i - 1, i],
        recoveryLikelihood: "medium",
        recommendation: "wait_N_candles",
        waitCandles: 5,
      };
    }
  }

  return {
    abnormal: false,
    type: "none",
    magnitude: 0,
    affectedCandles: [],
    recoveryLikelihood: "high",
    recommendation: "proceed",
    waitCandles: 0,
  };
}

/**
 * Check if price recovered after the spike
 * (price reverses >50% of the spike = high recovery likelihood)
 */
function checkRecovery(candles: OHLC[], affectedIndexes: number[], atr: number): "high" | "medium" | "low" {
  const lastAffected = affectedIndexes[affectedIndexes.length - 1];
  if (lastAffected >= candles.length - 1) return "low"; // no candles after spike

  const spikeCandle = candles[lastAffected];
  const spikeRange = spikeCandle.high - spikeCandle.low;

  // Check next 3 candles for reversal
  let maxRetracement = 0;
  for (let i = lastAffected + 1; i < Math.min(candles.length, lastAffected + 4); i++) {
    const isBearSpike = spikeCandle.close < spikeCandle.open;
    if (isBearSpike) {
      // Bear spike: recovery = price going up
      maxRetracement = Math.max(maxRetracement, candles[i].high - spikeCandle.close);
    } else {
      // Bull spike: recovery = price going down
      maxRetracement = Math.max(maxRetracement, spikeCandle.close - candles[i].low);
    }
  }

  const recoveryPercent = spikeRange > 0 ? maxRetracement / spikeRange : 0;

  if (recoveryPercent > 0.5) return "high";
  if (recoveryPercent > 0.25) return "medium";
  return "low";
}
