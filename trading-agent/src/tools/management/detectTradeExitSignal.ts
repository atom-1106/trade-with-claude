/**
 * L5. DetectTradeExitSignal — Detect opposing signals while in a trade.
 */

import { OHLC, TrendResult } from "../../types.js";
import { isBullish, isBearish, bodySize, candleRange } from "../../utils.js";

export interface ExitSignalInput {
  direction: "long" | "short";
  candles: OHLC[];
  currentTrend: TrendResult;
  hasBOSAgainst: boolean;
  hasCHoCHAgainst: boolean;
  hasOpposingEngulfing: boolean;
  hasDivergenceAgainst: boolean;
}

export interface ExitSignal {
  type: string;
  severity: "critical" | "warning";
  details: string;
}

export interface DetectTradeExitSignalOutput {
  exitSignal: boolean;
  urgency: "immediate" | "next_candle_close" | "tighten_sl";
  signals: ExitSignal[];
  recommendation: "exit_now" | "tighten_sl" | "move_to_breakeven" | "hold";
}

export function detectTradeExitSignal(input: ExitSignalInput): DetectTradeExitSignalOutput {
  const { direction, currentTrend, hasBOSAgainst, hasCHoCHAgainst, hasOpposingEngulfing, hasDivergenceAgainst } = input;
  const signals: ExitSignal[] = [];

  if (hasBOSAgainst) {
    signals.push({ type: "opposing_BOS", severity: "critical", details: "Break of structure against trade direction" });
  }
  if (hasCHoCHAgainst) {
    signals.push({ type: "opposing_CHoCH", severity: "critical", details: "Change of character against trade" });
  }
  if (hasOpposingEngulfing) {
    signals.push({ type: "opposing_engulfing", severity: "warning", details: "Engulfing pattern against trade" });
  }
  if (hasDivergenceAgainst) {
    signals.push({ type: "divergence_against", severity: "warning", details: "RSI/volume divergence against trade" });
  }

  const criticalCount = signals.filter(s => s.severity === "critical").length;
  const warningCount = signals.filter(s => s.severity === "warning").length;

  let urgency: "immediate" | "next_candle_close" | "tighten_sl";
  let recommendation: "exit_now" | "tighten_sl" | "move_to_breakeven" | "hold";

  if (criticalCount >= 1) {
    urgency = "immediate";
    recommendation = "exit_now";
  } else if (warningCount >= 2) {
    urgency = "next_candle_close";
    recommendation = "tighten_sl";
  } else if (warningCount === 1) {
    urgency = "tighten_sl";
    recommendation = "move_to_breakeven";
  } else {
    urgency = "tighten_sl";
    recommendation = "hold";
  }

  return {
    exitSignal: signals.length > 0,
    urgency,
    signals,
    recommendation,
  };
}
