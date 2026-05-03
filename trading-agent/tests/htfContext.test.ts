import { describe, it, expect } from "vitest";
import { classifyEntryAgainstHTF, resolveTimeframesForProfile, resolveHtfPair } from "../src/workflow/htfContext.js";
import type { HTFContext } from "../src/workflow/htfContext.js";

function ctx(overrides: Partial<HTFContext> = {}): HTFContext {
  return {
    symbol: "EUR/USD",
    bias: "bullish",
    strength: "moderate",
    alignment: "aligned",
    tradableDirections: ["long"],
    exhaustion: false,
    bias4h: "bullish",
    bias1h: "bullish",
    rawBias: {} as never,
    cached: false,
    builtAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("classifyEntryAgainstHTF — balanced top-down", () => {
  it("returns continuation when long aligned with bullish HTF", () => {
    const r = classifyEntryAgainstHTF({ htfContext: ctx({ bias: "bullish" }), proposedDirection: "long", ltfChoch: false });
    expect(r.aligned).toBe(true);
    expect(r.tradeClass).toBe("continuation");
  });

  it("returns continuation when short aligned with bearish HTF", () => {
    const r = classifyEntryAgainstHTF({ htfContext: ctx({ bias: "bearish" }), proposedDirection: "short", ltfChoch: false });
    expect(r.tradeClass).toBe("continuation");
  });

  it("blocks short against bullish HTF when no exhaustion + no CHoCH", () => {
    const r = classifyEntryAgainstHTF({ htfContext: ctx({ bias: "bullish", exhaustion: false }), proposedDirection: "short", ltfChoch: false });
    expect(r.aligned).toBe(false);
    expect(r.tradeClass).toBe("blocked");
    expect(r.reason).toMatch(/conflict/i);
  });

  it("blocks long against bearish HTF when only exhaustion (no CHoCH)", () => {
    const r = classifyEntryAgainstHTF({ htfContext: ctx({ bias: "bearish", exhaustion: true }), proposedDirection: "long", ltfChoch: false });
    expect(r.tradeClass).toBe("blocked");
  });

  it("blocks long against bearish HTF when only CHoCH (no exhaustion)", () => {
    const r = classifyEntryAgainstHTF({ htfContext: ctx({ bias: "bearish", exhaustion: false }), proposedDirection: "long", ltfChoch: true });
    expect(r.tradeClass).toBe("blocked");
  });

  it("ALLOWS reversal when HTF exhaustion + LTF CHoCH coincide", () => {
    const r = classifyEntryAgainstHTF({ htfContext: ctx({ bias: "bearish", exhaustion: true }), proposedDirection: "long", ltfChoch: true });
    expect(r.aligned).toBe(false);
    expect(r.tradeClass).toBe("reversal");
    expect(r.reason).toMatch(/reversal/i);
  });

  it("treats neutral HTF as continuation", () => {
    const r = classifyEntryAgainstHTF({ htfContext: ctx({ bias: "neutral" }), proposedDirection: "long", ltfChoch: false });
    expect(r.aligned).toBe(true);
    expect(r.tradeClass).toBe("continuation");
  });

  it("returns blocked when no proposed direction", () => {
    const r = classifyEntryAgainstHTF({ htfContext: ctx(), proposedDirection: undefined, ltfChoch: false });
    expect(r.tradeClass).toBe("blocked");
  });
});

describe("profile timeframe resolution", () => {
  it("resolves entry + HTF timeframes for default intraday profile", () => {
    const tfs = resolveTimeframesForProfile("intraday_15min");
    expect(tfs).toEqual(["15min", "1h", "4h"]);
  });

  it("resolves 4h/1h pair for intraday", () => {
    expect(resolveHtfPair("intraday_15min")).toEqual({ h4: "4h", h1: "1h" });
  });

  it("falls back gracefully for non-standard profiles", () => {
    const tfs = resolveTimeframesForProfile("scalp_5min");
    expect(tfs[0]).toBe("5min");
    expect(tfs.length).toBeGreaterThan(1);
  });
});
