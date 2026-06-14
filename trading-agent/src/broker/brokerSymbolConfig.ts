/**
 * MT5 broker symbol/risk helpers — alias validation, per-symbol risk budget.
 */
import { loadConfig } from "../config/env.js";
import { getCandleTail } from "../db/redis.js";
import { resolveBrokerSymbol } from "./symbolAlias.js";
import type { Timeframe } from "../types.js";
import { parseDriftTimeframes } from "./driftTranslate.js";

export function listMissingBrokerAliases(symbols: string[]): string[] {
  return symbols.filter((s) => !resolveBrokerSymbol(s));
}

export function resolveRiskUsdForSymbol(atlasSymbol: string): number {
  const cfg = loadConfig();
  try {
    const map = JSON.parse(cfg.MT5_RISK_USD_BY_SYMBOL_JSON) as Record<string, unknown>;
    const v = map[atlasSymbol];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  } catch {
    /* ignore malformed JSON */
  }
  return cfg.MT5_RISK_USD;
}

/** Warn when Redis lacks fresh TwelveData bars needed for drift sampling. */
export async function auditDriftCandleCoverage(symbols: string[]): Promise<string[]> {
  const cfg = loadConfig();
  const tfs = parseDriftTimeframes(cfg.MT5_DRIFT_TIMEFRAMES);
  const warnings: string[] = [];
  for (const symbol of symbols) {
    if (!resolveBrokerSymbol(symbol)) {
      warnings.push(`${symbol}: no broker alias`);
      continue;
    }
    for (const tf of tfs) {
      const candles = await getCandleTail(symbol, tf as Timeframe, 1);
      if (!candles.length || !Number.isFinite(candles[0].close)) {
        warnings.push(`${symbol} ${tf}: no Redis candle for drift`);
        continue;
      }
      const refTs = Date.parse(String(candles[0].timestamp));
      if (Number.isFinite(refTs) && Date.now() - refTs > cfg.MT5_ATLAS_REF_MAX_AGE_MS) {
        warnings.push(
          `${symbol} ${tf}: drift ref stale (${Math.round((Date.now() - refTs) / 1000)}s)`,
        );
      }
    }
  }
  return warnings;
}

export function driftTimeframesForBackfill(): Timeframe[] {
  const cfg = loadConfig();
  return parseDriftTimeframes(cfg.MT5_DRIFT_TIMEFRAMES) as Timeframe[];
}
