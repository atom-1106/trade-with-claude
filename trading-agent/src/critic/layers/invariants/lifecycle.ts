/**
 * Lifecycle / management rules (M3).
 *
 * Trade-event sequences indicating poor management decisions: SL widened
 * after entry, BE moved before structure, partial taken too early, etc.
 */
import { clusterSigLayerA } from "../../clustering/signature.js";
import type { InvariantRule, RuleFinding } from "./rule.js";

// Stage 0.4a: legacy in-memory `src/tools/state/index.ts` was deleted; the
// closest live attribution for setup-lifecycle findings is the envelope
// persistence wrapper which still applies all mutations of record.
const FILE_STATE = "src/worker/agentSetupPersistence.ts";

interface ManagementSeq {
  setupId: string;
  events: Array<{ ts: string; event: string; data: Record<string, unknown> }>;
}

function groupBySetup(bundle: { tradeEvents: Array<{ ts: string; setupId?: string; event: string; data: Record<string, unknown> }> }): ManagementSeq[] {
  const map = new Map<string, ManagementSeq>();
  for (const ev of bundle.tradeEvents) {
    const key = ev.setupId ?? "_unknown";
    let s = map.get(key);
    if (!s) {
      s = { setupId: key, events: [] };
      map.set(key, s);
    }
    s.events.push({ ts: ev.ts, event: ev.event, data: ev.data });
  }
  for (const s of map.values()) s.events.sort((a, b) => a.ts.localeCompare(b.ts));
  return Array.from(map.values());
}

/** LC-01: SL widened after entry (sl_widened event present). */
export const slWidenedAfterEntry: InvariantRule = {
  id: "sl_widened_after_entry",
  name: "Stop-loss widened after entry",
  category: "lifecycle",
  baseSeverity: "high",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    for (const seq of groupBySetup(bundle)) {
      const widened = seq.events.find((e) => e.event === "sl_widened");
      if (!widened) continue;
      findings.push({
        ruleId: this.id,
        title: "Stop-loss widened after entry",
        oneLine: `Setup ${seq.setupId} widened SL post-entry`,
        detailed:
          `An sl_widened event was emitted for setup ${seq.setupId} after the trade ` +
          `was live. This is one of the most damaging discretionary mistakes — review ` +
          `whether the system permits this and remove the path if not intentional.`,
        severity: "high",
        codePointers: [
          { file: FILE_STATE, symbol_name: "logTradeEvent", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Audit", command: "search code for any path that widens SL post-entry", expect: "no permissive path remains" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_STATE, symbolName: "logTradeEvent" }),
        extra: { setupId: seq.setupId, ts: widened.ts },
      });
    }
    return findings;
  },
};

/** LC-02: Break-even moved before structure confirmed (be_moved with reason 'time' or no reason). */
export const beMovedBeforeStructure: InvariantRule = {
  id: "breakeven_moved_before_structure_confirmed",
  name: "Break-even moved before market structure confirmed",
  category: "lifecycle",
  baseSeverity: "medium",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    for (const seq of groupBySetup(bundle)) {
      const be = seq.events.find((e) => e.event === "be_moved");
      if (!be) continue;
      const reason = (be.data?.reason as string | undefined) ?? "";
      if (reason.includes("structure") || reason.includes("swing")) continue;
      findings.push({
        ruleId: this.id,
        title: "Break-even moved before market structure confirmed",
        oneLine: `Setup ${seq.setupId} moved to BE without structural confirmation`,
        detailed:
          `Break-even was moved for setup ${seq.setupId} with reason "${reason || "unspecified"}". ` +
          `BE should follow a structural event (HH/HL for longs, LH/LL for shorts) — moving on ` +
          `time or arbitrary R-multiple typically eats wins via stop-outs at noise.`,
        severity: "medium",
        codePointers: [
          { file: FILE_STATE, symbol_name: "logTradeEvent", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Backtest", command: "compare BE-on-structure vs BE-on-time outcomes", expect: "structure-gated BE has higher expectancy" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_STATE, symbolName: "logTradeEvent" }),
        extra: { setupId: seq.setupId, reason },
      });
    }
    return findings;
  },
};

/** LC-03: Partial taken before any favorable swing (within first hour, before HH/LH). */
export const partialTooEarly: InvariantRule = {
  id: "partial_taken_too_early",
  name: "Partial taken before favorable swing confirmed",
  category: "lifecycle",
  baseSeverity: "low",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    for (const seq of groupBySetup(bundle)) {
      const entry = seq.events.find((e) => e.event === "entry");
      const partial = seq.events.find((e) => e.event === "partial_taken");
      if (!entry || !partial) continue;
      const dt = Date.parse(partial.ts) - Date.parse(entry.ts);
      if (Number.isNaN(dt) || dt > 30 * 60 * 1000) continue;
      findings.push({
        ruleId: this.id,
        title: "Partial taken before favorable swing confirmed",
        oneLine: `Setup ${seq.setupId} took partial within ${(dt / 60000).toFixed(0)} min of entry`,
        detailed:
          `Partial-take occurred ${(dt / 60000).toFixed(1)} minutes after entry. Premature ` +
          `partials cap upside; trail or scale should respond to structure, not minutes.`,
        severity: "low",
        codePointers: [
          { file: FILE_STATE, symbol_name: "logTradeEvent", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Cohort", command: "median time-to-partial by setup", expect: "trends upward after fix" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_STATE, symbolName: "logTradeEvent" }),
        extra: { setupId: seq.setupId, minutes: dt / 60000 },
      });
    }
    return findings;
  },
};

/**
 * LC-04: No partial taken AND a meaningful MFE was given back (loss with
 * MFE >= 2× the realised loss). Strategy/management failed to lock in
 * available profit before the reversal completed.
 */
export const partialSkippedThenFullReverse: InvariantRule = {
  id: "partial_skipped_then_full_reverse",
  name: "Partial skipped, full reversal to loss",
  category: "lifecycle",
  baseSeverity: "medium",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    // Build a setupId → events map ONCE.
    const seqs = groupBySetup(bundle);
    const seqBySetup = new Map(seqs.map((s) => [s.setupId, s] as const));
    for (const t of bundle.tradesCompleted) {
      if (t.outcome !== "loss") continue;
      if (t.maxFavorableExcursion <= 0) continue;
      const realisedAbs = Math.abs(t.exitPrice - t.entryPrice);
      if (realisedAbs <= 0) continue;
      if (t.maxFavorableExcursion < realisedAbs * 2) continue;
      const seq = seqBySetup.get(t.setupId);
      if (seq && seq.events.some((e) => e.event === "partial_taken")) continue;
      findings.push({
        ruleId: this.id,
        title: "Partial skipped, full reversal to loss",
        oneLine: `${t.symbol} ${t.tradeId} MFE ${t.maxFavorableExcursion} reverted to loss with no partial`,
        detailed:
          `Setup ${t.setupId} reached MFE of ${t.maxFavorableExcursion} (≥ 2× the eventual ` +
          `loss of ${realisedAbs.toFixed(5)}) without a partial-take event being emitted, then ` +
          `closed as a loss. Management gave back the entire move; add a partial-take rule ` +
          `at MFE = 1R or at structural milestones for setup ${t.setupType}.`,
        severity: "medium",
        codePointers: [
          { file: FILE_STATE, symbol_name: "logTradeEvent", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Cohort", command: "loss-trades with MFE >= 2× realised, no partial, by setup", expect: "rate drops after partial-rule" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_STATE, symbolName: "logTradeEvent" }),
        extra: { tradeId: t.tradeId, setupId: t.setupId, mfe: t.maxFavorableExcursion, realisedLoss: realisedAbs },
      });
    }
    return findings;
  },
};

export const LIFECYCLE_RULES: InvariantRule[] = [
  slWidenedAfterEntry,
  beMovedBeforeStructure,
  partialTooEarly,
  partialSkippedThenFullReverse,
];
