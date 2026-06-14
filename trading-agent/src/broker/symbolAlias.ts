import type { OrderSide } from "./mt5/types.js";
import { loadConfig } from "../config/env.js";
import { getPipSize } from "../utils.js";

export function parseSymbolAliasMap(json?: string): Record<string, string> {
  const raw = json ?? loadConfig().MT5_SYMBOL_ALIAS_JSON;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function resolveBrokerSymbol(atlasSymbol: string): string | null {
  const map = parseSymbolAliasMap();
  if (map[atlasSymbol]) return map[atlasSymbol];
  const compact = atlasSymbol.replace(/\//g, "");
  if (map[compact]) return map[compact];
  // Standard Atlas slash pairs → broker compact symbol (EUR/USD → EURUSD).
  if (/^[A-Za-z0-9]{3,12}$/.test(compact)) return compact.toUpperCase();
  return null;
}

/** Pending order side from direction + translated entry vs spot mid. */
export function derivePendingSide(
  direction: "long" | "short",
  brokerEntry: number,
  spotMid: number,
): OrderSide {
  if (direction === "long") {
    return brokerEntry <= spotMid ? "buy_limit" : "buy_stop";
  }
  return brokerEntry >= spotMid ? "sell_limit" : "sell_stop";
}

/** Instrument pip size (FX, JPY, crypto, gold, indices). */
export function pipSize(symbol: string): number {
  return getPipSize(symbol);
}
