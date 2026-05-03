/**
 * Per-symbol pip size.
 *
 * 4-dp majors → 0.0001, JPY crosses → 0.01. Falls back to 0.0001 for any
 * symbol that looks neither. This is a trimmed version of the utils.ts
 * helper — kept separate so the critic modules don't reach into the
 * trading-agent runtime.
 */
export function pipSize(symbol: string | undefined | null): number {
  if (!symbol) return 0.0001;
  const s = symbol.toUpperCase();
  if (s.includes("JPY")) return 0.01;
  return 0.0001;
}

/** Convert a price-unit delta to pips for a given symbol. */
export function toPipsFor(symbol: string | undefined | null, priceDelta: number): number {
  return priceDelta / pipSize(symbol);
}
