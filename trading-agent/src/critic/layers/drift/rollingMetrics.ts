/**
 * Layer B — pro-grade rolling metrics (M6).
 *
 * Pure compute over a series of daily PnL values (typically pips). Every
 * function returns NaN-free numbers and short-circuits cleanly on empty
 * or constant input.
 *
 * Conventions:
 *   - `series` is in time order (oldest → newest).
 *   - Sharpe / Sortino are reported as **per-period** ratios — multiply
 *     by sqrt(periodsPerYear) at the call site to annualise.
 *   - Drawdown is computed on the cumulative-sum equity curve in pip
 *     units (i.e. additive, no compounding). This matches how a fixed-
 *     risk system is naturally evaluated.
 */

export interface RollingStats {
  n: number;
  mean: number;
  /** Sample standard deviation (n-1 denominator). */
  std: number;
  /** Downside deviation — std restricted to returns < 0. */
  downsideStd: number;
  /** Sum of all values (== final equity if equity starts at 0). */
  total: number;
  /** Maximum drawdown of the cumulative-sum equity curve, as a positive number. */
  maxDrawdown: number;
  /**
   * Ulcer Index — RMS of percent drawdowns from running peak. Computed
   * over the cumulative equity curve; the percentages use a baseline of
   * `max(peak, 1)` so a flat-zero curve doesn't divide by zero.
   */
  ulcerIndex: number;
  /** Length of the longest consecutive negative-return streak. */
  maxConsecutiveLosses: number;
  /** Per-period Sharpe (mean / std). 0 if std == 0. */
  sharpe: number;
  /** Per-period Sortino (mean / downsideStd). 0 if downsideStd == 0. */
  sortino: number;
  /** Calmar = total / maxDrawdown. 0 if maxDrawdown == 0. */
  calmar: number;
}

export const EMPTY_ROLLING: RollingStats = {
  n: 0, mean: 0, std: 0, downsideStd: 0, total: 0,
  maxDrawdown: 0, ulcerIndex: 0, maxConsecutiveLosses: 0,
  sharpe: 0, sortino: 0, calmar: 0,
};

export function rollingStats(series: ReadonlyArray<number>): RollingStats {
  const xs = series.filter(Number.isFinite);
  if (xs.length === 0) return EMPTY_ROLLING;

  const n = xs.length;
  const mean = xs.reduce((a, v) => a + v, 0) / n;
  const total = xs.reduce((a, v) => a + v, 0);

  let sqDev = 0;
  let dnSqDev = 0;
  let dnCount = 0;
  for (const v of xs) {
    sqDev += (v - mean) * (v - mean);
    if (v < 0) {
      dnSqDev += v * v; // mean of zero is the conventional MAR
      dnCount += 1;
    }
  }
  const std = n > 1 ? Math.sqrt(sqDev / (n - 1)) : 0;
  const downsideStd = dnCount > 0 ? Math.sqrt(dnSqDev / dnCount) : 0;

  // Equity curve, drawdown, ulcer
  let peak = 0;
  let equity = 0;
  let maxDd = 0;
  let ulcerSqSum = 0;
  for (const v of xs) {
    equity += v;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
    const denom = Math.max(Math.abs(peak), 1);
    const ddPct = (dd / denom) * 100;
    ulcerSqSum += ddPct * ddPct;
  }
  const ulcerIndex = Math.sqrt(ulcerSqSum / n);

  // Longest losing streak
  let cur = 0;
  let maxStreak = 0;
  for (const v of xs) {
    if (v < 0) { cur += 1; if (cur > maxStreak) maxStreak = cur; }
    else cur = 0;
  }

  const sharpe = std > 0 ? mean / std : 0;
  const sortino = downsideStd > 0 ? mean / downsideStd : 0;
  const calmar = maxDd > 0 ? total / maxDd : 0;

  return {
    n, mean, std, downsideStd, total,
    maxDrawdown: maxDd, ulcerIndex,
    maxConsecutiveLosses: maxStreak,
    sharpe, sortino, calmar,
  };
}

/**
 * Convenience: compute rolling stats over the most-recent `windowDays`
 * of a (day, value) series. The series may have gaps; we just take the
 * tail.
 */
export function tailWindow<T extends { day: string; value: number }>(
  series: ReadonlyArray<T>,
  windowDays: number,
): T[] {
  return series.slice().sort((a, b) => a.day.localeCompare(b.day)).slice(-windowDays);
}
