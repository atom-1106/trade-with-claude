import { describe, expect, it } from "vitest";
import {
  approximateBundleBytes,
  buildInitialBundle,
  classifyLayer,
  trimBundleForBudget,
  type BuildBundleInput,
} from "../src/agent/context/initialBundle.js";
import type { OHLC, Timeframe } from "../src/types.js";

function fakeCandles(n: number): OHLC[] {
  const out: OHLC[] = [];
  const base = Date.UTC(2025, 0, 1, 0, 0, 0);
  for (let i = 0; i < n; i++) {
    out.push({
      ts: new Date(base + i * 60_000).toISOString(),
      open: 1.1 + i * 0.0001,
      high: 1.1005 + i * 0.0001,
      low: 1.0995 + i * 0.0001,
      close: 1.1 + i * 0.0001,
      volume: 100,
    } as OHLC);
  }
  return out;
}

const baseInput: BuildBundleInput = {
  symbol: "EUR/USD",
  builtAt: new Date("2025-01-15T10:30:00.000Z"),
  profile: { name: "intraday_15min", riskPercent: 1.0, maxOpenPositions: 3 },
  candlesByTf: {
    "1day": fakeCandles(60),
    "4h": fakeCandles(80),
    "1h": fakeCandles(120),
    "30min": fakeCandles(140),
    "15min": fakeCandles(200),
    "5min": fakeCandles(300),
    "1min": fakeCandles(500),
  },
  account: {
    equity: 10_000,
    balance: 10_000,
    openPositions: 0,
    dailyPnlPct: 0,
    weeklyPnlPct: 0,
    consecutiveLosses: 0,
  },
  pipeline: { finalVerdict: "TRADE", direction: "long", grade: "A" },
  risk: { entry: 1.105, stopLossStandard: 1.10, takeProfit1: 1.115, riskRewardTP1: 2 },
  breakers: [],
  evidence: [{ kind: "zone", id: "z_1", summary: "demand zone @1.10" }],
  recentSetups: [],
  htfContext: {
    symbol: "EUR/USD",
    bias: "bullish",
    strength: "strong",
    alignment: "aligned",
    tradableDirections: ["long"],
    exhaustion: false,
    bias4h: "bull",
    bias1h: "bull",
    rawBias: {} as never,
    cached: false,
    builtAt: "2025-01-15T10:30:00.000Z",
  },
};

describe("classifyLayer", () => {
  it("buckets timeframes into HTF/MTF/LTF", () => {
    expect(classifyLayer("1day" as Timeframe)).toBe("HTF");
    expect(classifyLayer("4h" as Timeframe)).toBe("HTF");
    expect(classifyLayer("1h" as Timeframe)).toBe("MTF");
    expect(classifyLayer("30min" as Timeframe)).toBe("MTF");
    expect(classifyLayer("15min" as Timeframe)).toBe("LTF");
    expect(classifyLayer("5min" as Timeframe)).toBe("LTF");
    expect(classifyLayer("1min" as Timeframe)).toBe("LTF");
  });
});

describe("buildInitialBundle", () => {
  it("emits stable schema and orders layers HTF→MTF→LTF", () => {
    const b = buildInitialBundle(baseInput);
    expect(b.schemaVersion).toBe("atlas.bundle.v1");
    expect(b.symbol).toBe("EUR/USD");
    expect(b.utcDate).toBe("2025-01-15");
    expect(b.layers.map((l) => l.timeframe)).toEqual([
      "1day", "4h", "1h", "30min", "15min", "5min", "1min",
    ]);
    expect(b.layers.map((l) => l.layer)).toEqual([
      "HTF", "HTF", "MTF", "MTF", "LTF", "LTF", "LTF",
    ]);
    expect(b.htfBias?.bias).toBe("bullish");
    expect(b.panicFloor.verdict).toBe("TRADE");
    expect(b.trimmed).toBe(false);
  });

  it("omits empty timeframes", () => {
    const b = buildInitialBundle({
      ...baseInput,
      candlesByTf: { "1h": fakeCandles(40), "5min": fakeCandles(60) },
    });
    expect(b.layers.map((l) => l.timeframe)).toEqual(["1h", "5min"]);
  });

  it("omits htfBias when no htfContext", () => {
    const b = buildInitialBundle({ ...baseInput, htfContext: undefined });
    expect(b.htfBias).toBeUndefined();
  });
});

describe("trimBundleForBudget", () => {
  it("returns input unchanged when already under budget", () => {
    const b = buildInitialBundle(baseInput);
    const huge = approximateBundleBytes(b) + 10_000;
    const out = trimBundleForBudget(b, huge);
    expect(out).toBe(b);
    expect(out.trimmed).toBe(false);
  });

  it("trims LTF first then MTF then HTF", () => {
    const b = buildInitialBundle(baseInput);
    const fullSize = approximateBundleBytes(b);
    // Force aggressive trim — target ~25% of the original.
    const out = trimBundleForBudget(b, Math.floor(fullSize * 0.25));
    expect(out.trimmed).toBe(true);
    expect(out.trimNotes.length).toBeGreaterThan(0);
    // LTF slices should have been touched first.
    const ltfNotesIdx = out.trimNotes.findIndex((n) => n.includes("LTF"));
    const htfNotesIdx = out.trimNotes.findIndex((n) => n.includes("HTF"));
    if (htfNotesIdx >= 0) expect(ltfNotesIdx).toBeLessThan(htfNotesIdx);
    // Panic floor + summary preserved.
    expect(out.panicFloor.verdict).toBe("TRADE");
    expect(out.evidence.length).toBe(1);
  });

  it("never mutates the input bundle", () => {
    const b = buildInitialBundle(baseInput);
    const ltf1minBefore = b.layers.find((l) => l.timeframe === "1min")!.candles.length;
    trimBundleForBudget(b, 1_000);
    const ltf1minAfter = b.layers.find((l) => l.timeframe === "1min")!.candles.length;
    expect(ltf1minAfter).toBe(ltf1minBefore);
  });

  it("drops LTF layers entirely as last resort", () => {
    const b = buildInitialBundle(baseInput);
    const out = trimBundleForBudget(b, 500); // brutally small
    // After last-resort drop, no LTF layers should remain.
    expect(out.layers.every((l) => l.layer !== "LTF")).toBe(true);
    expect(out.trimNotes.some((n) => n.includes("dropped all LTF"))).toBe(true);
  });
});
