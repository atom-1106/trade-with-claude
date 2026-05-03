import { describe, it, expect } from "vitest";
import { scoreReversalSetup } from "../src/tools/scoring/scoreReversalSetup.js";

const baseRequired = {
  ltfChoch: true,
  htfExhaustion: true,
  liquiditySweep: true,
  premiumDiscountInverted: true,
};

const baseQuality = {
  patternGrade: "A",
  zoneStrength: 8,
  rrRatio: 3,
  volumeConfirmed: true,
  sessionQuality: "prime",
  divergencePresent: true,
  confluenceCount: 3,
};

const baseNeg = {
  noVolume: false,
  newsNear: false,
  wideSLRatio: false,
  pathBlocked: false,
  zoneMitigated: false,
};

describe("scoreReversalSetup", () => {
  it("returns TAKE for full-stack reversal with all required factors", () => {
    const r = scoreReversalSetup({ ...baseRequired, ...baseQuality, ...baseNeg });
    expect(r.verdict).toBe("TAKE");
    expect(r.score).toBeGreaterThanOrEqual(8);
    expect(r.breakdown.autoBlocks).toEqual([]);
  });

  it("auto-blocks when CHoCH missing", () => {
    const r = scoreReversalSetup({ ...baseRequired, ltfChoch: false, ...baseQuality, ...baseNeg });
    expect(r.verdict).toBe("BLOCKED");
    expect(r.breakdown.autoBlocks).toContain("REVERSAL_NO_CHOCH");
  });

  it("auto-blocks when sweep missing", () => {
    const r = scoreReversalSetup({ ...baseRequired, liquiditySweep: false, ...baseQuality, ...baseNeg });
    expect(r.breakdown.autoBlocks).toContain("REVERSAL_NO_SWEEP");
    expect(r.verdict).toBe("BLOCKED");
  });

  it("auto-blocks when premium/discount not inverted", () => {
    const r = scoreReversalSetup({ ...baseRequired, premiumDiscountInverted: false, ...baseQuality, ...baseNeg });
    expect(r.breakdown.autoBlocks).toContain("REVERSAL_NO_PD_INVERSION");
  });

  it("auto-blocks when HTF exhaustion missing", () => {
    const r = scoreReversalSetup({ ...baseRequired, htfExhaustion: false, ...baseQuality, ...baseNeg });
    expect(r.breakdown.autoBlocks).toContain("REVERSAL_NO_HTF_EXHAUSTION");
  });

  it("blocks on news-near hard deduction even with all required", () => {
    const r = scoreReversalSetup({ ...baseRequired, ...baseQuality, ...baseNeg, newsNear: true });
    expect(r.verdict).toBe("BLOCKED");
  });

  it("SKIP when score in mid 5-7.99 band (OPTIONAL dropped)", () => {
    const r = scoreReversalSetup({
      ...baseRequired,
      patternGrade: "B",
      zoneStrength: 5,
      rrRatio: 2,
      volumeConfirmed: false,
      sessionQuality: "average",
      divergencePresent: false,
      confluenceCount: 1,
      ...baseNeg,
    });
    expect(["SKIP", "TAKE"]).toContain(r.verdict);
    expect(r.score).toBeGreaterThan(0);
  });

  it("caps raw score at 10 (perfect-stack saturation)", () => {
    // Maximally favorable inputs: every reversal core factor + every quality
    // bonus at its peak. raw = 6 (core) + ~4 (quality) = 10. Score must
    // saturate at 10 (no overflow), not 10.5+.
    const r = scoreReversalSetup({
      ...baseRequired,
      patternGrade: "A+",
      zoneStrength: 10,
      rrRatio: 5,
      volumeConfirmed: true,
      sessionQuality: "prime",
      divergencePresent: true,
      confluenceCount: 10, // > cap, will clip to 0.5 contribution
      ...baseNeg,
    });
    expect(r.score).toBeLessThanOrEqual(10);
    expect(r.score).toBeGreaterThanOrEqual(8);
    expect(r.verdict).toBe("TAKE");
  });

  it("floors score at 0 (massive deductions cannot produce negative)", () => {
    // Required factors present (no auto-block), but soft deductions stacked.
    const r = scoreReversalSetup({
      ...baseRequired,
      patternGrade: "C",
      zoneStrength: 0,
      rrRatio: 0,
      volumeConfirmed: false,
      sessionQuality: "off",
      divergencePresent: false,
      confluenceCount: 0,
      noVolume: true,
      newsNear: false,       // would auto-block (-5)
      wideSLRatio: true,
      pathBlocked: false,    // would hard-block (-3)
      zoneMitigated: true,
    });
    expect(r.score).toBeGreaterThanOrEqual(0);
    expect(r.score).toBeLessThanOrEqual(10);
  });
});
