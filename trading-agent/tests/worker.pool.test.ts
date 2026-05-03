import { describe, it, expect } from "vitest";
import { runPool } from "../src/worker/pool.js";

describe("runPool", () => {
  it("processes all items with bounded concurrency", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const items = Array.from({ length: 10 }, (_, i) => i);
    const results = await runPool(items, async (i) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return i * 2;
    }, 3);
    expect(results).toHaveLength(10);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.map((r) => r.value)).toEqual(items.map((i) => i * 2));
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });

  it("isolates per-item failures", async () => {
    const items = [1, 2, 3];
    const results = await runPool(items, async (i) => {
      if (i === 2) throw new Error("boom");
      return i;
    }, 2);
    expect(results[0].ok).toBe(true);
    expect(results[1].ok).toBe(false);
    expect(results[1].error?.message).toBe("boom");
    expect(results[2].ok).toBe(true);
  });

  it("handles empty input", async () => {
    const results = await runPool<number, number>([], async (i) => i, 3);
    expect(results).toEqual([]);
  });
});
