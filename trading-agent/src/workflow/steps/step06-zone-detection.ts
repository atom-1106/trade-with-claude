/**
 * STEP 6 — Zone Detection
 * Tools: D1_DetectSupportResistance, D2_DetectSupplyDemand, D3_DetectOrderBlocks,
 *        D4_ClassifyZoneStrength, D5_GetKeyInstitutionalLevels,
 *        D6_ProjectHTFZoneToLTF, D7_DetectMitigationBlock
 * Gate: NO (but critical for entry zone selection)
 * 
 * Maps all tradeable zones: S/R, supply/demand, order blocks,
 * institutional levels. Classifies strength and projects HTF zones
 * down to the entry timeframe. Detects mitigated (role-flipped) zones.
 */

import { detectSupportResistance } from "../../tools/zones/detectSupportResistance.js";
import { detectSupplyDemand } from "../../tools/zones/detectSupplyDemand.js";
import { detectOrderBlocks } from "../../tools/zones/detectOrderBlocks.js";
import { classifyZoneStrength } from "../../tools/zones/classifyZoneStrength.js";
import { getKeyInstitutionalLevels } from "../../tools/zones/getKeyInstitutionalLevels.js";
import { projectHTFZoneToLTF } from "../../tools/zones/projectHTFZoneToLTF.js";
import { detectMitigationBlock } from "../../tools/zones/detectMitigationBlock.js";
import { selectZonesByProximity } from "./zoneSelection.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep6_ZoneDetection(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];
  const currentPrice = config.entryCandles[config.entryCandles.length - 1].close;

  // ── D1: Support & Resistance ──
  toolsUsed.push("D1_DetectSupportResistance");
  const srResult = detectSupportResistance({
    candles: config.entryCandles,
    timeframe: config.entryTimeframe,
    symbol: config.symbol,
    ctx: state.marketContext,
  });
  state.supportResistanceZones = srResult.zones ?? [srResult];

  // ── D2: Supply & Demand ──
  toolsUsed.push("D2_DetectSupplyDemand");
  const sdResult = detectSupplyDemand({
    candles: config.entryCandles,
    timeframe: config.entryTimeframe,
    symbol: config.symbol,
  });
  state.supplyDemandZones = sdResult.zones ?? [sdResult];

  // ── D3: Order Blocks ──
  toolsUsed.push("D3_DetectOrderBlocks");
  const obResult = detectOrderBlocks({
    candles: config.entryCandles,
    timeframe: config.entryTimeframe,
    symbol: config.symbol,
    swingPoints: state.swingPoints,
  });
  state.orderBlocks = obResult.orderBlocks ?? [];

  // ── D4: Classify Zone Strength (for each detected zone) ──
  toolsUsed.push("D4_ClassifyZoneStrength");
  // D3 (Phase 6, 2026-05-17): sort by proximity-to-spot and reserve a
  // minimum slot for order blocks so OBs aren't silently dropped when
  // SR/SD zones happen to be closer. Postmortem #287 flagged
  // `ob_inventory_too_short` because the previous flat `.slice(0, 10)`
  // ate all OBs when other zones crowded the head.
  const allRawZones = selectZonesByProximity({
    orderBlocks: state.orderBlocks ?? [],
    otherZones: [
      ...(state.supportResistanceZones ?? []),
      ...(state.supplyDemandZones ?? []),
    ],
    currentPrice,
    zoneLimit: 10,
    obMinReserved: 3,
  });
  state.zoneStrengths = new Map();
  for (const zone of allRawZones) {
    const strengthResult = classifyZoneStrength({
      zone,
      currentPrice,
      htfZoneAlignment: state.htfBias?.htfBias === state.trend?.trend,
      atRoundNumber: Math.abs(currentPrice % (currentPrice > 10 ? 100 : 0.01)) < 0.001,
      failedBreakAttempts: 0,
      timeInPlay: 3600,
    });
    state.zoneStrengths.set(zone.id ?? `zone_${allRawZones.indexOf(zone)}`, strengthResult);
  }

  // ── D5: Institutional Levels ──
  toolsUsed.push("D5_GetKeyInstitutionalLevels");
  const instResult = getKeyInstitutionalLevels({
    symbol: config.symbol,
    currentPrice,
    previousDayHigh: config.previousDayHigh,
    previousDayLow: config.previousDayLow,
    previousDayClose: config.previousDayClose,
    previousWeekHigh: config.previousWeekHigh,
    previousWeekLow: config.previousWeekLow,
    previousMonthHigh: config.previousMonthHigh,
    previousMonthLow: config.previousMonthLow,
    dailyOpen: config.dailyOpen,
    weeklyOpen: config.weeklyOpen,
    monthlyOpen: config.monthlyOpen,
  });
  state.institutionalLevels = instResult.levels ?? [instResult];

  // ── D6: Project HTF Zones to LTF ──
  toolsUsed.push("D6_ProjectHTFZoneToLTF");
  state.htfProjectedZones = [];
  // Project each HTF zone onto the entry timeframe candles
  const htfZones = [
    ...(state.supportResistanceZones?.filter(z => z.timeframe && z.timeframe !== config.entryTimeframe) ?? []),
  ];
  for (const htfZone of htfZones.slice(0, 3)) {
    const projected = projectHTFZoneToLTF({
      htfZone,
      ltfCandles: config.entryCandles,
      ltfTimeframe: config.entryTimeframe,
      symbol: config.symbol,
    });
    state.htfProjectedZones.push(projected);
  }

  // ── D7: Detect Mitigation Blocks ──
  toolsUsed.push("D7_DetectMitigationBlock");
  state.mitigationBlocks = [];
  for (const zone of allRawZones.slice(0, 5)) {
    const mitResult = detectMitigationBlock({
      brokenZone: zone,
      candles: config.entryCandles,
      breakDirection: state.trend?.trend === "bullish" ? "bullish" : "bearish",
    });
    if (mitResult.mitigationBlock) {
      state.mitigationBlocks.push(mitResult);
    }
  }

  // ── Combine all zones into a single list ──
  state.allZones = [
    ...allRawZones,
    ...(state.htfProjectedZones ?? []),
  ];

  return {
    status: "passed",
    toolsUsed,
    results: {
      supportResistance: srResult,
      supplyDemand: sdResult,
      orderBlocks: obResult,
      zoneCount: state.allZones.length,
      institutionalLevels: instResult,
      htfProjections: state.htfProjectedZones.length,
      mitigationBlocks: state.mitigationBlocks.length,
    },
    duration: Date.now() - start,
  };
}
