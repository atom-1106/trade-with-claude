/**
 * STEP 11 — Risk Calculation
 * Tools: D8_MapZoneBlockers, I1_CalculateSLPlacement, I2_CalculateTPTargets,
 *        I3_CalculateRiskReward, I4_CalculatePositionSize, I5_CheckMaxOpenExposure
 * Gate: YES — RR must be >= 2.0, exposure must be within limits
 * 
 * Calculates the complete trade setup: SL, TP, RR, position size,
 * and validates against maximum exposure rules.
 */

import { mapZoneBlockers } from "../../tools/zones/mapZoneBlockers.js";
import { calculateSLPlacement } from "../../tools/risk/calculateSLPlacement.js";
import { calculateTPTargets } from "../../tools/risk/calculateTPTargets.js";
import { calculateRiskReward } from "../../tools/risk/calculateRiskReward.js";
import { calculatePositionSize } from "../../tools/risk/calculatePositionSize.js";
import { checkMaxOpenExposure } from "../../tools/risk/checkMaxOpenExposure.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep11_RiskCalculation(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];
  const errors: string[] = [];
  const currentPrice = config.entryCandles[config.entryCandles.length - 1].close;
  const direction = state.proposedDirection ?? "long";
  state.entryPrice = currentPrice;

  // ── I1: SL Placement ──
  toolsUsed.push("I1_CalculateSLPlacement");
  const nearestZone = (state.allZones ?? [])[0] ?? {
    type: "support", high: currentPrice * 0.995, low: currentPrice * 0.99,
  };
  const slResult = calculateSLPlacement({
    entryPrice: currentPrice,
    direction,
    nearestZone,
    nearestLiquidityPool: (state.liquidityPools ?? [])[0],
    atr: state.atr!,
    spread: config.currentSpread,
    symbol: config.symbol,
    ctx: state.marketContext,
  });
  state.slPlacement = slResult;

  // ── D8: Map Zone Blockers (needed for TP calculation) ──
  toolsUsed.push("D8_MapZoneBlockers");
  const blockersResult = mapZoneBlockers({
    entryPrice: currentPrice,
    direction,
    symbol: config.symbol,
    zones: state.allZones?.slice(0, 10) ?? [],
    institutionalLevels: state.institutionalLevels ?? [],
    liquidityPools: state.liquidityPools ?? [],
    fvgLevels: state.fvgs?.map(f => ({
      high: f.high ?? 0, low: f.low ?? 0, type: f.type ?? "bullish",
    })),
    ctx: state.marketContext,
  });
  state.zoneBlockers = blockersResult;

  // ── I2: TP Targets ──
  toolsUsed.push("I2_CalculateTPTargets");
  const slPrice = slResult[slResult.recommended].price;
  const slDistance = Math.abs(currentPrice - slPrice);
  // Generate target levels at 1R, 2R, 3R from entry
  const targetMultiplier = direction === "long" ? 1 : -1;
  const targets = [
    { price: currentPrice + slDistance * 1.5 * targetMultiplier, label: "TP1 (1.5R)" },
    { price: currentPrice + slDistance * 2.0 * targetMultiplier, label: "TP2 (2R)" },
    { price: currentPrice + slDistance * 3.0 * targetMultiplier, label: "TP3 (3R)" },
  ];
  const tpResult = calculateTPTargets({
    entryPrice: currentPrice,
    stopLoss: slPrice,
    direction,
    targets,
    blockers: blockersResult.blockers ?? [],
    symbol: config.symbol,
  });
  state.tpTargets = tpResult;

  // ── I3: Risk/Reward ──
  toolsUsed.push("I3_CalculateRiskReward");
  const tp1 = tpResult.tp1?.price ?? targets[0].price;
  const rrResult = calculateRiskReward({
    entry: currentPrice,
    stopLoss: slPrice,
    takeProfit: tp1,
    estimatedSlippage: 0.5,
    spread: config.currentSpread,
  });
  state.riskReward = rrResult;

  // ── I4: Position Size ──
  toolsUsed.push("I4_CalculatePositionSize");
  const slPips = slResult[slResult.recommended].distancePips;
  const posResult = calculatePositionSize({
    accountBalance: config.accountBalance,
    riskPercent: config.riskPercent,
    stopLossPips: slPips,
    symbol: config.symbol,
    pipValue: config.pipValue,
    existingExposurePercent: config.existingExposurePercent,
  });
  state.positionSize = posResult;

  // ── I5: Max Open Exposure ──
  toolsUsed.push("I5_CheckMaxOpenExposure");
  const exposureResult = checkMaxOpenExposure({
    openPositions: config.openPositions,
    proposedTrade: {
      symbol: config.symbol,
      direction,
      riskPercent: config.riskPercent,
    },
  });
  state.exposureCheck = exposureResult;

  // ── Gate Check — RR >= 2.0 and exposure within limits ──
  const rrOk = (rrResult.adjustedRR ?? rrResult.rawRR ?? 0) >= 2.0;
  const exposureOk = exposureResult.canTrade !== false;

  if (!rrOk) errors.push(`Risk/Reward too low: ${(rrResult.adjustedRR ?? rrResult.rawRR ?? 0).toFixed(2)} (min 2.0)`);
  if (!exposureOk) errors.push("Maximum open exposure exceeded");

  const gatePassed = rrOk && exposureOk;

  return {
    status: gatePassed ? "passed" : "gate_blocked",
    toolsUsed,
    results: {
      slPlacement: slResult,
      zoneBlockers: blockersResult,
      tpTargets: tpResult,
      riskReward: rrResult,
      positionSize: posResult,
      exposure: exposureResult,
    },
    duration: Date.now() - start,
    gateResult: { passed: gatePassed, reason: gatePassed ? undefined : errors.join("; ") },
    errors: errors.length > 0 ? errors : undefined,
  };
}
