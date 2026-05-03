/**
 * STEP 2 — Pre-Flight Checks (Circuit Breakers)
 * Tools: A3_CheckAccountHealth, B1_CheckDrawdownLimit, B2_CheckConsecutiveLosses,
 *        B3_CheckSessionFilter, B4_CheckNewsCalendar
 * Gate: YES — any circuit breaker trip = no trade
 * 
 * Ensures the trader (account, session, news) is in a fit state to trade.
 */

import { checkAccountHealth } from "../../tools/data-quality/checkAccountHealth.js";
import {
  checkDrawdownLimit,
  checkConsecutiveLosses,
  checkSessionFilter,
  checkNewsCalendar,
} from "../../tools/circuit-breakers/index.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep2_PreFlight(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];
  const errors: string[] = [];
  const now = new Date().toISOString();
  const dayName = new Date().toLocaleDateString("en-US", { weekday: "long" });

  // ── A3: Account Health ──
  toolsUsed.push("A3_CheckAccountHealth");
  const accountResult = checkAccountHealth({
    brokerId: "primary",
    balance: config.accountBalance,
    equity: config.accountBalance + config.dailyPnL,
    marginUsed: config.existingExposurePercent * config.accountBalance / 100,
    marginAvailable: config.accountBalance * (1 - config.existingExposurePercent / 100),
    openPositionCount: config.openPositions.length,
    dailyPnL: config.dailyPnL,
    maxOpenPositions: config.maxOpenPositions,
  });
  state.accountHealthResult = accountResult;
  state.accountHealthy = accountResult.healthy !== false;

  // ── B1: Drawdown Limit ──
  // Pipeline config stores limits as positive magnitudes (e.g. 2 means
  // "stop on 2% daily loss"). The check tool compares with `<=`, so it
  // needs the threshold expressed as a negative number. Normalise here.
  toolsUsed.push("B1_CheckDrawdownLimit");
  const dailyLimit = -Math.abs(config.maxDailyLossPercent);
  const weeklyLimit = -Math.abs(config.maxWeeklyLossPercent);
  const drawdownResult = checkDrawdownLimit({
    dailyPnL: config.dailyPnL,
    dailyPnLPercent: config.dailyPnLPercent,
    dailyLossLimitPercent: dailyLimit,
    weeklyLossLimitPercent: weeklyLimit,
    weeklyPnLPercent: config.weeklyPnLPercent,
  });
  state.drawdownResult = drawdownResult;
  state.drawdownOk = drawdownResult.canTrade !== false;

  // ── B2: Consecutive Losses ──
  toolsUsed.push("B2_CheckConsecutiveLosses");
  const consLossResult = checkConsecutiveLosses({
    recentTrades: config.recentTrades,
    maxConsecutiveLosses: config.maxConsecutiveLosses,
  });
  state.consecutiveLossesResult = consLossResult;
  state.consecutiveLossesOk = consLossResult.canTrade !== false;

  // ── B3: Session Filter ──
  toolsUsed.push("B3_CheckSessionFilter");
  const sessionResult = checkSessionFilter({
    symbol: config.symbol,
    currentTimeUTC: now,
    tradingDay: dayName,
  });
  state.sessionResult = sessionResult;
  state.inSession = sessionResult.inKillZone !== false || sessionResult.sessionQuality !== "dead";

  // ── B4: News Calendar ──
  toolsUsed.push("B4_CheckNewsCalendar");
  const newsResult = checkNewsCalendar({
    events: config.newsEvents ?? [],
    currentTimeUTC: now,
    symbol: config.symbol,
    lookAheadMinutes: 60,
    lookBehindMinutes: 30,
  });
  state.newsResult = newsResult;
  state.noNews = newsResult.canTrade !== false;

  // ── Gate Check — ALL must pass ──
  if (!state.accountHealthy) errors.push("Account health check failed");
  if (!state.drawdownOk) errors.push("Daily/weekly drawdown limit reached");
  if (!state.consecutiveLossesOk) errors.push(`Consecutive losses exceeded (${consLossResult.consecutiveLosses})`);
  if (!state.inSession) errors.push("Outside tradeable session");
  if (!state.noNews) errors.push("High-impact news event nearby");

  const gatePassed = errors.length === 0;

  return {
    status: gatePassed ? "passed" : "gate_blocked",
    toolsUsed,
    results: {
      accountHealth: accountResult,
      drawdown: drawdownResult,
      consecutiveLosses: consLossResult,
      session: sessionResult,
      news: newsResult,
    },
    duration: Date.now() - start,
    gateResult: { passed: gatePassed, reason: gatePassed ? undefined : errors.join("; ") },
    errors: errors.length > 0 ? errors : undefined,
  };
}
