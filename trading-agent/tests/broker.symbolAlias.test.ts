import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config/env.js", () => ({
  loadConfig: () => ({
    MT5_SYMBOL_ALIAS_JSON: "{}",
  }),
}));

import { derivePendingSide, pipSize, parseSymbolAliasMap, resolveBrokerSymbol } from "../src/broker/symbolAlias.js";

describe("symbolAlias", () => {
  it("derivePendingSide picks limit vs stop from entry vs spot", () => {
    expect(derivePendingSide("long", 1.08, 1.085)).toBe("buy_limit");
    expect(derivePendingSide("long", 1.09, 1.085)).toBe("buy_stop");
    expect(derivePendingSide("short", 1.09, 1.085)).toBe("sell_limit");
    expect(derivePendingSide("short", 1.08, 1.085)).toBe("sell_stop");
  });

  it("pipSize handles JPY pairs and crypto", () => {
    expect(pipSize("USDJPY")).toBe(0.01);
    expect(pipSize("EURUSD")).toBe(0.0001);
    expect(pipSize("BTCUSD")).toBe(1);
  });

  it("parseSymbolAliasMap reads JSON", () => {
    const m = parseSymbolAliasMap('{"EUR/USD":"EURUSD"}');
    expect(m["EUR/USD"]).toBe("EURUSD");
  });

  it("resolveBrokerSymbol falls back to compact Atlas symbol", () => {
    expect(resolveBrokerSymbol("BTC/USD")).toBe("BTCUSD");
  });
});
