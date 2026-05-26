import { describe, expect, it } from "vitest";
import { selectZonesByProximity } from "../src/workflow/steps/zoneSelection.js";

const ob = (id: string, hi: number, lo: number) => ({ id, kind: "ob" as const, high: hi, low: lo });
const sr = (id: string, hi: number, lo: number) => ({ id, kind: "sr" as const, high: hi, low: lo });

describe("selectZonesByProximity (Phase 6 D3)", () => {
  it("returns zones sorted by midpoint distance to spot", () => {
    const r = selectZonesByProximity({
      orderBlocks: [ob("ob_far", 1.30, 1.29)],
      otherZones: [sr("sr_near", 1.205, 1.195), sr("sr_mid", 1.22, 1.21)],
      currentPrice: 1.20,
      zoneLimit: 10,
      obMinReserved: 0,
    });
    expect(r.map((z) => z.id)).toEqual(["sr_near", "sr_mid", "ob_far"]);
  });

  it("reserves OB_MIN_RESERVED slots for closest OBs even when other zones are nearer", () => {
    // spot=1.20. SR zones cluster around 1.20 (closest). OBs are farther.
    // With obMinReserved=3, the 3 closest OBs must appear even though they're
    // not in the global top-10 by distance.
    const r = selectZonesByProximity({
      orderBlocks: [
        ob("ob1", 1.30, 1.29),
        ob("ob2", 1.31, 1.30),
        ob("ob3", 1.32, 1.31),
        ob("ob4", 1.40, 1.39),
      ],
      otherZones: [
        sr("sr1", 1.201, 1.199),
        sr("sr2", 1.202, 1.198),
        sr("sr3", 1.203, 1.197),
        sr("sr4", 1.204, 1.196),
        sr("sr5", 1.205, 1.195),
        sr("sr6", 1.206, 1.194),
        sr("sr7", 1.207, 1.193),
        sr("sr8", 1.208, 1.192),
        sr("sr9", 1.209, 1.191),
        sr("sr10", 1.210, 1.190),
      ],
      currentPrice: 1.20,
      zoneLimit: 10,
      obMinReserved: 3,
    });
    expect(r.length).toBe(10);
    const ids = r.map((z) => z.id);
    expect(ids).toContain("ob1");
    expect(ids).toContain("ob2");
    expect(ids).toContain("ob3");
    expect(ids).not.toContain("ob4"); // 4th OB not reserved, beaten by SRs
  });

  it("never exceeds zoneLimit even with many OBs available", () => {
    const r = selectZonesByProximity({
      orderBlocks: Array.from({ length: 20 }, (_, i) => ob(`ob${i}`, 1.2 + i * 0.001, 1.2 + i * 0.001 - 0.0005)),
      otherZones: [],
      currentPrice: 1.20,
      zoneLimit: 10,
      obMinReserved: 3,
    });
    expect(r.length).toBe(10);
  });

  it("clamps obMinReserved to actual OB count (no padding)", () => {
    const r = selectZonesByProximity({
      orderBlocks: [ob("ob1", 1.31, 1.30)],
      otherZones: [sr("sr1", 1.201, 1.199), sr("sr2", 1.205, 1.195)],
      currentPrice: 1.20,
      zoneLimit: 10,
      obMinReserved: 5,
    });
    expect(r.length).toBe(3);
    expect(r.map((z) => z.id).sort()).toEqual(["ob1", "sr1", "sr2"]);
  });

  it("returns empty when zoneLimit is 0", () => {
    const r = selectZonesByProximity({
      orderBlocks: [ob("ob1", 1.31, 1.30)],
      otherZones: [sr("sr1", 1.20, 1.19)],
      currentPrice: 1.20,
      zoneLimit: 0,
      obMinReserved: 3,
    });
    expect(r).toEqual([]);
  });

  it("sorts zones with missing high/low band to the very end", () => {
    const r = selectZonesByProximity({
      orderBlocks: [],
      otherZones: [
        { id: "broken" } as any,
        sr("sr_near", 1.201, 1.199),
      ],
      currentPrice: 1.20,
      zoneLimit: 10,
      obMinReserved: 0,
    });
    expect(r[0].id).toBe("sr_near");
    expect(r[1].id).toBe("broken");
  });
});
