/**
 * Tool Candle Windows — Each tool declares its window category
 *
 * Window categories:
 *   - "FULL"      (all available candles)
 *   - "STRUCTURE" (2-3 swing cycles)
 *   - "RECENT"    (last session)
 *   - "INDICATOR" (min for calculation)
 *   - "PATTERN"   (last 5)
 *   - "NONE"      (doesn't use candles)
 */

export type WindowCategory = "FULL" | "STRUCTURE" | "RECENT" | "INDICATOR" | "PATTERN" | "NONE";

export interface ToolWindowConfig {
  [toolName: string]: WindowCategory;
}

export const TOOL_WINDOWS: ToolWindowConfig = {
  // Market Structure
  C1_IdentifySwingPoints: "STRUCTURE",
  C2_DetectTrend: "STRUCTURE",
  C3_DetectBOS: "STRUCTURE",
  C4_DetectCHoCH: "STRUCTURE",
  C5_GetHTFBias: "FULL",
  C6_DetectTrendExhaustion: "STRUCTURE",
  C7_DetectRangeExtreme: "STRUCTURE",
  C8_DetectOverextension: "RECENT",

  // Zones
  D1_DetectSupportResistance: "FULL",
  D2_DetectSupplyDemand: "FULL",
  D3_DetectOrderBlocks: "STRUCTURE",
  D4_ClassifyZoneStrength: "STRUCTURE",
  D5_GetKeyInstitutionalLevels: "NONE",
  D6_ProjectHTFZoneToLTF: "FULL",
  D7_DetectMitigationBlock: "STRUCTURE",
  D8_MapZoneBlockers: "STRUCTURE",

  // Liquidity
  E1_DetectFVG: "RECENT",
  E2_DetectLiquidityPools: "FULL",
  E3_DetectLiquiditySweep: "RECENT",
  E4_DetectInducement: "RECENT",
  E5_DetectStopHuntPattern: "RECENT",

  // Volume/Momentum
  F1_AnalyzeVolume: "RECENT",
  F2_DetectVolumeDivergence: "RECENT",
  F3_CalculateVWAP: "RECENT",
  F4_DetectVolumeClusters: "RECENT",
  F5_CalculateATR: "INDICATOR",
  F6_DetectVolatilityRegime: "RECENT",
  F7_DetectGap: "RECENT",
  F8_DetectRSIDivergence: "STRUCTURE",
  F9_DetectMomentumShift: "RECENT",
  F10_CalculateRSI: "INDICATOR",

  // Entry Signals
  G1_DetectEngulfing: "PATTERN",
  G2_DetectPinBar: "PATTERN",
  G3_DetectInsideBar: "PATTERN",
  G4_DetectDojiStar: "PATTERN",
  G5_DetectBreakAndRetest: "PATTERN",
  G6_DetectFailedBreakout: "PATTERN",

  // Entry Confirmation
  H1_WaitForCandleClose: "PATTERN",
  H2_DetectRecoveryCandle: "PATTERN",
  H3_CalculatePremiumDiscount: "PATTERN",
  H4_CalculateFibonacciLevels: "STRUCTURE",
  H5_FindConfluence: "STRUCTURE",

  // Risk
  I1_CalculateSLPlacement: "STRUCTURE",
  I2_CalculateTPTargets: "STRUCTURE",
  I3_CalculateRiskReward: "STRUCTURE",
  I4_CalculatePositionSize: "STRUCTURE",
  I5_CheckMaxOpenExposure: "NONE",

  // Execution Safety
  J1_MonitorSpread: "NONE",
  J2_CheckCorrelation: "NONE",

  // Scoring
  K1_ResolveConflicts: "NONE",
  K2_ScoreSetup: "NONE",
  K3_PreEntryChecklist: "NONE",
  K4_GenerateTradeNarrative: "NONE",
  K5_SaveEntrySnapshot: "NONE",

  // Management/State/Post-Trade/Multi-Symbol
  // ... (all "NONE" or as needed)
};
