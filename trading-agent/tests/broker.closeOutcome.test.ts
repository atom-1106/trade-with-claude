import { describe, expect, it } from "vitest";

import {
  computeRealizedR,
  inferBrokerOutcome,
} from "../src/broker/brokerCloseOutcome.js";

describe("brokerCloseOutcome", () => {
  const row = {
    symbol: "EUR/USD",
    direction: "long",
    entry: 1.0850,
    stop: 1.0830,
    target: 1.0890,
    entryRiskDistance: 0.0020,
    payload: {},
  };

  it("computeRealizedR books -1R on SL fill", () => {
    expect(computeRealizedR(row, 1.0830)).toBe(-1);
  });

  it("computeRealizedR books +2R on TP fill", () => {
    expect(computeRealizedR(row, 1.0890)).toBe(2);
  });

  it("inferBrokerOutcome classifies broker SL/TP levels", () => {
    const broker = { brokerStop: 1.0830, brokerTarget: 1.0890 };
    expect(inferBrokerOutcome(row, 1.0830, broker)).toBe("sl_hit");
    expect(inferBrokerOutcome(row, 1.0890, broker)).toBe("tp_hit");
    expect(inferBrokerOutcome(row, 1.0845, broker)).toBe("manual_close");
  });
});
