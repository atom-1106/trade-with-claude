/**
 * FX/Crypto session classifier — derives a symbolic session phase + a
 * boolean "is this within ±2 minutes of a major session open" flag from
 * a UTC timestamp.
 *
 * Used by:
 *   - tick.ts → surfaces `session` block on `analyses.payload.deterministic`
 *     so the LLM has a typed field for "tokyo" / "london_open" / "ny_open"
 *     instead of inferring from rationales.
 *   - sessionGuards.ts → blocks new setups from arming inside the
 *     ±2-min window around 07:00 UTC (London open) and 12:30 UTC (NY open),
 *     unless the LLM explicitly opts in via `uncertaintyFlags:
 *     ["event_window_ok"]`.
 *
 * UTC throughout — DST is handled implicitly because the markets shift,
 * not the clock. Window calculations use minute-of-day arithmetic so
 * crossings of the hour boundary (e.g. 06:58 → 07:02) work correctly.
 */

export type SessionPhase =
  | "tokyo"
  | "london_premarket"
  | "london_open"
  | "london_main"
  | "ny_open"
  | "ny_main"
  | "closed";

export interface SessionBlock {
  phase: SessionPhase;
  /** UTC HH:MM of the call (handy for prompt logging). */
  utcHm: string;
  /** True iff within ±2 minutes of London open (07:00) or NY open (12:30). */
  isOpenWindow: boolean;
  /** Which open the window belongs to, if any. */
  openWindow: "london_open" | "ny_open" | null;
}

/** Major-session opens, in minutes from UTC midnight. */
const LONDON_OPEN_MIN = 7 * 60;       // 07:00 UTC
const NY_OPEN_MIN     = 12 * 60 + 30; // 12:30 UTC
const OPEN_WINDOW_MIN = 2;            // ±2 minutes

function minuteOfDay(ts: Date): number {
  return ts.getUTCHours() * 60 + ts.getUTCMinutes();
}

function inWindow(mod: number, center: number, half: number): boolean {
  // Tolerant to wrap-around at midnight, though our two centres don't wrap.
  const a = (mod - center + 1440) % 1440;
  const b = (center - mod + 1440) % 1440;
  return Math.min(a, b) <= half;
}

/**
 * Pure classifier — returns the session phase and the open-window flag.
 * No dependencies, safe to call from any module.
 */
export function classifySession(ts: Date = new Date()): SessionBlock {
  const mod = minuteOfDay(ts);
  const hh = String(ts.getUTCHours()).padStart(2, "0");
  const mm = String(ts.getUTCMinutes()).padStart(2, "0");

  const inLondonOpen = inWindow(mod, LONDON_OPEN_MIN, OPEN_WINDOW_MIN);
  const inNyOpen     = inWindow(mod, NY_OPEN_MIN,     OPEN_WINDOW_MIN);
  const openWindow: SessionBlock["openWindow"] = inLondonOpen
    ? "london_open"
    : inNyOpen
      ? "ny_open"
      : null;

  // Phase boundaries (UTC). These are coarse but match the way the agent
  // and the postmortem auditor reason about volatility regimes:
  //   00:00–05:59  tokyo
  //   06:00–06:58  london_premarket
  //   06:59–07:02  london_open    (overlaps the open window)
  //   07:03–12:27  london_main
  //   12:28–12:32  ny_open        (overlaps the open window)
  //   12:33–20:59  ny_main
  //   21:00–23:59  closed
  let phase: SessionPhase;
  if (mod < 6 * 60) phase = "tokyo";
  else if (mod < LONDON_OPEN_MIN - OPEN_WINDOW_MIN) phase = "london_premarket";
  else if (inLondonOpen) phase = "london_open";
  else if (mod < NY_OPEN_MIN - OPEN_WINDOW_MIN) phase = "london_main";
  else if (inNyOpen) phase = "ny_open";
  else if (mod < 21 * 60) phase = "ny_main";
  else phase = "closed";

  return {
    phase,
    utcHm: `${hh}:${mm}`,
    isOpenWindow: openWindow !== null,
    openWindow,
  };
}
