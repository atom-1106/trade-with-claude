/**
 * Zone-selection helper for step06 (Phase 6 D3, 2026-05-17).
 *
 * Picks the top-N zones the LLM will see, sorted by proximity-to-spot,
 * while reserving a minimum number of slots for order blocks so they
 * are never silently dropped when SR/SD zones crowd the head. Postmortem
 * #287 cited `ob_inventory_too_short` because the previous flat
 * `.slice(0, 10)` ate all OBs whenever other zones happened to be closer.
 *
 * Pure / deterministic / no I/O. Inputs are read-only.
 */

export interface ZoneWithBand {
  high?: number;
  low?: number;
  [key: string]: unknown;
}

export interface SelectZonesByProximityInput<T extends ZoneWithBand = ZoneWithBand> {
  /** Order-block zones (state.orderBlocks). */
  orderBlocks: T[];
  /** All other zones (SR + SD merged). */
  otherZones: T[];
  /** Current spot price; used for |midpoint - spot| distance. */
  currentPrice: number;
  /** Hard upper bound on total zones returned. */
  zoneLimit: number;
  /** Minimum number of OB slots reserved before merging the rest. */
  obMinReserved: number;
}

/** Midpoint distance to spot; bands with missing edges sort last. */
function zoneProximity(z: ZoneWithBand, spot: number): number {
  const hi = typeof z.high === "number" ? z.high : Number.NaN;
  const lo = typeof z.low === "number" ? z.low : Number.NaN;
  if (Number.isFinite(hi) && Number.isFinite(lo)) {
    return Math.abs((hi + lo) / 2 - spot);
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Returns up to `zoneLimit` zones in proximity-sorted order. Guarantees
 * the closest `min(obMinReserved, orderBlocks.length)` order blocks
 * survive the cap; remaining slots are filled by merging the rest of
 * orderBlocks and otherZones by proximity.
 */
export function selectZonesByProximity<T extends ZoneWithBand>(
  input: SelectZonesByProximityInput<T>,
): T[] {
  const { orderBlocks, otherZones, currentPrice, zoneLimit, obMinReserved } = input;
  if (zoneLimit <= 0) return [];
  const cmp = (a: T, b: T) =>
    zoneProximity(a, currentPrice) - zoneProximity(b, currentPrice);
  const obsSorted = [...orderBlocks].sort(cmp);
  const othersSorted = [...otherZones].sort(cmp);
  const reservedCount = Math.min(Math.max(0, obMinReserved), obsSorted.length, zoneLimit);
  const reserved = obsSorted.slice(0, reservedCount);
  const remainingSlots = Math.max(0, zoneLimit - reserved.length);
  if (remainingSlots === 0) return reserved;
  const rest = [
    ...obsSorted.slice(reservedCount),
    ...othersSorted,
  ].sort(cmp);
  return [...reserved, ...rest.slice(0, remainingSlots)];
}
