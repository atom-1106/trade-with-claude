/**
 * T15 (2026-05-21) — unit coverage for `computeLiveSetupStatus`.
 * T19 (2026-05-22) — added armed-vs-triggered split tests.
 *
 * In-trade rules (Lock-in-MFE, ambitious-target skim, false-hold) only
 * apply when `status === "triggered_open"`. Armed rows expose
 * `distanceToEntryR` + `entrySideTouched` and have their in-trade metrics
 * forced to 0/null — they cannot be "in profit" by definition.
 */

import { describe, expect, it } from "vitest";
import { computeLiveSetupStatus } from "../src/worker/liveSetupStatus.js";
import type { OHLC } from "../src/types.js";

const T0 = Date.UTC(2026, 4, 21, 12, 0, 0); // 2026-05-21T12:00:00Z

function bar(offsetMin: number, o: number, h: number, l: number, c: number): OHLC {
  return {
    open: o,
    high: h,
    low: l,
    close: c,
    volume: 0,
    timestamp: new Date(T0 + offsetMin * 60_000).toISOString(),
    index: offsetMin,
  };
}

const SETUP_TS = new Date(T0).toISOString();

describe("computeLiveSetupStatus (T19)", () => {
  it("returns null when entry or stop is missing", () => {
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "triggered_open", direction: "long", entry: null, stop: 1.1, target: 1.2 },
      [bar(0, 1.1, 1.1, 1.1, 1.1)],
    );
    expect(r).toBeNull();
  });

  it("returns null when direction is invalid", () => {
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "triggered_open", direction: "sideways", entry: 1, stop: 0.99, target: 1.02 },
      [bar(0, 1, 1, 1, 1)],
    );
    expect(r).toBeNull();
  });

  it("returns null when ts predates the entire candle tail", () => {
    const r = computeLiveSetupStatus(
      { ts: new Date(T0 - 60 * 60_000).toISOString(), status: "triggered_open", direction: "long", entry: 1, stop: 0.99, target: 1.02 },
      [bar(-120, 1, 1, 1, 1)],
    );
    expect(r).toBeNull();
  });

  // ─── TRIGGERED rules (status === "triggered_open") ─────────────────

  it("triggered: MFE giveback — flags mfeR>=1.0 with current unrealizedR decayed", () => {
    const candles: OHLC[] = [
      bar(0, 1.0, 1.0, 1.0, 1.0),
      bar(5, 1.0, 1.06, 1.0, 1.05),
      bar(10, 1.05, 1.05, 1.01, 1.01),
    ];
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "triggered_open", direction: "long", entry: 1.0, stop: 0.95, target: 1.1 },
      candles,
    );
    expect(r).not.toBeNull();
    expect(r!.triggered).toBe(true);
    expect(r!.mfeR).toBeCloseTo(1.2, 1);
    expect(r!.unrealizedR).toBeCloseTo(0.2, 1);
    expect(r!.mfeR - r!.unrealizedR).toBeGreaterThanOrEqual(0.5);
    expect(r!.breached.stop).toBe(false);
  });

  it("triggered: stop breach detected when wick touched the stop", () => {
    const candles: OHLC[] = [
      bar(0, 1.0, 1.0, 1.0, 1.0),
      bar(5, 1.0, 1.025, 1.0, 1.01),
      bar(10, 1.01, 1.012, 1.0, 1.005),
    ];
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "triggered_open", direction: "short", entry: 1.0, stop: 1.02, target: 0.96 },
      candles,
    );
    expect(r).not.toBeNull();
    expect(r!.breached.stop).toBe(true);
  });

  it("triggered: target breach detected when wick reached the target", () => {
    const candles: OHLC[] = [
      bar(0, 1.0, 1.0, 1.0, 1.0),
      bar(5, 1.0, 1.052, 1.0, 1.03),
    ];
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "triggered_open", direction: "long", entry: 1.0, stop: 0.95, target: 1.05 },
      candles,
    );
    expect(r).not.toBeNull();
    expect(r!.breached.target).toBe(true);
  });

  it("triggered: aging-out — staleness=stale when ageMinutes > expectedHoldMinutes[1]", () => {
    const candles: OHLC[] = [
      bar(0, 1.0, 1.0, 1.0, 1.0),
      bar(300, 1.0, 1.001, 0.999, 1.0),
    ];
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "triggered_open", direction: "long", entry: 1.0, stop: 0.95, target: 1.1 },
      candles,
      [15, 60],
    );
    expect(r).not.toBeNull();
    expect(r!.staleness).toBe("stale");
    expect(Math.abs(r!.unrealizedR)).toBeLessThan(0.3);
  });

  it("triggered: false-hold-guard — small unrealizedR, no MFE, no breach", () => {
    const candles: OHLC[] = [
      bar(0, 1.0, 1.002, 0.999, 1.001),
      bar(5, 1.001, 1.005, 1.0, 1.005),
    ];
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "triggered_open", direction: "long", entry: 1.0, stop: 0.95, target: 1.1 },
      candles,
      [15, 240],
    );
    expect(r).not.toBeNull();
    expect(Math.abs(r!.unrealizedR)).toBeLessThan(0.3);
    expect(r!.mfeR).toBeLessThan(1.0);
    expect(r!.breached.stop).toBe(false);
    expect(r!.staleness).toBe("fresh");
  });

  it("triggered: pctToTarget close to 80 when most of the leg has been traversed", () => {
    const candles: OHLC[] = [
      bar(0, 1.0, 1.0, 1.0, 1.0),
      bar(5, 1.0, 1.04, 1.0, 1.04),
    ];
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "triggered_open", direction: "long", entry: 1.0, stop: 0.95, target: 1.05 },
      candles,
    );
    expect(r).not.toBeNull();
    expect(r!.pctToTarget).toBeCloseTo(80, 0);
  });

  it("triggered: short setup math mirrors long setup math", () => {
    const candles: OHLC[] = [
      bar(0, 1.0, 1.0, 1.0, 1.0),
      bar(5, 1.0, 1.0, 0.96, 0.96),
    ];
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "triggered_open", direction: "short", entry: 1.0, stop: 1.05, target: 0.95 },
      candles,
    );
    expect(r).not.toBeNull();
    expect(r!.unrealizedR).toBeCloseTo(0.8, 1);
    expect(r!.pctToTarget).toBeCloseTo(80, 0);
  });

  // ─── ARMED rules (status === "armed") — T19 ────────────────────────

  it("armed: in-trade metrics are forced to 0/null for never-filled short (regression #432)", () => {
    // Short entry=159.18 stop=159.33 (riskUnit=0.15). Price drifts down
    // to 159.10 — naive math would report +0.53R. Must report 0.
    const candles: OHLC[] = [
      bar(0, 159.10, 159.12, 159.08, 159.10),
      bar(5, 159.10, 159.13, 159.06, 159.10),
      bar(10, 159.10, 159.13, 159.04, 159.04),
    ];
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "armed", direction: "short", entry: 159.18, stop: 159.33, target: 158.82 },
      candles,
    );
    expect(r).not.toBeNull();
    expect(r!.triggered).toBe(false);
    expect(r!.unrealizedR).toBe(0);
    expect(r!.mfeR).toBe(0);
    expect(r!.maeR).toBe(0);
    expect(r!.pctToTarget).toBeNull();
    expect(r!.breached.target).toBe(false);
    // distanceToEntryR = (spot - entry)/risk = (159.04 - 159.18)/0.15 ≈ -0.93
    expect(r!.distanceToEntryR).toBeLessThan(0);
    expect(r!.entrySideTouched).toBe(false);
  });

  it("armed: entrySideTouched flips true when a wick reaches entry", () => {
    const candles: OHLC[] = [
      bar(0, 159.10, 159.12, 159.08, 159.10),
      bar(5, 159.10, 159.19, 159.10, 159.12), // wick crossed 159.18
    ];
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "armed", direction: "short", entry: 159.18, stop: 159.33, target: 158.82 },
      candles,
    );
    expect(r).not.toBeNull();
    expect(r!.entrySideTouched).toBe(true);
    expect(r!.triggered).toBe(false);
  });

  it("armed: stop breach still flags on a pre-fill invalidation wick", () => {
    const candles: OHLC[] = [
      bar(0, 0.995, 0.996, 0.994, 0.995),
      bar(5, 0.995, 1.03, 0.995, 1.005),
    ];
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "armed", direction: "short", entry: 1.0, stop: 1.02, target: 0.96 },
      candles,
    );
    expect(r).not.toBeNull();
    expect(r!.breached.stop).toBe(true);
    expect(r!.triggered).toBe(false);
  });

  it("armed: staleness still computed for stale unfilled orders", () => {
    const candles: OHLC[] = [
      bar(0, 1.02, 1.02, 1.02, 1.02),
      bar(300, 1.02, 1.025, 1.018, 1.02),
    ];
    const r = computeLiveSetupStatus(
      { ts: SETUP_TS, status: "armed", direction: "short", entry: 1.05, stop: 1.07, target: 1.0 },
      candles,
      [15, 60],
    );
    expect(r).not.toBeNull();
    expect(r!.triggered).toBe(false);
    expect(r!.staleness).toBe("stale");
    expect(r!.entrySideTouched).toBe(false);
    expect(r!.unrealizedR).toBe(0);
  });
});
