/**
 * C5. GetHTFBias — Higher Timeframe Directional Summary
 *
 * Pro trader thinking: "Before I look at any 15m setup, what is the
 * 4H and 1H telling me? If 4H is bearish and I'm looking at longs, STOP."
 *
 * This tool synthesizes HTF structure into a single actionable bias.
 * It calls detectTrend, detectBOS, and detectCHoCH internally on both
 * 1H and 4H data to produce a unified recommendation.
 */

import { OHLC, TrendDirection, SwingPoint } from "../../types.js";
import { identifySwingPoints } from "./identifySwingPoints.js";
import { detectTrend } from "./detectTrend.js";
import { detectBOS } from "./detectBOS.js";
import { detectCHoCH } from "./detectCHoCH.js";

export interface GetHTFBiasInput {
  h4Candles: OHLC[];
  h1Candles: OHLC[];
  symbol: string;
}

export interface HTFTimeframeBias {
  trend: TrendDirection;
  maturity: string;
  reliability: string;
  bosDetected: boolean;
  bosDirection?: TrendDirection;
  chochDetected: boolean;
  chochType?: string;
}

export interface GetHTFBiasOutput {
  bias: "bullish" | "bearish" | "neutral";
  strength: "strong" | "moderate" | "weak";
  h4: HTFTimeframeBias;
  h1: HTFTimeframeBias;
  alignment: "aligned" | "conflicting" | "neutral";
  tradableDirections: Array<"long" | "short">;
  reasoning: string;
}

function analyzeSingleTimeframe(candles: OHLC[], swingStrength: number, symbol: string, timeframe: string): HTFTimeframeBias {
  const swingResult = identifySwingPoints({ candles, strength: swingStrength, timeframe, classifySwingType: true });
  const trendResult = detectTrend({ swingPoints: swingResult.swings, timeframe, symbol });

  // BOS/CHoCH only meaningful when there's a directional trend; for ranges,
  // there is no defining swing low/high to break in a continuation/reversal
  // sense, so skip the analysis instead of unsafely casting "range" → bearish.
  const directional = trendResult.trend === "bullish" || trendResult.trend === "bearish";

  const bosResult = directional
    ? detectBOS({ candles, swingPoints: swingResult.swings, currentTrend: trendResult.trend as "bullish" | "bearish", symbol })
    : null;

  const chochResult = directional
    ? detectCHoCH({ candles, swingPoints: swingResult.swings, currentTrend: trendResult.trend as "bullish" | "bearish" })
    : null;

  return {
    trend: trendResult.trend,
    maturity: trendResult.maturity,
    reliability: trendResult.reliability,
    bosDetected: bosResult?.detected ?? false,
    bosDirection: bosResult?.detected ? bosResult.direction : undefined,
    chochDetected: chochResult?.detected ?? false,
    chochType: chochResult?.detected ? chochResult.chochType : undefined,
  };
}

export function getHTFBias(input: GetHTFBiasInput): GetHTFBiasOutput {
  const { h4Candles, h1Candles, symbol } = input;

  // Analyze each timeframe with the user's actual symbol so downstream
  // pip‑based thresholds (marginal-break, BOS strength) work for non-EUR/USD.
  const h4 = analyzeSingleTimeframe(h4Candles, 5, symbol, "4h");
  const h1 = analyzeSingleTimeframe(h1Candles, 3, symbol, "1h");

  // Determine alignment
  let alignment: "aligned" | "conflicting" | "neutral";
  if (h4.trend === "range" || h1.trend === "range") {
    alignment = "neutral";
  } else if (h4.trend === h1.trend) {
    alignment = "aligned";
  } else {
    alignment = "conflicting";
  }

  // Determine overall bias (4H dominates)
  let bias: "bullish" | "bearish" | "neutral";
  let strength: "strong" | "moderate" | "weak";
  const tradableDirections: Array<"long" | "short"> = [];
  const reasons: string[] = [];

  // CHoCH on 4H is a major warning — potential trend change
  if (h4.chochDetected) {
    reasons.push(`4H CHoCH detected (${h4.chochType}) — potential trend reversal`);
  }

  if (alignment === "aligned") {
    bias = h4.trend === "bullish" ? "bullish" : "bearish";

    // Strong alignment + reliable trend = strong
    if (h4.reliability === "strong" && h1.reliability !== "weak") {
      strength = "strong";
    } else if (h4.reliability === "weak" || h1.reliability === "weak") {
      strength = "weak";
    } else {
      strength = "moderate";
    }

    tradableDirections.push(bias === "bullish" ? "long" : "short");
    reasons.push(`4H and 1H aligned ${bias} — trade with trend only`);

    // BOS strengthens conviction
    if (h4.bosDetected && h4.bosDirection === h4.trend) {
      reasons.push("4H BOS confirms trend continuation");
      if (strength === "moderate") strength = "strong";
    }

  } else if (alignment === "conflicting") {
    // 4H takes precedence but with caution
    bias = h4.trend === "bullish" ? "bullish" : h4.trend === "bearish" ? "bearish" : "neutral";
    strength = "weak";
    reasons.push(`4H ${h4.trend} conflicts with 1H ${h1.trend} — trade cautiously`);

    // If 1H just showed CHoCH toward 4H direction, that's actually bullish
    if (h1.chochDetected) {
      const chochAligning =
        (h4.trend === "bullish" && h1.trend === "bearish") ||
        (h4.trend === "bearish" && h1.trend === "bullish");
      if (chochAligning) {
        strength = "moderate";
        reasons.push("1H CHoCH may be realigning with 4H — watch for confirmation");
      }
    }

    // Still allow trading in 4H direction but with reduced confidence
    if (h4.trend === "bullish") tradableDirections.push("long");
    if (h4.trend === "bearish") tradableDirections.push("short");

  } else {
    // Neutral — at least one TF in range
    bias = "neutral";
    strength = "weak";

    if (h4.trend === "range") {
      reasons.push("4H is ranging — wait for breakout or trade at extremes only");
      // In a range, both directions possible at extremes
      tradableDirections.push("long", "short");
    } else {
      // 4H has direction, 1H is ranging — can still trade 4H direction
      bias = h4.trend === "bullish" ? "bullish" : "bearish";
      strength = "moderate";
      tradableDirections.push(h4.trend === "bullish" ? "long" : "short");
      reasons.push(`4H ${h4.trend} while 1H consolidating — anticipate 1H continuation`);
    }
  }

  // Exhaustion check — late trend on 4H weakens everything
  if (h4.maturity === "exhausting") {
    if (strength === "strong") strength = "moderate";
    else if (strength === "moderate") strength = "weak";
    reasons.push("4H trend exhausting — reduce conviction and size");
  }

  return {
    bias,
    strength,
    h4,
    h1,
    alignment,
    tradableDirections,
    reasoning: reasons.join(". ") + ".",
  };
}
