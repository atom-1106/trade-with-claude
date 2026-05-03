/**
 * STEP 15 — Trade Management (Post-Entry Loop)
 * Tools: L1_ValidateSetup, L2_ManageBreakeven, L3_TrailStopLoss,
 *        L4_ManagePartialClose, L5_DetectTradeExitSignal,
 *        M2_GetActiveStructures, M3_UpdateZoneStatus
 * Gate: NO (runs continuously while trade is open)
 * 
 * This step is designed to be called repeatedly during an active trade.
 * It monitors setup validity, manages SL (breakeven + trailing),
 * handles partial closes at TP levels, and detects exit signals.
 */

import { validateSetup } from "../../tools/management/validateSetup.js";
import { manageBreakeven } from "../../tools/management/manageBreakeven.js";
import { trailStopLoss } from "../../tools/management/trailStopLoss.js";
import { managePartialClose } from "../../tools/management/managePartialClose.js";
import { detectTradeExitSignal } from "../../tools/management/detectTradeExitSignal.js";
import { getActiveStructures, updateZoneStatus } from "../../tools/state/index.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export interface TradeManagementInput {
  currentPrice: number;
  currentCandles: any[];  // latest candles for real-time analysis
  setupId: string;
  tp1Hit?: boolean;
  tp2Hit?: boolean;
}

export function executeStep15_TradeManagement(
  config: PipelineConfig,
  state: PipelineState,
  tradeInput: TradeManagementInput
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];
  const direction = state.proposedDirection ?? "long";
  const entry = state.entryPrice!;
  const sl = state.slPlacement?.[state.slPlacement.recommended]?.price ?? entry * (direction === "long" ? 0.99 : 1.01);
  const tp1Price = state.tpTargets?.tp1?.price ?? entry * (direction === "long" ? 1.02 : 0.98);
  const tp2Price = state.tpTargets?.tp2?.price ?? tp1Price * (direction === "long" ? 1.01 : 0.99);
  const tp3Price = state.tpTargets?.tp3?.price ?? tp2Price * (direction === "long" ? 1.01 : 0.99);

  // ── M2: Get Active Structures ──
  toolsUsed.push("M2_GetActiveStructures");
  const activeStructures = getActiveStructures({
    symbol: config.symbol,
  });

  // ── L1: Validate Setup (is trade still valid?) ──
  toolsUsed.push("L1_ValidateSetup");
  const validationResult = validateSetup({
    setupId: tradeInput.setupId,
    direction,
    entryPrice: entry,
    stopLoss: sl,
    takeProfit: tp1Price,
    currentPrice: tradeInput.currentPrice,
    activeZones: (activeStructures as any[]).map((s: any) => s.data) ?? state.allZones ?? [],
    currentTrend: state.trend ?? {
      trend: "range" as const,
      maturity: "mid" as const,
      swingCount: 0,
      rangeDetected: true,
      lastSwingHigh: null,
      lastSwingLow: null,
      trendStartTime: new Date().toISOString(),
      trendDuration: 0,
      reliability: "weak" as const,
    },
  });

  // ── L2: Breakeven Management ──
  toolsUsed.push("L2_ManageBreakeven");
  const oneR = Math.abs(tp1Price - entry) / 2;  // 1R = half distance to TP1
  const beResult = manageBreakeven({
    entryPrice: entry,
    direction,
    currentPrice: tradeInput.currentPrice,
    stopLoss: sl,
    spread: config.currentSpread,
    oneR,
    symbol: config.symbol,
  });

  // ── L3: Trail Stop Loss ──
  toolsUsed.push("L3_TrailStopLoss");
  const currentSL = beResult.moveToBreakeven ? beResult.newSL : sl;
  const trailResult = trailStopLoss({
    direction,
    currentSL,
    currentPrice: tradeInput.currentPrice,
    ltfSwingPoints: state.swingPoints ?? [],
    atr: state.atr!,
    symbol: config.symbol,
  });

  // ── L4: Partial Close Management ──
  toolsUsed.push("L4_ManagePartialClose");
  const partialResult = managePartialClose({
    currentPrice: tradeInput.currentPrice,
    direction,
    tp1: tp1Price,
    tp2: tp2Price,
    tp3: tp3Price,
    positionSize: state.positionSize?.lotSize ?? 0.1,
    partialStrategy: "50_50",
    tp1Hit: tradeInput.tp1Hit,
    tp2Hit: tradeInput.tp2Hit,
  });

  // ── L5: Detect Exit Signal ──
  toolsUsed.push("L5_DetectTradeExitSignal");
  const exitResult = detectTradeExitSignal({
    direction,
    candles: tradeInput.currentCandles.length > 0 ? tradeInput.currentCandles : config.entryCandles,
    currentTrend: state.trend ?? {
      trend: "range" as const,
      maturity: "mid" as const,
      swingCount: 0,
      rangeDetected: true,
      lastSwingHigh: null,
      lastSwingLow: null,
      trendStartTime: new Date().toISOString(),
      trendDuration: 0,
      reliability: "weak" as const,
    },
    hasBOSAgainst: state.bos?.detected === true && state.bos?.direction !== (direction === "long" ? "bullish" : "bearish"),
    hasCHoCHAgainst: state.choch?.detected === true,
    hasOpposingEngulfing: false,
    hasDivergenceAgainst: state.rsiDivergence?.divergence === true && state.rsiDivergence?.direction !== (direction === "long" ? "bullish" : "bearish"),
  });

  // ── M3: Update Zone Status if any zones are broken ──
  toolsUsed.push("M3_UpdateZoneStatus");
  // Check if price has broken through any active zones
  for (const zone of (state.allZones ?? []).slice(0, 3)) {
    if (zone.id && zone.status === "active") {
      const zoneHigh = zone.high ?? zone.price;
      const zoneLow = zone.low ?? zone.price;
      if (tradeInput.currentPrice > zoneHigh || tradeInput.currentPrice < zoneLow) {
        updateZoneStatus({
          zoneId: zone.id,
          newStatus: "broken",
          reason: `Price ${tradeInput.currentPrice} broke through zone [${zoneLow}-${zoneHigh}]`,
        });
      }
    }
  }

  return {
    status: "passed",
    toolsUsed,
    results: {
      setupValid: validationResult,
      breakeven: beResult,
      trailingStop: trailResult,
      partialClose: partialResult,
      exitSignal: exitResult,
      activeStructures,
      currentSL: trailResult.trail ? trailResult.newSL : (beResult.moveToBreakeven ? beResult.newSL : sl),
      shouldExit: exitResult.exitSignal === true || validationResult.valid === false,
      exitReason: exitResult.exitSignal ? exitResult.recommendation : (validationResult.valid === false ? "setup_invalidated" : null),
    },
    duration: Date.now() - start,
  };
}
