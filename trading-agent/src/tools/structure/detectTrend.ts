/**
 * C2. DetectTrend
 *
 * Determines the market's directional bias from swing structure.
 * This is the #1 most important call after identifying swing points.
 * Trading against the trend is the #1 killer of retail traders.
 *
 * A professional trader reads trends through swing sequences:
 *   Bullish: HH + HL (higher highs and higher lows)
 *   Bearish: LH + LL (lower highs and lower lows)
 *   Range: alternating HH/LL or EH/EL (no clear direction)
 *
 * Maturity is KEY — a trend in its last leg is dangerous:
 *   early (1-2 swings): highest momentum, lowest confidence
 *   mid (3-5 swings): established, BEST for entries
 *   late (6-8 swings): still valid but watch for exhaustion
 *   exhausting (9+): AVOID entries in trend direction
 */

import type { SwingPoint, TrendResult, TrendDirection, TrendMaturity, TrendReliability } from "../../types.js";

export interface DetectTrendInput {
  swingPoints: SwingPoint[];
  timeframe: string;
  symbol: string;
}

export function detectTrend(input: DetectTrendInput): TrendResult {
  const { swingPoints, timeframe, symbol } = input;

  if (swingPoints.length < 3) {
    return {
      trend: "range",
      maturity: "early",
      swingCount: swingPoints.length,
      rangeDetected: false,
      lastSwingHigh: null,
      lastSwingLow: null,
      trendStartTime: swingPoints[0]?.time ?? "",
      trendDuration: 0,
      reliability: "weak",
    };
  }

  // Separate highs and lows
  const highs = swingPoints.filter(s => s.type === "swing_high");
  const lows = swingPoints.filter(s => s.type === "swing_low");

  if (highs.length < 2 || lows.length < 2) {
    return {
      trend: "range",
      maturity: "early",
      swingCount: swingPoints.length,
      rangeDetected: false,
      lastSwingHigh: highs[highs.length - 1] ?? null,
      lastSwingLow: lows[lows.length - 1] ?? null,
      trendStartTime: swingPoints[0]?.time ?? "",
      trendDuration: swingPoints.length > 0
        ? swingPoints[swingPoints.length - 1].index - swingPoints[0].index
        : 0,
      reliability: "weak",
    };
  }

  // ──────────────────────────────────────────────────────────────────────
  // Analyze swing sequences
  // ──────────────────────────────────────────────────────────────────────
  let bullishHighs = 0; // HH count
  let bearishHighs = 0; // LH count
  let bullishLows = 0;  // HL count
  let bearishLows = 0;  // LL count
  let equalHighs = 0;
  let equalLows = 0;

  for (const h of highs) {
    if (h.structureLabel === "HH") bullishHighs++;
    else if (h.structureLabel === "LH") bearishHighs++;
    else if (h.structureLabel === "EH") equalHighs++;
  }

  for (const l of lows) {
    if (l.structureLabel === "HL") bullishLows++;
    else if (l.structureLabel === "LL") bearishLows++;
    else if (l.structureLabel === "EL") equalLows++;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Determine trend direction
  // ──────────────────────────────────────────────────────────────────────
  const bullishScore = bullishHighs + bullishLows;
  const bearishScore = bearishHighs + bearishLows;
  const totalSwings = highs.length + lows.length;

  let trend: TrendDirection;
  let swingCount: number;

  // Range detection: too many equal or alternating labels
  const rangeSignals = equalHighs + equalLows;
  const isAlternating = checkAlternating(swingPoints);

  if (isAlternating || rangeSignals >= totalSwings * 0.4) {
    trend = "range";
    swingCount = totalSwings;
  } else if (bullishScore > bearishScore && bullishHighs >= 1 && bullishLows >= 1) {
    trend = "bullish";
    swingCount = bullishScore;
  } else if (bearishScore > bullishScore && bearishHighs >= 1 && bearishLows >= 1) {
    trend = "bearish";
    swingCount = bearishScore;
  } else {
    trend = "range";
    swingCount = totalSwings;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Determine maturity
  // ──────────────────────────────────────────────────────────────────────
  let maturity: TrendMaturity;
  const trendSwings = trend === "bullish" ? bullishScore : trend === "bearish" ? bearishScore : totalSwings;

  if (trendSwings <= 2) maturity = "early";
  else if (trendSwings <= 5) maturity = "mid";
  else if (trendSwings <= 8) maturity = "late";
  else maturity = "exhausting";

  // ──────────────────────────────────────────────────────────────────────
  // Range detection
  // ──────────────────────────────────────────────────────────────────────
  let rangeDetected = trend === "range";
  let rangeBounds: { high: number; low: number } | undefined;

  if (rangeDetected && highs.length >= 2 && lows.length >= 2) {
    // Range bounds = recent swing high and swing low
    const recentHighs = highs.slice(-3).map(h => h.price);
    const recentLows = lows.slice(-3).map(l => l.price);
    rangeBounds = {
      high: Math.max(...recentHighs),
      low: Math.min(...recentLows),
    };
  }

  // ──────────────────────────────────────────────────────────────────────
  // Trend reliability
  // ──────────────────────────────────────────────────────────────────────
  let reliability: TrendReliability;
  if (trend === "range") {
    reliability = "weak";
  } else {
    const dominance = Math.max(bullishScore, bearishScore) / totalSwings;
    if (dominance >= 0.75) reliability = "strong";
    else if (dominance >= 0.5) reliability = "moderate";
    else reliability = "weak";
  }

  // ──────────────────────────────────────────────────────────────────────
  // Find trend start
  // ──────────────────────────────────────────────────────────────────────
  const trendStartTime = findTrendStart(swingPoints, trend);
  const lastIdx = swingPoints[swingPoints.length - 1].index;
  const firstIdx = swingPoints[0].index;
  const trendDuration = lastIdx - firstIdx;

  return {
    trend,
    maturity,
    swingCount,
    rangeDetected,
    rangeBounds,
    lastSwingHigh: highs[highs.length - 1] ?? null,
    lastSwingLow: lows[lows.length - 1] ?? null,
    trendStartTime,
    trendDuration,
    reliability,
  };
}

/**
 * Check for alternating pattern (HH then LL, or HL then LH) — range signature.
 */
function checkAlternating(swings: SwingPoint[]): boolean {
  if (swings.length < 4) return false;

  const labels = swings.map(s => s.structureLabel);
  let alternations = 0;

  for (let i = 2; i < labels.length; i++) {
    const prev = labels[i - 2];
    const curr = labels[i];

    // Same type (both highs or both lows)
    const bothHighs = isHighLabel(prev) && isHighLabel(curr);
    const bothLows = isLowLabel(prev) && isLowLabel(curr);

    if (bothHighs) {
      // HH followed by LH (or vice versa) = alternating
      if ((prev === "HH" && curr === "LH") || (prev === "LH" && curr === "HH")) {
        alternations++;
      }
    }
    if (bothLows) {
      if ((prev === "HL" && curr === "LL") || (prev === "LL" && curr === "HL")) {
        alternations++;
      }
    }
  }

  // If more than 30% of comparable swings alternate, it's a range
  return alternations >= Math.floor(swings.length / 4);
}

function isHighLabel(label: string): boolean {
  return ["HH", "LH", "EH"].includes(label);
}

function isLowLabel(label: string): boolean {
  return ["HL", "LL", "EL"].includes(label);
}

/**
 * Find the approximate start of the current trend.
 * Walks backward through swings looking for the first swing that doesn't
 * fit the current trend pattern.
 */
function findTrendStart(swings: SwingPoint[], trend: TrendDirection): string {
  if (swings.length === 0) return "";
  if (trend === "range") return swings[0].time;

  for (let i = swings.length - 1; i >= 0; i--) {
    const label = swings[i].structureLabel;
    if (trend === "bullish") {
      // Walk back until we find a non-bullish label
      if (label !== "HH" && label !== "HL" && label !== "EH" && label !== "EL") {
        return swings[Math.min(i + 1, swings.length - 1)].time;
      }
    } else if (trend === "bearish") {
      if (label !== "LH" && label !== "LL" && label !== "EH" && label !== "EL") {
        return swings[Math.min(i + 1, swings.length - 1)].time;
      }
    }
  }

  return swings[0].time;
}
