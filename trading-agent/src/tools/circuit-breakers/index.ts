/**
 * B1. CheckDrawdownLimit
 *
 * The #1 killer of retail traders: 3 losses → emotional → 3 more → 3 more → -8% day.
 * This tool enforces hard daily/weekly loss limits with NO override.
 *
 * Hard rules:
 *   - Daily loss > 2% → STOP for the day
 *   - Weekly loss > 5% → STOP for the week
 */

export interface CheckDrawdownLimitInput {
  dailyPnL: number;
  dailyPnLPercent: number;
  dailyLossLimitPercent: number;  // default: -2
  weeklyLossLimitPercent: number; // default: -5
  weeklyPnLPercent: number;
}

export interface CheckDrawdownLimitOutput {
  canTrade: boolean;
  dailyRemaining: number;
  weeklyRemaining: number;
  reason?: string;
  cooldownUntil?: string;
}

export function checkDrawdownLimit(input: CheckDrawdownLimitInput): CheckDrawdownLimitOutput {
  const {
    dailyPnLPercent,
    weeklyPnLPercent,
    dailyLossLimitPercent = -2,
    weeklyLossLimitPercent = -5,
  } = input;

  const dailyRemaining = Math.abs(dailyLossLimitPercent) - Math.abs(Math.min(0, dailyPnLPercent));
  const weeklyRemaining = Math.abs(weeklyLossLimitPercent) - Math.abs(Math.min(0, weeklyPnLPercent));

  if (dailyPnLPercent <= dailyLossLimitPercent) {
    // End of day in EST
    const now = new Date();
    const endOfDay = new Date(now);
    endOfDay.setUTCHours(22, 0, 0, 0); // ~5pm EST = 10pm UTC
    if (endOfDay <= now) endOfDay.setUTCDate(endOfDay.getUTCDate() + 1);

    return {
      canTrade: false,
      dailyRemaining: 0,
      weeklyRemaining: Math.max(0, weeklyRemaining),
      reason: `Daily loss limit reached (${dailyPnLPercent.toFixed(1)}% vs ${dailyLossLimitPercent}% limit)`,
      cooldownUntil: endOfDay.toISOString(),
    };
  }

  if (weeklyPnLPercent <= weeklyLossLimitPercent) {
    const now = new Date();
    const endOfWeek = new Date(now);
    const daysUntilMonday = (8 - endOfWeek.getUTCDay()) % 7 || 7;
    endOfWeek.setUTCDate(endOfWeek.getUTCDate() + daysUntilMonday);
    endOfWeek.setUTCHours(22, 0, 0, 0);

    return {
      canTrade: false,
      dailyRemaining: Math.max(0, dailyRemaining),
      weeklyRemaining: 0,
      reason: `Weekly loss limit reached (${weeklyPnLPercent.toFixed(1)}% vs ${weeklyLossLimitPercent}% limit)`,
      cooldownUntil: endOfWeek.toISOString(),
    };
  }

  return {
    canTrade: true,
    dailyRemaining: Math.max(0, dailyRemaining),
    weeklyRemaining: Math.max(0, weeklyRemaining),
  };
}

/**
 * B2. CheckConsecutiveLosses
 *
 * Escalation ladder:
 *   2 consecutive losses → reduce size by 50%
 *   3 consecutive losses → STOP for 2 hours
 *   4 consecutive losses → STOP for the day
 */

export interface CheckConsecutiveLossesInput {
  recentTrades: Array<{ outcome: "win" | "loss"; timestamp: string }>;
  maxConsecutiveLosses: number; // default: 3
}

export interface CheckConsecutiveLossesOutput {
  canTrade: boolean;
  consecutiveLosses: number;
  streakType: "winning" | "losing" | "mixed";
  recommendation: "normal" | "reduced_size" | "increased_confirmation" | "stop";
  cooldownMinutes?: number;
}

export function checkConsecutiveLosses(input: CheckConsecutiveLossesInput): CheckConsecutiveLossesOutput {
  const { recentTrades, maxConsecutiveLosses = 3 } = input;

  if (recentTrades.length === 0) {
    return {
      canTrade: true,
      consecutiveLosses: 0,
      streakType: "mixed",
      recommendation: "normal",
    };
  }

  // Count consecutive losses from most recent
  let consecutiveLosses = 0;
  for (let i = recentTrades.length - 1; i >= 0; i--) {
    if (recentTrades[i].outcome === "loss") {
      consecutiveLosses++;
    } else {
      break;
    }
  }

  // Determine streak type
  let streakType: "winning" | "losing" | "mixed" = "mixed";
  if (consecutiveLosses >= 2) streakType = "losing";
  else {
    let consecutiveWins = 0;
    for (let i = recentTrades.length - 1; i >= 0; i--) {
      if (recentTrades[i].outcome === "win") consecutiveWins++;
      else break;
    }
    if (consecutiveWins >= 2) streakType = "winning";
  }

  // Escalation
  if (consecutiveLosses >= maxConsecutiveLosses + 1) {
    return {
      canTrade: false,
      consecutiveLosses,
      streakType,
      recommendation: "stop",
      cooldownMinutes: 1440, // rest of day
    };
  }

  if (consecutiveLosses >= maxConsecutiveLosses) {
    return {
      canTrade: false,
      consecutiveLosses,
      streakType,
      recommendation: "stop",
      cooldownMinutes: 120, // 2 hours
    };
  }

  if (consecutiveLosses >= 2) {
    return {
      canTrade: true,
      consecutiveLosses,
      streakType,
      recommendation: "reduced_size",
    };
  }

  return {
    canTrade: true,
    consecutiveLosses,
    streakType,
    recommendation: "normal",
  };
}

/**
 * M2 (audit-fix-plan-may26) — B5_SessionRealizedRGate.
 *
 * Pure decision function over today's realized R for a single symbol.
 * Trips when `realizedR <= floor` (default −2R) with at least
 * `minClosedTrades` (default 3) closed trades, capturing the
 * chasing-losers cliff: the agent is most likely to revenge-trade
 * after a string of small losses adds up to a clear loss day.
 *
 * Exposed as a step02-preflight tool so envelope mode benefits from the
 * same floor that tools-mode already enforces inline in proposeSetup.
 * The gate is fail-closed in the strict variant (default behaviour),
 * fail-open when the caller passes no closed-trade data.
 */
export interface CheckSessionRealizedRInput {
  symbol: string;
  /** Today's realized R for this symbol, summed across closed trades. */
  realizedR: number | null;
  /** Count of closed trades that contributed to `realizedR`. */
  closedTradeCount: number;
  /** Floor in R units (negative). Default −2. */
  floorR?: number;
  /** Minimum closed-trade sample required to trip the gate. Default 3. */
  minClosedTrades?: number;
}

export interface CheckSessionRealizedROutput {
  canTrade: boolean;
  realizedR: number | null;
  closedTradeCount: number;
  floorR: number;
  reason?: string;
}

export function checkSessionRealizedR(
  input: CheckSessionRealizedRInput,
): CheckSessionRealizedROutput {
  const floorR = typeof input.floorR === "number" ? input.floorR : -2;
  const minClosedTrades = typeof input.minClosedTrades === "number" ? input.minClosedTrades : 3;
  const closedTradeCount = input.closedTradeCount;
  const realizedR = input.realizedR;
  // Fail-open when we have no sample yet.
  if (
    realizedR == null
    || !Number.isFinite(realizedR)
    || closedTradeCount < minClosedTrades
  ) {
    return { canTrade: true, realizedR, closedTradeCount, floorR };
  }
  if (realizedR <= floorR) {
    return {
      canTrade: false,
      realizedR,
      closedTradeCount,
      floorR,
      reason: `session_realized_r_floor: symbol realizedR=${realizedR.toFixed(2)}R across ${closedTradeCount} closed trades today (floor=${floorR}R, n>=${minClosedTrades}); halting new arms`,
    };
  }
  return { canTrade: true, realizedR, closedTradeCount, floorR };
}

/**
 * B3. CheckSessionFilter
 *
 * Session config for forex:
 *   PRIME kill zones: London open 2-5am EST, NY open 7-10am EST, Overlap 8-12pm EST
 *   Acceptable: London 5-7am, NY 10am-2pm
 *   Low: Tokyo-London overlap 12-2am EST
 *   Dead/BLOCK: Late NY (2-5pm EST), Rollover (4:55-5:05pm EST), Sydney alone
 */

export interface CheckSessionFilterInput {
  symbol: string;
  currentTimeUTC: string;
  tradingDay: string; // "monday" | "tuesday" etc.
}

export interface CheckSessionFilterOutput {
  canTrade: boolean;
  currentSession: "sydney" | "tokyo" | "london" | "newyork" | "closed";
  inKillZone: boolean;
  killZoneName?: string;
  inRolloverWindow: boolean;
  isWeekendClose: boolean;
  sessionQuality: "prime" | "acceptable" | "low" | "dead";
  reason?: string;
}

/** Major fiat currency codes used in forex pairs */
const FOREX_CURRENCIES = new Set(["EUR", "GBP", "AUD", "NZD", "USD", "CAD", "CHF", "JPY", "SGD", "HKD", "SEK", "NOK", "DKK", "MXN", "ZAR", "TRY", "PLN", "CZK", "HUF"]);

/** Returns true when the instrument is a crypto pair (e.g. BTC/USD, BTCUSD, ETH/USDT). */
function isCryptoPair(symbol: string): boolean {
  const upper = symbol.toUpperCase();
  // Slashed format  "BTC/USD" → base = "BTC"
  // Compact format  "EURUSD"  → base = first 3 chars "EUR"
  const base = upper.includes("/") ? upper.split("/")[0] : upper.slice(0, 3);
  return !FOREX_CURRENCIES.has(base);
}

export function checkSessionFilter(input: CheckSessionFilterInput): CheckSessionFilterOutput {
  const { symbol, currentTimeUTC, tradingDay } = input;
  const utcDate = new Date(currentTimeUTC);
  const utcHour = utcDate.getUTCHours();
  const utcMin = utcDate.getUTCMinutes();

  // Convert to EST (approximate: EDT Mar-Nov = UTC-4, EST Nov-Mar = UTC-5)
  const month = utcDate.getUTCMonth();
  const estOffset = (month >= 2 && month <= 10) ? 4 : 5;
  let estHour = utcHour - estOffset;
  if (estHour < 0) estHour += 24;
  const estDecimal = estHour + utcMin / 60;

  // ── Crypto path: trades 24/7 with no session close (true 24/7 market) ──
  if (isCryptoPair(symbol)) {
    // Determine session quality by liquidity activity (same windows as forex
    // but never canTrade=false — crypto always has a market). Weekend quality
    // is lower but never blocked since BTC/ETH/etc. trade around the clock.
    let sessionQuality: CheckSessionFilterOutput["sessionQuality"];
    let inKillZone = false;
    let killZoneName: string | undefined;
    let currentSession: CheckSessionFilterOutput["currentSession"];

    if (estDecimal >= 8 && estDecimal < 12) {
      sessionQuality = "prime"; inKillZone = true; killZoneName = "us_open"; currentSession = "newyork";
    } else if (estDecimal >= 7 && estDecimal < 8) {
      sessionQuality = "prime"; inKillZone = true; killZoneName = "ny_open"; currentSession = "newyork";
    } else if (estDecimal >= 2 && estDecimal < 5) {
      sessionQuality = "prime"; inKillZone = true; killZoneName = "london_open"; currentSession = "london";
    } else if ((estDecimal >= 5 && estDecimal < 7) || (estDecimal >= 12 && estDecimal < 17)) {
      sessionQuality = "acceptable"; currentSession = "newyork";
    } else if (estDecimal >= 17 || estDecimal < 2) {
      sessionQuality = "low"; currentSession = "sydney";
    } else {
      sessionQuality = "acceptable"; currentSession = "tokyo";
    }

    return {
      canTrade: true,
      currentSession,
      inKillZone,
      killZoneName,
      inRolloverWindow: false,
      isWeekendClose: false,
      sessionQuality,
    };
  }

  // ── Forex path (unchanged) ──

  // Weekend check
  const day = tradingDay.toLowerCase();
  const isWeekendClose = day === "friday" && estDecimal >= 16; // Friday 4pm+ EST
  const isSunday = day === "sunday";
  const isSaturday = day === "saturday";

  if (isSaturday || isSunday || isWeekendClose) {
    return {
      canTrade: false,
      currentSession: "closed",
      inKillZone: false,
      inRolloverWindow: false,
      isWeekendClose: isWeekendClose || isSaturday || isSunday,
      sessionQuality: "dead",
      reason: isWeekendClose ? "Weekend close — no new entries after Friday 4pm EST" : "Market closed",
    };
  }

  // Friday afternoon restriction
  if (day === "friday" && estDecimal >= 14) {
    return {
      canTrade: false,
      currentSession: "newyork",
      inKillZone: false,
      inRolloverWindow: false,
      isWeekendClose: false,
      sessionQuality: "dead",
      reason: "Friday afternoon — block new entries after 2pm EST (weekend gap risk)",
    };
  }

  // Rollover window (4:55-5:05pm EST)
  const inRolloverWindow = estDecimal >= 16.917 && estDecimal <= 17.083;

  // Determine session and quality
  let currentSession: CheckSessionFilterOutput["currentSession"];
  let sessionQuality: CheckSessionFilterOutput["sessionQuality"];
  let inKillZone = false;
  let killZoneName: string | undefined;

  if (estDecimal >= 2 && estDecimal < 5) {
    // London open kill zone (PRIME)
    currentSession = "london";
    sessionQuality = "prime";
    inKillZone = true;
    killZoneName = "london_open";
  } else if (estDecimal >= 7 && estDecimal < 8) {
    // NY open (PRIME)
    currentSession = "newyork";
    sessionQuality = "prime";
    inKillZone = true;
    killZoneName = "ny_open";
  } else if (estDecimal >= 8 && estDecimal < 12) {
    // London-NY overlap (PRIME)
    currentSession = "newyork";
    sessionQuality = "prime";
    inKillZone = true;
    killZoneName = "london_ny_overlap";
  } else if (estDecimal >= 5 && estDecimal < 7) {
    // Mid London (acceptable)
    currentSession = "london";
    sessionQuality = "acceptable";
  } else if (estDecimal >= 12 && estDecimal < 14) {
    // Late NY (acceptable)
    currentSession = "newyork";
    sessionQuality = "acceptable";
  } else if (estDecimal >= 0 && estDecimal < 2) {
    // Tokyo-London overlap (low)
    currentSession = "tokyo";
    sessionQuality = "low";
  } else if (estDecimal >= 19 && estDecimal < 24) {
    // Tokyo (low for forex)
    currentSession = "tokyo";
    sessionQuality = "low";
  } else if (estDecimal >= 14 && estDecimal < 17) {
    // Late NY (dead)
    currentSession = "newyork";
    sessionQuality = "dead";
  } else {
    // Sydney/transition (dead)
    currentSession = estDecimal >= 17 || estDecimal < 19 ? "sydney" : "sydney";
    sessionQuality = "dead";
  }

  // Rollover override
  if (inRolloverWindow) {
    sessionQuality = "dead";
    inKillZone = false;
  }

  const canTrade = sessionQuality !== "dead" && !inRolloverWindow;

  let reason: string | undefined;
  if (!canTrade) {
    if (inRolloverWindow) reason = "Rollover window (4:55-5:05pm EST) — spreads spike 5-10x";
    else reason = `${sessionQuality} session quality — no edge in current window`;
  }

  return {
    canTrade,
    currentSession,
    inKillZone,
    killZoneName,
    inRolloverWindow,
    isWeekendClose: false,
    sessionQuality,
    reason,
  };
}

/**
 * B4. CheckNewsCalendar
 *
 * Hard rules:
 *   - High impact within ±30 min → BLOCK
 *   - Medium impact within ±15 min → BLOCK
 *   - Post-news: wait 15 min for volatility to settle
 */

export interface NewsEventInput {
  name: string;
  time: string;
  currency: string;
  impact: "high" | "medium" | "low";
}

export interface CheckNewsCalendarInput {
  symbol: string;
  currentTimeUTC: string;
  lookAheadMinutes: number;  // default: 30
  lookBehindMinutes: number; // default: 15
  events: NewsEventInput[];
}

export interface CheckNewsCalendarOutput {
  canTrade: boolean;
  events: Array<{
    name: string;
    time: string;
    currency: string;
    impact: "high" | "medium" | "low";
    minutesUntil: number;
    minutesSince: number;
  }>;
  nextHighImpact?: { name: string; minutesUntil: number };
  reason?: string;
}

export function checkNewsCalendar(input: CheckNewsCalendarInput): CheckNewsCalendarOutput {
  const {
    symbol,
    currentTimeUTC,
    lookAheadMinutes = 30,
    lookBehindMinutes = 15,
    events,
  } = input;

  const now = new Date(currentTimeUTC).getTime();

  // Filter events relevant to this symbol's currencies
  const symbolUpper = symbol.toUpperCase().replace(/[^A-Z]/g, "");
  const relevantCurrencies = extractCurrencies(symbolUpper);

  const processedEvents = events
    .filter(e => relevantCurrencies.includes(e.currency.toUpperCase()) || e.currency === "ALL")
    .map(e => {
      const eventTime = new Date(e.time).getTime();
      const diffMs = eventTime - now;
      const minutesUntil = diffMs / 60000;
      const minutesSince = -minutesUntil;
      return {
        name: e.name,
        time: e.time,
        currency: e.currency,
        impact: e.impact,
        minutesUntil: Math.round(minutesUntil * 10) / 10,
        minutesSince: Math.round(minutesSince * 10) / 10,
      };
    })
    .filter(e => e.minutesUntil <= lookAheadMinutes && e.minutesSince <= lookBehindMinutes);

  let canTrade = true;
  let reason: string | undefined;

  for (const event of processedEvents) {
    if (event.impact === "high" && Math.abs(event.minutesUntil) <= 30) {
      canTrade = false;
      reason = `High-impact event "${event.name}" in ${event.minutesUntil > 0 ? event.minutesUntil.toFixed(0) + " min" : Math.abs(event.minutesSince).toFixed(0) + " min ago"} — BLOCK`;
      break;
    }
    if (event.impact === "medium" && Math.abs(event.minutesUntil) <= 15) {
      canTrade = false;
      reason = `Medium-impact event "${event.name}" in ${event.minutesUntil > 0 ? event.minutesUntil.toFixed(0) + " min" : Math.abs(event.minutesSince).toFixed(0) + " min ago"} — BLOCK`;
      break;
    }
  }

  // Find next high-impact event
  const nextHigh = processedEvents
    .filter(e => e.impact === "high" && e.minutesUntil > 0)
    .sort((a, b) => a.minutesUntil - b.minutesUntil)[0];

  return {
    canTrade,
    events: processedEvents,
    nextHighImpact: nextHigh ? { name: nextHigh.name, minutesUntil: nextHigh.minutesUntil } : undefined,
    reason,
  };
}

function extractCurrencies(symbol: string): string[] {
  // EUR/USD → ["EUR", "USD"]
  if (symbol.length === 6) return [symbol.slice(0, 3), symbol.slice(3)];
  if (symbol.includes("XAU")) return ["XAU", "USD"];
  if (symbol.includes("BTC")) return ["BTC", "USD"];
  return [symbol.slice(0, 3), symbol.slice(3, 6)].filter(Boolean);
}
