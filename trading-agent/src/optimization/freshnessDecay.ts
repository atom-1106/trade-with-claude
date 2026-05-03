/**
 * Freshness Decay — Per-tool weighting of old data
 *
 * Each tool can call `applyDecay(array, options)` to weight old candles/zones.
 *
 * Decay models:
 *   - linear: weight = 1 - (age / maxAge) * factor
 *   - exponential: weight = exp(-age / halflife)
 *   - step: weight = 1.0 (fresh), 0.7 (tested), 0.3 (old)
 *
 * Example usage:
 *   applyDecay(zones, { model: 'linear', maxAge: 300, factor: 0.7 })
 */

export type DecayModel = 'linear' | 'exponential' | 'step';

export interface DecayOptions {
  model: DecayModel;
  maxAge: number;
  factor?: number;    // for linear
  halflife?: number;  // for exponential
  steps?: number[];   // for step
}

export function applyDecay<T extends { age: number }>(arr: T[], options: DecayOptions): Array<T & { weight: number }> {
  return arr.map((item) => {
    let weight = 1.0;
    const age = item.age;
    if (options.model === 'linear') {
      weight = 1 - (age / options.maxAge) * (options.factor ?? 0.7);
      if (weight < 0) weight = 0;
    } else if (options.model === 'exponential') {
      weight = Math.exp(-age / (options.halflife ?? 100));
    } else if (options.model === 'step') {
      if (age < (options.steps?.[0] ?? 50)) weight = 1.0;
      else if (age < (options.steps?.[1] ?? 150)) weight = 0.7;
      else weight = 0.3;
    }
    return { ...item, weight: +weight.toFixed(3) };
  });
}
