/**
 * STEP 2 — Pre-Flight Checks (Circuit Breakers)
 * Tools: A3_CheckAccountHealth, B1_CheckDrawdownLimit, B2_CheckConsecutiveLosses,
 *        B5_SessionRealizedRGate, B3_CheckSessionFilter, B4_CheckNewsCalendar
 * Gate: YES — any circuit breaker trip = no trade
 * 
 * Ensures the trader (account, session, news) is in a fit state to trade.
 */

import { checkAccountHealth } from "../../tools/data-quality/checkAccountHealth.js";
import {
  checkDrawdownLimit,
  checkConsecutiveLosses,
  checkSessionRealizedR,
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
  // T18 (2026-05-22) — dayName MUST be in the same timezone B3 uses for its
  // EST-decimal hour math (America/New_York). Previously this used local
  // system time, which on non-EST hosts (e.g. IST) made B3 trip its
  // "Friday afternoon weekend-gap" rule on Thursday EST evenings (any host
  // tz running >=10h ahead of EST). Forex weekly close is 5pm EST Friday,
  // so the day boundary that matters for B3 is the New York day boundary.
  const dayName = new Date().toLocaleDateString("en-US", {
    weekday: "long",
    timeZone: "America/New_York",
  });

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

  // ── B5 (audit-fix-plan-may26 M2): Session Realized R Floor ──
  // Fires right after B2. Tools-mode already enforces this inline in
  // proposeSetup; surfacing it here means envelope mode also benefits.
  // Fail-open when config didn't supply sessionRealizedR (e.g. legacy
  // callers) — the gate then behaves as a no-op so the rest of the
  // preflight chain still runs.
  toolsUsed.push("B5_SessionRealizedRGate");
  const sessionRrResult = checkSessionRealizedR({
    symbol: config.symbol,
    realizedR: config.sessionRealizedR ?? null,
    closedTradeCount: config.sessionClosedTradeCount ?? 0,
  });
  state.sessionRealizedRResult = sessionRrResult;
  state.sessionRealizedROk = sessionRrResult.canTrade !== false;

  // ── B3: Session Filter ──
  // Honour SKIP_SESSION_FILTER=1 (or =true) so operators can run the
  // pipeline outside the conservative ICT kill-zone windows for ad-hoc
  // testing or off-session manual entries. Tool still runs (so the
  // session metadata is captured for the journal) — only the gate is
  // forced open.
  toolsUsed.push("B3_CheckSessionFilter");
  const sessionResult = checkSessionFilter({
    symbol: config.symbol,
    currentTimeUTC: now,
    tradingDay: dayName,
  });
  state.sessionResult = sessionResult;
  const skipSession = (() => {
    const v = (process.env.SKIP_SESSION_FILTER ?? "").trim().toLowerCase();
    return v === "1" || v === "true" || v === "yes";
  })();
  state.inSession = skipSession
    ? true
    : (sessionResult.inKillZone !== false || sessionResult.sessionQuality !== "dead");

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
  if (!state.sessionRealizedROk) errors.push(sessionRrResult.reason ?? "Session realized R floor breached");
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
      sessionRealizedR: sessionRrResult,
      session: sessionResult,
      news: newsResult,
    },
    duration: Date.now() - start,
    gateResult: { passed: gatePassed, reason: gatePassed ? undefined : errors.join("; ") },
    errors: errors.length > 0 ? errors : undefined,
  };
}
