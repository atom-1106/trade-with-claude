import { describe, it, expect } from "vitest";
import { detectDrift, type DriftPoint } from "../src/critic/layers/drift/ewma.js";

function series(values: number[], n = 10, startDay = "2025-01-01"): DriftPoint[] {
  const base = Date.parse(`${startDay}T00:00:00Z`);
  return values.map((v, i) => {
    const d = new Date(base + i * 86_400_000).toISOString().slice(0, 10);
    return { day: d, value: v, n };
  });
}

describe("critic/layers/drift/ewma", () => {
  it("empty series returns empty-series reason", () => {
    const r = detectDrift([]);
    expect(r.reason).toBe("empty-series");
    expect(r.drifted).toBe(false);
  });

  it("insufficient baseline returns insufficient-baseline reason", () => {
    const r = detectDrift(series([0.5, 0.51, 0.52, 0.48]));
    expect(r.reason).toBe("insufficient-baseline");
    expect(r.drifted).toBe(false);
  });

  it("flat stable baseline does not drift on similar latest", () => {
    const vals = Array.from({ length: 35 }, () => 0.50 + (Math.random() - 0.5) * 0.002);
    const r = detectDrift(series(vals), { minBaselineN: 30 });
    expect(r.drifted).toBe(false);
    expect(Math.abs(r.zScore)).toBeLessThan(2.5);
  });

  it("fires 'up' drift when latest is far above baseline", () => {
    const baseline = Array.from({ length: 35 }, () => 0.50);
    baseline[baseline.length - 1] = 0.80;  // large jump on the latest day
    const r = detectDrift(series(baseline), { minBaselineN: 30 });
    expect(r.drifted).toBe(true);
    expect(r.direction).toBe("up");
    expect(r.zScore).toBeGreaterThan(2.5);
  });

  it("fires 'down' drift when latest is far below baseline", () => {
    // Non-flat baseline so std is non-zero.
    const baseline = Array.from({ length: 35 }, (_, i) => 0.50 + ((i % 2 === 0) ? 0.01 : -0.01));
    baseline[baseline.length - 1] = 0.10;
    const r = detectDrift(series(baseline), { minBaselineN: 30 });
    expect(r.drifted).toBe(true);
    expect(r.direction).toBe("down");
    expect(r.zScore).toBeLessThan(-2.5);
  });

  it("honours custom zThreshold", () => {
    const baseline = Array.from({ length: 35 }, (_, i) => 0.50 + ((i % 2 === 0) ? 0.01 : -0.01));
    baseline[baseline.length - 1] = 0.56;
    const strict = detectDrift(series(baseline), { minBaselineN: 30, zThreshold: 10 });
    const lax = detectDrift(series(baseline), { minBaselineN: 30, zThreshold: 1 });
    expect(strict.drifted).toBe(false);
    expect(lax.drifted).toBe(true);
  });

  it("drops days with n < minDailyN", () => {
    const pts: DriftPoint[] = Array.from({ length: 35 }, (_, i) => ({
      day: new Date(Date.parse("2025-01-01") + i * 86_400_000).toISOString().slice(0, 10),
      value: 0.5, n: 2,  // below default minDailyN=5
    }));
    const r = detectDrift(pts);
    // All filtered out → empty-series.
    expect(r.reason).toBe("empty-series");
  });

  it("sorts by day before processing", () => {
    const vals: DriftPoint[] = [
      { day: "2025-01-03", value: 0.5, n: 10 },
      { day: "2025-01-01", value: 0.5, n: 10 },
      { day: "2025-01-02", value: 0.5, n: 10 },
    ];
    const r = detectDrift(vals, { minBaselineN: 2 });
    expect(r.day).toBe("2025-01-03");
  });
});
