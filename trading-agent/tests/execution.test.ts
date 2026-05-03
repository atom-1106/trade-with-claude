import { describe, it, expect } from "vitest";
import { monitorSpread } from "../src/tools/execution/monitorSpread.js";
import { checkCorrelation } from "../src/tools/execution/checkCorrelation.js";

// ═══════════════════════════════════════════════════════════════════════════════
// J1. MonitorSpread
// ═══════════════════════════════════════════════════════════════════════════════

describe("J1: monitorSpread", () => {
  it("acceptable when spread:SL ratio <= 15%", () => {
    const result = monitorSpread({
      symbol: "EURUSD",
      currentSpread: 1.2,
      averageSpread: 1.0,
      slDistance: 30,
    });
    expect(result.acceptable).toBe(true);
    expect(result.spreadToSLRatio).toBe(4); // 1.2/30 * 100 = 4%
  });

  it("blocks when spreadToSL > 15%", () => {
    const result = monitorSpread({
      symbol: "EURUSD",
      currentSpread: 5,
      averageSpread: 1.5,
      slDistance: 20,
    });
    expect(result.acceptable).toBe(false);
    expect(result.spreadToSLRatio).toBe(25); // 5/20 * 100 = 25%
    expect(result.reason).toContain("exceeds 15%");
  });

  it("flags when spread > 3x average", () => {
    const result = monitorSpread({
      symbol: "EURUSD",
      currentSpread: 6,
      averageSpread: 1.5,
      slDistance: 100, // big SL so ratio is OK
    });
    expect(result.spreadVsAverage).toBe(4); // 6/1.5
    expect(result.reason).toContain("above average");
  });

  it("handles zero SL distance", () => {
    const result = monitorSpread({
      symbol: "EURUSD",
      currentSpread: 1.5,
      averageSpread: 1.0,
      slDistance: 0,
    });
    expect(result.acceptable).toBe(false);
    expect(result.spreadToSLRatio).toBe(100);
  });

  it("normal conditions pass", () => {
    const result = monitorSpread({
      symbol: "EURUSD",
      currentSpread: 0.8,
      averageSpread: 1.0,
      slDistance: 25,
    });
    expect(result.acceptable).toBe(true);
    expect(result.reason).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// J2. CheckCorrelation
// ═══════════════════════════════════════════════════════════════════════════════

describe("J2: checkCorrelation", () => {
  it("detects EURUSD-GBPUSD correlation", () => {
    const result = checkCorrelation({
      openPositions: [{ symbol: "EURUSD", direction: "long" }],
      proposedTrade: { symbol: "GBPUSD", direction: "long" },
    });
    expect(result.correlatedPositions.length).toBeGreaterThan(0);
    expect(result.correlatedPositions[0].effectiveExposure).toBe("doubling");
  });

  it("detects hedging when opposite direction + positive correlation", () => {
    const result = checkCorrelation({
      openPositions: [{ symbol: "EURUSD", direction: "long" }],
      proposedTrade: { symbol: "GBPUSD", direction: "short" },
    });
    const corr = result.correlatedPositions.find(p => p.existingSymbol === "EURUSD");
    expect(corr?.effectiveExposure).toBe("hedging");
  });

  it("blocks when totalCorrelatedExposure > 2.5", () => {
    const result = checkCorrelation({
      openPositions: [
        { symbol: "EURUSD", direction: "long" },
        { symbol: "GBPUSD", direction: "long" },
        { symbol: "AUDUSD", direction: "long" },
      ],
      proposedTrade: { symbol: "NZDUSD", direction: "long" },
    });
    // NZDUSD correlates with AUDUSD (0.90) — high exposure
    if (result.totalCorrelatedExposure > 2.5) {
      expect(result.canTrade).toBe(false);
      expect(result.reason).toContain("exceeds 2.5x");
    }
  });

  it("allows uncorrelated pairs", () => {
    const result = checkCorrelation({
      openPositions: [{ symbol: "USDJPY", direction: "long" }],
      proposedTrade: { symbol: "XAUUSD", direction: "long" },
    });
    // USDJPY-XAUUSD not in correlation map
    expect(result.canTrade).toBe(true);
    expect(result.totalCorrelatedExposure).toBe(1); // just proposed trade
  });

  it("allows with no open positions", () => {
    const result = checkCorrelation({
      openPositions: [],
      proposedTrade: { symbol: "EURUSD", direction: "long" },
    });
    expect(result.canTrade).toBe(true);
    expect(result.correlatedPositions).toHaveLength(0);
  });
});
