import { describe, it, expect } from "vitest";
import { clusterSigLayerA, clusterSigLayerB, clusterSigLayerC, canonicalRuleId } from "../src/critic/clustering/signature.js";

describe("critic/clustering/signature", () => {
  it("Layer A signature is stable across line moves but file+symbol+rule keyed", () => {
    const a = clusterSigLayerA({ ruleId: "lucky_win", file: "src/foo.ts", symbolName: "doX" });
    const b = clusterSigLayerA({ ruleId: "lucky_win", file: "src/foo.ts", symbolName: "doX" });
    expect(a).toBe(b);
  });

  it("Layer A changes on file rename", () => {
    const a = clusterSigLayerA({ ruleId: "r1", file: "src/foo.ts", symbolName: "doX" });
    const b = clusterSigLayerA({ ruleId: "r1", file: "src/bar.ts", symbolName: "doX" });
    expect(a).not.toBe(b);
  });

  it("Layer A changes on symbol rename", () => {
    const a = clusterSigLayerA({ ruleId: "r1", file: "src/foo.ts", symbolName: "doX" });
    const b = clusterSigLayerA({ ruleId: "r1", file: "src/foo.ts", symbolName: "doY" });
    expect(a).not.toBe(b);
  });

  it("Layer A, B, C are disjoint key spaces", () => {
    const a = clusterSigLayerA({ ruleId: "r", file: "f", symbolName: "s" });
    const b = clusterSigLayerB({ metric: "r", bucket: "f" });
    const c = clusterSigLayerC({ parameter: "r", bucket: "f" });
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("canonicalRuleId returns id unchanged when no alias mapped", () => {
    expect(canonicalRuleId("never_aliased")).toBe("never_aliased");
  });
});
