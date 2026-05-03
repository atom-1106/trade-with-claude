/**
 * C4. DetectCHoCH (Change of Character)
 *
 * CHoCH = early warning the trend MAY be reversing. It's the FIRST break
 * against the current trend direction.
 *
 * CRITICAL DISTINCTION:
 *   - CHoCH does NOT mean "enter in the new direction"
 *   - CHoCH means "STOP entering in the old direction"
 *   - Wait for BOS in the new direction before entering
 *
 * Types:
 *   internal: break of minor (internal) structure — possibly just a deep pullback
 *   external: break of major structure — serious reversal warning
 *
 * Significance:
 *   minor: internal CHoCH — reduce confidence, don't flip bias yet
 *   major: external CHoCH — halt all entries in old direction, wait for confirmation
 */

import type { OHLC, SwingPoint, CHoCHResult, CHoCHType, CHoCHSignificance } from "../../types.js";

export interface DetectCHoCHInput {
  swingPoints: SwingPoint[];
  candles: OHLC[];
  currentTrend: "bullish" | "bearish";
}

export function detectCHoCH(input: DetectCHoCHInput): CHoCHResult {
  const { swingPoints, candles, currentTrend } = input;

  const noDetection: CHoCHResult = {
    detected: false,
    direction: currentTrend === "bullish" ? "bullish_to_bearish" : "bearish_to_bullish",
    breakLevel: 0,
    breakCandle: { index: -1, time: "" },
    chochType: "internal",
    significance: "minor",
    implication: "",
  };

  if (swingPoints.length < 3 || candles.length < 3) return noDetection;

  // CHoCH = price breaks against the current trend
  // Bullish trend → CHoCH = price closes below the last swing LOW (HL or EL)
  // Bearish trend → CHoCH = price closes above the last swing HIGH (LH or EH)

  if (currentTrend === "bullish") {
    return detectBullishToBearishCHoCH(swingPoints, candles);
  } else {
    return detectBearishToBullishCHoCH(swingPoints, candles);
  }
}

function detectBullishToBearishCHoCH(swingPoints: SwingPoint[], candles: OHLC[]): CHoCHResult {
  // CHoCH must break the *current trend's defining* structural swing low. Older
  // swing lows pre-date the current leg and may have been broken long ago in
  // unrelated price action; reporting those as CHoCH is a false positive.
  // Strategy: pick the most recent MAJOR swing low; if no major exists, fall
  // back to the most recent swing low of any classification.
  const swingLows = swingPoints
    .filter(s => s.type === "swing_low")
    .sort((a, b) => b.index - a.index);

  if (swingLows.length === 0) return noResult("bullish_to_bearish");

  const targetLow = swingLows.find(s => s.classification === "major") ?? swingLows[0];
  const searchStart = targetLow.index + 1;

  for (let i = Math.max(searchStart, 0); i < candles.length; i++) {
    const candle = candles[i];

    if (candle.close < targetLow.price) {
      const chochType: CHoCHType = targetLow.classification === "major" ? "external" : "internal";
      const significance: CHoCHSignificance = chochType === "external" ? "major" : "minor";

      const implication = significance === "major"
        ? "MAJOR reversal warning. Stop ALL long entries. Wait for bearish BOS to confirm short bias."
        : "Internal structure broken. Could be deep pullback or early reversal. Reduce confidence in longs, do not add.";

      return {
        detected: true,
        direction: "bullish_to_bearish",
        breakLevel: targetLow.price,
        breakCandle: { index: i, time: candle.timestamp },
        chochType,
        significance,
        implication,
      };
    }
  }

  return noResult("bullish_to_bearish");
}

function detectBearishToBullishCHoCH(swingPoints: SwingPoint[], candles: OHLC[]): CHoCHResult {
  // Symmetric to bullish-to-bearish: only the most recent (preferring major)
  // structural swing high counts. See note above.
  const swingHighs = swingPoints
    .filter(s => s.type === "swing_high")
    .sort((a, b) => b.index - a.index);

  if (swingHighs.length === 0) return noResult("bearish_to_bullish");

  const targetHigh = swingHighs.find(s => s.classification === "major") ?? swingHighs[0];
  const searchStart = targetHigh.index + 1;

  for (let i = Math.max(searchStart, 0); i < candles.length; i++) {
    const candle = candles[i];

    if (candle.close > targetHigh.price) {
      const chochType: CHoCHType = targetHigh.classification === "major" ? "external" : "internal";
      const significance: CHoCHSignificance = chochType === "external" ? "major" : "minor";

      const implication = significance === "major"
        ? "MAJOR reversal warning. Stop ALL short entries. Wait for bullish BOS to confirm long bias."
        : "Internal structure broken. Could be deep retracement or early reversal. Reduce confidence in shorts, do not add.";

      return {
        detected: true,
        direction: "bearish_to_bullish",
        breakLevel: targetHigh.price,
        breakCandle: { index: i, time: candle.timestamp },
        chochType,
        significance,
        implication,
      };
    }
  }

  return noResult("bearish_to_bullish");
}

function noResult(direction: CHoCHResult["direction"]): CHoCHResult {
  return {
    detected: false,
    direction,
    breakLevel: 0,
    breakCandle: { index: -1, time: "" },
    chochType: "internal",
    significance: "minor",
    implication: "",
  };
}
