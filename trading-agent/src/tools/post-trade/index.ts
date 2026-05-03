/**
 * O1-O4. Post-Trade Learning
 *
 * O1: LogCompletedTrade — Full trade journal record with MFE/MAE
 * O2: ReplayLoss — Automated post-mortem on losing trades
 * O3: CalculatePerformanceStats — Running statistics
 * O4: AnalyzeSetupEffectiveness — Which setups/sessions/pairs work
 */

import { generateId, priceToPips } from "../../utils.js";
import { isCriticEnabled } from "../../critic/enabled.js";
import { tapTradeCompleted, newRunId } from "../../critic/tap.js";

// In-memory trade journal
const completedTrades: CompletedTradeRecord[] = [];

interface CompletedTradeRecord {
  tradeId: string;
  setupId: string;
  symbol?: string;
  direction: string;
  entryPrice: number;
  exitPrice: number;
  outcome: "win" | "loss" | "breakeven";
  entryTime: string;
  exitTime: string;
  holdDuration: number;
  maxFavorableExcursion: number;
  maxAdverseExcursion: number;
  managementActions: string[];
  setupType: string;
  score: number;
  pnlPips: number;
}

// O1: LogCompletedTrade
export interface LogCompletedTradeInput {
  setupId: string;
  symbol?: string;
  direction: string;
  entryPrice: number;
  exitPrice: number;
  outcome: "win" | "loss" | "breakeven";
  entryTime: string;
  exitTime: string;
  holdDuration: number;
  maxFavorableExcursion: number;
  maxAdverseExcursion: number;
  managementActions: string[];
  setupType: string;
  score: number;
  // ── M2 execution-quality (optional but mirrored to critic when present) ──
  requestedPrice?: number;
  filledPrice?: number;
  spreadAtSignal?: number;
  spreadAtFill?: number;
  signalToFillMs?: number;
  /** Optional WAL correlation. Pass through from worker if known. */
  runId?: string;
}

export function logCompletedTrade(input: LogCompletedTradeInput): { tradeId: string; logged: boolean } {
  const tradeId = generateId();
  // Symbol-aware pip conversion. Falls back to EURUSD-style pip size when
  // symbol is omitted (legacy callers). The previous `entryPrice > 50`
  // heuristic mis-sized XAU and BTC trades by orders of magnitude.
  const symbol = input.symbol ?? "EURUSD";
  const priceDelta = (input.exitPrice - input.entryPrice) * (input.direction === "long" ? 1 : -1);
  const pnlPips = priceToPips(priceDelta, symbol);

  completedTrades.push({ tradeId, ...input, pnlPips });

  if (isCriticEnabled()) {
    try {
      tapTradeCompleted({
        runId: input.runId ?? newRunId(),
        symbol: symbol,
        setupId: input.setupId,
        tradeId,
        direction: (input.direction === "long" ? "long" : "short"),
        entryPrice: input.entryPrice,
        exitPrice: input.exitPrice,
        outcome: input.outcome,
        entryTime: input.entryTime,
        exitTime: input.exitTime,
        holdDurationMs: input.holdDuration,
        maxFavorableExcursion: input.maxFavorableExcursion,
        maxAdverseExcursion: input.maxAdverseExcursion,
        managementActions: input.managementActions,
        setupType: input.setupType,
        score: input.score,
        pnlPips,
        requestedPrice: input.requestedPrice,
        filledPrice: input.filledPrice,
        spreadAtSignal: input.spreadAtSignal,
        spreadAtFill: input.spreadAtFill,
        signalToFillMs: input.signalToFillMs,
      });
    } catch { /* swallow */ }
  }

  return { tradeId, logged: true };
}

// O2: ReplayLoss
export interface ReplayLossInput {
  tradeId: string;
  entrySnapshot: Record<string, unknown>;
  wasScoreMarginal: boolean;
  missedSignals: string[];
}

export interface ReplayLossOutput {
  postMortem: {
    whatWentWrong: string;
    wasEntryScoreMarginal: boolean;
    missedSignals: string[];
    categoryOfFailure: string;
    recommendation: string;
  };
}

export function replayLoss(input: ReplayLossInput): ReplayLossOutput {
  const trade = completedTrades.find(t => t.tradeId === input.tradeId);

  let whatWentWrong = "Unknown";
  let category = "unknown";
  let recommendation = "Review entry criteria";

  if (trade) {
    if (trade.maxFavorableExcursion > Math.abs(trade.pnlPips) * 2) {
      whatWentWrong = "Trade was profitable but turned to loss — management failure";
      category = "execution_error";
      recommendation = "Move to breakeven earlier or take partial profits";
    } else if (trade.maxAdverseExcursion > 0 && trade.maxFavorableExcursion < 5) {
      whatWentWrong = "Trade never went in favor — bad entry timing or false pattern";
      category = "false_pattern";
      recommendation = "Require stronger confirmation before entry";
    } else if (trade.score < 7.5) {
      whatWentWrong = "Marginal setup taken — score was below ideal threshold";
      category = "bad_zone";
      recommendation = "Only trade setups scoring 7.5+";
    }
  }

  return {
    postMortem: {
      whatWentWrong,
      wasEntryScoreMarginal: input.wasScoreMarginal,
      missedSignals: input.missedSignals,
      categoryOfFailure: category,
      recommendation,
    },
  };
}

// O3: CalculatePerformanceStats
export interface PerformanceStats {
  totalTrades: number;
  winRate: number;
  avgWin: number;
  avgLoss: number;
  profitFactor: number;
  expectancy: number;
  maxDrawdown: number;
  avgHoldTime: number;
  bestSetupType: string;
  worstSetupType: string;
}

export function calculatePerformanceStats(trades?: CompletedTradeRecord[]): PerformanceStats {
  const data = trades || completedTrades;
  if (data.length === 0) {
    return { totalTrades: 0, winRate: 0, avgWin: 0, avgLoss: 0, profitFactor: 0, expectancy: 0,
      maxDrawdown: 0, avgHoldTime: 0, bestSetupType: "N/A", worstSetupType: "N/A" };
  }

  const wins = data.filter(t => t.outcome === "win");
  const losses = data.filter(t => t.outcome === "loss");
  const winRate = (wins.length / data.length) * 100;
  const avgWin = wins.length > 0 ? wins.reduce((s, t) => s + t.pnlPips, 0) / wins.length : 0;
  const avgLoss = losses.length > 0 ? Math.abs(losses.reduce((s, t) => s + t.pnlPips, 0) / losses.length) : 0;
  const grossProfit = wins.reduce((s, t) => s + t.pnlPips, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlPips, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0;
  const expectancy = (winRate / 100 * avgWin) - ((1 - winRate / 100) * avgLoss);
  const avgHoldTime = data.reduce((s, t) => s + t.holdDuration, 0) / data.length;

  // Max drawdown (sequential)
  let peak = 0;
  let maxDD = 0;
  let cumPnl = 0;
  for (const t of data) {
    cumPnl += t.pnlPips;
    if (cumPnl > peak) peak = cumPnl;
    const dd = peak - cumPnl;
    if (dd > maxDD) maxDD = dd;
  }

  // By setup type
  const byType = new Map<string, number[]>();
  for (const t of data) {
    if (!byType.has(t.setupType)) byType.set(t.setupType, []);
    byType.get(t.setupType)!.push(t.pnlPips);
  }
  let bestType = "N/A", worstType = "N/A", bestAvg = -Infinity, worstAvg = Infinity;
  for (const [type, pnls] of byType) {
    const avg = pnls.reduce((a, b) => a + b, 0) / pnls.length;
    if (avg > bestAvg) { bestAvg = avg; bestType = type; }
    if (avg < worstAvg) { worstAvg = avg; worstType = type; }
  }

  return {
    totalTrades: data.length,
    winRate: Math.round(winRate * 10) / 10,
    avgWin: Math.round(avgWin * 10) / 10,
    avgLoss: Math.round(avgLoss * 10) / 10,
    profitFactor: Math.round(profitFactor * 100) / 100,
    expectancy: Math.round(expectancy * 10) / 10,
    maxDrawdown: Math.round(maxDD * 10) / 10,
    avgHoldTime: Math.round(avgHoldTime),
    bestSetupType: bestType,
    worstSetupType: worstType,
  };
}

// O4: AnalyzeSetupEffectiveness
export interface SetupEffectiveness {
  type: string;
  sampleSize: number;
  winRate: number;
  expectancy: number;
  recommendation: "keep" | "reduce_size" | "stop_trading";
}

export function analyzeSetupEffectiveness(minSampleSize: number = 10): SetupEffectiveness[] {
  const byType = new Map<string, CompletedTradeRecord[]>();
  for (const t of completedTrades) {
    if (!byType.has(t.setupType)) byType.set(t.setupType, []);
    byType.get(t.setupType)!.push(t);
  }

  const results: SetupEffectiveness[] = [];
  for (const [type, trades] of byType) {
    if (trades.length < minSampleSize) continue;
    const wins = trades.filter(t => t.outcome === "win").length;
    const wr = (wins / trades.length) * 100;
    const avgW = trades.filter(t => t.pnlPips > 0).reduce((s, t) => s + t.pnlPips, 0) / (wins || 1);
    const losses = trades.filter(t => t.pnlPips < 0);
    const avgL = losses.length > 0 ? Math.abs(losses.reduce((s, t) => s + t.pnlPips, 0) / losses.length) : 0;
    const exp = (wr / 100 * avgW) - ((1 - wr / 100) * avgL);

    results.push({
      type,
      sampleSize: trades.length,
      winRate: Math.round(wr * 10) / 10,
      expectancy: Math.round(exp * 10) / 10,
      recommendation: exp > 0 ? "keep" : exp > -2 ? "reduce_size" : "stop_trading",
    });
  }

  return results.sort((a, b) => b.expectancy - a.expectancy);
}
