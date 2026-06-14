/**
 * TwelveData ↔ MT5 feed-offset drift translation.
 *
 * Measures how much MT5's bar closes differ from TwelveData bar closes at the
 * same timeframe(s), averages those offsets, and parallel-shifts Atlas
 * entry/stop/target — without mixing in "market moved since last bar close".
 */
import { getCandleTail } from "../db/redis.js";
import { loadConfig } from "../config/env.js";
import type { Mt5Client } from "./mt5/client.js";
import type { Timeframe as Mt5Timeframe } from "./mt5/types.js";
import { pipSize, resolveBrokerSymbol } from "./symbolAlias.js";
import type { Timeframe as AtlasTimeframe } from "../types.js";
import { TIMEFRAME_MINUTES } from "../types.js";

export interface DriftInput {
  symbol: string;
  direction: "long" | "short";
  entry: number;
  stop: number;
  target: number;
}

export type DriftResult =
  | {
      ok: true;
      brokerSymbol: string;
      brokerEntry: number;
      brokerStop: number;
      brokerTarget: number;
      driftPips: number;
      /** Mean TwelveData close across sampled TFs (audit). */
      atlasRefMid: number;
      /** Live MT5 tick mid for pending-side derivation (audit). */
      mt5Mid: number;
      /** Average bar-close offset applied (MT5 − TwelveData). */
      drift: number;
      samples: DriftSample[];
    }
  | {
      ok: false;
      reason:
        | "SYMBOL_ALIAS_MISSING"
        | "STALE_ATLAS_REF"
        | "DRIFT_EXCEEDED"
        | "INVALID_GEOMETRY"
        | "NO_ATLAS_REF"
        | "NO_MT5_BAR"
        | "NO_DRIFT_SAMPLES"
        | "NO_MT5_TICK";
      message: string;
    };

export interface DriftSample {
  timeframe: AtlasTimeframe;
  atlasClose: number;
  mt5Close: number;
  offset: number;
  atlasTs: string;
  mt5Ts: string;
}

const ATLAS_TO_MT5: Record<AtlasTimeframe, Mt5Timeframe> = {
  "1min": "M1",
  "5min": "M5",
  "15min": "M15",
  "30min": "M30",
  "1h": "H1",
  "2h": "H2",
  "4h": "H4",
  "1day": "D1",
  "1week": "W1",
  "1month": "MN1",
};

const DEFAULT_DRIFT_TFS: AtlasTimeframe[] = ["5min", "15min", "1h"];

export function parseDriftTimeframes(raw: string): AtlasTimeframe[] {
  const out: AtlasTimeframe[] = [];
  for (const part of raw.split(",")) {
    const tf = part.trim() as AtlasTimeframe;
    if (tf in ATLAS_TO_MT5) out.push(tf);
  }
  return out.length ? out : DEFAULT_DRIFT_TFS;
}

function barDurationMs(tf: AtlasTimeframe): number {
  return TIMEFRAME_MINUTES[tf] * 60_000;
}

/** Pick the MT5 bar whose open time best matches the Atlas bar timestamp. */
function matchMt5Bar(
  atlasTs: string,
  tf: AtlasTimeframe,
  mt5Bars: { time: string; close: number }[],
): { close: number; time: string } | null {
  const atlasMs = Date.parse(atlasTs);
  if (!Number.isFinite(atlasMs) || !mt5Bars.length) return null;

  const window = barDurationMs(tf);
  let best: { close: number; time: string; delta: number } | null = null;
  for (const bar of mt5Bars) {
    const barMs = Date.parse(bar.time);
    if (!Number.isFinite(barMs)) continue;
    const delta = Math.abs(barMs - atlasMs);
    if (delta > window) continue;
    if (!best || delta < best.delta) {
      best = { close: bar.close, time: bar.time, delta };
    }
  }
  return best ? { close: best.close, time: best.time } : null;
}

async function sampleOffsetAtTimeframe(
  atlasSymbol: string,
  brokerSymbol: string,
  tf: AtlasTimeframe,
  client: Mt5Client,
  maxAgeMs: number,
): Promise<DriftSample | { ok: false; reason: "NO_ATLAS_REF" | "STALE_ATLAS_REF" | "NO_MT5_BAR"; message: string }> {
  const candles = await getCandleTail(atlasSymbol, tf, 1);
  if (!candles.length || !Number.isFinite(candles[0].close)) {
    return { ok: false, reason: "NO_ATLAS_REF", message: `no TwelveData candle for ${atlasSymbol} ${tf}` };
  }
  const atlasBar = candles[0];
  const refTs = Date.parse(String(atlasBar.timestamp));
  if (Number.isFinite(refTs) && Date.now() - refTs > maxAgeMs) {
    return {
      ok: false,
      reason: "STALE_ATLAS_REF",
      message: `${tf} ref age ${Date.now() - refTs}ms > ${maxAgeMs}ms`,
    };
  }

  const mt5Tf = ATLAS_TO_MT5[tf];
  const mt5Res = await client.getCandles(brokerSymbol, mt5Tf, 12);
  if (!mt5Res.ok || !mt5Res.data.candles.length) {
    return {
      ok: false,
      reason: "NO_MT5_BAR",
      message: mt5Res.ok ? `no MT5 candles for ${brokerSymbol} ${mt5Tf}` : mt5Res.error.message,
    };
  }

  const matched = matchMt5Bar(String(atlasBar.timestamp), tf, mt5Res.data.candles);
  if (!matched) {
    return {
      ok: false,
      reason: "NO_MT5_BAR",
      message: `no MT5 bar aligned to TwelveData ${tf} @ ${atlasBar.timestamp}`,
    };
  }

  return {
    timeframe: tf,
    atlasClose: atlasBar.close,
    mt5Close: matched.close,
    offset: matched.close - atlasBar.close,
    atlasTs: String(atlasBar.timestamp),
    mt5Ts: matched.time,
  };
}

export async function driftTranslate(
  input: DriftInput,
  client: Mt5Client,
): Promise<DriftResult> {
  const cfg = loadConfig();
  const brokerSymbol = resolveBrokerSymbol(input.symbol);
  if (!brokerSymbol) {
    return { ok: false, reason: "SYMBOL_ALIAS_MISSING", message: `no alias for ${input.symbol}` };
  }

  const timeframes = parseDriftTimeframes(cfg.MT5_DRIFT_TIMEFRAMES);
  const samples: DriftSample[] = [];
  const skipped: string[] = [];

  for (const tf of timeframes) {
    const sample = await sampleOffsetAtTimeframe(
      input.symbol,
      brokerSymbol,
      tf,
      client,
      cfg.MT5_ATLAS_REF_MAX_AGE_MS,
    );
    if ("ok" in sample && sample.ok === false) {
      skipped.push(`${tf}: ${sample.reason} — ${sample.message}`);
      continue;
    }
    samples.push(sample as DriftSample);
  }

  if (!samples.length) {
    const detail = skipped.join("; ") || "no timeframes configured";
    const allStale = skipped.every((s) => s.includes("STALE_ATLAS_REF"));
    return {
      ok: false,
      reason: allStale ? "STALE_ATLAS_REF" : "NO_DRIFT_SAMPLES",
      message: `no usable drift samples: ${detail}`,
    };
  }

  const drift = samples.reduce((sum, s) => sum + s.offset, 0) / samples.length;
  const atlasRefMid = samples.reduce((sum, s) => sum + s.atlasClose, 0) / samples.length;
  const ps = pipSize(input.symbol);
  const driftPips = drift / ps;

  if (Math.abs(driftPips) > cfg.MT5_MAX_DRIFT_PIPS) {
    return {
      ok: false,
      reason: "DRIFT_EXCEEDED",
      message: `|drift|=${Math.abs(driftPips).toFixed(2)} pips > max ${cfg.MT5_MAX_DRIFT_PIPS} (avg of ${samples.length} TF samples)`,
    };
  }

  const tickRes = await client.getSymbolTick(brokerSymbol);
  if (!tickRes.ok) {
    return { ok: false, reason: "NO_MT5_TICK", message: tickRes.error.message };
  }
  const mt5Mid = (tickRes.data.bid + tickRes.data.ask) / 2;

  const brokerEntry = input.entry + drift;
  const brokerStop = input.stop + drift;
  const brokerTarget = input.target + drift;

  if (input.direction === "long") {
    if (!(brokerStop < brokerEntry)) {
      return { ok: false, reason: "INVALID_GEOMETRY", message: "long stop must be below entry after drift" };
    }
  } else if (!(brokerStop > brokerEntry)) {
    return { ok: false, reason: "INVALID_GEOMETRY", message: "short stop must be above entry after drift" };
  }

  return {
    ok: true,
    brokerSymbol,
    brokerEntry,
    brokerStop,
    brokerTarget,
    driftPips,
    atlasRefMid,
    mt5Mid,
    drift,
    samples,
  };
}
