/**
 * Layer B — rolling stats (Sharpe / Sortino / Calmar / Ulcer / streaks).
 */
import { describe, it, expect } from "vitest";
import { rollingStats, EMPTY_ROLLING } from "../src/critic/layers/drift/rollingMetrics.js";

describe("critic/layers/drift/rollingMetrics", () => {
  it("returns EMPTY_ROLLING on empty input", () => {
    expect(rollingStats([])).toEqual(EMPTY_ROLLING);
  });

  it("computes mean / std / total correctly", () => {
    const r = rollingStats([1, -1, 1, -1, 1, -1]);
    expect(r.n).toBe(6);
    expect(r.mean).toBeCloseTo(0, 10);
    expect(r.total).toBe(0);
    expect(r.std).toBeGreaterThan(0);
  });

  it("Sharpe is positive on a winning series, negative on a losing one", () => {
    const wins = rollingStats([1, 1, 1, 1, 1, 1, 0.5, 1, 1, 0.8]);
    const losses = rollingStats([-1, -1, -1, -1, -1, -1, -0.5, -1, -1, -0.8]);
    expect(wins.sharpe).toBeGreaterThan(0);
    expect(losses.sharpe).toBeLessThan(0);
  });

  it("Sortino > Sharpe when downside is smaller than full std", () => {
    const xs = [3, 3, 3, 3, -1, -1, -1, -1];
    const r = rollingStats(xs);
    expect(r.sortino).toBeGreaterThan(r.sharpe);
  });

  it("computes max drawdown on the cumulative equity curve", () => {
    // equity: 0, 5, 10, 8, 4, 9 → peak 10, trough 4 → maxDd = 6
    const r = rollingStats([5, 5, -2, -4, 5]);
    expect(r.maxDrawdown).toBe(6);
    expect(r.calmar).toBeGreaterThan(0); // total = 9, dd = 6 → calmar 1.5
    expect(r.calmar).toBeCloseTo(9 / 6, 10);
  });

  it("counts longest losing streak", () => {
    const r = rollingStats([1, -1, -1, -1, 2, -1, -1]);
    expect(r.maxConsecutiveLosses).toBe(3);
  });

  it("Ulcer is non-negative and zero only when no drawdowns occur", () => {
    expect(rollingStats([1, 2, 3, 4, 5]).ulcerIndex).toBe(0);
    expect(rollingStats([1, -2, 1, -2, 1]).ulcerIndex).toBeGreaterThan(0);
  });
});
