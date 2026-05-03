import { describe, it, expect, beforeEach } from "vitest";
import { loadConfig, _resetConfig } from "../src/config/env.js";

describe("config/env", () => {
  beforeEach(() => _resetConfig());

  it("parses sensible defaults with required api key", () => {
    const cfg = loadConfig({
      TWELVEDATA_API_KEY: "demo",
    } as NodeJS.ProcessEnv);
    expect(cfg.PROFILE).toBe("intraday_15min");
    expect(cfg.TICK_INTERVAL_MS).toBe(300_000);
    expect(cfg.MAX_CONCURRENCY).toBe(3);
    expect(cfg.symbolList).toEqual(["EUR/USD"]);
  });

  it("splits SYMBOLS by comma and trims", () => {
    _resetConfig();
    const cfg = loadConfig({
      TWELVEDATA_API_KEY: "demo",
      SYMBOLS: "EUR/USD, GBP/USD ,XAU/USD",
    } as NodeJS.ProcessEnv);
    expect(cfg.symbolList).toEqual(["EUR/USD", "GBP/USD", "XAU/USD"]);
  });

  it("rejects when api key missing", () => {
    _resetConfig();
    expect(() => loadConfig({} as NodeJS.ProcessEnv)).toThrow();
  });

  it("coerces numeric env vars from strings", () => {
    _resetConfig();
    const cfg = loadConfig({
      TWELVEDATA_API_KEY: "demo",
      MAX_CONCURRENCY: "5",
      BACKFILL_DAYS: "60",
      TICK_INTERVAL_MS: "60000",
    } as NodeJS.ProcessEnv);
    expect(cfg.MAX_CONCURRENCY).toBe(5);
    expect(cfg.BACKFILL_DAYS).toBe(60);
    expect(cfg.TICK_INTERVAL_MS).toBe(60_000);
  });
});
