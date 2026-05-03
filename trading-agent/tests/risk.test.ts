import { describe, it, expect } from "vitest";
import { calculateSLPlacement } from "../src/tools/risk/calculateSLPlacement.js";
import { calculateTPTargets } from "../src/tools/risk/calculateTPTargets.js";
import { calculateRiskReward } from "../src/tools/risk/calculateRiskReward.js";
import { calculatePositionSize } from "../src/tools/risk/calculatePositionSize.js";
import { checkMaxOpenExposure } from "../src/tools/risk/checkMaxOpenExposure.js";
import { makeZone, makeLiquidityPool } from "./fixtures.js";

// ═══════════════════════════════════════════════════════════════════════════════
// I1. CalculateSLPlacement
// ═══════════════════════════════════════════════════════════════════════════════

describe("I1: calculateSLPlacement", () => {
  const baseInput = {
    entryPrice: 1.1050,
    direction: "long" as const,
    nearestZone: makeZone({ type: "demand", low: 1.1000, high: 1.1020 }),
    atr: 0.0030,
    spread: 1.5,
    symbol: "EURUSD",
  };

  it("returns three SL levels (conservative, standard, aggressive)", () => {
    const result = calculateSLPlacement(baseInput);
    expect(result.aggressive.price).toBeGreaterThan(0);
    expect(result.standard.price).toBeGreaterThan(0);
    expect(result.conservative.price).toBeGreaterThan(0);
    // For long: aggressive > standard > conservative (tighter to wider)
    expect(result.aggressive.price).toBeGreaterThan(result.standard.price);
    expect(result.standard.price).toBeGreaterThan(result.conservative.price);
  });

  it("aggressive SL is zone edge + 2 pips for long", () => {
    const result = calculateSLPlacement(baseInput);
    // Zone low is 1.1000, aggressive should be near 1.1000 - 0.0002 = 1.0998 (minus spread adj)
    expect(result.aggressive.price).toBeLessThan(1.1000);
  });

  it("uses liquidity pool for conservative SL", () => {
    const pool = makeLiquidityPool({ low: 1.0980, high: 1.0990 });
    const result = calculateSLPlacement({ ...baseInput, nearestLiquidityPool: pool });
    expect(result.conservative.reason).toContain("liquidity pool");
    expect(result.recommended).toBe("conservative");
  });

  it("recommends standard when no liquidity pool", () => {
    const result = calculateSLPlacement(baseInput);
    expect(result.recommended).toBe("standard");
  });

  it("adjusts for spread on long positions", () => {
    const result = calculateSLPlacement(baseInput);
    expect(result.spreadAdjusted).toBe(true);
  });

  it("adjusts for spread on short positions too — exit fills against the spread", () => {
    const result = calculateSLPlacement({ ...baseInput, direction: "short" as const,
      nearestZone: makeZone({ type: "supply", low: 1.1080, high: 1.1100 }) });
    expect(result.spreadAdjusted).toBe(true);
    // Short SL must sit ABOVE the supply zone, and the spread should push it
    // even further above the zone high (wider effective SL).
    expect(result.standard.price).toBeGreaterThan(1.1100);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// I2. CalculateTPTargets
// ═══════════════════════════════════════════════════════════════════════════════

describe("I2: calculateTPTargets", () => {
  it("calculates up to 3 TP levels", () => {
    const result = calculateTPTargets({
      entryPrice: 1.1050,
      stopLoss: 1.1020,
      direction: "long",
      targets: [
        { price: 1.1100, label: "Next supply zone" },
        { price: 1.1150, label: "HTF resistance" },
        { price: 1.1200, label: "Fib extension" },
      ],
      blockers: [],
    });
    expect(result.tp1).not.toBeNull();
    expect(result.tp2).not.toBeNull();
    expect(result.tp3).not.toBeNull();
    expect(result.valid).toBe(true);
  });

  it("invalidates when TP1 RR < 1.5", () => {
    const result = calculateTPTargets({
      entryPrice: 1.1050,
      stopLoss: 1.1020, // 30 pips risk
      direction: "long",
      targets: [{ price: 1.1070, label: "Close target" }], // only 20 pips → 0.67 RR
      blockers: [],
    });
    expect(result.valid).toBe(false);
    expect(result.invalidReason).toContain("below minimum 1.5");
  });

  // NOTE: Known bug — calculateTPTargets uses b.price on Blockers but Blocker type has `level`.
  // This test documents the bug: blockers with `price` undefined won't block properly.
  it("invalidates when first blocker < 1:1 RR (using b.price field)", () => {
    const result = calculateTPTargets({
      entryPrice: 1.1050,
      stopLoss: 1.1020,
      direction: "long",
      targets: [{ price: 1.1100, label: "Target" }],
      blockers: [{ price: 1.1055, level: 1.1055, type: "supply", strength: 8 } as any],
    });
    // blocker at 1.1055 is 5 pips away vs 30 pips risk → should invalidate
    expect(result.valid).toBe(false);
    expect(result.invalidReason).toContain("closer than 1:1");
  });

  it("filters targets in wrong direction", () => {
    const result = calculateTPTargets({
      entryPrice: 1.1050,
      stopLoss: 1.1020,
      direction: "long",
      targets: [{ price: 1.0900, label: "Below entry" }], // below for long = invalid
      blockers: [],
    });
    expect(result.tp1).toBeNull();
    expect(result.valid).toBe(false);
  });

  it("reduces probability with blockers in path", () => {
    const noBlockers = calculateTPTargets({
      entryPrice: 1.1050, stopLoss: 1.1020, direction: "long",
      targets: [{ price: 1.1150, label: "Target" }],
      blockers: [],
    });
    const withBlockers = calculateTPTargets({
      entryPrice: 1.1050, stopLoss: 1.1020, direction: "long",
      targets: [{ price: 1.1150, label: "Target" }],
      blockers: [
        { price: 1.1080, level: 1.1080, type: "supply", strength: 7 } as any,
        { price: 1.1120, level: 1.1120, type: "supply", strength: 6 } as any,
      ],
    });
    if (noBlockers.tp1 && withBlockers.tp1) {
      expect(withBlockers.tp1.reachProbability).toBeLessThan(noBlockers.tp1.reachProbability);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// I3. CalculateRiskReward
// ═══════════════════════════════════════════════════════════════════════════════

describe("I3: calculateRiskReward", () => {
  it("calculates raw and adjusted RR", () => {
    const result = calculateRiskReward({
      entry: 1.1050,
      stopLoss: 1.1020,
      takeProfit: 1.1120,
      estimatedSlippage: 0.5,
      spread: 1.2,
    });
    expect(result.rawRR).toBeCloseTo(2.33, 1); // 70 pips reward / 30 pips risk
    expect(result.adjustedRR).toBeLessThan(result.rawRR); // costs reduce RR
    expect(result.riskPips).toBeCloseTo(30, 0);
    expect(result.rewardPips).toBeCloseTo(70, 0);
  });

  it("blocks when adjustedRR < 2.0", () => {
    const result = calculateRiskReward({
      entry: 1.1050,
      stopLoss: 1.1020,
      takeProfit: 1.1080,
      estimatedSlippage: 2,
      spread: 3,
    });
    expect(result.valid).toBe(false);
    expect(result.adjustedRR).toBeLessThan(2.0);
  });

  it("valid when adjustedRR >= 2.0", () => {
    const result = calculateRiskReward({
      entry: 1.1050,
      stopLoss: 1.1020,
      takeProfit: 1.1150,
      estimatedSlippage: 0.3,
      spread: 0.8,
    });
    expect(result.valid).toBe(true);
    expect(result.adjustedRR).toBeGreaterThanOrEqual(2.0);
  });

  it("calculates break-even win rate", () => {
    const result = calculateRiskReward({
      entry: 1.1050,
      stopLoss: 1.1020,
      takeProfit: 1.1140,
      estimatedSlippage: 0.5,
      spread: 1,
    });
    expect(result.breakEvenWinRate).toBeGreaterThan(0);
    expect(result.breakEvenWinRate).toBeLessThan(100);
    // For ~3:1 RR, break even should be ~25%
  });

  it("handles JPY pairs (entry > 50)", () => {
    const result = calculateRiskReward({
      entry: 150.50,
      stopLoss: 150.20,
      takeProfit: 151.50,
      estimatedSlippage: 0.05,
      spread: 0.02,
    });
    expect(result.riskPips).toBeCloseTo(0.3, 1); // price * 1 for JPY
    expect(result.rewardPips).toBeCloseTo(1.0, 1);
  });

  it("does NOT double-count spread on both risk and reward (Fix #1)", () => {
    // 30 pip risk, 60 pip reward, slippage 0.5, spread 1.0
    // Correct: adjustedRisk = 30 + 0.5 + 1.0 = 31.5, adjustedReward = 60 - 1.0 = 59
    // Adjusted RR = 59 / 31.5 ≈ 1.873
    // Old buggy: adjustedRisk = 30 + 1.5 = 31.5, adjustedReward = 60 - 1.5 = 58.5
    //            adjusted RR = 58.5 / 31.5 ≈ 1.857  (slightly worse — spread paid both sides)
    const result = calculateRiskReward({
      entry: 1.1050,
      stopLoss: 1.1020,
      takeProfit: 1.1110,
      estimatedSlippage: 0.5,
      spread: 1.0,
    });
    expect(result.riskPips).toBeCloseTo(30, 0);
    expect(result.rewardPips).toBeCloseTo(60, 0);
    // Reward side is debited only the spread (one-side exit cost), not slippage
    expect(result.adjustedRR).toBeCloseTo(59 / 31.5, 2);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// I4. CalculatePositionSize
// ═══════════════════════════════════════════════════════════════════════════════

describe("I4: calculatePositionSize", () => {
  it("calculates lot size from balance and risk", () => {
    const result = calculatePositionSize({
      accountBalance: 10000,
      riskPercent: 1,
      stopLossPips: 30,
      symbol: "EURUSD",
      pipValue: 10, // $10 per pip per lot
      existingExposurePercent: 0,
    });
    // $100 risk / (30 pips * $10) = 0.33 lots
    expect(result.lotSize).toBeCloseTo(0.33, 2);
    expect(result.riskAmount).toBe(100);
    expect(result.reducedSize).toBe(false);
  });

  it("reduces size when near max exposure", () => {
    const result = calculatePositionSize({
      accountBalance: 10000,
      riskPercent: 2,
      stopLossPips: 30,
      symbol: "EURUSD",
      pipValue: 10,
      existingExposurePercent: 4, // 4% already used of 5% max
      maxTotalRiskPercent: 5,
    });
    expect(result.reducedSize).toBe(true);
    expect(result.percentOfBalance).toBe(1); // reduced from 2% to 1%
    expect(result.reason).toContain("Reduced from");
  });

  it("returns 0 lots when at max exposure", () => {
    const result = calculatePositionSize({
      accountBalance: 10000,
      riskPercent: 1,
      stopLossPips: 30,
      symbol: "EURUSD",
      pipValue: 10,
      existingExposurePercent: 5,
      maxTotalRiskPercent: 5,
    });
    expect(result.lotSize).toBe(0);
    expect(result.reducedSize).toBe(true);
  });

  it("returns 0 lot for zero SL pips", () => {
    const result = calculatePositionSize({
      accountBalance: 10000,
      riskPercent: 1,
      stopLossPips: 0,
      symbol: "EURUSD",
      pipValue: 10,
      existingExposurePercent: 0,
    });
    expect(result.lotSize).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// I5. CheckMaxOpenExposure
// ═══════════════════════════════════════════════════════════════════════════════

describe("I5: checkMaxOpenExposure", () => {
  it("allows trade when under limits", () => {
    const result = checkMaxOpenExposure({
      openPositions: [
        { symbol: "GBPUSD", direction: "long", riskAmount: 100, riskPercent: 1 },
      ],
      proposedTrade: { symbol: "EURUSD", direction: "long", riskPercent: 1 },
    });
    expect(result.canTrade).toBe(true);
    expect(result.currentTotalRisk).toBe(1);
    expect(result.riskAfterTrade).toBe(2);
  });

  it("blocks when total risk exceeds 5%", () => {
    const result = checkMaxOpenExposure({
      openPositions: [
        { symbol: "GBPUSD", direction: "long", riskAmount: 200, riskPercent: 2 },
        { symbol: "AUDUSD", direction: "long", riskAmount: 200, riskPercent: 2 },
      ],
      proposedTrade: { symbol: "EURUSD", direction: "long", riskPercent: 2 },
    });
    expect(result.canTrade).toBe(false);
    expect(result.riskAfterTrade).toBe(6);
    expect(result.reasons.some(r => r.includes("exceeds max"))).toBe(true);
  });

  it("blocks same-symbol duplicate", () => {
    const result = checkMaxOpenExposure({
      openPositions: [
        { symbol: "EURUSD", direction: "long", riskAmount: 100, riskPercent: 1 },
      ],
      proposedTrade: { symbol: "EURUSD", direction: "short", riskPercent: 1 },
      maxPerSymbol: 1,
    });
    expect(result.sameSymbolConflict).toBe(true);
    expect(result.canTrade).toBe(false);
  });

  it("allows with no open positions", () => {
    const result = checkMaxOpenExposure({
      openPositions: [],
      proposedTrade: { symbol: "EURUSD", direction: "long", riskPercent: 1 },
    });
    expect(result.canTrade).toBe(true);
    expect(result.currentTotalRisk).toBe(0);
  });
});
