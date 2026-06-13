/**
 * Proof tests for the 2026-06-05 fix-effectiveness remediation
 * (docs/fix-effectiveness-2026-06-03-vs-2026-06-05.md). One focused
 * assertion per shipped gate / behaviour so this file is the wiring
 * evidence for each fix:
 *
 *   F-3  stop_inside_liquidity_layer   (gateChain.ts)   — sweep-buffer SL
 *   F-6  unswept_pool_magnet           (gateChain.ts)   — wait-for-sweep
 *   F-4  mgmtEligible / *SinceTrigger  (liveSetupStatus) — anti-instant mgmt
 *
 * F-2 (target-aware auto-trail), F-5 (patch-scope re-gate) and F-8
 * (drift ATR floor) are covered by their owning suites
 * (postmortem.outcomeJob / tools.proposeMutate / worker reevaluator) not
 * regressing plus the comment provenance in-code.
 */
import { describe, it, expect } from "vitest";
import { runGateChain, type GateContext } from "../src/worker/gateChain.js";
import type { ArmedSetup } from "../src/agent/contracts/agentEnvelope.js";
import { computeLiveSetupStatus } from "../src/worker/liveSetupStatus.js";
import type { OHLC } from "../src/types.js";

type RefShape = {
  kind: string;
  role: string | null;
  price: number | null;
  high: number | null;
  low: number | null;
};

function baseArmed(over: Partial<ArmedSetup> = {}): ArmedSetup {
  return {
    clientSetupId: "atlas-jun05",
    symbol: "EUR/USD",
    direction: "long",
    entry: 1.1050,
    stopLoss: 1.1000,
    takeProfit: 1.1150,
    riskRewardR: 2,
    expiresAt: "2099-01-01T00:00:00.000Z",
    rationale: "Long bounce off demand; clean structure.",
    sizeHint: 0.5,
    ...over,
  };
}

function baseCtx(
  refs: Record<string, RefShape> = {},
  over: Partial<GateContext> = {},
): GateContext {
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
    lookupRef: (id: string) => refs[id] ?? null,
    recentLossCount: 0,
    circuitBreakerLossThreshold: 0,
    circuitBreakerWindowHours: 2,
    now: () => Date.parse("2026-06-05T14:00:00Z"),
    ...over,
  };
}

describe("jun05-F-3: stop_inside_liquidity_layer (sweep-buffer SL)", () => {
  it("rejects a long whose stop is flush against the cited support it fades", () => {
    // stopDist=0.005, atr=0.0005 → sweepBuffer=max(0.00025, 0.00075)=0.00075.
    // z_5 support low=1.1002 → requiredStop=1.099450; stop=1.1000 > that → too tight.
    const refs = { z_5: { kind: "zone", role: "support", price: 1.1006, high: 1.1010, low: 1.1002 } };
    const res = runGateChain(
      baseArmed({ rationale: "Long bounce off z_5 support; demand reclaim." }),
      baseCtx(refs),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("stop_inside_liquidity_layer");
      expect(res.terminal).toBe(false);
    }
  });

  it("accepts when the stop clears the cited support by more than the buffer", () => {
    const refs = { z_5: { kind: "zone", role: "support", price: 1.1006, high: 1.1010, low: 1.1002 } };
    const res = runGateChain(
      baseArmed({
        rationale: "Long bounce off z_5 support; demand reclaim.",
        stopLoss: 1.0985,            // well below 1.099450 floor
        takeProfit: 1.1180,          // keep RR ~2 (risk 0.0065 → reward 0.013)
      }),
      baseCtx(refs),
    );
    expect(res.ok).toBe(true);
  });

  it("ignores target-side citations (resistance above a long entry)", () => {
    // z_9 resistance ABOVE entry is not protective-side → gate must not fire.
    const refs = { z_9: { kind: "zone", role: "resistance", price: 1.1150, high: 1.1155, low: 1.1145 } };
    const res = runGateChain(
      baseArmed({ rationale: "Long into z_9 resistance as target; demand base." }),
      baseCtx(refs),
    );
    expect(res.ok).toBe(true);
  });

  it("honours GATE_DISABLE_SWEEP_BUFFER", () => {
    const refs = { z_5: { kind: "zone", role: "support", price: 1.1006, high: 1.1010, low: 1.1002 } };
    const prev = process.env.GATE_DISABLE_SWEEP_BUFFER;
    process.env.GATE_DISABLE_SWEEP_BUFFER = "true";
    try {
      const res = runGateChain(
        baseArmed({ rationale: "Long bounce off z_5 support; demand reclaim." }),
        baseCtx(refs),
      );
      // With F-3 disabled the flush stop no longer rejects here.
      expect(res.ok).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.GATE_DISABLE_SWEEP_BUFFER;
      else process.env.GATE_DISABLE_SWEEP_BUFFER = prev;
    }
  });
});

describe("jun05-F-6: unswept_pool_magnet (wait-for-the-sweep)", () => {
  it("rejects a long whose stop sits just in front of an unswept pool", () => {
    // stopDist=0.005 → magnetBuffer=0.0025. lp_2 @1.0980 is 0.0020 below
    // the stop (1.1000) → within buffer → magnet reject.
    const refs = { lp_2: { kind: "pool", role: "sellside", price: 1.0980, high: null, low: null } };
    const res = runGateChain(
      baseArmed({ rationale: "Long off demand with lp_2 liquidity resting below stop." }),
      baseCtx(refs),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("unswept_pool_magnet");
      expect(res.terminal).toBe(false);
    }
  });

  it("accepts when the unswept pool is more than 0.5R beyond the stop", () => {
    const refs = { lp_2: { kind: "pool", role: "sellside", price: 1.0960, high: null, low: null } };
    const res = runGateChain(
      baseArmed({ rationale: "Long off demand with lp_2 liquidity far below stop." }),
      baseCtx(refs),
    );
    expect(res.ok).toBe(true);
  });

  it("honours GATE_DISABLE_POOL_MAGNET", () => {
    const refs = { lp_2: { kind: "pool", role: "sellside", price: 1.0980, high: null, low: null } };
    const prev = process.env.GATE_DISABLE_POOL_MAGNET;
    process.env.GATE_DISABLE_POOL_MAGNET = "true";
    try {
      const res = runGateChain(
        baseArmed({ rationale: "Long off demand with lp_2 liquidity resting below stop." }),
        baseCtx(refs),
      );
      expect(res.ok).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.GATE_DISABLE_POOL_MAGNET;
      else process.env.GATE_DISABLE_POOL_MAGNET = prev;
    }
  });
});

describe("jun05-F-4: anti-instant-management signals", () => {
  const T0 = Date.UTC(2026, 5, 5, 9, 28, 0);
  const setupTs = new Date(T0).toISOString();
  function bar(offsetMin: number, o: number, h: number, l: number, c: number): OHLC {
    return {
      open: o, high: h, low: l, close: c, volume: 0,
      timestamp: new Date(T0 + offsetMin * 60_000).toISOString(), index: offsetMin,
    };
  }

  it("mgmtEligible=false within the first bar/minute of fill (the #656 trap)", () => {
    const r = computeLiveSetupStatus(
      {
        ts: setupTs, status: "triggered_open", direction: "long",
        entry: 1.10, stop: 1.09, target: 1.12, triggeredAt: setupTs,
      },
      [bar(0, 1.10, 1.101, 1.099, 1.1005), bar(1, 1.1005, 1.1015, 1.10, 1.101)],
    );
    expect(r).not.toBeNull();
    expect(r?.triggered).toBe(true);
    expect(r?.barsSinceTrigger).toBe(2);
    expect(r?.minutesSinceTrigger).toBe(1);
    expect(r?.mgmtEligible).toBe(false);
  });

  it("mgmtEligible=true once aged past 2 bars AND 2 minutes since fill", () => {
    const r = computeLiveSetupStatus(
      {
        ts: setupTs, status: "triggered_open", direction: "long",
        entry: 1.10, stop: 1.09, target: 1.12, triggeredAt: setupTs,
      },
      [
        bar(0, 1.10, 1.101, 1.099, 1.1005),
        bar(1, 1.1005, 1.1015, 1.10, 1.101),
        bar(2, 1.101, 1.102, 1.1005, 1.1015),
      ],
    );
    expect(r?.barsSinceTrigger).toBe(3);
    expect(r?.minutesSinceTrigger).toBe(2);
    expect(r?.mgmtEligible).toBe(true);
  });

  it("armed rows are never management-eligible and expose null trigger ages", () => {
    const r = computeLiveSetupStatus(
      { ts: setupTs, status: "armed", direction: "long", entry: 1.10, stop: 1.09, target: 1.12 },
      [bar(0, 1.101, 1.102, 1.1005, 1.1015)],
    );
    expect(r?.triggered).toBe(false);
    expect(r?.mgmtEligible).toBe(false);
    expect(r?.minutesSinceTrigger).toBeNull();
    expect(r?.barsSinceTrigger).toBeNull();
  });
});
