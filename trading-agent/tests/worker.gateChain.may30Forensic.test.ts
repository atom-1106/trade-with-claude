/**
 * Proof tests for the 2026-05-30 30-setup forensic remediation.
 * One focused assertion per shipped gate / behaviour change so we can
 * point at this file as evidence each fix is wired correctly:
 *
 *   I1  striking-distance guard on R4 deepen        (rrSupport.ts)
 *   I3  entry_wrong_side                            (gateChain.ts)
 *   I4  premise_geometry_mismatch                   (gateChain.ts)
 *   I6  L1 dead-session default-on                  (proposeMutate.ts) — covered separately
 *   I7  H3 staleness fallback when ATR missing      (agentSetupReevaluator.ts) — separate
 *   I8  RR floor skipped on update_in_profit        (gateChain.ts)
 *   I9  zone_role_mismatch                          (gateChain.ts)
 *   I12 regime soften when high-RR + tight stop     (gateChain.ts)
 *
 * Every test goes through the public `runGateChain` entry point so the
 * gate ordering & accept/reject contract are exercised end-to-end.
 */
import { describe, it, expect } from "vitest";
import { runGateChain, type GateContext } from "../src/worker/gateChain.js";
import { tryDeepenEntry } from "../src/worker/rrSupport.js";
import type { ArmedSetup } from "../src/agent/contracts/agentEnvelope.js";

function baseArmed(over: Partial<ArmedSetup> = {}): ArmedSetup {
  return {
    clientSetupId: "atlas-may30",
    symbol: "EUR/USD",
    direction: "long",
    entry: 1.1050,
    stopLoss: 1.1000,
    takeProfit: 1.1150,
    riskRewardR: 2,
    expiresAt: "2099-01-01T00:00:00.000Z",
    rationale: "Demand reclaim setup.",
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
    minRr: 2.0,
    configuredMinRr: 2.0,
    minStopDistance: null,
    spot: 1.1050,
    atr1m: 0.0005,
    stretchCandidates: [],
    findZoneBand: () => null,
    recentLossCount: 0,
    circuitBreakerLossThreshold: 0,
    circuitBreakerWindowHours: 2,
    now: () => Date.parse("2026-05-30T14:00:00Z"),
    ...over,
  };
}

describe("forensic-may30: I1 striking-distance guard on R4 deepen", () => {
  it("refuses to deepen with striking_distance_exceeded when |spot-newEntry|/R > 0.5", () => {
    // long, entry=1.1100, stop=1.1050 (R=0.005), TP=1.1107 (reward=0.0007, rr=0.14).
    // minRr=0.5, ATR=0.005 → maxMove=0.00125; xExact=(0.5*0.005-0.0007)/1.5=0.0012 fits
    // newEntry=1.1088, newRisk=0.0038, newReward=0.0019 → newRR=0.5 ≥ floor.
    // spot=1.1050 → |1.1050-1.1088|/0.0038 = 1.0 > 0.5 → striking_distance_exceeded.
    const result = tryDeepenEntry({
      direction: "long",
      entry: 1.1100,
      stopLoss: 1.1050,
      takeProfit: 1.1107,
      rr: 0.14,
      minRr: 0.5,
      atr: 0.005,
      zoneHigh: null,
      zoneLow: null,
      currentSpot: 1.1050,
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toMatch(/striking_distance_exceeded/);
  });

  it("still deepens normally when spot is close to newEntry", () => {
    const result = tryDeepenEntry({
      direction: "long",
      entry: 1.1100,
      stopLoss: 1.1000,
      takeProfit: 1.1130,
      rr: 0.30,
      minRr: 2.0,
      atr: 0.01,
      zoneHigh: 1.1100,
      zoneLow: 1.1050,
      currentSpot: 1.1080, // |1.1080 - 1.1075|/0.01 = 0.05 ≪ 0.5
    });
    // The 0.25*ATR clamp limits the deepen so RR may still fall short of floor;
    // but the striking-distance reason MUST NOT fire. So either applied=true
    // OR applied=false with a different reason.
    expect(result.reason).not.toMatch(/striking_distance_exceeded/);
  });
});

describe("forensic-may30: I3 entry_wrong_side", () => {
  // I3 was refactored 2026-05-31 from a fade-keyword filter to a
  // rationale-agnostic geometric chase-side cap (0.2 × stopDistance).
  // The keyword form missed S555 ("Entry on reclaim") and S560 ("FVG
  // rejection"); the geometric form catches them and any future
  // counter-momentum verb without the regex going stale.
  it("rejects ANY chase-side limit beyond 0.2*stopDistance regardless of rationale", () => {
    // long, stop=1.1000, entry=1.1052 (52 pips above stop) → stopDist=0.0052, tol=0.00104
    // spot=1.1040 → entry-spot=0.0012 > 0.00104 → wrong side
    const r = runGateChain(
      baseArmed({
        rationale: "Continuation breakout above HTF resistance.", // momentum, not fade
        entry: 1.1052,
        riskRewardR: 4,
      }),
      baseCtx({ spot: 1.1040 }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("entry_wrong_side");
      expect(r.terminal).toBe(true);
    }
  });

  it("rejects fade-rationale chase entry (keyword-era regression case)", () => {
    const r = runGateChain(
      baseArmed({
        rationale: "Fade of premium zone — anticipating rejection.",
        entry: 1.1055, // chase=0.0015 > tol=0.001 (0.2*0.005)
        riskRewardR: 4,
      }),
      baseCtx({ spot: 1.1040 }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("entry_wrong_side");
  });

  it("does NOT fire when chase is inside 0.2*stopDistance tolerance", () => {
    // entry=1.1050, stop=1.1000 (R=0.005, tol=0.001), spot=1.1041 → chase=0.0009 ≤ 0.001
    const r = runGateChain(
      baseArmed({ rationale: "Reclaim of lp_5.", riskRewardR: 4 }),
      baseCtx({ spot: 1.1041 }),
    );
    if (!r.ok) expect(r.reason).not.toBe("entry_wrong_side");
  });

  it("does NOT fire on pullback-side entries (entry below spot for long)", () => {
    // entry=1.1050, spot=1.1080 (above entry → pullback for long), no chase distance
    const r = runGateChain(
      baseArmed({ rationale: "Reclaim of demand.", riskRewardR: 4 }),
      baseCtx({ spot: 1.1080 }),
    );
    if (!r.ok) expect(r.reason).not.toBe("entry_wrong_side");
  });
});

describe("forensic-may30: I4 premise_geometry_mismatch", () => {
  it("rejects long that claims to sweep liquidity ABOVE entry", () => {
    // "sweep of lp_5" where lp_5 is at 1.1100 (above entry 1.1050) →
    // sweep of buyside liquidity above implies SHORT bias, not long.
    const refMap: Record<string, { kind: string; role: string; price: number; high: number; low: number } | null> = {
      lp_5: { kind: "liquidity_pool", role: "buyside", price: 1.1100, high: 1.1100, low: 1.1100 },
    };
    const r = runGateChain(
      baseArmed({
        rationale: "Long after sweep of lp_5 — premium reclaim.",
        riskRewardR: 4,
      }),
      baseCtx({
        spot: 1.1050,
        lookupRef: (id) => refMap[id] ?? null,
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("premise_geometry_mismatch");
      expect(r.terminal).toBe(true);
    }
  });

  it("whitelists anticipatory rationale", () => {
    const refMap: Record<string, { kind: string; role: string; price: number; high: number; low: number } | null> = {
      lp_5: { kind: "liquidity_pool", role: "buyside", price: 1.1100, high: 1.1100, low: 1.1100 },
    };
    const r = runGateChain(
      baseArmed({
        rationale: "Anticipating sweep of lp_5 before reversal.",
        riskRewardR: 4,
      }),
      baseCtx({
        spot: 1.1050,
        lookupRef: (id) => refMap[id] ?? null,
      }),
    );
    if (!r.ok) expect(r.reason).not.toBe("premise_geometry_mismatch");
  });
});

describe("forensic-may30: I9 zone_role_mismatch", () => {
  it("rejects when rationale calls z_3 'support' but evidence says resistance", () => {
    const refMap: Record<string, { kind: string; role: string; price: number; high: number; low: number } | null> = {
      z_3: { kind: "zone", role: "resistance", price: 1.1100, high: 1.1110, low: 1.1090 },
    };
    const r = runGateChain(
      baseArmed({
        rationale: "Bouncing off z_3 support — long entry.",
        riskRewardR: 4,
      }),
      baseCtx({
        spot: 1.1050,
        lookupRef: (id) => refMap[id] ?? null,
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("zone_role_mismatch");
      expect(r.terminal).toBe(true);
      expect(r.context).toMatchObject({ refId: "z_3", claimedRole: "support", actualRole: "resistance" });
    }
  });

  it("treats sellside ≈ support and buyside ≈ resistance as matches", () => {
    const refMap: Record<string, { kind: string; role: string; price: number; high: number; low: number } | null> = {
      z_3: { kind: "zone", role: "sellside", price: 1.0990, high: 1.0995, low: 1.0985 },
    };
    const r = runGateChain(
      baseArmed({
        rationale: "Long off z_3 support.",
        riskRewardR: 4,
      }),
      baseCtx({
        spot: 1.1050,
        lookupRef: (id) => refMap[id] ?? null,
      }),
    );
    if (!r.ok) expect(r.reason).not.toBe("zone_role_mismatch");
  });
});

describe("forensic-may30: I8 update_in_profit RR-floor skip", () => {
  it("ACCEPTS sub-floor RR when gateOp = 'update_in_profit'", () => {
    // RR=1.2 < minRr=2.0 — would normally reject with rr_below_threshold.
    // But this is an in-profit update (M9 patch), so the floor is skipped.
    const r = runGateChain(
      baseArmed({
        riskRewardR: 1.2,
        rationale: "Expiry shift on a triggered_open setup, RR drifts below floor.",
      }),
      baseCtx({
        gateOp: "update_in_profit",
        // Empty arrays so R3/R4 can't auto-shape past the floor — pure skip path.
        stretchCandidates: [],
        findZoneBand: () => null,
      }),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.accepted.riskRewardR).toBe(1.2);
    }
  });

  it("STILL rejects sub-floor RR for fresh proposals (gateOp = 'create')", () => {
    const r = runGateChain(
      baseArmed({ riskRewardR: 1.2 }),
      baseCtx({ gateOp: "create" }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("rr_below_threshold");
    }
  });
});

describe("forensic-may30: I12 regime soften (feature flag)", () => {
  it("SOFTENS htf_ambiguous when flag on AND RR≥4 AND tight stop", () => {
    const r = runGateChain(
      baseArmed({
        riskRewardR: 5,
        // tight stop: gap = 0.0005, exactly at minStopDistance
        entry: 1.1050,
        stopLoss: 1.1045,
        takeProfit: 1.1075,
        rationale: "Strong continuation breakout setup.", // avoid I3 fade keyword
      }),
      baseCtx({
        hasHtfAmbiguous: true,
        htfBias: "neutral",
        confluenceCount: 1, // would normally trigger N1 reject
        regimeSoftenHighRr: true,
        minStopDistance: 0.00045, // stopDist 0.0005 ≤ 0.00054 (1.2×) → tight; > 0.00045 → passes P6
      }),
    );
    if (!r.ok) {
      // Surface the rejection reason for diagnosis if it doesn't soften.
      throw new Error(`expected ok but got reject reason=${r.reason} message=${r.message}`);
    }
    expect(r.appliedAdjustments.some((a) => a.kind === "regime_softened")).toBe(true);
  });

  it("STILL rejects htf_ambiguous when flag off", () => {
    const r = runGateChain(
      baseArmed({
        riskRewardR: 5,
        entry: 1.1050,
        stopLoss: 1.1045,
        takeProfit: 1.1075,
        rationale: "Strong continuation breakout setup.",
      }),
      baseCtx({
        hasHtfAmbiguous: true,
        htfBias: "neutral",
        confluenceCount: 1,
        regimeSoftenHighRr: false, // explicit off
        minStopDistance: 0.0005,
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("htf_ambiguous");
  });

  it("does NOT soften for low-RR setups even with flag on", () => {
    const r = runGateChain(
      baseArmed({
        riskRewardR: 2.5, // below the 4.0 threshold
        entry: 1.1050,
        stopLoss: 1.1045,
        takeProfit: 1.10625,
        rationale: "Strong continuation breakout setup.",
      }),
      baseCtx({
        hasHtfAmbiguous: true,
        htfBias: "neutral",
        confluenceCount: 1,
        regimeSoftenHighRr: true,
        minStopDistance: 0.0005,
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("htf_ambiguous");
  });
});
