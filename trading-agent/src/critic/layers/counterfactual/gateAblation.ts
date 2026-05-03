/**
 * Layer C — Gate ablation (H5) (PURE).
 *
 * Each tool in the trading pipeline may be tagged with an ablation mode
 * (`tool_ablation_metadata.mode`):
 *   - `skip-pass-through`: safe to ablate by pretending the gate passed.
 *   - `skip-bypass-gate`:  safe to ablate by removing the gate entirely.
 *   - `untestable`:        cannot be ablated; excluded from sweeps.
 *
 * Analytically both testable modes are identical: for each ablatable tool,
 * find `WalTradeSkipped` events whose `reason === toolId` (i.e. this gate
 * caused the skip), simulate their outcome over `nextCandles`, and report
 * aggregate expectancy. The mode tag drives the remediation wording, not
 * the math.
 *
 * Emits a finding when ablating a gate would have yielded ≥ N simulated
 * trades and an aggregate expectancy ≥ `minExpectancyPips`. (We also
 * require at least one winner so a single fat-loss outlier can't drive
 * the signal.)
 */
import type { WalEvent, WalTradeSkipped } from "../../wal/types.js";
import { clusterSigLayerC } from "../../clustering/signature.js";
import type { InvariantRule } from "../invariants/rule.js";
import { simulateSkipped } from "./paramSweep.js";
import type { ReplayContext } from "./replay.js";

export type AblationMode =
  | "skip-pass-through"
  | "skip-bypass-gate"
  | "untestable";

export interface AblationOptions {
  /**
   * TP/SL distance in PIPS used by the shared skipped-trade simulator.
   * Default 10 pips. Symbol-aware: JPY crosses convert at 0.01 per pip,
   * 4-dp majors at 0.0001.
   */
  tpSlDistancePips?: number;
  /** Minimum simulated trades per tool to consider. Default 5. */
  minSkipped?: number;
  /**
   * Minimum aggregate expectancy (pips/trade) to emit a finding.
   * Default 3.0 — higher than param-sweep because bypassing a safety gate
   * is riskier so we want a stronger signal.
   */
  minExpectancyPips?: number;
  /** Require at least one simulated winner. Default true. */
  requireAnyWin?: boolean;
  /**
   * Optional higher-fidelity replay harness. When present and its
   * `resolveSkipped` returns a non-null outcome for an event, that
   * outcome is used instead of the built-in TP/SL candle walk.
   */
  replay?: ReplayContext;
}

export interface GateAblationResult {
  toolId: string;
  mode: Exclude<AblationMode, "untestable">;
  skippedObserved: number;   // events with reason === toolId (includes those we couldn't sim)
  simmedTrades: number;      // successfully simulated
  wins: number;
  winRate: number;
  totalPips: number;
  expectancyPips: number;
}

function isSkipped(e: WalEvent): e is WalTradeSkipped {
  return e.kind === "trade_skipped";
}

/**
 * Pure ablation sweep. `ablationByTool` is the `tool_ablation_metadata`
 * table materialised as a map `toolId → mode`. `untestable` entries are
 * filtered out automatically.
 */
export function sweepGateAblation(
  events: WalEvent[],
  ablationByTool: Map<string, AblationMode>,
  opts: AblationOptions = {},
): GateAblationResult[] {
  const tpSlPips = opts.tpSlDistancePips ?? 10;
  const skipped = events.filter(isSkipped);

  // Group skipped events by their reason (which maps to tool_id).
  const byTool = new Map<string, WalTradeSkipped[]>();
  for (const s of skipped) {
    const mode = ablationByTool.get(s.reason);
    if (!mode || mode === "untestable") continue;
    let arr = byTool.get(s.reason);
    if (!arr) { arr = []; byTool.set(s.reason, arr); }
    arr.push(s);
  }

  const out: GateAblationResult[] = [];
  for (const [toolId, arr] of byTool) {
    const mode = ablationByTool.get(toolId) as Exclude<AblationMode, "untestable">;
    let sims = 0, wins = 0, pips = 0;
    for (const s of arr) {
      const replayed = opts.replay?.resolveSkipped(s) ?? null;
      const sim = replayed ?? simulateSkipped(s, tpSlPips);
      if (!sim) continue;
      sims += 1;
      if (sim.outcome === "win") wins += 1;
      pips += sim.pnlPips;
    }
    out.push({
      toolId,
      mode,
      skippedObserved: arr.length,
      simmedTrades: sims,
      wins,
      winRate: sims > 0 ? wins / sims : 0,
      totalPips: Number(pips.toFixed(2)),
      expectancyPips: sims > 0 ? Number((pips / sims).toFixed(3)) : 0,
    });
  }
  // Sort by expectancy descending so the worst offenders come first.
  out.sort((a, b) => b.expectancyPips - a.expectancyPips);
  return out;
}

/** Emit an InvariantRule-compatible finding when ablation exceeds the bar. */
export function buildAblationFinding(
  result: GateAblationResult,
  bucket: Record<string, string>,
  opts: AblationOptions = {},
): ReturnType<InvariantRule["detect"]>[number] | null {
  const minSkipped = opts.minSkipped ?? 5;
  const minExpectancy = opts.minExpectancyPips ?? 3.0;
  const requireAnyWin = opts.requireAnyWin ?? true;

  if (result.simmedTrades < minSkipped) return null;
  if (result.expectancyPips < minExpectancy) return null;
  if (requireAnyWin && result.wins === 0) return null;

  const fixHint = result.mode === "skip-pass-through"
    ? "Consider letting this gate pass through (log only) on a protected traffic fraction to confirm the uplift."
    : "Consider fully bypassing this gate on a protected traffic fraction to confirm the uplift.";

  return {
    ruleId: "gate_ablation_uplift",
    title: `Gate ${result.toolId} blocks profitable trades`,
    oneLine:
      `ablating ${result.toolId} (${result.mode}) yields ` +
      `${result.expectancyPips.toFixed(2)} pips/trade across ${result.simmedTrades} sim trades`,
    detailed:
      `Observed ${result.skippedObserved} trades where ${result.toolId} caused the skip ` +
      `(${result.simmedTrades} simulatable).\n` +
      `Aggregate simulated outcome: ${result.wins}/${result.simmedTrades} wins ` +
      `(${(result.winRate * 100).toFixed(1)}%), ` +
      `total ${result.totalPips.toFixed(1)} pips, ` +
      `expectancy ${result.expectancyPips.toFixed(2)} pips/trade.\n${fixHint}`,
    severity: "medium",
    codePointers: [
      {
        file: "src/critic/layers/counterfactual/gateAblation.ts",
        symbol_name: "sweepGateAblation",
        line_start: 1,
        line_end: 1,
      },
    ],
    acceptanceCriteria: [
      {
        label: "Controlled ablation",
        command: `Shadow-route traffic past ${result.toolId} for a protected fraction`,
        expect:
          `measured expectancy ≥ ${minExpectancy} pips/trade on ≥ ${minSkipped} live trades`,
      },
    ],
    clusterSig: clusterSigLayerC({
      parameter: `gate_ablation:${result.toolId}`,
      bucket,
    }),
    extra: {
      toolId: result.toolId,
      mode: result.mode,
      result,
    },
  };
}
