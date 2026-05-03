/**
 * D4. ClassifyZoneStrength — Score any zone on a 0-10 scale
 *
 * Combines multiple factors into a single tradeable score:
 *   freshness, impulse magnitude, HTF alignment, round numbers,
 *   failed breaks, time decay, volume
 */

import { Zone, VolumeData } from "../../types.js";

export interface ClassifyZoneStrengthInput {
  zone: Zone;
  currentPrice: number;
  htfZoneAlignment: boolean;
  atRoundNumber: boolean;
  failedBreakAttempts: number;
  volumeAtZone?: VolumeData;
  timeInPlay: number; // hours since zone formed
}

export interface ClassifyZoneStrengthOutput {
  strength: number;
  factors: {
    freshness: number;
    impulseMagnitude: number;
    htfAlignment: number;
    roundNumber: number;
    failedBreaks: number;
    timeDecay: number;
    volume: number;
  };
  holdProbability: number;
  recommendation: "strong_trade_from" | "moderate_trade_from" | "weak_avoid" | "broken_skip";
}

export function classifyZoneStrength(input: ClassifyZoneStrengthInput): ClassifyZoneStrengthOutput {
  const {
    zone,
    currentPrice,
    htfZoneAlignment,
    atRoundNumber,
    failedBreakAttempts,
    volumeAtZone,
    timeInPlay,
  } = input;

  const factors = {
    freshness: 0,
    impulseMagnitude: 0,
    htfAlignment: 0,
    roundNumber: 0,
    failedBreaks: 0,
    timeDecay: 0,
    volume: 0,
  };

  // Freshness: fresh zones are gold, exhausted zones are traps
  switch (zone.freshness) {
    case "fresh": factors.freshness = 3; break;
    case "tested": factors.freshness = 1; break;
    case "retested": factors.freshness = 0; break;
    case "exhausted": factors.freshness = -1; break;
  }

  // Impulse magnitude (departure speed)
  switch (zone.departureSpeed) {
    case "explosive": factors.impulseMagnitude = 2; break;
    case "strong": factors.impulseMagnitude = 1; break;
    case "gradual": factors.impulseMagnitude = 0; break;
  }

  // HTF alignment
  factors.htfAlignment = htfZoneAlignment ? 2 : 0;

  // Round number (psychological magnet)
  factors.roundNumber = atRoundNumber ? 1 : 0;

  // Failed break attempts
  // First failed break strengthens. Each additional weakens (orders absorb)
  if (failedBreakAttempts === 1) factors.failedBreaks = 1;
  else if (failedBreakAttempts >= 2) factors.failedBreaks = 1 - (failedBreakAttempts - 1);

  // Time decay: zones age with every passing day
  factors.timeDecay = -Math.floor(timeInPlay / 24) * 0.5;
  factors.timeDecay = Math.max(-3, factors.timeDecay); // cap decay

  // Volume
  if (volumeAtZone) {
    if (volumeAtZone.climax) factors.volume = 1;
    else if (volumeAtZone.ratio > 1.5) factors.volume = 0.5;
  }

  // Total strength
  const raw = Object.values(factors).reduce((a, b) => a + b, 0);
  const strength = Math.max(0, Math.min(10, Math.round(raw + 5))); // normalize 0-10

  // Hold probability estimation
  let holdProbability: number;
  if (strength >= 8) holdProbability = 75;
  else if (strength >= 6) holdProbability = 60;
  else if (strength >= 4) holdProbability = 45;
  else holdProbability = 30;

  // Recommendation
  let recommendation: ClassifyZoneStrengthOutput["recommendation"];
  if (zone.status === "BROKEN") recommendation = "broken_skip";
  else if (strength >= 7) recommendation = "strong_trade_from";
  else if (strength >= 4) recommendation = "moderate_trade_from";
  else recommendation = "weak_avoid";

  return { strength, factors, holdProbability, recommendation };
}
