/**
 * Layer B — EWMA drift detector (pure).
 *
 * Given a time-ordered series of daily metric values, compute an
 * exponentially-weighted mean + variance as a baseline, compare the most
 * recent day to that baseline, and flag drift when |z| exceeds a
 * threshold.
 *
 * The detector is completely pure: callers are responsible for loading
 * and ordering the series (usually from `critic_metrics`).
 *
 * Algorithm:
 *   - alpha ∈ (0, 1]: smoothing factor. Higher = faster decay, less memory.
 *   - Walk the baseline portion of the series oldest → newest, updating:
 *       mean_t  = alpha * x_t + (1-alpha) * mean_{t-1}
 *       var_t   = alpha * (x_t - mean_{t-1})^2 + (1-alpha) * var_{t-1}
 *   - The latest day is scored as (latest - baselineMean) / sqrt(baselineVar).
 *   - Drift fires when |z| ≥ zThreshold AND baseline has ≥ minBaselineN points.
 */

export interface DriftPoint {
  /** ISO date (yyyy-mm-dd). */
  day: string;
  value: number;
  /** Sample count backing the value. Used as a gate — small n → skip. */
  n: number;
}

export interface DriftOptions {
  /** Default 0.3. */
  alpha?: number;
  /** Default 30 (days in the baseline portion). */
  minBaselineN?: number;
  /** Default 2.5. */
  zThreshold?: number;
  /**
   * Minimum bucket-sample size per day to include. Days with fewer than
   * this many samples are dropped (prevents a sparse day from dominating
   * EWMA variance). Default 5.
   */
  minDailyN?: number;
}

export interface DriftResult {
  /** Day that was scored (latest). */
  day: string;
  latest: number;
  baselineMean: number;
  baselineStd: number;
  zScore: number;
  drifted: boolean;
  /** "up" / "down" when drifted; undefined otherwise. */
  direction?: "up" | "down";
  /** Count of points used to build the baseline (excludes latest). */
  baselineN: number;
  /** Set when we short-circuited (no drift decision possible). */
  reason?: "insufficient-baseline" | "empty-series";
}

export function detectDrift(series: DriftPoint[], opts: DriftOptions = {}): DriftResult {
  const alpha = opts.alpha ?? 0.3;
  const minBaselineN = opts.minBaselineN ?? 30;
  const zThreshold = opts.zThreshold ?? 2.5;
  const minDailyN = opts.minDailyN ?? 5;

  const filtered = series
    .filter((p) => p.n >= minDailyN && Number.isFinite(p.value))
    .slice()
    .sort((a, b) => a.day.localeCompare(b.day));

  if (filtered.length === 0) {
    return {
      day: "", latest: 0, baselineMean: 0, baselineStd: 0,
      zScore: 0, drifted: false, baselineN: 0, reason: "empty-series",
    };
  }

  const latest = filtered[filtered.length - 1];
  const baseline = filtered.slice(0, -1);

  if (baseline.length < minBaselineN) {
    return {
      day: latest.day, latest: latest.value,
      baselineMean: 0, baselineStd: 0, zScore: 0,
      drifted: false, baselineN: baseline.length, reason: "insufficient-baseline",
    };
  }

  // Seed with the first baseline observation to avoid a zero mean that
  // would otherwise inflate the first variance term.
  let mean = baseline[0].value;
  let variance = 0;
  for (let i = 1; i < baseline.length; i++) {
    const x = baseline[i].value;
    const prevMean = mean;
    mean = alpha * x + (1 - alpha) * prevMean;
    variance = alpha * (x - prevMean) * (x - prevMean) + (1 - alpha) * variance;
  }

  const std = Math.sqrt(variance);
  // Avoid divide-by-zero: if the baseline is a flat line, any deviation is
  // infinite. Use a tiny epsilon so we still produce a comparable z-score
  // but cap at a large value so downstream doesn't overflow.
  const safeStd = std < 1e-9 ? 1e-9 : std;
  const z = (latest.value - mean) / safeStd;
  const absZ = Math.abs(z);
  const drifted = absZ >= zThreshold;

  return {
    day: latest.day,
    latest: latest.value,
    baselineMean: mean,
    baselineStd: std,
    zScore: z,
    drifted,
    direction: drifted ? (z > 0 ? "up" : "down") : undefined,
    baselineN: baseline.length,
  };
}
