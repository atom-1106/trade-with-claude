/**
 * Layer B — additional drift detectors (PSI / KS / CUSUM) + interval helpers.
 */
import { describe, it, expect } from "vitest";
import {
  psi, ks, cusum, wilsonInterval, betaShrink,
} from "../src/critic/layers/drift/detectors.js";

describe("critic/layers/drift/detectors — PSI", () => {
  it("returns 0 PSI on identical samples", () => {
    const xs = Array.from({ length: 200 }, (_, i) => Math.sin(i / 10));
    const r = psi(xs, xs);
    expect(r.psi).toBeCloseTo(0, 6);
    expect(r.band).toBe("stable");
  });

  it("flags drift when distribution shifts materially", () => {
    const baseline = Array.from({ length: 500 }, () => Math.random());           // U(0,1)
    const current = Array.from({ length: 200 }, () => Math.random() + 1);        // U(1,2)
    const r = psi(baseline, current);
    expect(r.psi).toBeGreaterThan(0.25);
    expect(r.band).toBe("drift");
  });

  it("short-circuits on degenerate inputs", () => {
    expect(psi([], [1, 2, 3]).reason).toBe("empty-baseline");
    expect(psi([1, 2, 3], []).reason).toBe("empty-current");
    expect(psi([5, 5, 5, 5], [1, 2, 3]).reason).toBe("constant-baseline");
  });
});

describe("critic/layers/drift/detectors — KS", () => {
  it("p ≈ 1 and not significant on identical samples", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i);
    const r = ks(xs, xs);
    expect(r.d).toBeLessThan(0.05);
    expect(r.significant).toBe(false);
  });

  it("flags significant on disjoint samples", () => {
    const a = Array.from({ length: 100 }, (_, i) => i);
    const b = Array.from({ length: 100 }, (_, i) => i + 200);
    const r = ks(a, b);
    expect(r.d).toBeCloseTo(1, 5);
    expect(r.significant).toBe(true);
    expect(r.pValue).toBeLessThan(0.001);
  });
});

describe("critic/layers/drift/detectors — CUSUM", () => {
  it("detects an upward step change", () => {
    const xs = [
      ...Array.from({ length: 30 }, () => 0 + (Math.random() - 0.5) * 0.1),
      ...Array.from({ length: 30 }, () => 1 + (Math.random() - 0.5) * 0.1),
    ];
    const r = cusum(xs, { target: 0, sigma: 0.1, k: 0.5, h: 5 });
    expect(r.drifted).toBe(true);
    expect(r.side).toBe("up");
    expect(r.runLength).toBeGreaterThan(30);
  });

  it("does not fire on a stationary series", () => {
    const xs = Array.from({ length: 60 }, () => (Math.random() - 0.5) * 0.1);
    const r = cusum(xs, { target: 0, sigma: 0.1, k: 0.5, h: 5 });
    expect(r.drifted).toBe(false);
  });

  it("returns reason for empty / constant input", () => {
    expect(cusum([]).reason).toBe("empty-series");
    expect(cusum([5, 5, 5, 5, 5]).reason).toBe("constant-series");
  });
});

describe("critic/layers/drift/detectors — wilsonInterval", () => {
  it("returns degenerate {0,0,0} for n=0", () => {
    const r = wilsonInterval(0, 0);
    expect(r.point).toBe(0);
    expect(r.lo).toBe(0);
    expect(r.hi).toBe(0);
  });

  it("brackets a typical 50/100 estimate", () => {
    const r = wilsonInterval(50, 100);
    expect(r.point).toBeCloseTo(0.5, 6);
    expect(r.lo).toBeGreaterThan(0.39);
    expect(r.lo).toBeLessThan(0.42);
    expect(r.hi).toBeGreaterThan(0.58);
    expect(r.hi).toBeLessThan(0.61);
  });

  it("never returns bounds outside [0, 1]", () => {
    const r = wilsonInterval(10, 10);
    expect(r.hi).toBeLessThanOrEqual(1);
    expect(r.lo).toBeGreaterThanOrEqual(0);
  });
});

describe("critic/layers/drift/detectors — betaShrink", () => {
  it("pulls 1/1 toward 0.5 with default Beta(2,2) prior", () => {
    expect(betaShrink(1, 1)).toBeCloseTo(3 / 5, 10);
  });
  it("approaches the raw rate as n grows", () => {
    expect(betaShrink(800, 1000)).toBeGreaterThan(0.79);
    expect(betaShrink(800, 1000)).toBeLessThan(0.81);
  });
});
