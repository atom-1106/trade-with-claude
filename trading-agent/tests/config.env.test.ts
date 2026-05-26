import { describe, it, expect, beforeEach } from "vitest";
import { loadConfig, _resetConfig, resolveSetupInterface } from "../src/config/env.js";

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
    // T2 (2026-05-19): reverted MIN_RR floor 1.5 → 2.0 per tools-mode day-1 review.
    expect(cfg.MIN_RR).toBe(2.0);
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

describe("resolveSetupInterface (Stage 0.4e)", () => {
  it("falls back to global flag when override is empty", () => {
    expect(resolveSetupInterface(
      { AGENT_SETUP_INTERFACE: "envelope", AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS: "" },
      "EUR/USD",
    )).toBe("envelope");
    expect(resolveSetupInterface(
      { AGENT_SETUP_INTERFACE: "tools", AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS: "" },
      "EUR/USD",
    )).toBe("tools");
  });

  it("flips listed symbol to tools while global stays envelope", () => {
    expect(resolveSetupInterface(
      { AGENT_SETUP_INTERFACE: "envelope", AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS: "EUR/USD" },
      "EUR/USD",
    )).toBe("tools");
    expect(resolveSetupInterface(
      { AGENT_SETUP_INTERFACE: "envelope", AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS: "EUR/USD" },
      "GBP/USD",
    )).toBe("envelope");
  });

  it("matches case-insensitively and normalizes /, _, -", () => {
    expect(resolveSetupInterface(
      { AGENT_SETUP_INTERFACE: "envelope", AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS: "EUR_USD" },
      "EUR/USD",
    )).toBe("tools");
    expect(resolveSetupInterface(
      { AGENT_SETUP_INTERFACE: "envelope", AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS: "eur/usd, usd_jpy" },
      "USD/JPY",
    )).toBe("tools");
    expect(resolveSetupInterface(
      { AGENT_SETUP_INTERFACE: "envelope", AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS: "btc-usd" },
      "BTC/USD",
    )).toBe("tools");
  });

  it("does not override when symbol absent from list", () => {
    expect(resolveSetupInterface(
      { AGENT_SETUP_INTERFACE: "envelope", AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS: "USD/JPY" },
      "EUR/USD",
    )).toBe("envelope");
  });
});
