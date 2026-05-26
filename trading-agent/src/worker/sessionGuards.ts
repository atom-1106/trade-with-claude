/**
 * Session-open lockout guard (P0-5, 2026-05-14 forensics).
 *
 * Forensic finding: setups armed within ±2 minutes of London (07:00 UTC) or
 * NY (12:30 UTC) opens disproportionately blow stops on the open spike.
 * This module exposes a pure check that the persistence layer calls before
 * `insertSetup` to reject those rows with reason `session_open_lockout`,
 * unless the LLM explicitly flags `event_window_ok` in its uncertaintyFlags.
 */
import { classifySession } from "./sessionClassifier.js";

export interface SessionLockoutDecision {
  blocked: boolean;
  /** Window name when blocked, else null. */
  window: "london_open" | "ny_open" | null;
  /** Human-readable rejection message. */
  message: string;
  /** Minutes remaining until the lockout window ends. Null when not blocked.
   *  Surfaced in M8_ProposeSetup's reject context so the agent can
   *  reschedule its expiry rather than re-propose immediately. */
  minutesUntilUnlock: number | null;
}

/**
 * Decide whether to block an armed setup based on the current UTC time.
 * Override flag: callers pass `eventWindowOk = true` (derived from the
 * envelope's uncertaintyFlags) to allow the LLM to bypass on news days.
 */
export function evaluateSessionLockout(
  ts: Date,
  eventWindowOk: boolean,
): SessionLockoutDecision {
  const session = classifySession(ts);
  if (!session.isOpenWindow || !session.openWindow) {
    return { blocked: false, window: null, message: "", minutesUntilUnlock: null };
  }
  if (eventWindowOk) {
    return { blocked: false, window: session.openWindow, message: "override:event_window_ok", minutesUntilUnlock: null };
  }
  // Window centres are 07:00 (London) / 12:30 (NY) UTC with ±2-minute
  // half-width. Unlock = the next minute that exits the window.
  const center = session.openWindow === "london_open" ? 7 * 60 : 12 * 60 + 30;
  const mod = ts.getUTCHours() * 60 + ts.getUTCMinutes();
  // When mod <= center we're in the pre-centre half (unlock at center+2+1);
  // when mod > center we're in the post-centre half (unlock at center+2+1).
  // Either way: minutes until (center+2) clears, rounded up to at least 1.
  const minutesUntilUnlock = Math.max(1, (center + 2) - mod + 1);
  return {
    blocked: true,
    window: session.openWindow,
    message:
      `session_open_lockout: armed within +/-2 min of ${session.openWindow} ` +
      `(${session.utcHm} UTC). Set uncertaintyFlags=["event_window_ok"] to override.`,
    minutesUntilUnlock,
  };
}
