import { describe, expect, it } from "vitest";
import { sizeOrder } from "../src/broker/mt5/sizeOrder.js";

describe("sizeOrder", () => {
  const spec = {
    tickSize: 0.00001,
    tickValue: 1,
    lotStep: 0.01,
    minLot: 0.01,
    maxLot: 1,
  };

  it("caps lots at max_lot instead of failing above_max_lot", () => {
    const res = sizeOrder({
      spec,
      riskUSD: 25,
      entry: 1.0860,
      stop: 1.0859,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.lots).toBeLessThanOrEqual(1);
    expect(res.cappedAtMaxLot).toBe(true);
  });
});
