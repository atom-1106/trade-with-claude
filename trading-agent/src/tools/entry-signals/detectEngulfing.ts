/**
 * G1. DetectEngulfing — Primary reversal entry pattern
 *
 * Grading:
 *   A+ = at fresh zone + after sweep + volume + correct discount/premium + divergence
 *   A  = at zone + volume + correct location
 *   B  = at zone but missing volume or location
 *   C  = pattern exists but no zone → DO NOT TRADE
 */

import { OHLC, Zone, LiquiditySweep, PatternGrade } from "../../types.js";
import { isBullish, isBearish, bodySize, closeLocation } from "../../utils.js";

export interface DetectEngulfingInput {
  candles: OHLC[];
  timeframe: string;
  lookback?: number;
  contextZones?: Zone[];
  liquiditySweeps?: LiquiditySweep[];
}

export interface EngulfingPattern {
  type: "bullish_engulfing" | "bearish_engulfing";
  index: number;
  time: string;
  engulfingCandle: OHLC;
  priorCandle: OHLC;
  bodyRatio: number;
  closeLocation: "strong" | "moderate" | "weak";
  atZone: boolean;
  zoneId?: string;
  afterSweep: boolean;
  volumeConfirmed: boolean;
  grade: PatternGrade;
}

export interface DetectEngulfingOutput {
  patterns: EngulfingPattern[];
}

export function detectEngulfing(input: DetectEngulfingInput): DetectEngulfingOutput {
  const {
    candles,
    timeframe,
    lookback = 20,
    contextZones = [],
    liquiditySweeps = [],
  } = input;

  const data = candles.slice(-lookback);
  const patterns: EngulfingPattern[] = [];
  const avgVolume = data.reduce((s, c) => s + c.volume, 0) / data.length;

  for (let i = 1; i < data.length; i++) {
    const prior = data[i - 1];
    const curr = data[i];
    const priorBody = bodySize(prior);
    const currBody = bodySize(curr);

    // Skip tiny candles
    if (priorBody === 0 || currBody === 0) continue;

    let type: EngulfingPattern["type"] | null = null;

    // Bullish engulfing: prior bearish, current bullish, body engulfs
    if (isBearish(prior) && isBullish(curr) && curr.open <= prior.close && curr.close >= prior.open) {
      type = "bullish_engulfing";
    }
    // Bearish engulfing: prior bullish, current bearish, body engulfs
    if (isBullish(prior) && isBearish(curr) && curr.open >= prior.close && curr.close <= prior.open) {
      type = "bearish_engulfing";
    }

    if (!type) continue;

    const bodyRatio = currBody / priorBody;

    // Close location analysis
    const closeLoc = closeLocation(curr);
    let closeQuality: "strong" | "moderate" | "weak";
    if (type === "bullish_engulfing") {
      closeQuality = closeLoc > 0.7 ? "strong" : closeLoc > 0.4 ? "moderate" : "weak";
    } else {
      closeQuality = closeLoc < 0.3 ? "strong" : closeLoc < 0.6 ? "moderate" : "weak";
    }

    // Zone context
    const zoneMatch = contextZones.find(z => {
      if (type === "bullish_engulfing") {
        return (z.type === "demand" || z.type === "support" || z.type === "bullish_OB") &&
          curr.low >= z.low && curr.low <= z.high;
      }
      return (z.type === "supply" || z.type === "resistance" || z.type === "bearish_OB") &&
        curr.high >= z.low && curr.high <= z.high;
    });

    const atZone = !!zoneMatch;

    // After sweep check
    const afterSweep = liquiditySweeps.some(s => {
      const sweepRecent = Math.abs(s.sweepCandle.index - curr.index) <= 3;
      if (type === "bullish_engulfing") return s.direction === "bullish_reversal" && sweepRecent;
      return s.direction === "bearish_reversal" && sweepRecent;
    });

    // Volume confirmation
    const volumeConfirmed = curr.volume > avgVolume * 1.2;

    // Grading
    let grade: PatternGrade;
    const factors = [atZone, afterSweep, volumeConfirmed, closeQuality === "strong"].filter(Boolean).length;

    if (factors >= 3 && atZone) grade = "A+";
    else if (factors >= 2 && atZone) grade = "A";
    else if (atZone) grade = "B";
    else grade = "C";

    patterns.push({
      type,
      index: curr.index,
      time: curr.timestamp,
      engulfingCandle: curr,
      priorCandle: prior,
      bodyRatio: Math.round(bodyRatio * 100) / 100,
      closeLocation: closeQuality,
      atZone,
      zoneId: zoneMatch?.id,
      afterSweep,
      volumeConfirmed,
      grade,
    });
  }

  return { patterns };
}
