/**
 * Data-quality rules.
 *
 * These look for input-data integrity violations surfaced via the WAL's
 * `tool_call` outputSummary fields. Conventional shape:
 *   - candle source tools  → outputSummary.gapsDetected (number)
 *   - candle source tools  → outputSummary.invalidCandles (number)
 *                           or outputSummary.candles[] with {h,l,o,c}
 *   - zone tools           → outputSummary.zoneAgeHours (number)
 *                           or outputSummary.zones[].ageHours
 */
import { clusterSigLayerA } from "../../clustering/signature.js";
import type { InvariantRule, RuleFinding } from "./rule.js";

const FILE_CANDLES = "src/tools/candles/index.ts";
const FILE_ZONES = "src/tools/zones/index.ts";

interface OHLC { o?: unknown; h?: unknown; l?: unknown; c?: unknown }
function isCandleArr(x: unknown): x is OHLC[] {
  return Array.isArray(x) && x.every((c) => c && typeof c === "object");
}
function n(x: unknown): number | null {
  return typeof x === "number" && Number.isFinite(x) ? x : null;
}

/** DQ-01: A tool reported gaps in the candle stream. */
export const candleGap: InvariantRule = {
  id: "candle_gap",
  name: "Gap detected in candle stream",
  category: "data_quality",
  baseSeverity: "high",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const out: RuleFinding[] = [];
    for (const tc of bundle.toolCalls) {
      const gaps = n(tc.outputSummary?.["gapsDetected"]);
      if (gaps == null || gaps < 1) continue;
      out.push({
        ruleId: this.id,
        title: "Gap detected in candle stream",
        oneLine: `Tool ${tc.toolId} reported ${gaps} candle gap(s)`,
        detailed:
          `${tc.toolId} returned a candle series with ${gaps} timeframe gap(s). Indicators ` +
          `computed across a gap mix two regimes; structure detection lies. Backfill the ` +
          `missing candles or refuse to run the pipeline until the source recovers.`,
        severity: "high",
        codePointers: [
          { file: FILE_CANDLES, symbol_name: tc.toolId, line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Backfill", command: "rerun tool with backfill enabled", expect: "gapsDetected = 0" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_CANDLES, symbolName: tc.toolId }),
        extra: { toolId: tc.toolId, gaps },
      });
    }
    return out;
  },
};

/**
 * DQ-02: A tool returned candles with impossible OHLC values (h<l, or c
 * outside [l,h], etc.) and the pipeline still consumed them.
 */
export const impossibleOhlc: InvariantRule = {
  id: "impossible_ohlc",
  name: "Impossible OHLC values reached pipeline",
  category: "data_quality",
  baseSeverity: "critical",
  escalates: false,
  detect(bundle): RuleFinding[] {
    const out: RuleFinding[] = [];
    for (const tc of bundle.toolCalls) {
      const explicit = n(tc.outputSummary?.["invalidCandles"]);
      const fromArr = isCandleArr(tc.outputSummary?.["candles"])
        ? (tc.outputSummary!["candles"] as OHLC[]).filter((c) => {
            const h = n(c.h), l = n(c.l), o = n(c.o), cc = n(c.c);
            if (h == null || l == null) return false;
            if (h < l) return true;
            if (o != null && (o < l || o > h)) return true;
            if (cc != null && (cc < l || cc > h)) return true;
            return false;
          }).length
        : 0;
      const total = (explicit ?? 0) + fromArr;
      if (total === 0) continue;
      out.push({
        ruleId: this.id,
        title: "Impossible OHLC values reached pipeline",
        oneLine: `Tool ${tc.toolId} returned ${total} invalid candle(s)`,
        detailed:
          `${tc.toolId} produced ${total} candle(s) with impossible OHLC (h<l, or open/close ` +
          `outside [l,h]). Downstream indicators consume these as truth. Validate at ingest ` +
          `and either drop or abort the pipeline; never trade on corrupt bars.`,
        severity: "critical",
        codePointers: [
          { file: FILE_CANDLES, symbol_name: tc.toolId, line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Validator", command: "vitest run tests/candles.validate.test.ts", expect: "all candles pass invariants" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_CANDLES, symbolName: tc.toolId }),
        extra: { toolId: tc.toolId, invalidCount: total },
      });
    }
    return out;
  },
};

/**
 * DQ-03: A zone older than 10 days was reused for entry decisions. Stale
 * zones rarely hold; treat as exhausted unless re-validated.
 */
export const staleZoneReused: InvariantRule = {
  id: "stale_zone_reused",
  name: "Stale zone reused for trade decision",
  category: "data_quality",
  baseSeverity: "medium",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const STALE_HOURS = 240; // 10 days
    const out: RuleFinding[] = [];
    for (const tc of bundle.toolCalls) {
      const direct = n(tc.outputSummary?.["zoneAgeHours"]);
      const fromArr = Array.isArray(tc.outputSummary?.["zones"])
        ? (tc.outputSummary!["zones"] as Array<{ ageHours?: unknown }>).map((z) => n(z?.ageHours))
        : [];
      const max = Math.max(direct ?? 0, ...fromArr.map((v) => v ?? 0));
      if (max < STALE_HOURS) continue;
      out.push({
        ruleId: this.id,
        title: "Stale zone reused for trade decision",
        oneLine: `Tool ${tc.toolId} used zone aged ${(max / 24).toFixed(1)} days`,
        detailed:
          `A zone aged ${max.toFixed(0)} hours (${(max / 24).toFixed(1)} days) was consumed by ` +
          `${tc.toolId}. Zones older than 10 days have low forward-edge — treat them as ` +
          `exhausted unless price has retested without breaking. Add an age cap or a ` +
          `re-validation step.`,
        severity: "medium",
        codePointers: [
          { file: FILE_ZONES, symbol_name: tc.toolId, line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Age cap", command: "filter zones by age, replay 30d", expect: "expectancy stable, fewer marginal trades" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_ZONES, symbolName: tc.toolId }),
        extra: { toolId: tc.toolId, maxAgeHours: max },
      });
    }
    return out;
  },
};

export const DATA_QUALITY_RULES: InvariantRule[] = [
  candleGap,
  impossibleOhlc,
  staleZoneReused,
];
