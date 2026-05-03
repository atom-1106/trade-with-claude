/**
 * E4. DetectInducement — Fake breakouts designed to trap retail traders
 *
 * Detection criteria:
 *   - Structure break with < 0.5x average volume = suspicious
 *   - Break that reverses within 2-3 candles = likely inducement
 *   - Break at a known S/D zone where institutions accumulate = high probability trap
 *
 * Without this: YOU are the liquidity. Retail shorts the obvious lower low,
 * price reverses violently, and you're the exit liquidity for smart money.
 */

import { OHLC, SwingPoint, Zone, VolumeData } from "../../types.js";
import { isBullish, isBearish, bodySize, priceToPips } from "../../utils.js";
import { MarketContext, marginalBreakPips } from "../context/marketContext.js";

export interface DetectInducementInput {
  candles: OHLC[];
  swingPoints: SwingPoint[];
  currentTrend: "bullish" | "bearish";
  symbol: string;
  volumeData?: VolumeData;
  nearbyZones: Zone[];
  /** Optional regime-adaptive parameter source. When provided, the
   *  "marginal penetration" pip threshold scales with ATR (~15% of ATR,
   *  floor 1 pip) instead of the legacy hardcoded 5 pips — so a 4-pip
   *  overshoot is still marginal on GBPJPY London open but not on AUDNZD
   *  during Asian session. */
  ctx?: MarketContext;
}

export interface Inducement {
  type: "fake_bos" | "fake_choch" | "trendline_break_trap" | "false_breakout";
  level: number;
  candle: { index: number; time: string };
  whyFake: string;
  trappedDirection: "longs_trapped" | "shorts_trapped";
  realDirection: "bullish" | "bearish";
  confidence: number;
}

export interface DetectInducementOutput {
  inducements: Inducement[];
}

export function detectInducement(input: DetectInducementInput): DetectInducementOutput {
  const {
    candles,
    swingPoints,
    currentTrend,
    symbol,
    volumeData,
    nearbyZones,
    ctx,
  } = input;

  if (candles.length < 10) return { inducements: [] };

  const inducements: Inducement[] = [];
  const avgBody = candles.reduce((s, c) => s + bodySize(c), 0) / candles.length;
  const avgVolume = candles.reduce((s, c) => s + c.volume, 0) / candles.length;
  const marginalThreshold = ctx ? marginalBreakPips(ctx) : 5;

  // Check recent swing breaks that immediately reversed
  const recentSwings = swingPoints.slice(-10);

  for (const swing of recentSwings) {
    // Find candles that broke this swing
    const breakCandleIdx = candles.findIndex(c => {
      if (swing.type === "swing_high") return c.high > swing.price && c.index > swing.index;
      return c.low < swing.price && c.index > swing.index;
    });

    if (breakCandleIdx === -1) continue;
    const breakCandle = candles[breakCandleIdx];

    // Check if it reversed within 2-3 candles (inducement sign)
    let reversed = false;
    const lookLimit = Math.min(breakCandleIdx + 4, candles.length);
    for (let j = breakCandleIdx + 1; j < lookLimit; j++) {
      const c = candles[j];
      if (swing.type === "swing_high" && c.close < swing.price) { reversed = true; break; }
      if (swing.type === "swing_low" && c.close > swing.price) { reversed = true; break; }
    }

    if (!reversed) continue;

    // Score confidence
    let confidence = 50;
    const reasons: string[] = [];

    // Low volume on break = suspicious
    if (breakCandle.volume < avgVolume * 0.5) {
      confidence += 20;
      reasons.push("Low volume on break (<50% avg)");
    }

    // Marginal penetration (just barely broke) — regime-adaptive cutoff
    const penetration = swing.type === "swing_high"
      ? breakCandle.high - swing.price
      : swing.price - breakCandle.low;
    if (priceToPips(penetration, symbol) < marginalThreshold) {
      confidence += 10;
      reasons.push(`Marginal penetration (<${marginalThreshold.toFixed(1)} pips)`);
    }

    // At a known accumulation/distribution zone
    const atZone = nearbyZones.some(z => {
      const mid = (z.high + z.low) / 2;
      return Math.abs(mid - swing.price) < (z.high - z.low) * 2;
    });
    if (atZone) {
      confidence += 15;
      reasons.push("Break occurred at institutional zone");
    }

    // Wick break only (body didn't close beyond)
    const wickOnly = swing.type === "swing_high"
      ? breakCandle.close < swing.price
      : breakCandle.close > swing.price;
    if (wickOnly) {
      confidence += 10;
      reasons.push("Wick-only break (no body close beyond)");
    }

    confidence = Math.min(95, confidence);

    const isFakeBOS = currentTrend === "bullish"
      ? swing.type === "swing_low"   // fake bearish BOS in uptrend
      : swing.type === "swing_high"; // fake bullish BOS in downtrend

    inducements.push({
      type: isFakeBOS ? "fake_bos" : "false_breakout",
      level: swing.price,
      candle: { index: breakCandle.index, time: breakCandle.timestamp },
      whyFake: reasons.join("; "),
      trappedDirection: swing.type === "swing_high" ? "longs_trapped" : "shorts_trapped",
      realDirection: swing.type === "swing_high" ? "bearish" : "bullish",
      confidence,
    });
  }

  return { inducements };
}
