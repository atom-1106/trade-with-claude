import { describe, expect, it } from "vitest";

import { sizeOrder } from "../src/broker/mt5/sizeOrder.js";
import type { SymbolSpec } from "../src/broker/mt5/types.js";

// Spec golden values for fixture symbols. tickValue is per 1.0 lot per tick,
// in account currency (USD).
const EURUSD: Pick<SymbolSpec, "tickSize" | "tickValue" | "lotStep" | "minLot" | "maxLot"> = {
  tickSize: 0.00001,
  tickValue: 1.0,        // 0.00001 × 100_000 contract = $1 per tick per lot
  lotStep: 0.01,
  minLot: 0.01,
  maxLot: 100.0,
};

const USDJPY: Pick<SymbolSpec, "tickSize" | "tickValue" | "lotStep" | "minLot" | "maxLot"> = {
  // Quoted at 150.000; broker reports tickValue already in account currency.
  tickSize: 0.001,
  tickValue: 0.667,      // ≈ 100/USDJPY × 1 — approximate
  lotStep: 0.01,
  minLot: 0.01,
  maxLot: 100.0,
};

const BTCUSD: Pick<SymbolSpec, "tickSize" | "tickValue" | "lotStep" | "minLot" | "maxLot"> = {
  tickSize: 0.01,
  tickValue: 0.01,       // 1 BTC contract: 0.01 price × 1.0 contract = $0.01 per tick
  lotStep: 0.01,
  minLot: 0.01,
  maxLot: 50.0,
};

describe("sizeOrder", () => {
  it("computes EURUSD lots from $15 risk over 50 pips", () => {
    // 50 pips = 50 × 0.0001 = 0.005 = 500 ticks of 0.00001
    // riskPerLot = 500 × $1 = $500 → $15 / $500 = 0.03 lots
    const r = sizeOrder({ spec: EURUSD, riskUSD: 15, entry: 1.10000, stop: 1.09500 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.lots).toBeCloseTo(0.03, 5);
      expect(r.riskActualUSD).toBeCloseTo(15, 2);
      expect(r.riskActualTicks).toBeCloseTo(500, 5);
    }
  });

  it("rounds DOWN to lot_step (does not exceed risk)", () => {
    // 30-pip stop → 300 ticks → riskPerLot = $300. $50 / $300 = 0.1666… → floor to 0.16
    const r = sizeOrder({ spec: EURUSD, riskUSD: 50, entry: 1.10000, stop: 1.09700 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.lots).toBe(0.16);
      expect(r.riskActualUSD).toBeLessThanOrEqual(50);
    }
  });

  it("rejects when min_lot would exceed risk budget", () => {
    // 1000-tick stop on a $1/tick instrument → riskPerLot $1000.
    // riskUSD = $5 → 0.005 raw, < min_lot 0.01.
    const r = sizeOrder({ spec: EURUSD, riskUSD: 5, entry: 1.10000, stop: 1.09000 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("min_lot_exceeds_risk");
  });

  it("rejects zero distance", () => {
    const r = sizeOrder({ spec: EURUSD, riskUSD: 15, entry: 1.10000, stop: 1.10000 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("zero_distance");
  });

  it("rejects invalid risk", () => {
    const r = sizeOrder({ spec: EURUSD, riskUSD: 0, entry: 1.1, stop: 1.05 });
    expect(r.ok).toBe(false);
  });

  it("clamps above max_lot", () => {
    const tinySpec = { ...EURUSD, maxLot: 0.05 };
    // Big budget, tight stop → would compute > 0.05.
    const r = sizeOrder({ spec: tinySpec, riskUSD: 100, entry: 1.1, stop: 1.0999 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("above_max_lot");
  });

  it("works with side-flipped (sell setup)", () => {
    // entry below stop → sell side. distance is abs.
    const r = sizeOrder({ spec: EURUSD, riskUSD: 15, entry: 1.09500, stop: 1.10000 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.lots).toBeCloseTo(0.03, 5);
  });

  it("applies quoteToAccountFx multiplier (USDJPY-style)", () => {
    // 100 ticks × $0.667 × 1.0 = $66.7 per lot. budget $20 → 0.299 → 0.29
    const r = sizeOrder({
      spec: USDJPY,
      riskUSD: 20,
      entry: 150.000,
      stop: 149.900,
      quoteToAccountFx: 1.0,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      // 100 ticks of 0.001 = 0.1 distance, riskPerLot=66.7 → 0.299 → 0.29
      expect(r.lots).toBeCloseTo(0.29, 5);
    }
  });

  it("BTC micro-lot example", () => {
    // 100-tick stop ($1 distance), tickValue=$0.01, riskPerLot=$1.
    // $50 budget → 50 lots → clamped at maxLot 50.0.
    const r = sizeOrder({ spec: BTCUSD, riskUSD: 50, entry: 50_000.00, stop: 49_999.00 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.lots).toBeLessThanOrEqual(50);
  });

  it("rejects when tickSize/tickValue/lotStep ≤ 0", () => {
    const bad = { ...EURUSD, tickValue: 0 };
    const r = sizeOrder({ spec: bad, riskUSD: 15, entry: 1.1, stop: 1.05 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("invalid_input");
  });
});
