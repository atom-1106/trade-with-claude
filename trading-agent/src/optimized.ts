#!/usr/bin/env node
/**
 * Trading Agent MCP Server — OPTIMIZED (Lean) Entry Point
 * 
 * Registers ONLY the 22 optimization tools instead of all 105.
 * This reduces the tool schema payload from ~15K tokens to ~2K tokens,
 * saving ~13K tokens on every single API call.
 * 
 * When to use:
 *   - For pipeline analysis (use MEGA_RunFullAnalysis)
 *   - For step-by-step bulk analysis (use BULK_Step* tools)
 *   - When token budget is limited
 * 
 * When to use full index.ts instead:
 *   - When you need individual tool control (e.g. just C1 or D3)
 *   - For debugging specific tool outputs
 *   - For tool development/testing
 * 
 * Usage in .mcp.json:
 *   "trading-agent": {
 *     "command": "node",
 *     "args": ["trading-agent/dist/optimized.js"]
 *   }
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  cacheCandles,
  cacheCandlesBulk,
  listCache,
  clearCache,
  setOutputMode,
  resetSession,
  bulkDataValidation,
  bulkPreFlight,
  bulkFoundation,
  bulkMarketStructure,
  bulkAdvancedStructure,
  bulkZoneDetection,
  bulkLiquidity,
  bulkVolumeMomentum,
  bulkEntrySignals,
  bulkEntryConfirmation,
  bulkRiskCalculation,
  bulkExecutionSafety,
  bulkScoringVerdict,
  bulkTradeExecution,
  bulkRunSteps,
  runFullAnalysis,
  runMarketScan,
  getProfile,
  PROFILES,
} from "./optimization/index.js";

// ───────────────────────────────────────────────────────────────────────────
// Shared schemas (minimal set needed for cache tools)
// ───────────────────────────────────────────────────────────────────────────

const OHLCSchema = z.object({
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number().nullable(),
  timestamp: z.string(),
  index: z.number(),
});

// ───────────────────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "trading-agent-optimized",
  version: "1.0.0",
});

function reg(name: string, desc: string, schema: Record<string, any>, handler: (args: any) => any) {
  server.tool(name, desc, schema, async (args) => {
    try {
      const result = handler(args);
      // If handler already returns a string (formatted), wrap it; otherwise format
      const text = typeof result === "string" ? result : JSON.stringify(result);
      return { content: [{ type: "text" as const, text }] };
    } catch (err: any) {
      return { content: [{ type: "text" as const, text: JSON.stringify({ error: err.message }) }], isError: true };
    }
  });
}

// ── Cache ──
reg("X_CacheCandles", "Store candles server-side → cacheId. Send candles ONCE, reuse cacheId everywhere.", {
  symbol: z.string(),
  timeframe: z.string(),
  candles: z.array(OHLCSchema),
  ttlMs: z.number().optional(),
}, cacheCandles);

reg("X_CacheCandlesBulk", "Cache multiple timeframes at once → map of cacheIds", {
  symbol: z.string(),
  datasets: z.array(z.object({ timeframe: z.string(), candles: z.array(OHLCSchema) })),
  ttlMs: z.number().optional(),
}, cacheCandlesBulk);

reg("X_ListCache", "List active cached datasets", {}, listCache);
reg("X_ClearCache", "Clear all cached data", {}, clearCache);

// ── Output ──
reg("X_SetOutputMode", "Set output verbosity: full | compact | summary", {
  mode: z.enum(["full", "compact", "summary"]),
}, (a: any) => { setOutputMode(a.mode); return { mode: a.mode }; });

reg("X_ResetSession", "Clear pipeline state between runs", {}, resetSession);

// ── Bulk config schema (shared) ──
const bc = {
  symbol: z.string(),
  entryTimeframe: z.string().optional(),
  entryCacheId: z.string().optional().describe("cacheId from X_CacheCandles"),
  entryCandles: z.array(OHLCSchema).optional().describe("Raw candles if no cacheId"),
  htfCacheIds: z.record(z.string()).optional(),
  htfCandleMap: z.record(z.array(OHLCSchema)).optional(),
  accountBalance: z.number().optional(),
  riskPercent: z.number().optional(),
  maxDailyLossPercent: z.number().optional(),
  maxWeeklyLossPercent: z.number().optional(),
  maxConsecutiveLosses: z.number().optional(),
  maxOpenPositions: z.number().optional(),
  pipValue: z.number().optional(),
  currentSpread: z.number().optional(),
  averageSpread: z.number().optional(),
  dailyPnL: z.number().optional(),
  dailyPnLPercent: z.number().optional(),
  weeklyPnLPercent: z.number().optional(),
  existingExposurePercent: z.number().optional(),
  openPositions: z.array(z.object({ symbol: z.string(), direction: z.enum(["long", "short"]), riskAmount: z.number(), riskPercent: z.number() })).optional(),
  recentTrades: z.array(z.object({ outcome: z.enum(["win", "loss"]), timestamp: z.string() })).optional(),
  newsEvents: z.array(z.object({ name: z.string(), time: z.string(), currency: z.string(), impact: z.enum(["high", "medium", "low"]) })).optional(),
};

// ── Bulk Steps ──
reg("BULK_Step1_DataValidation",    "A1+A2: data freshness + integrity", bc, bulkDataValidation);
reg("BULK_Step2_PreFlight",         "A3+B1-B4: account + circuit breakers", bc, bulkPreFlight);
reg("BULK_Step3_Foundation",        "C1+F5+F10: swings + ATR + RSI", bc, bulkFoundation);
reg("BULK_Step4_MarketStructure",   "C2-C5: trend + BOS + CHoCH + HTF bias", bc, bulkMarketStructure);
reg("BULK_Step5_AdvancedStructure", "C6-C8+A4+A5: exhaustion + volatility", bc, bulkAdvancedStructure);
reg("BULK_Step6_ZoneDetection",     "D1-D7: S/R + supply/demand + OBs + institutional", bc, bulkZoneDetection);
reg("BULK_Step7_Liquidity",         "E1-E5: FVG + pools + sweeps + inducement", bc, bulkLiquidity);
reg("BULK_Step8_VolumeMomentum",    "F1-F4+F6-F9: volume + VWAP + momentum", bc, bulkVolumeMomentum);
reg("BULK_Step9_EntrySignals",      "G1-G6: all candlestick entry patterns", bc, bulkEntrySignals);
reg("BULK_Step10_EntryConfirmation","H1-H5: confirmation filters [GATE]", bc, bulkEntryConfirmation);
reg("BULK_Step11_RiskCalculation",  "D8+I1-I5: SL/TP/RR/position size [GATE]", bc, bulkRiskCalculation);
reg("BULK_Step12_ExecutionSafety",  "J1+J2: spread + correlation [GATE]", bc, bulkExecutionSafety);
reg("BULK_Step13_ScoringVerdict",   "K1-K3: conflicts + score + checklist [GATE]", bc, bulkScoringVerdict);
reg("BULK_Step14_TradeExecution",   "K4+K5+M4+M7+N3: narrative + snapshot + log", bc, bulkTradeExecution);

reg("BULK_RunSteps", "Run custom step range (e.g. 3-8 for structure analysis)", {
  ...bc,
  from: z.number().min(1).max(14),
  to: z.number().min(1).max(14),
}, bulkRunSteps);

// ── Mega ──
reg("MEGA_RunFullAnalysis", "Run COMPLETE 14-step pipeline in ONE call. Most token-efficient.", bc, (a: any) => runFullAnalysis(a));
reg("MEGA_RunMarketScan", "Quick scan: steps 1-8 only (no entry/risk). Good for watchlist.", bc, (a: any) => runMarketScan(a));

// ── Profile ──
reg("P_SelectProfile", "Set the trading profile to control candle window sizes per timeframe.", {
  preset: z.enum(["scalp_1min", "scalp_5min", "intraday_15min", "swing_1h", "position_4h"]),
}, (a: any) => {
  const profile = getProfile(a.preset);
  return {
    selected: profile.name,
    entryTimeframe: profile.entryTimeframe,
    entryCandleCount: profile.entryCandleCount,
    htfTimeframes: profile.htfTimeframes,
    htfCandleCounts: profile.htfCandleCounts,
    note: "Pass 'profile' key with this preset name in all BULK_* and MEGA_* calls to apply window sizing.",
  };
});

// ───────────────────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Trading Agent OPTIMIZED — 22 tools (bulk + mega) registered");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
