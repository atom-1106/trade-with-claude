import { describe, expect, it, vi } from "vitest";
import { resolveRiskUsdForSymbol, listMissingBrokerAliases } from "../src/broker/brokerSymbolConfig.js";

vi.mock("../src/config/env.js", () => ({
  loadConfig: () => ({
    MT5_RISK_USD: 25,
    MT5_RISK_USD_BY_SYMBOL_JSON: '{"BTC/USD":15}',
    MT5_DRIFT_TIMEFRAMES: "5min,15min,1h",
    MT5_ATLAS_REF_MAX_AGE_MS: 120_000,
  }),
}));

vi.mock("../src/broker/symbolAlias.js", () => ({
  resolveBrokerSymbol: (s: string) => (s === "EUR/USD" || s === "BTC/USD" ? s.replace("/", "") : null),
}));

describe("brokerSymbolConfig", () => {
  it("resolveRiskUsdForSymbol uses per-symbol override", () => {
    expect(resolveRiskUsdForSymbol("BTC/USD")).toBe(15);
    expect(resolveRiskUsdForSymbol("EUR/USD")).toBe(25);
  });

  it("listMissingBrokerAliases finds unmapped symbols", () => {
    expect(listMissingBrokerAliases(["EUR/USD", "FOO/BAR"])).toEqual(["FOO/BAR"]);
  });
});
