/**
 * STEP 0 — Multi-Symbol Scan (Optional Pre-Step)
 * Tools: N1_ScanSymbols, N2_RankSetupsByQuality
 * Gate: NO (optional scan to find best symbol to trade)
 * 
 * Scans the watchlist for symbols near setup zones,
 * then ranks any found setups by quality.
 * Run this BEFORE the main pipeline to pick the best symbol.
 */

import { scanSymbols, rankSetupsByQuality } from "../../tools/multi-symbol/index.js";
import type { StepResult } from "../types.js";

export interface MultiSymbolScanInput {
  watchlist: string[];           // e.g. ["EUR/USD", "GBP/USD", "USD/JPY"]
  trendData: Record<string, {
    direction: string;
    nearZone: boolean;
  }>;
  setupScores?: Array<{
    setupId: string;
    symbol: string;
    score: number;
    rrRatio: number;
    confluenceCount: number;
  }>;
}

export function executeStep0_MultiSymbolScan(
  input: MultiSymbolScanInput
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];

  // ── N1: Scan Symbols ──
  toolsUsed.push("N1_ScanSymbols");
  const scanResult = scanSymbols({
    watchlist: input.watchlist,
    trendData: input.trendData,
  });

  // ── N2: Rank Setups (if there are scored setups to compare) ──
  let rankResult = null;
  if (input.setupScores && input.setupScores.length > 0) {
    toolsUsed.push("N2_RankSetupsByQuality");
    rankResult = rankSetupsByQuality(input.setupScores!);
  }

  return {
    status: "passed",
    toolsUsed,
    results: {
      scan: scanResult,
      ranking: rankResult,
      bestSymbol: rankResult?.[0]?.symbol ?? scanResult.find(s => s.setupPotential === 'high')?.symbol ?? input.watchlist[0],
    },
    duration: Date.now() - start,
  };
}
