import { describe, expect, it } from "vitest";
import { computeMfeMae } from "../src/agent/postmortem/computeMfeMae.js";

describe("computeMfeMae (Phase 5 C3)", () => {
  it("computes MFE/MAE in R-multiples for a long setup that hit TP", () => {
    // entry 1.20, stop 1.19 → risk 0.01. Best high 1.215 → MFE = 1.5R.
    // Worst low 1.197 → MAE = -0.3R.
    const r = computeMfeMae({
      direction: "long",
      entry: 1.20,
      stop: 1.19,
      candles: [
        { high: 1.205, low: 1.199 },
        { high: 1.215, low: 1.197 },
        { high: 1.213, low: 1.21 },
      ],
    });
    expect(r.skippedReason).toBeNull();
    expect(r.mfe).toBeCloseTo(1.5, 6);
    expect(r.mae).toBeCloseTo(-0.3, 6);
  });

  it("computes MFE/MAE for a short setup (signs flipped)", () => {
    // short entry 1.20, stop 1.21 → risk 0.01. Best low 1.185 → MFE = 1.5R.
    // Worst high 1.203 → MAE = -0.3R.
    const r = computeMfeMae({
      direction: "short",
      entry: 1.20,
      stop: 1.21,
      candles: [
        { high: 1.201, low: 1.195 },
        { high: 1.203, low: 1.185 },
        { high: 1.19, low: 1.187 },
      ],
    });
    expect(r.skippedReason).toBeNull();
    expect(r.mfe).toBeCloseTo(1.5, 6);
    expect(r.mae).toBeCloseTo(-0.3, 6);
  });

  it("returns zeros when price never moved past entry", () => {
    const r = computeMfeMae({
      direction: "long",
      entry: 1.20,
      stop: 1.19,
      candles: [{ high: 1.20, low: 1.20 }],
    });
    expect(r.mfe).toBe(0);
    expect(r.mae).toBe(0);
  });

  it("returns skipped reason when direction missing", () => {
    const r = computeMfeMae({
      direction: null,
      entry: 1.20,
      stop: 1.19,
      candles: [{ high: 1.21, low: 1.19 }],
    });
    expect(r.skippedReason).toBe("missing_direction");
    expect(r.mfe).toBeNull();
    expect(r.mae).toBeNull();
  });

  it("returns skipped reason for zero risk (entry == stop)", () => {
    const r = computeMfeMae({
      direction: "long",
      entry: 1.20,
      stop: 1.20,
      candles: [{ high: 1.21, low: 1.19 }],
    });
    expect(r.skippedReason).toBe("zero_risk");
  });

  it("returns skipped reason when no candles", () => {
    const r = computeMfeMae({
      direction: "long",
      entry: 1.20,
      stop: 1.19,
      candles: [],
    });
    expect(r.skippedReason).toBe("no_candles");
  });

  it("ignores candles with non-finite high/low without crashing", () => {
    const r = computeMfeMae({
      direction: "long",
      entry: 1.20,
      stop: 1.19,
      candles: [
        { high: Number.NaN, low: Number.NaN },
        { high: 1.215, low: 1.197 },
      ],
    });
    expect(r.skippedReason).toBeNull();
    expect(r.mfe).toBeCloseTo(1.5, 6);
    expect(r.mae).toBeCloseTo(-0.3, 6);
  });
});
