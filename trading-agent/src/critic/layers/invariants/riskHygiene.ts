/**
 * Risk-hygiene rules.
 *
 * These detect risk-management violations expressed at the entry trade
 * event. Conventional `data` fields on the entry `trade_event`:
 *   - positionRiskPct        (number, e.g. 0.5 = 0.5% of equity)
 *   - slPips                 (number)
 *   - tpPips                 (number)
 *   - realisticTpPips        (number)        — capped TP based on structure
 *   - opposingZoneDistancePips (number)      — distance from SL to nearest opposing zone
 *   - adrPips                (number)        — average daily range for the symbol
 *
 * These are inferred from the trading-agent's existing entry-emit
 * convention; missing fields → rule silently skips.
 */
import { clusterSigLayerA } from "../../clustering/signature.js";
import type { InvariantRule, RuleFinding } from "./rule.js";

const FILE_RISK = "src/tools/risk/index.ts";
// Stage 0.4a: legacy in-memory `src/tools/state/index.ts` was deleted; the
// closest live attribution for trade-event-derived hygiene findings is the
// gate chain (where the entry was admitted in the first place).
const FILE_STATE = "src/worker/gateChain.ts";

interface EntryData {
  positionRiskPct?: unknown;
  slPips?: unknown;
  tpPips?: unknown;
  realisticTpPips?: unknown;
  opposingZoneDistancePips?: unknown;
  adrPips?: unknown;
}

function num(x: unknown): number | null {
  return typeof x === "number" && Number.isFinite(x) ? x : null;
}

interface BundleLike { tradeEvents: Array<{ ts: string; setupId?: string; event: string; data: Record<string, unknown> }> }

function entries(bundle: BundleLike): Array<{ setupId: string; ts: string; data: EntryData }> {
  return bundle.tradeEvents
    .filter((e) => e.event === "entry")
    .map((e) => ({ setupId: e.setupId ?? "_unknown", ts: e.ts, data: e.data as EntryData }));
}

/** RH-01: Position size exceeds the configured per-trade risk cap. */
export const positionSizeOverLimit: InvariantRule = {
  id: "position_size_over_limit",
  name: "Position risk percent over per-trade cap",
  category: "risk_hygiene",
  baseSeverity: "critical",
  escalates: false,
  detect(bundle): RuleFinding[] {
    const CAP_PCT = 1.0;
    const out: RuleFinding[] = [];
    for (const e of entries(bundle)) {
      const r = num(e.data.positionRiskPct);
      if (r == null || r <= CAP_PCT) continue;
      out.push({
        ruleId: this.id,
        title: "Position risk percent over per-trade cap",
        oneLine: `Setup ${e.setupId} sized at ${r.toFixed(2)}% (cap ${CAP_PCT.toFixed(2)}%)`,
        detailed:
          `Entry on setup ${e.setupId} placed with positionRiskPct=${r.toFixed(3)}, exceeding ` +
          `the cap of ${CAP_PCT.toFixed(2)}%. A single losing trade now exceeds the per-trade ` +
          `loss budget; the sizer or the cap-application path is broken.`,
        severity: "critical",
        codePointers: [
          { file: FILE_RISK, symbol_name: "computePositionSize", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Sizer test", command: "vitest run tests/risk.position-size.cap.test.ts", expect: "no entry > cap" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_RISK, symbolName: "computePositionSize" }),
        extra: { setupId: e.setupId, positionRiskPct: r, cap: CAP_PCT },
      });
    }
    return out;
  },
};

/** RH-02: Stop-loss placed inside the nearest opposing supply/demand zone. */
export const slInsideOpposingZone: InvariantRule = {
  id: "sl_inside_opposing_zone",
  name: "Stop-loss placed inside opposing zone",
  category: "risk_hygiene",
  baseSeverity: "high",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const out: RuleFinding[] = [];
    for (const e of entries(bundle)) {
      const sl = num(e.data.slPips);
      const opp = num(e.data.opposingZoneDistancePips);
      if (sl == null || opp == null) continue;
      // SL beyond the opposing-zone boundary means the stop sits inside hostile territory.
      if (sl <= opp) continue;
      out.push({
        ruleId: this.id,
        title: "Stop-loss placed inside opposing zone",
        oneLine: `Setup ${e.setupId} SL ${sl} pips > opposing zone at ${opp} pips`,
        detailed:
          `Stop-loss sits ${sl} pips from entry, but the nearest opposing zone is only ${opp} ` +
          `pips away. The stop is inside hostile territory and will absorb noise rejections ` +
          `from that zone before the trade has a chance. Reduce SL distance or refuse the setup.`,
        severity: "high",
        codePointers: [
          { file: FILE_STATE, symbol_name: "logTradeEvent", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Zone gate", command: "audit SL placement against opposing zones in 30d", expect: "no SL beyond opposing zone" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_STATE, symbolName: "logTradeEvent" }),
        extra: { setupId: e.setupId, slPips: sl, opposingZoneDistancePips: opp },
      });
    }
    return out;
  },
};

/** RH-03: Take-profit projected beyond the symbol's average daily range. */
export const tpBeyondAdr: InvariantRule = {
  id: "tp_beyond_adr",
  name: "Take-profit projected beyond ADR",
  category: "risk_hygiene",
  baseSeverity: "medium",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const out: RuleFinding[] = [];
    for (const e of entries(bundle)) {
      const tp = num(e.data.tpPips);
      const adr = num(e.data.adrPips);
      if (tp == null || adr == null || adr <= 0) continue;
      if (tp <= adr) continue;
      out.push({
        ruleId: this.id,
        title: "Take-profit projected beyond ADR",
        oneLine: `Setup ${e.setupId} TP ${tp} pips > ADR ${adr} pips`,
        detailed:
          `TP set to ${tp} pips while average daily range is only ${adr} pips. The price ` +
          `historically does not travel that far in a single day; the TP will rarely be ` +
          `reached and management will exit somewhere worse. Cap TP at ~1× ADR or use ` +
          `multi-leg exits.`,
        severity: "medium",
        codePointers: [
          { file: FILE_RISK, symbol_name: "projectTakeProfit", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Cohort", command: "TP-hit rate by tp/adr bucket", expect: "high tp/adr → very low hit rate" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_RISK, symbolName: "projectTakeProfit" }),
        extra: { setupId: e.setupId, tpPips: tp, adrPips: adr },
      });
    }
    return out;
  },
};

/** RH-04: realisticTP < SL  → R:R worse than 1:1, edge inverted. */
export const realisticTpUnderSl: InvariantRule = {
  id: "realistic_tp_under_sl",
  name: "Realistic TP smaller than SL distance",
  category: "risk_hygiene",
  baseSeverity: "high",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const out: RuleFinding[] = [];
    for (const e of entries(bundle)) {
      const sl = num(e.data.slPips);
      const rtp = num(e.data.realisticTpPips);
      if (sl == null || rtp == null || sl <= 0) continue;
      if (rtp >= sl) continue;
      out.push({
        ruleId: this.id,
        title: "Realistic TP smaller than SL distance",
        oneLine: `Setup ${e.setupId} R:R ${(rtp / sl).toFixed(2)} (rtp ${rtp} < sl ${sl})`,
        detailed:
          `Realistic TP (${rtp} pips) is smaller than SL distance (${sl} pips). Effective ` +
          `risk-to-reward is ${(rtp / sl).toFixed(2)} — even a 50%+ win rate cannot guarantee ` +
          `positive expectancy under realistic costs. Tighten SL or reject the setup.`,
        severity: "high",
        codePointers: [
          { file: FILE_RISK, symbol_name: "computeRiskReward", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Filter", command: "block entries where realisticTpPips/slPips < 1.0", expect: "0 such entries" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_RISK, symbolName: "computeRiskReward" }),
        extra: { setupId: e.setupId, slPips: sl, realisticTpPips: rtp, rr: rtp / sl },
      });
    }
    return out;
  },
};

export const RISK_HYGIENE_RULES: InvariantRule[] = [
  positionSizeOverLimit,
  slInsideOpposingZone,
  tpBeyondAdr,
  realisticTpUnderSl,
];
