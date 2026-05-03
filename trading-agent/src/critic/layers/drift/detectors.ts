/**
 * Layer B — additional drift detectors (pure).
 *
 * Complements `ewma.ts` with three classical statistical detectors that
 * each catch a different shape of regime change:
 *
 *   - PSI (Population Stability Index) — distribution shift between two
 *     samples. Bins into deciles by default, returns a single scalar
 *     where < 0.1 = stable, 0.1–0.25 = warning, ≥ 0.25 = drift.
 *   - KS (Kolmogorov–Smirnov, two-sample) — non-parametric, sensitive to
 *     any shape change. Returns the supremum statistic D and an
 *     asymptotic p-value.
 *   - CUSUM (cumulative sum) — slow-drift detector. Tracks the running
 *     sum of (x - target - k) on each side; alarms when the sum exceeds
 *     a decision interval h. Returns the alarming side, the run length,
 *     and the final S+ / S- values.
 *
 * Plus two confidence helpers used everywhere we report rates:
 *   - wilsonInterval(s, n)  → 95 % score interval on a binomial proportion.
 *   - betaShrink(s, n)      → posterior mean under a Beta(α, β) prior.
 *     Default Beta(2, 2) — uninformative-but-bounded; pulls extreme
 *     small-sample rates toward 0.5.
 *
 * Every function in this file is total (no throws on degenerate input)
 * and deterministic. Numerical edge cases are documented inline.
 */

// ─────────────────────────────────────────────────────────────────── PSI

export interface PsiOptions {
  /** Number of equal-frequency bins computed from the baseline. Default 10. */
  bins?: number;
  /**
   * Floor added to each bin proportion before taking log, to keep the
   * statistic finite when a bin is empty in either sample. Default 1e-6.
   */
  epsilon?: number;
}

export interface PsiResult {
  psi: number;
  bins: number;
  /** Threshold buckets per the standard convention. */
  band: "stable" | "warning" | "drift";
  /** Reason field on degenerate inputs (returns 0 PSI). */
  reason?: "empty-baseline" | "empty-current" | "constant-baseline";
}

export function psi(
  baseline: ReadonlyArray<number>,
  current: ReadonlyArray<number>,
  opts: PsiOptions = {},
): PsiResult {
  const bins = Math.max(2, opts.bins ?? 10);
  const eps = opts.epsilon ?? 1e-6;

  const base = baseline.filter(Number.isFinite).slice().sort((a, b) => a - b);
  const cur = current.filter(Number.isFinite);

  if (base.length === 0) return { psi: 0, bins, band: "stable", reason: "empty-baseline" };
  if (cur.length === 0)  return { psi: 0, bins, band: "stable", reason: "empty-current" };

  // Equal-frequency cut points from the baseline. If the baseline has
  // fewer points than bins or is constant, fall back to a single-bin
  // statistic which always returns 0 (no shift detectable).
  if (base[0] === base[base.length - 1]) {
    return { psi: 0, bins, band: "stable", reason: "constant-baseline" };
  }
  const edges: number[] = [];
  for (let i = 1; i < bins; i++) {
    const idx = Math.floor((i / bins) * base.length);
    edges.push(base[Math.min(idx, base.length - 1)]);
  }

  const baseCounts = countByBin(base, edges);
  const curCounts = countByBin(cur, edges);

  let total = 0;
  for (let i = 0; i < bins; i++) {
    const pB = baseCounts[i] / base.length + eps;
    const pC = curCounts[i] / cur.length + eps;
    total += (pC - pB) * Math.log(pC / pB);
  }

  const psiVal = total;
  const band: PsiResult["band"] =
    psiVal < 0.1 ? "stable" : psiVal < 0.25 ? "warning" : "drift";
  return { psi: psiVal, bins, band };
}

function countByBin(values: ReadonlyArray<number>, edges: ReadonlyArray<number>): number[] {
  const counts = new Array(edges.length + 1).fill(0);
  for (const v of values) {
    let placed = false;
    for (let i = 0; i < edges.length; i++) {
      if (v < edges[i]) { counts[i] += 1; placed = true; break; }
    }
    if (!placed) counts[counts.length - 1] += 1;
  }
  return counts;
}

// ─────────────────────────────────────────────────────────────────── KS

export interface KsResult {
  /** The supremum statistic D. */
  d: number;
  /** Two-sided asymptotic p-value (Smirnov approximation). */
  pValue: number;
  /** Whether D exceeds the asymptotic 0.05 critical value. */
  significant: boolean;
  reason?: "empty-baseline" | "empty-current";
}

/**
 * Two-sample Kolmogorov–Smirnov test. O((n+m) log(n+m)).
 *
 * The asymptotic p-value uses the standard series:
 *     P(D > d) ≈ 2 Σ (-1)^{j-1} exp(-2 j² λ²),  λ = √((nm)/(n+m)) d
 * truncated at j = 100 which is overkill for any practical λ.
 */
export function ks(
  baseline: ReadonlyArray<number>,
  current: ReadonlyArray<number>,
): KsResult {
  const a = baseline.filter(Number.isFinite).slice().sort((x, y) => x - y);
  const b = current.filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (a.length === 0) return { d: 0, pValue: 1, significant: false, reason: "empty-baseline" };
  if (b.length === 0) return { d: 0, pValue: 1, significant: false, reason: "empty-current" };

  let i = 0, j = 0, d = 0;
  const n = a.length, m = b.length;
  while (i < n && j < m) {
    if (a[i] <= b[j]) i += 1;
    else j += 1;
    const cdfA = i / n;
    const cdfB = j / m;
    const diff = Math.abs(cdfA - cdfB);
    if (diff > d) d = diff;
  }

  const en = Math.sqrt((n * m) / (n + m));
  const lambda = (en + 0.12 + 0.11 / en) * d;
  let p = 0;
  let sign = 1;
  for (let k = 1; k <= 100; k++) {
    const term = sign * Math.exp(-2 * k * k * lambda * lambda);
    p += term;
    sign = -sign;
    if (Math.abs(term) < 1e-12) break;
  }
  p = Math.max(0, Math.min(1, 2 * p));

  // Asymptotic 0.05 critical value: 1.358 * sqrt((n+m)/(n*m))
  const crit = 1.358 * Math.sqrt((n + m) / (n * m));
  return { d, pValue: p, significant: d > crit };
}

// ─────────────────────────────────────────────────────────────────── CUSUM

export interface CusumOptions {
  /** Reference value (typically the in-control mean). Default = mean(series). */
  target?: number;
  /**
   * Allowance ("slack") k, in units of σ. Standard choice is half the
   * smallest shift you want to detect. Default 0.5σ.
   */
  k?: number;
  /**
   * Decision interval h, in units of σ. Standard ARL-balanced choice is
   * 4–5σ. Default 5σ.
   */
  h?: number;
  /**
   * Override the σ estimate. Default uses sample std of the series.
   * Useful when σ is known from a prior calibration window.
   */
  sigma?: number;
}

export interface CusumResult {
  /** Whether either side breached the decision interval. */
  drifted: boolean;
  /** Which side breached first. */
  side?: "up" | "down";
  /** Number of points scanned before the breach (1-indexed). */
  runLength?: number;
  /** Final positive accumulator. */
  sPlus: number;
  /** Final negative accumulator (reported as a positive magnitude). */
  sMinus: number;
  reason?: "empty-series" | "constant-series";
}

export function cusum(series: ReadonlyArray<number>, opts: CusumOptions = {}): CusumResult {
  const xs = series.filter(Number.isFinite);
  if (xs.length === 0) {
    return { drifted: false, sPlus: 0, sMinus: 0, reason: "empty-series" };
  }
  const mean = opts.target ?? xs.reduce((a, v) => a + v, 0) / xs.length;
  const sigma = opts.sigma ?? sampleStd(xs);
  if (sigma <= 0 || !Number.isFinite(sigma)) {
    return { drifted: false, sPlus: 0, sMinus: 0, reason: "constant-series" };
  }
  const k = (opts.k ?? 0.5) * sigma;
  const h = (opts.h ?? 5) * sigma;

  let sPlus = 0;
  let sMinus = 0;
  let drifted = false;
  let side: "up" | "down" | undefined;
  let runLength: number | undefined;
  for (let i = 0; i < xs.length; i++) {
    const dev = xs[i] - mean;
    sPlus = Math.max(0, sPlus + dev - k);
    sMinus = Math.max(0, sMinus - dev - k);
    if (!drifted && sPlus > h) { drifted = true; side = "up"; runLength = i + 1; }
    if (!drifted && sMinus > h) { drifted = true; side = "down"; runLength = i + 1; }
  }
  return { drifted, side, runLength, sPlus, sMinus };
}

function sampleStd(xs: ReadonlyArray<number>): number {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, v) => a + v, 0) / xs.length;
  let s = 0;
  for (const v of xs) s += (v - m) * (v - m);
  return Math.sqrt(s / (xs.length - 1));
}

// ─────────────────────────────────────────────────────────────────── intervals

export interface WilsonInterval {
  /** Observed proportion s/n (0 when n=0). */
  point: number;
  /** Lower bound of the Wilson score interval. */
  lo: number;
  /** Upper bound of the Wilson score interval. */
  hi: number;
  /** z-quantile used. */
  z: number;
}

/**
 * Wilson score interval for a binomial proportion. More accurate than the
 * normal-approximation Wald interval, especially at small n and rates near
 * 0 or 1. Default z=1.96 (≈ 95% two-sided).
 */
export function wilsonInterval(successes: number, n: number, z = 1.96): WilsonInterval {
  if (n <= 0) return { point: 0, lo: 0, hi: 0, z };
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return {
    point: p,
    lo: Math.max(0, center - margin),
    hi: Math.min(1, center + margin),
    z,
  };
}

/**
 * Posterior mean of a Beta(α + s, β + n - s) distribution. With the
 * default Beta(2, 2) prior this nudges any rate toward 0.5 by an effective
 * 4 pseudo-observations — perfect for damping noisy small-bucket rates
 * before downstream comparison.
 */
export function betaShrink(successes: number, n: number, alpha = 2, beta = 2): number {
  return (successes + alpha) / (n + alpha + beta);
}
