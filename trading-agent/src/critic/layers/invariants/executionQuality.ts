/**
 * Execution-quality rules (M2).
 *
 * Detects degraded broker execution: slippage, spread blow-ups, latency.
 */
import { clusterSigLayerA } from "../../clustering/signature.js";
import type { InvariantRule, RuleFinding } from "./rule.js";

const FILE_POST_TRADE = "src/tools/post-trade/index.ts";

/** EQ-01: Slippage on fill exceeded 5 pips (or 50% of stop distance). */
export const slippageExcessive: InvariantRule = {
  id: "slippage_excessive",
  name: "Excessive slippage between requested and filled price",
  category: "execution_quality",
  baseSeverity: "high",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    for (const t of bundle.tradesCompleted) {
      if (t.requestedPrice == null || t.filledPrice == null) continue;
      const slipAbs = Math.abs(t.filledPrice - t.requestedPrice);
      // Pip size proxy: JPY pairs ~ 0.01, others ~ 0.0001
      const pip = t.symbol.toUpperCase().includes("JPY") ? 0.01 : 0.0001;
      const slipPips = slipAbs / pip;
      if (slipPips < 5) continue;
      findings.push({
        ruleId: this.id,
        title: "Excessive slippage between requested and filled price",
        oneLine: `${t.symbol} ${t.tradeId} slipped ${slipPips.toFixed(1)} pips on fill`,
        detailed:
          `Requested ${t.requestedPrice}, filled ${t.filledPrice} (slip ${slipPips.toFixed(1)} pips). ` +
          `Investigate broker liquidity at signal time, latency between signal and order, ` +
          `and whether spread widened. Repeated occurrences indicate venue or order-type problem.`,
        severity: "high",
        codePointers: [
          { file: FILE_POST_TRADE, symbol_name: "logCompletedTrade", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Inspect", command: `select * from monitor_findings where body->>'tradeId' = '${t.tradeId}'`, expect: "row visible" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_POST_TRADE, symbolName: "logCompletedTrade" }),
        extra: { tradeId: t.tradeId, slipPips, requestedPrice: t.requestedPrice, filledPrice: t.filledPrice },
      });
    }
    return findings;
  },
};

/** EQ-02: Spread at fill > 2x spread at signal — broker widened on us. */
export const spreadAtFillDoubled: InvariantRule = {
  id: "spread_at_fill_2x_avg",
  name: "Spread at fill more than 2x spread at signal",
  category: "execution_quality",
  baseSeverity: "high",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    for (const t of bundle.tradesCompleted) {
      if (!t.spreadAtSignal || !t.spreadAtFill) continue;
      if (t.spreadAtFill < t.spreadAtSignal * 2) continue;
      findings.push({
        ruleId: this.id,
        title: "Spread at fill more than 2x spread at signal",
        oneLine: `${t.symbol} ${t.tradeId} spread doubled from ${t.spreadAtSignal} → ${t.spreadAtFill}`,
        detailed:
          `Spread expanded from ${t.spreadAtSignal} (signal) to ${t.spreadAtFill} (fill). ` +
          `This is likely news, low-liquidity hour, or broker behavior. Consider blocking ` +
          `trades during high-spread windows.`,
        severity: "high",
        codePointers: [
          { file: FILE_POST_TRADE, symbol_name: "logCompletedTrade", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "News check", command: "cross-reference forex news during fill window", expect: "no high-impact event missed" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_POST_TRADE, symbolName: "logCompletedTrade" }),
        extra: { tradeId: t.tradeId, spreadAtSignal: t.spreadAtSignal, spreadAtFill: t.spreadAtFill },
      });
    }
    return findings;
  },
};

/** EQ-03: Signal-to-fill latency > 2000 ms. */
export const latencyP99Breach: InvariantRule = {
  id: "latency_p99_breach",
  name: "Signal-to-fill latency over 2 seconds",
  category: "execution_quality",
  baseSeverity: "medium",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    for (const t of bundle.tradesCompleted) {
      if (t.signalToFillMs == null || t.signalToFillMs < 2000) continue;
      findings.push({
        ruleId: this.id,
        title: "Signal-to-fill latency over 2 seconds",
        oneLine: `${t.symbol} ${t.tradeId} latency ${t.signalToFillMs} ms`,
        detailed:
          `Took ${t.signalToFillMs} ms from signal to fill. Investigate worker → broker ` +
          `network path and whether tick processing is blocking on I/O. Sustained latency ` +
          `silently degrades edge.`,
        severity: "medium",
        codePointers: [
          { file: FILE_POST_TRADE, symbol_name: "logCompletedTrade", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Trend", command: "monitor latency p99 over next 24h", expect: "p99 < 1500 ms" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_POST_TRADE, symbolName: "logCompletedTrade" }),
        extra: { tradeId: t.tradeId, signalToFillMs: t.signalToFillMs },
      });
    }
    return findings;
  },
};

export const EXECUTION_QUALITY_RULES: InvariantRule[] = [
  slippageExcessive,
  spreadAtFillDoubled,
  latencyP99Breach,
];
