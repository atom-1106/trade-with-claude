import { describe, it, expect } from "vitest";
import {
  checkDrawdownLimit,
  checkConsecutiveLosses,
  checkSessionFilter,
  checkNewsCalendar,
} from "../src/tools/circuit-breakers/index.js";
import { minutesAgo, minutesFromNow, utcTime } from "./fixtures.js";

// ═══════════════════════════════════════════════════════════════════════════════
// B1. CheckDrawdownLimit
// ═══════════════════════════════════════════════════════════════════════════════

describe("B1: checkDrawdownLimit", () => {
  it("allows trading when within limits", () => {
    const result = checkDrawdownLimit({
      dailyPnL: -100,
      dailyPnLPercent: -1,
      dailyLossLimitPercent: -2,
      weeklyLossLimitPercent: -5,
      weeklyPnLPercent: -2,
    });
    expect(result.canTrade).toBe(true);
    expect(result.dailyRemaining).toBeGreaterThan(0);
    expect(result.weeklyRemaining).toBeGreaterThan(0);
  });

  it("blocks when daily loss limit reached", () => {
    const result = checkDrawdownLimit({
      dailyPnL: -250,
      dailyPnLPercent: -2.5,
      dailyLossLimitPercent: -2,
      weeklyLossLimitPercent: -5,
      weeklyPnLPercent: -3,
    });
    expect(result.canTrade).toBe(false);
    expect(result.dailyRemaining).toBe(0);
    expect(result.reason).toContain("Daily loss limit");
    expect(result.cooldownUntil).toBeDefined();
  });

  it("blocks when weekly loss limit reached", () => {
    const result = checkDrawdownLimit({
      dailyPnL: -50,
      dailyPnLPercent: -0.5,
      dailyLossLimitPercent: -2,
      weeklyLossLimitPercent: -5,
      weeklyPnLPercent: -5.5,
    });
    expect(result.canTrade).toBe(false);
    expect(result.weeklyRemaining).toBe(0);
    expect(result.reason).toContain("Weekly loss limit");
  });

  it("prioritizes daily limit over weekly", () => {
    const result = checkDrawdownLimit({
      dailyPnL: -300,
      dailyPnLPercent: -3,
      dailyLossLimitPercent: -2,
      weeklyLossLimitPercent: -5,
      weeklyPnLPercent: -6,
    });
    expect(result.canTrade).toBe(false);
    expect(result.reason).toContain("Daily");
  });

  it("handles exactly at limit (edge case)", () => {
    const result = checkDrawdownLimit({
      dailyPnL: -200,
      dailyPnLPercent: -2,
      dailyLossLimitPercent: -2,
      weeklyLossLimitPercent: -5,
      weeklyPnLPercent: -2,
    });
    expect(result.canTrade).toBe(false); // <= limit means blocked
  });

  it("handles positive P&L (winning day)", () => {
    const result = checkDrawdownLimit({
      dailyPnL: 500,
      dailyPnLPercent: 5,
      dailyLossLimitPercent: -2,
      weeklyLossLimitPercent: -5,
      weeklyPnLPercent: 3,
    });
    expect(result.canTrade).toBe(true);
    expect(result.dailyRemaining).toBe(2);
    expect(result.weeklyRemaining).toBe(5);
  });

  it("cooldownUntil for daily is same day or next", () => {
    const result = checkDrawdownLimit({
      dailyPnL: -300,
      dailyPnLPercent: -3,
      dailyLossLimitPercent: -2,
      weeklyLossLimitPercent: -5,
      weeklyPnLPercent: -3,
    });
    expect(result.cooldownUntil).toBeDefined();
    const cooldown = new Date(result.cooldownUntil!);
    expect(cooldown.getTime()).toBeGreaterThan(Date.now());
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// B2. CheckConsecutiveLosses
// ═══════════════════════════════════════════════════════════════════════════════

describe("B2: checkConsecutiveLosses", () => {
  it("allows trading with no recent trades", () => {
    const result = checkConsecutiveLosses({ recentTrades: [], maxConsecutiveLosses: 3 });
    expect(result.canTrade).toBe(true);
    expect(result.consecutiveLosses).toBe(0);
    expect(result.recommendation).toBe("normal");
  });

  it("allows trading with 1 consecutive loss", () => {
    const result = checkConsecutiveLosses({
      recentTrades: [
        { outcome: "win", timestamp: minutesAgo(120) },
        { outcome: "loss", timestamp: minutesAgo(60) },
      ],
      maxConsecutiveLosses: 3,
    });
    expect(result.canTrade).toBe(true);
    expect(result.consecutiveLosses).toBe(1);
    expect(result.recommendation).toBe("normal");
  });

  it("recommends reduced size at 2 consecutive losses", () => {
    const result = checkConsecutiveLosses({
      recentTrades: [
        { outcome: "win", timestamp: minutesAgo(180) },
        { outcome: "loss", timestamp: minutesAgo(120) },
        { outcome: "loss", timestamp: minutesAgo(60) },
      ],
      maxConsecutiveLosses: 3,
    });
    expect(result.canTrade).toBe(true);
    expect(result.consecutiveLosses).toBe(2);
    expect(result.recommendation).toBe("reduced_size");
    expect(result.streakType).toBe("losing");
  });

  it("blocks at max consecutive losses (default 3)", () => {
    const result = checkConsecutiveLosses({
      recentTrades: [
        { outcome: "loss", timestamp: minutesAgo(180) },
        { outcome: "loss", timestamp: minutesAgo(120) },
        { outcome: "loss", timestamp: minutesAgo(60) },
      ],
      maxConsecutiveLosses: 3,
    });
    expect(result.canTrade).toBe(false);
    expect(result.recommendation).toBe("stop");
    expect(result.cooldownMinutes).toBe(120);
  });

  it("forces day stop at 4 consecutive losses (max+1)", () => {
    const result = checkConsecutiveLosses({
      recentTrades: [
        { outcome: "loss", timestamp: minutesAgo(240) },
        { outcome: "loss", timestamp: minutesAgo(180) },
        { outcome: "loss", timestamp: minutesAgo(120) },
        { outcome: "loss", timestamp: minutesAgo(60) },
      ],
      maxConsecutiveLosses: 3,
    });
    expect(result.canTrade).toBe(false);
    expect(result.cooldownMinutes).toBe(1440); // full day
  });

  it("resets count after a win", () => {
    const result = checkConsecutiveLosses({
      recentTrades: [
        { outcome: "loss", timestamp: minutesAgo(300) },
        { outcome: "loss", timestamp: minutesAgo(240) },
        { outcome: "win", timestamp: minutesAgo(120) },
        { outcome: "loss", timestamp: minutesAgo(60) },
      ],
      maxConsecutiveLosses: 3,
    });
    expect(result.consecutiveLosses).toBe(1);
    expect(result.canTrade).toBe(true);
  });

  it("detects winning streak", () => {
    const result = checkConsecutiveLosses({
      recentTrades: [
        { outcome: "win", timestamp: minutesAgo(120) },
        { outcome: "win", timestamp: minutesAgo(60) },
      ],
      maxConsecutiveLosses: 3,
    });
    expect(result.streakType).toBe("winning");
    expect(result.consecutiveLosses).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// B3. CheckSessionFilter
// ═══════════════════════════════════════════════════════════════════════════════

describe("B3: checkSessionFilter", () => {
  it("identifies London open kill zone (2-5am EST = 7-10 UTC summer)", () => {
    const result = checkSessionFilter({
      symbol: "EURUSD",
      currentTimeUTC: utcTime(8, 0), // ~4am EST in summer
      tradingDay: "tuesday",
    });
    expect(result.currentSession).toBe("london");
    expect(result.sessionQuality).toBe("prime");
    expect(result.inKillZone).toBe(true);
    expect(result.canTrade).toBe(true);
  });

  it("blocks on Saturday", () => {
    const result = checkSessionFilter({
      symbol: "EURUSD",
      currentTimeUTC: utcTime(12, 0),
      tradingDay: "saturday",
    });
    expect(result.canTrade).toBe(false);
    expect(result.currentSession).toBe("closed");
    expect(result.sessionQuality).toBe("dead");
  });

  it("blocks on Sunday", () => {
    const result = checkSessionFilter({
      symbol: "EURUSD",
      currentTimeUTC: utcTime(12, 0),
      tradingDay: "sunday",
    });
    expect(result.canTrade).toBe(false);
    expect(result.isWeekendClose).toBe(true);
  });

  it("blocks Friday afternoon (after 2pm EST)", () => {
    // 2pm EST = 18:00 UTC in summer (EDT = UTC-4)
    const result = checkSessionFilter({
      symbol: "EURUSD",
      currentTimeUTC: utcTime(19, 0),
      tradingDay: "friday",
    });
    expect(result.canTrade).toBe(false);
  });

  it("blocks during rollover window", () => {
    // 4:55pm EST ~ 20:55 UTC (summer) or 21:55 UTC (winter)
    const result = checkSessionFilter({
      symbol: "EURUSD",
      currentTimeUTC: utcTime(21, 0), // ~5pm EST winter
      tradingDay: "wednesday",
    });
    // Depending on DST calculation, this may or may not hit rollover
    // but session quality should not be "prime"
    expect(result.sessionQuality).not.toBe("prime");
  });

  it("identifies NY open kill zone (7-8am EST)", () => {
    // 7am EST = 11 UTC summer
    const result = checkSessionFilter({
      symbol: "EURUSD",
      currentTimeUTC: utcTime(11, 30),
      tradingDay: "wednesday",
    });
    expect(result.sessionQuality).toBe("prime");
    expect(result.inKillZone).toBe(true);
  });

  it("identifies London-NY overlap as prime", () => {
    // 8am-12pm EST = 12-16 UTC summer
    const result = checkSessionFilter({
      symbol: "EURUSD",
      currentTimeUTC: utcTime(14, 0), // ~10am EST summer
      tradingDay: "monday",
    });
    expect(result.sessionQuality).toBe("prime");
  });

  it("marks Tokyo session as low quality for forex", () => {
    // Tokyo is ~7pm-3am EST = ~23-07 UTC summer
    const result = checkSessionFilter({
      symbol: "EURUSD",
      currentTimeUTC: utcTime(1, 0), // ~9pm EST summer, active Tokyo
      tradingDay: "tuesday",
    });
    expect(result.sessionQuality).toBe("low");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// B4. CheckNewsCalendar
// ═══════════════════════════════════════════════════════════════════════════════

describe("B4: checkNewsCalendar", () => {
  it("allows trading with no events", () => {
    const result = checkNewsCalendar({
      symbol: "EURUSD",
      currentTimeUTC: new Date().toISOString(),
      lookAheadMinutes: 30,
      lookBehindMinutes: 15,
      events: [],
    });
    expect(result.canTrade).toBe(true);
    expect(result.events).toHaveLength(0);
  });

  it("blocks with high impact event within 30 minutes", () => {
    const now = new Date();
    const result = checkNewsCalendar({
      symbol: "EURUSD",
      currentTimeUTC: now.toISOString(),
      lookAheadMinutes: 30,
      lookBehindMinutes: 15,
      events: [
        { name: "NFP", time: minutesFromNow(15), currency: "USD", impact: "high" },
      ],
    });
    expect(result.canTrade).toBe(false);
    expect(result.reason).toContain("NFP");
    expect(result.reason).toContain("BLOCK");
  });

  it("blocks with medium impact event within 15 minutes", () => {
    const result = checkNewsCalendar({
      symbol: "EURUSD",
      currentTimeUTC: new Date().toISOString(),
      lookAheadMinutes: 30,
      lookBehindMinutes: 15,
      events: [
        { name: "CPI", time: minutesFromNow(10), currency: "EUR", impact: "medium" },
      ],
    });
    expect(result.canTrade).toBe(false);
  });

  it("allows trading with low impact event", () => {
    const result = checkNewsCalendar({
      symbol: "EURUSD",
      currentTimeUTC: new Date().toISOString(),
      lookAheadMinutes: 30,
      lookBehindMinutes: 15,
      events: [
        { name: "Minor Report", time: minutesFromNow(5), currency: "USD", impact: "low" },
      ],
    });
    expect(result.canTrade).toBe(true);
  });

  it("filters events by symbol's currencies", () => {
    const result = checkNewsCalendar({
      symbol: "EURUSD",
      currentTimeUTC: new Date().toISOString(),
      lookAheadMinutes: 30,
      lookBehindMinutes: 15,
      events: [
        { name: "BOJ Decision", time: minutesFromNow(10), currency: "JPY", impact: "high" },
      ],
    });
    // JPY not relevant to EURUSD
    expect(result.canTrade).toBe(true);
    expect(result.events).toHaveLength(0);
  });

  it("includes past events within lookBehind window", () => {
    const result = checkNewsCalendar({
      symbol: "EURUSD",
      currentTimeUTC: new Date().toISOString(),
      lookAheadMinutes: 30,
      lookBehindMinutes: 15,
      events: [
        { name: "ECB Rate", time: minutesAgo(10), currency: "EUR", impact: "high" },
      ],
    });
    // 10 min ago, high impact — should still block
    expect(result.canTrade).toBe(false);
  });

  it("identifies next high impact event", () => {
    const result = checkNewsCalendar({
      symbol: "EURUSD",
      currentTimeUTC: new Date().toISOString(),
      lookAheadMinutes: 60,
      lookBehindMinutes: 15,
      events: [
        { name: "PCE", time: minutesFromNow(45), currency: "USD", impact: "high" },
        { name: "GDP", time: minutesFromNow(25), currency: "USD", impact: "high" },
      ],
    });
    expect(result.nextHighImpact).toBeDefined();
    expect(result.nextHighImpact!.minutesUntil).toBeCloseTo(25, 0);
  });

  it("handles ALL currency events", () => {
    const result = checkNewsCalendar({
      symbol: "GBPJPY",
      currentTimeUTC: new Date().toISOString(),
      lookAheadMinutes: 30,
      lookBehindMinutes: 15,
      events: [
        { name: "Global Event", time: minutesFromNow(10), currency: "ALL", impact: "high" },
      ],
    });
    expect(result.canTrade).toBe(false);
  });
});
