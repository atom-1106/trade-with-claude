/**
 * Z* CLI — thin wrapper around the four local-data MCP tools so ad-hoc
 * Python analysis scripts (spawned by the trading agent's Bash tool) can
 * fetch the same OHLC / quote / freshness data the agent itself sees.
 *
 * Why a separate binary instead of having the script call the MCP server?
 *   - The MCP server speaks stdio JSON-RPC and is owned by the parent
 *     `claude` CLI; spawning a second client into it from a sub-script
 *     would race for the same transport.
 *   - These four tools are pure read-side queries against Postgres/Redis
 *     and have no side effects, so a direct functional wrapper is safe.
 *
 * Usage (from inside an agent's Python script):
 *
 *     import json, subprocess, os
 *     repo = os.environ["TRADING_AGENT_REPO"]      # set by the runner
 *     out = subprocess.run([
 *         "node",
 *         f"{repo}/trading-agent/dist/agent/scripts/zCli.js",
 *         "Z2_GetCandleTail",
 *         "--symbol", "BTC/USD",
 *         "--timeframe", "15min",
 *         "--n", "200",
 *     ], capture_output=True, text=True, check=True)
 *     candles = json.loads(out.stdout)["candles"]
 *
 * Output contract: a single JSON object on stdout, exit 0 on success.
 * On error: a JSON object `{ error: string }` on stderr and exit 1.
 */

import { getCandleTail } from "../../db/redis.js";
import { getCandles as pgGetCandles, getLatestCandleTs } from "../../db/timescale.js";
import type { Timeframe } from "../../types.js";

const TF_VALUES = ["1min", "5min", "15min", "30min", "1h", "2h", "4h", "1day", "1week"] as const;
type Tf = (typeof TF_VALUES)[number];

function isTf(s: string): s is Tf {
  return (TF_VALUES as readonly string[]).includes(s);
}

function parseArgs(argv: string[]): { tool: string; flags: Record<string, string> } {
  if (argv.length < 1) throw new Error("missing tool name");
  const tool = argv[0];
  const flags: Record<string, string> = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected positional arg: ${a}`);
    const key = a.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith("--")) throw new Error(`missing value for --${key}`);
    flags[key] = val;
    i++;
  }
  return { tool, flags };
}

function need(flags: Record<string, string>, key: string): string {
  if (!flags[key]) throw new Error(`missing required --${key}`);
  return flags[key];
}

function tfFlag(flags: Record<string, string>, key: string, dflt?: Tf): Tf {
  const v = flags[key] ?? dflt;
  if (!v) throw new Error(`missing required --${key}`);
  if (!isTf(v)) throw new Error(`invalid --${key}: ${v} (allowed: ${TF_VALUES.join(",")})`);
  return v;
}

async function run(): Promise<unknown> {
  const { tool, flags } = parseArgs(process.argv.slice(2));

  switch (tool) {
    case "Z1_GetCandles": {
      const symbol = need(flags, "symbol");
      const timeframe = tfFlag(flags, "timeframe");
      const limit = flags.limit ? Math.max(1, Math.min(5000, parseInt(flags.limit, 10))) : 200;
      const candles = await pgGetCandles(symbol, timeframe as Timeframe, limit);
      return { symbol, timeframe, count: candles.length, candles };
    }

    case "Z2_GetCandleTail": {
      const symbol = need(flags, "symbol");
      const timeframe = tfFlag(flags, "timeframe");
      const n = flags.n ? Math.max(1, Math.min(500, parseInt(flags.n, 10))) : 50;
      const candles = await getCandleTail(symbol, timeframe as Timeframe, n);
      return { symbol, timeframe, count: candles.length, source: "redis", candles };
    }

    case "Z3_GetLatestQuote": {
      const symbol = need(flags, "symbol");
      const timeframe = tfFlag(flags, "timeframe", "1min");
      const candles = await pgGetCandles(symbol, timeframe as Timeframe, 1);
      if (!candles.length) {
        return { symbol, timeframe, available: false, reason: "no candles ingested yet" };
      }
      const c = candles[0];
      return {
        symbol,
        timeframe,
        available: true,
        price: c.close,
        open: c.open,
        high: c.high,
        low: c.low,
        volume: c.volume,
        timestamp: c.timestamp,
      };
    }

    case "Z4_GetDataFreshness": {
      const symbol = need(flags, "symbol");
      const tfsCsv = flags.timeframes ?? "1min,5min,15min,1h,4h,1day";
      const tfs = tfsCsv.split(",").map((s) => s.trim()).filter(Boolean);
      for (const t of tfs) if (!isTf(t)) throw new Error(`invalid timeframe in --timeframes: ${t}`);
      const now = Date.now();
      const rows = await Promise.all(
        tfs.map(async (tf) => {
          const ts = await getLatestCandleTs(symbol, tf as Timeframe);
          return {
            timeframe: tf,
            latestTs: ts ? ts.toISOString() : null,
            ageSec: ts ? Math.round((now - ts.getTime()) / 1000) : null,
          };
        }),
      );
      return { symbol, asOf: new Date(now).toISOString(), timeframes: rows };
    }

    default:
      throw new Error(`unknown tool: ${tool} (allowed: Z1_GetCandles, Z2_GetCandleTail, Z3_GetLatestQuote, Z4_GetDataFreshness)`);
  }
}

run()
  .then((result) => {
    process.stdout.write(JSON.stringify(result) + "\n");
    process.exit(0);
  })
  .catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(JSON.stringify({ error: msg }) + "\n");
    process.exit(1);
  });
