import { describe, it, expect } from "vitest";
import { scanSymbols, rankSetupsByQuality, getCorrelatedAssetBias } from "../src/tools/multi-symbol/index.js";

// ═══════════════════════════════════════════════════════════════════════════════
// N1. ScanSymbols
// ═══════════════════════════════════════════════════════════════════════════════

describe("N1: scanSymbols", () => {
  it("classifies high potential (trend + zone)", () => {
    const result = scanSymbols({
      watchlist: ["EURUSD"],
      trendData: { EURUSD: { direction: "bullish", nearZone: true } },
    });
    expect(result).toHaveLength(1);
    expect(result[0].setupPotential).toBe("high");
  });

  it("classifies medium potential (trend OR zone)", () => {
    const result = scanSymbols({
      watchlist: ["GBPUSD"],
      trendData: { GBPUSD: { direction: "bullish", nearZone: false } },
    });
    expect(result[0].setupPotential).toBe("medium");
  });

  it("classifies low potential (neutral, no zone)", () => {
    const result = scanSymbols({
      watchlist: ["USDJPY"],
      trendData: { USDJPY: { direction: "neutral", nearZone: false } },
    });
    expect(result[0].setupPotential).toBe("low");
  });

  it("handles missing trend data", () => {
    const result = scanSymbols({
      watchlist: ["XAUUSD"],
      trendData: {},
    });
    expect(result[0].trend).toBe("unknown");
    expect(result[0].setupPotential).toBe("low");
  });

  it("scans multiple symbols", () => {
    const result = scanSymbols({
      watchlist: ["EURUSD", "GBPUSD", "USDJPY"],
      trendData: {
        EURUSD: { direction: "bullish", nearZone: true },
        GBPUSD: { direction: "bearish", nearZone: false },
        USDJPY: { direction: "neutral", nearZone: true },
      },
    });
    expect(result).toHaveLength(3);
    expect(result[0].setupPotential).toBe("high");
    expect(result[1].setupPotential).toBe("medium");
    expect(result[2].setupPotential).toBe("medium");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// N2. RankSetupsByQuality
// ═══════════════════════════════════════════════════════════════════════════════

describe("N2: rankSetupsByQuality", () => {
  it("ranks by score descending", () => {
    const result = rankSetupsByQuality([
      { setupId: "a", symbol: "EURUSD", score: 7, rrRatio: 3, confluenceCount: 3 },
      { setupId: "b", symbol: "GBPUSD", score: 9, rrRatio: 2.5, confluenceCount: 4 },
      { setupId: "c", symbol: "USDJPY", score: 6, rrRatio: 4, confluenceCount: 2 },
    ]);
    expect(result[0].setupId).toBe("b");
    expect(result[0].rank).toBe(1);
    expect(result[2].rank).toBe(3);
  });

  it("top-ranked with score >= 7.5 gets trade recommendation", () => {
    const result = rankSetupsByQuality([
      { setupId: "a", symbol: "EURUSD", score: 8.5, rrRatio: 3, confluenceCount: 4 },
    ]);
    expect(result[0].recommendation).toBe("trade");
  });

  it("standby for score 6.5-7.5 (non-top)", () => {
    const result = rankSetupsByQuality([
      { setupId: "a", symbol: "EURUSD", score: 9, rrRatio: 3, confluenceCount: 4 },
      { setupId: "b", symbol: "GBPUSD", score: 7, rrRatio: 2.5, confluenceCount: 3 },
    ]);
    expect(result[1].recommendation).toBe("standby");
  });

  it("skip for low score", () => {
    const result = rankSetupsByQuality([
      { setupId: "a", symbol: "EURUSD", score: 5, rrRatio: 2, confluenceCount: 1 },
    ]);
    expect(result[0].recommendation).toBe("skip");
  });

  it("breaks ties by RR then confluence", () => {
    const result = rankSetupsByQuality([
      { setupId: "a", symbol: "EURUSD", score: 8, rrRatio: 2, confluenceCount: 3 },
      { setupId: "b", symbol: "GBPUSD", score: 8, rrRatio: 3, confluenceCount: 2 },
    ]);
    expect(result[0].setupId).toBe("b"); // higher RR wins
  });

  it("handles empty input", () => {
    const result = rankSetupsByQuality([]);
    expect(result).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// N3. GetCorrelatedAssetBias
// ═══════════════════════════════════════════════════════════════════════════════

describe("N3: getCorrelatedAssetBias", () => {
  it("EURUSD inversely correlated with DXY", () => {
    const result = getCorrelatedAssetBias({
      symbol: "EURUSD",
      correlatedAssetBias: "bullish",
      tradeDirection: "short",
    });
    expect(result.correlatedAsset).toBe("DXY");
    expect(result.correlation).toBe(-0.95);
    // DXY bullish → EURUSD bearish → short aligns
    expect(result.alignsWithTrade).toBe(true);
  });

  it("misaligned trade direction", () => {
    const result = getCorrelatedAssetBias({
      symbol: "EURUSD",
      correlatedAssetBias: "bullish", // DXY bullish → EURUSD bearish
      tradeDirection: "long", // but we're going long!
    });
    expect(result.alignsWithTrade).toBe(false);
  });

  it("BTCUSD correlates with SPX", () => {
    const result = getCorrelatedAssetBias({
      symbol: "BTCUSD",
      correlatedAssetBias: "bullish",
      tradeDirection: "long",
    });
    expect(result.correlatedAsset).toBe("SPX");
    expect(result.alignsWithTrade).toBe(true);
  });

  it("handles unknown symbol", () => {
    const result = getCorrelatedAssetBias({
      symbol: "XYZABC",
      correlatedAssetBias: "bullish",
      tradeDirection: "long",
    });
    expect(result.correlatedAsset).toBe("N/A");
    expect(result.alignsWithTrade).toBe(true); // no data = no conflict
  });

  it("neutral bias always aligns", () => {
    const result = getCorrelatedAssetBias({
      symbol: "EURUSD",
      correlatedAssetBias: "neutral",
      tradeDirection: "long",
    });
    expect(result.alignsWithTrade).toBe(true);
  });
});
