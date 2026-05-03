/**
 * K4. GenerateTradeNarrative — Human-readable trade rationale for audit trail.
 */

import { generateId, priceToPips } from "../../utils.js";

export interface GenerateTradeNarrativeInput {
  symbol: string;
  direction: "long" | "short";
  entry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2?: number;
  score: number;
  bias: string;
  zoneDescription: string;
  entryTrigger: string;
  confluenceDetails: string[];
  volumeNote: string;
  location: string;
  session: string;
  riskNote: string;
  deductions: string[];
}

export interface GenerateTradeNarrativeOutput {
  narrative: string;
  timestamp: string;
  setupId: string;
}

export function generateTradeNarrative(input: GenerateTradeNarrativeInput): GenerateTradeNarrativeOutput {
  const {
    symbol, direction, entry, stopLoss, takeProfit1, takeProfit2,
    score, bias, zoneDescription, entryTrigger, confluenceDetails,
    volumeNote, location, session, riskNote, deductions,
  } = input;

  // Use the canonical symbol-aware pip converter. The previous
  // `entry > 50 ? 1 : 10000` heuristic produced wrong pip counts for XAU
  // (~2000 → factor 1 instead of 10) and JPY (~150 → factor 1 instead of 100),
  // making narratives misreport SL/TP distances by 10×–1000× on those symbols.
  const slPips = priceToPips(Math.abs(entry - stopLoss), symbol);
  const tp1Pips = priceToPips(Math.abs(takeProfit1 - entry), symbol);
  const rr1 = slPips > 0 ? (tp1Pips / slPips).toFixed(1) : "?";

  const lines = [
    `${direction.toUpperCase()} ${symbol} @ ${entry} | SL: ${stopLoss} (${slPips.toFixed(1)} pips) | TP1: ${takeProfit1} (${tp1Pips.toFixed(1)} pips, 1:${rr1})`,
    takeProfit2 ? `  TP2: ${takeProfit2}` : "",
    `  BIAS: ${bias}`,
    `  ZONE: ${zoneDescription}`,
    `  ENTRY: ${entryTrigger}`,
    `  CONFLUENCE: ${confluenceDetails.length} factors (${confluenceDetails.join(" + ")})`,
    `  VOLUME: ${volumeNote}`,
    `  LOCATION: ${location}`,
    `  SESSION: ${session}`,
    `  SCORE: ${score}/10${deductions.length > 0 ? " | Deductions: " + deductions.join(", ") : " | No deductions"}`,
    `  RISK: ${riskNote}`,
  ].filter(Boolean);

  const setupId = generateId();
  return {
    narrative: lines.join("\n"),
    timestamp: new Date().toISOString(),
    setupId,
  };
}
