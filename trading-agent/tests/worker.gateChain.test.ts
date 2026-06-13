/**
 * Tests for the pure runGateChain extracted from persistArmedSetups
 * (Stage 0.1, 2026-05-17). Behaviour parity with the legacy inline chain
 * is verified end-to-end by tests/worker.agentSetupPersistence.test.ts;
 * this suite covers the pure decision logic directly so individual gates
 * can be inspected and edge cases verified without DB/Redis mocks.
 */
import { describe, it, expect } from "vitest";
import { runGateChain, type GateContext } from "../src/worker/gateChain.js";
import type { ArmedSetup } from "../src/agent/contracts/agentEnvelope.js";

function baseArmed(over: Partial<ArmedSetup> = {}): ArmedSetup {
  return {
    clientSetupId: "atlas-1",
    symbol: "EUR/USD",
    direction: "long",
    entry: 1.105,
    stopLoss: 1.10,
    takeProfit: 1.115,
    riskRewardR: 2,
    expiresAt: "2026-01-01T00:00:00.000Z",
    rationale: "Reclaim of 4H demand zone after sweep.",
    sizeHint: 0.5,
    ...over,
  };
}

function baseCtx(over: Partial<GateContext> = {}): GateContext {
  return {
    symbol: "EUR/USD",
    lockout: { blocked: false, window: null, message: "", minutesUntilUnlock: null },
    hasHtfAmbiguous: false,
    hasTrendMatureLate: false,
    blockHtfAmbiguous: true,
    blockTrendMatureLateLongs: true,
    activeDirections: new Set(),
    envelopeDirections: new Set(),
    directionLastTsMs: {},
    directionActiveSetupId: {},
    htfBias: null,
    confluenceCount: null,
    freshHtfFvgId: null,
    minRr: 1.5,
    configuredMinRr: 1.5,
    minStopDistance: null,
    spot: null,
    atr1m: null,
    stretchCandidates: [],
    findZoneBand: () => null,
    recentLossCount: 0,
    circuitBreakerLossThreshold: 0,
    circuitBreakerWindowHours: 2,
    now: () => Date.parse("2026-05-17T14:00:00Z"),
    ...over,
  };
}

describe("runGateChain — happy path", () => {
  it("accepts a clean setup with no adjustments", () => {
    const r = runGateChain(baseArmed(), baseCtx());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.accepted.riskRewardR).toBe(2);
      expect(r.appliedAdjustments).toEqual([]);
    }
  });
});

describe("runGateChain — terminal rejections", () => {
  it("rejects on session_open_lockout", () => {
    const r = runGateChain(
      baseArmed(),
      baseCtx({ lockout: { blocked: true, window: "london_open", message: "blocked: london_open", minutesUntilUnlock: 3 } }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("session_open_lockout");
      expect(r.terminal).toBe(true);
      expect(r.context.window).toBe("london_open");
    }
  });

  it("rejects on htf_ambiguous when block flag is on", () => {
    const r = runGateChain(baseArmed(), baseCtx({ hasHtfAmbiguous: true }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("htf_ambiguous");
      expect(r.terminal).toBe(true);
    }
  });

  it("allows htf_ambiguous when block flag is off", () => {
    const r = runGateChain(
      baseArmed(),
      baseCtx({ hasHtfAmbiguous: true, blockHtfAmbiguous: false }),
    );
    expect(r.ok).toBe(true);
  });

  it("rejects long when trend_maturity_late is set", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasTrendMatureLate: true }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("trend_maturity_late_long");
  });

  it("allows short even when trend_maturity_late is set", () => {
    const r = runGateChain(
      baseArmed({ direction: "short", entry: 1.10, stopLoss: 1.105, takeProfit: 1.09, riskRewardR: 2 }),
      baseCtx({ hasTrendMatureLate: true }),
    );
    expect(r.ok).toBe(true);
  });

  it("rejects duplicate_same_direction when DB already has the direction armed", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ activeDirections: new Set(["long"]) }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("duplicate_same_direction");
      expect(r.context.source).toBe("db");
    }
  });

  it("rejects duplicate_same_direction when an earlier envelope accept claimed the direction", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ envelopeDirections: new Set(["long"]) }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.context.source).toBe("envelope");
  });

  it("surfaces activeSetupId in duplicate_same_direction context when DB source", () => {
    // Phase 1: the rejection context must point the agent at the specific
    // setup row to call M9_MutateSetup against (not a generic 'go look it up').
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({
        activeDirections: new Set(["long"]),
        directionActiveSetupId: { long: 4242 },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("duplicate_same_direction");
      expect(r.context.source).toBe("db");
      expect(r.context.activeSetupId).toBe(4242);
    }
  });

  it("envelope-source duplicate has activeSetupId=null (envelope rows have no DB id yet)", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({
        envelopeDirections: new Set(["long"]),
        directionActiveSetupId: { long: 99 }, // ignored because source=envelope
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.context.source).toBe("envelope");
      expect(r.context.activeSetupId).toBeNull();
    }
  });

  it("surfaces minutesUntilUnlock in session_open_lockout context", () => {
    const r = runGateChain(
      baseArmed(),
      baseCtx({ lockout: { blocked: true, window: "london_open", message: "blocked", minutesUntilUnlock: 5 } }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("session_open_lockout");
      expect(r.context.window).toBe("london_open");
      expect(r.context.minutesUntilUnlock).toBe(5);
    }
  });

  it("surfaces currentGap (alias for gap) in stop_too_tight context", () => {
    const r = runGateChain(
      baseArmed({ direction: "long", entry: 1.10, stopLoss: 1.0999, takeProfit: 1.11, riskRewardR: 100 }),
      baseCtx({ minStopDistance: 0.001 }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("stop_too_tight");
      expect(r.context.currentGap).toBeCloseTo(0.0001, 5);
      expect(r.context.gap).toBeCloseTo(0.0001, 5);
      expect(r.context.minStopDistance).toBe(0.001);
    }
  });

  it("rejects direction_conflict when opposite was armed <5min ago", () => {
    const now = Date.parse("2026-05-17T14:00:00Z");
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({
        now: () => now,
        directionLastTsMs: { short: now - 2 * 60_000 },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("direction_conflict");
      expect(r.terminal).toBe(true);
      expect(r.context.source).toBe("db");
    }
  });

  it("allows opposite direction once the 5min window has passed", () => {
    const now = Date.parse("2026-05-17T14:00:00Z");
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({
        now: () => now,
        directionLastTsMs: { short: now - 6 * 60_000 },
      }),
    );
    expect(r.ok).toBe(true);
  });
});

describe("runGateChain — E2 symbol_circuit_breaker (Phase 6)", () => {
  it("rejects when recentLossCount >= threshold and threshold > 0", () => {
    const r = runGateChain(
      baseArmed(),
      baseCtx({
        circuitBreakerLossThreshold: 2,
        circuitBreakerWindowHours: 2,
        recentLossCount: 2,
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("symbol_circuit_breaker");
      expect(r.terminal).toBe(true);
      expect(r.context.recentLossCount).toBe(2);
      expect(r.context.threshold).toBe(2);
      expect(r.context.windowHours).toBe(2);
    }
  });

  it("accepts when recentLossCount < threshold", () => {
    const r = runGateChain(
      baseArmed(),
      baseCtx({
        circuitBreakerLossThreshold: 2,
        circuitBreakerWindowHours: 2,
        recentLossCount: 1,
      }),
    );
    expect(r.ok).toBe(true);
  });

  it("is disabled when threshold = 0 even if loss count is high", () => {
    const r = runGateChain(
      baseArmed(),
      baseCtx({
        circuitBreakerLossThreshold: 0,
        circuitBreakerWindowHours: 2,
        recentLossCount: 99,
      }),
    );
    expect(r.ok).toBe(true);
  });

  it("fires before P2 htf_ambiguous (terminal lockout precedes other terminal gates)", () => {
    const r = runGateChain(
      baseArmed(),
      baseCtx({
        circuitBreakerLossThreshold: 2,
        recentLossCount: 5,
        hasHtfAmbiguous: true,
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("symbol_circuit_breaker");
  });
});

describe("runGateChain — RR floor with R3/R4 adjustments", () => {
  it("auto-stretches TP into a candidate when below floor and stretch is viable", () => {
    // long, RR=1.9, floor=2.0, TP=1.115, ATR=0.001 — candidate at 1.117
    // (within 0.4*ATR = 0.0004 ... no, 0.4*ATR is too small to reach 1.117).
    // Use ATR=0.01 so 0.4*ATR=0.004 — candidate at 1.117 is 0.002 beyond TP, eligible.
    const r = runGateChain(
      baseArmed({ riskRewardR: 1.9 }),
      baseCtx({ minRr: 2.0, atr1m: 0.01, stretchCandidates: [1.117] }),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.appliedAdjustments[0]?.kind).toBe("auto_stretched_tp");
      expect(r.accepted.takeProfit).toBe(1.117);
      expect(r.accepted.riskRewardR).toBeGreaterThanOrEqual(2.0);
    }
  });

  it("rejects rr_below_threshold (non-terminal) when neither R3 nor R4 lift to floor", () => {
    const r = runGateChain(
      baseArmed({ riskRewardR: 1.0 }),
      baseCtx({ minRr: 2.0, atr1m: 0.001, stretchCandidates: [] }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("rr_below_threshold");
      expect(r.terminal).toBe(false);
      expect(r.context.minRr).toBe(2.0);
    }
  });

  it("does not gate when minRr is null", () => {
    const r = runGateChain(
      baseArmed({ riskRewardR: 0.5 }),
      baseCtx({ minRr: null, configuredMinRr: null }),
    );
    expect(r.ok).toBe(true);
  });
});

describe("runGateChain — R8 size scaling", () => {
  it("scales sizeHint when adaptive floor cleared but below configured floor", () => {
    const r = runGateChain(
      baseArmed({ riskRewardR: 1.5, sizeHint: 1.0 }),
      baseCtx({ minRr: 1.5, configuredMinRr: 2.0 }),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      const adj = r.appliedAdjustments.find((a) => a.kind === "size_scaled");
      expect(adj).toBeDefined();
      expect(r.accepted.sizeHint).toBeLessThan(1.0);
      expect(r.accepted.sizeHint).toBeGreaterThanOrEqual(0.4);
    }
  });

  it("does NOT scale when riskReward already meets configured floor", () => {
    const r = runGateChain(
      baseArmed({ riskRewardR: 2.0, sizeHint: 1.0 }),
      baseCtx({ minRr: 1.5, configuredMinRr: 2.0 }),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.appliedAdjustments).toEqual([]);
      expect(r.accepted.sizeHint).toBe(1.0);
    }
  });
});

describe("runGateChain — operational floors (non-terminal)", () => {
  it("rejects stop_too_tight with a suggestedStop", () => {
    const r = runGateChain(
      baseArmed({ entry: 1.105, stopLoss: 1.1049 }), // gap = 0.0001
      baseCtx({ minStopDistance: 0.0005 }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("stop_too_tight");
      expect(r.terminal).toBe(false);
      expect(r.context.suggestedStop).toBeCloseTo(1.105 - 0.0005, 6);
    }
  });

  it("rejects entry_too_far on the chase side", () => {
    // long, entry > spot, distance > limit
    const r = runGateChain(
      baseArmed({ direction: "long", entry: 1.150, stopLoss: 1.149, takeProfit: 1.155, riskRewardR: 5 }),
      baseCtx({ spot: 1.100, atr1m: 0.0005 }), // atrLimit=0.00075, stopDist=0.001, limit=0.001, distance=0.05
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("entry_too_far");
      expect(r.context.side).toBe("chase");
    }
  });

  it("allows entry on the pullback side when within the wider pullback cap", () => {
    // long, entry < spot — pullback. distance=0.0006; stopDist=0.0005;
    // atrLimit=2*0.0005=0.001; stopLimit=2*0.0005=0.001; limit=0.001;
    // distance 0.0006 < limit 0.001 → accept.
    const r = runGateChain(
      baseArmed({ direction: "long", entry: 1.0994, stopLoss: 1.0989, takeProfit: 1.1015, riskRewardR: 4.2 }),
      baseCtx({ spot: 1.100, atr1m: 0.0005 }),
    );
    expect(r.ok).toBe(true);
  });

  // T1 (2026-05-19): pullback-side entry-distance gate.
  it("rejects entry_too_far on the pullback side when distance exceeds 2*atr cap", () => {
    // long pullback, entry < spot. distance=0.020; stopDist=0.005;
    // atrLimit=2*0.0005=0.001; stopLimit=2*0.005=0.010; limit=0.010; 0.020 > 0.010 → reject.
    const r = runGateChain(
      baseArmed({ direction: "long", entry: 1.080, stopLoss: 1.075, takeProfit: 1.100, riskRewardR: 4 }),
      baseCtx({ spot: 1.100, atr1m: 0.0005 }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("entry_too_far");
      expect(r.terminal).toBe(false);
      expect(r.context.side).toBe("pullback");
      expect(r.context.distance).toBeCloseTo(0.02, 6);
      expect(r.context.limit).toBeCloseTo(0.01, 6);
    }
  });

  it("rejects entry_too_far on pullback side for shorts (mirror)", () => {
    // short pullback, entry > spot. distance=0.020; stopDist=0.005;
    // atrLimit=0.001; stopLimit=0.010; limit=0.010; distance=0.020 > limit → reject.
    const r = runGateChain(
      baseArmed({ direction: "short", entry: 1.120, stopLoss: 1.125, takeProfit: 1.100, riskRewardR: 4 }),
      baseCtx({ spot: 1.100, atr1m: 0.0005 }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("entry_too_far");
      expect(r.context.side).toBe("pullback");
    }
  });

  it("accepts pullback when 2*stopDistance cap dominates and entry is within it", () => {
    // long pullback with wider stop. distance=0.008; stopDist=0.005;
    // atrLimit=0.001; stopLimit=0.010; limit=0.010; 0.008 < limit → accept.
    const r = runGateChain(
      baseArmed({ direction: "long", entry: 1.092, stopLoss: 1.087, takeProfit: 1.110, riskRewardR: 3.6 }),
      baseCtx({ spot: 1.100, atr1m: 0.0005 }),
    );
    expect(r.ok).toBe(true);
  });

  // T6 (2026-05-20, tightened 2026-06-01, re-tightened 2026-06-03 I-A):
  // target-runaway guard on pullback side. Limit is now
  // min(plannedReward=|entry-tp|, spotTp=|spot-tp|).
  it("rejects entry_too_far target_runaway when |entry-spot| > min(plannedReward, |spot-tp|)", () => {
    // short pullback: spot 1.1640, entry 1.16502 (above), tp 1.16371.
    // |entry-spot|=0.00102; |spot-tp|=0.00029; plannedReward=0.00131
    // limit=min(0.00131,0.00029)=0.00029; 0.00102>0.00029 → reject.
    // Stop wide enough that the basic pullback caps pass
    // (stopDist=0.00073, 2*stopDist=0.00146 > 0.00102).
    const r = runGateChain(
      baseArmed({ direction: "short", entry: 1.16502, stopLoss: 1.16575, takeProfit: 1.16371, riskRewardR: 2.79 }),
      baseCtx({ spot: 1.16400, atr1m: 0.00040 }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("entry_too_far");
      expect(r.terminal).toBe(false);
      expect(r.context.side).toBe("target_runaway");
      expect(r.context.tpDistance).toBeCloseTo(0.00029, 6);
      expect(r.context.which).toBe("spot-tp");
    }
  });

  it("I-A: rejects when plannedReward < |spot-tp| and entry-spot exceeds plannedReward", () => {
    // I-A propose-time geometry note (2026-06-03): with entry/tp/spot
    // collinear and spot inside the [tp, entry] band, plannedReward is
    // never the binding constraint — distance > plannedReward implies
    // distance > spotTp too, which old T6 already caught. The genuine
    // I-A win is the per-tick watchdog in agentSetupReevaluator (see
    // worker.agentSetupReevaluator.test.ts entry_drift_invalidated). Here
    // we only assert that the new T6 reports `which` correctly when both
    // constraints fire, so postmortems can distinguish the two cases.
    // Use a case where spot has overshot tp (short pullback): entry=1.100,
    // tp=1.099, spot=1.094. plannedReward=0.001, spotTp=0.005,
    // distance=0.006. limit=min(0.001,0.005)=0.001 → reject `plannedReward`.
    const r = runGateChain(
      baseArmed({ direction: "short", entry: 1.100, stopLoss: 1.105, takeProfit: 1.099, riskRewardR: 0.2, gateOp: "update_in_profit" } as Partial<Parameters<typeof baseArmed>[0]>),
      baseCtx({ spot: 1.094, atr1m: 0.005, gateOp: "update_in_profit" }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("entry_too_far");
      expect(r.context.which).toBe("plannedReward");
      expect(r.context.limit).toBeCloseTo(0.001, 6);
    }
  });

  it("accepts pullback when target_runaway ratio is well within 1.0×", () => {
    // long pullback: spot=1.100, entry=1.0995 (below), tp=1.103.
    // |entry-spot|=0.0005; plannedReward=0.0035; |spot-tp|=0.003;
    // limit=min(0.0035,0.003)=0.003. 0.0005 < 0.003 → accept.
    const r = runGateChain(
      baseArmed({ direction: "long", entry: 1.0995, stopLoss: 1.0985, takeProfit: 1.103, riskRewardR: 3.5 }),
      baseCtx({ spot: 1.100, atr1m: 0.0005 }),
    );
    expect(r.ok).toBe(true);
  });
});

describe("runGateChain — gate ordering", () => {
  it("session lockout fires before RR or duplicate gates", () => {
    const r = runGateChain(
      baseArmed({ direction: "long", riskRewardR: 0.5 }),
      baseCtx({
        lockout: { blocked: true, window: "ny_open", message: "ny_open", minutesUntilUnlock: 2 },
        activeDirections: new Set(["long"]),
        minRr: 2.0,
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("session_open_lockout");
  });

  it("duplicate gate fires before RR floor", () => {
    const r = runGateChain(
      baseArmed({ direction: "long", riskRewardR: 0.5 }),
      baseCtx({ activeDirections: new Set(["long"]), minRr: 2.0 }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("duplicate_same_direction");
  });
});

describe("runGateChain — N1 htf_ambiguous conditional (Phase 2.7)", () => {
  it("legacy flat-block fires when htfBias is null (envelope mode parity)", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasHtfAmbiguous: true, htfBias: null, confluenceCount: null }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("htf_ambiguous");
      expect(r.terminal).toBe(true);
      expect(r.context.htfBias).toBeNull();
    }
  });

  it("blocks when htfBias=neutral AND confluenceCount<3", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasHtfAmbiguous: true, htfBias: "neutral", confluenceCount: 2 }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("htf_ambiguous");
      expect(r.context.htfBias).toBe("neutral");
      expect(r.context.confluenceCount).toBe(2);
    }
  });

  it("allows when htfBias=neutral AND confluenceCount>=3", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasHtfAmbiguous: true, htfBias: "neutral", confluenceCount: 3 }),
    );
    expect(r.ok).toBe(true);
  });

  it("blocks when htfBias contradicts direction AND confluenceCount<3", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasHtfAmbiguous: true, htfBias: "short", confluenceCount: 1 }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("htf_ambiguous");
      expect(r.context.htfBias).toBe("short");
      expect(r.context.direction).toBe("long");
    }
  });

  it("allows against-htf when confluenceCount>=3", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasHtfAmbiguous: true, htfBias: "short", confluenceCount: 3 }),
    );
    expect(r.ok).toBe(true);
  });

  it("allows when htfBias matches direction regardless of confluence", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasHtfAmbiguous: true, htfBias: "long", confluenceCount: 0 }),
    );
    expect(r.ok).toBe(true);
  });
});

describe("runGateChain — N10 trend_maturity_late conditional (Phase 2.8)", () => {
  it("legacy flat-block fires for long when htfBias is null (envelope mode parity)", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasTrendMatureLate: true, htfBias: null, freshHtfFvgId: null }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("trend_maturity_late_long");
      expect(r.terminal).toBe(true);
    }
  });

  it("fires non-terminal trend_continuation_no_fresh_fvg when continuation + missing freshHtfFvgId", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasTrendMatureLate: true, htfBias: "long", freshHtfFvgId: null }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("trend_continuation_no_fresh_fvg");
      expect(r.terminal).toBe(false);
      expect(r.context.htfBias).toBe("long");
      expect(r.context.direction).toBe("long");
    }
  });

  it("allows continuation when freshHtfFvgId is supplied", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasTrendMatureLate: true, htfBias: "long", freshHtfFvgId: "fvg_h1_abc" }),
    );
    expect(r.ok).toBe(true);
  });

  it("allows counter-trend long when htfBias is short (no continuation, no block)", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasTrendMatureLate: true, htfBias: "short", freshHtfFvgId: null }),
    );
    expect(r.ok).toBe(true);
  });

  it("allows long when htfBias is neutral (no continuation, no block)", () => {
    const r = runGateChain(
      baseArmed({ direction: "long" }),
      baseCtx({ hasTrendMatureLate: true, htfBias: "neutral", freshHtfFvgId: null }),
    );
    expect(r.ok).toBe(true);
  });
});
