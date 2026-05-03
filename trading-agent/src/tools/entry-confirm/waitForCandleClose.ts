/**
 * H1. WaitForCandleClose — HARD GATE: never enter mid-candle.
 */

import { timeframeToMinutes } from "../../utils.js";

export interface WaitForCandleCloseInput {
  symbol: string;
  timeframe: string;
  signalCandleIndex: number;
  currentTime: string;
  candleOpenTime: string;
}

export interface WaitForCandleCloseOutput {
  candleClosed: boolean;
  remainingSeconds: number;
  currentShape: "confirming" | "degrading" | "invalid";
}

export function waitForCandleClose(input: WaitForCandleCloseInput): WaitForCandleCloseOutput {
  const { timeframe, currentTime, candleOpenTime } = input;
  const tfMinutes = timeframeToMinutes(timeframe);
  const tfSeconds = tfMinutes * 60;

  const openMs = new Date(candleOpenTime).getTime();
  const nowMs = new Date(currentTime).getTime();
  const elapsed = (nowMs - openMs) / 1000;
  const remaining = Math.max(0, tfSeconds - elapsed);
  const candleClosed = remaining <= 0;

  // Shape assessment based on how much of the candle has formed
  const pctComplete = elapsed / tfSeconds;
  let currentShape: "confirming" | "degrading" | "invalid";
  if (pctComplete >= 0.9) currentShape = "confirming";
  else if (pctComplete >= 0.5) currentShape = "confirming"; // still early to judge
  else currentShape = "degrading"; // too early, pattern unreliable

  return { candleClosed, remainingSeconds: Math.round(remaining), currentShape };
}
