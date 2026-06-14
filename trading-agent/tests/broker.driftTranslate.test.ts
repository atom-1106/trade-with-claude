import { describe, expect, it, vi } from "vitest";
import { driftTranslate } from "../src/broker/driftTranslate.js";
import type { Mt5Client } from "../src/broker/mt5/client.js";

const NOW = new Date().toISOString();

vi.mock("../src/config/env.js", () => ({
  loadConfig: () => ({
    MT5_MAX_DRIFT_PIPS: 50,
    MT5_ATLAS_REF_MAX_AGE_MS: 600_000,
    MT5_DRIFT_TIMEFRAMES: "5min,15min,1h",
  }),
}));

vi.mock("../src/db/redis.js", () => ({
  getCandleTail: vi.fn(async (_symbol: string, tf: string) => {
    const closes: Record<string, number> = {
      "5min": 1.0850,
      "15min": 1.0851,
      "1h": 1.0852,
    };
    return [{ close: closes[tf] ?? 1.085, timestamp: NOW, open: 0, high: 0, low: 0, volume: 0, index: 0 }];
  }),
}));

vi.mock("../src/broker/symbolAlias.js", () => ({
  resolveBrokerSymbol: (s: string) => (s === "EUR/USD" ? "EURUSD" : null),
  pipSize: () => 0.0001,
}));

describe("driftTranslate", () => {
  it("parallel-shifts by averaged same-bar feed offset (not tick minus stale bar)", async () => {
    const feedOffset = 0.0005;
    const client = {
      getCandles: vi.fn(async (_sym: string, mt5Tf: string) => {
        const atlasClose: Record<string, number> = { M5: 1.0850, M15: 1.0851, H1: 1.0852 };
        const base = atlasClose[mt5Tf] ?? 1.085;
        return {
          ok: true,
          data: {
            candles: [{ time: NOW, close: base + feedOffset, open: base, high: base, low: base, tickVolume: 0, spread: 0, realVolume: 0, timeMsc: 0 }],
          },
        };
      }),
      getSymbolTick: vi.fn().mockResolvedValue({
        ok: true,
        data: { bid: 1.0864, ask: 1.0866 },
      }),
    } as unknown as Mt5Client;

    const res = await driftTranslate(
      {
        symbol: "EUR/USD",
        direction: "long",
        entry: 1.086,
        stop: 1.084,
        target: 1.09,
      },
      client,
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.driftPips).toBeCloseTo(5, 0);
    expect(res.drift).toBeCloseTo(feedOffset, 6);
    expect(res.samples).toHaveLength(3);
    expect(res.brokerEntry).toBeCloseTo(1.0865, 4);
    expect(res.brokerStop).toBeCloseTo(1.0845, 4);
    expect(res.brokerTarget).toBeCloseTo(1.0905, 4);
    expect(res.mt5Mid).toBeCloseTo(1.0865, 4);
  });

  it("rejects when averaged offset exceeds max drift pips", async () => {
    const client = {
      getCandles: vi.fn(async (_sym: string, mt5Tf: string) => {
        const atlasClose: Record<string, number> = { M5: 1.0850, M15: 1.0851, H1: 1.0852 };
        const base = atlasClose[mt5Tf] ?? 1.085;
        return {
          ok: true,
          data: {
            candles: [{ time: NOW, close: base + 0.01, open: base, high: base, low: base, tickVolume: 0, spread: 0, realVolume: 0, timeMsc: 0 }],
          },
        };
      }),
      getSymbolTick: vi.fn(),
    } as unknown as Mt5Client;

    const res = await driftTranslate(
      { symbol: "EUR/USD", direction: "long", entry: 1.086, stop: 1.084, target: 1.09 },
      client,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("DRIFT_EXCEEDED");
  });

  it("fails when no timeframe produces a sample", async () => {
    const { getCandleTail } = await import("../src/db/redis.js");
    vi.mocked(getCandleTail).mockResolvedValue([]);

    const client = {
      getCandles: vi.fn(),
      getSymbolTick: vi.fn(),
    } as unknown as Mt5Client;

    const res = await driftTranslate(
      { symbol: "EUR/USD", direction: "long", entry: 1.086, stop: 1.084, target: 1.09 },
      client,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("NO_DRIFT_SAMPLES");
  });
});
