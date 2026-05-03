import { describe, it, expect } from "vitest";
import { TokenBucket } from "../src/utils/tokenBucket.js";

describe("TokenBucket", () => {
  it("allows immediate take when tokens available", async () => {
    const b = new TokenBucket(5, 1000);
    const start = Date.now();
    await b.take(1);
    expect(Date.now() - start).toBeLessThan(20);
  });

  it("blocks until refill when bucket is empty", async () => {
    const b = new TokenBucket(2, 200); // refill 2/200ms = 1/100ms
    await b.take(1);
    await b.take(1);
    const start = Date.now();
    await b.take(1);
    expect(Date.now() - start).toBeGreaterThanOrEqual(80);
  });

  it("never exceeds capacity on refill", async () => {
    const b = new TokenBucket(3, 100);
    await b.take(3);
    await new Promise((r) => setTimeout(r, 250));
    // After 250ms it could have refilled 7 tokens, but capped at 3.
    const start = Date.now();
    await b.take(3);
    expect(Date.now() - start).toBeLessThan(20);
    // Next take must wait — bucket is empty again
    const start2 = Date.now();
    await b.take(1);
    expect(Date.now() - start2).toBeGreaterThanOrEqual(20);
  });
});
