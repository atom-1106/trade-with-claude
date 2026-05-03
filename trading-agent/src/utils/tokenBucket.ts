/**
 * Token-bucket rate limiter (single process). Async-safe.
 */
export class TokenBucket {
  private tokens: number;
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private last: number;
  private waiters: Array<() => void> = [];

  constructor(capacity: number, perWindowMs: number) {
    this.capacity = capacity;
    this.tokens = capacity;
    this.refillPerMs = capacity / perWindowMs;
    this.last = Date.now();
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.last;
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
      this.last = now;
    }
  }

  async take(n = 1): Promise<void> {
    while (true) {
      this.refill();
      if (this.tokens >= n) {
        this.tokens -= n;
        return;
      }
      const needed = n - this.tokens;
      const waitMs = Math.max(10, Math.ceil(needed / this.refillPerMs));
      await new Promise<void>((res) => {
        this.waiters.push(res);
        setTimeout(() => {
          const idx = this.waiters.indexOf(res);
          if (idx >= 0) this.waiters.splice(idx, 1);
          res();
        }, waitMs);
      });
    }
  }
}
