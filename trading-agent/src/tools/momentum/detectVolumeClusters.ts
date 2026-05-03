/**
 * F4. DetectVolumeClusters — Volume profile lite (POC, Value Area)
 *
 * Identifies price levels where the most volume was traded.
 * High Volume Nodes = price congests. Low Volume Nodes = price rushes through.
 */

import { OHLC } from "../../types.js";

export interface DetectVolumeClustersInput {
  candles: OHLC[];
  symbol: string;
  resolution?: number; // price buckets in pips (default: 5)
}

export interface DetectVolumeClustersOutput {
  pointOfControl: number; // highest volume price
  valueAreaHigh: number;
  valueAreaLow: number;
  highVolumeNodes: Array<{ price: number; volume: number }>;
  lowVolumeNodes: Array<{ price: number; volume: number }>;
}

export function detectVolumeClusters(input: DetectVolumeClustersInput): DetectVolumeClustersOutput {
  const { candles, symbol, resolution = 5 } = input;

  if (candles.length === 0) {
    return {
      pointOfControl: 0, valueAreaHigh: 0, valueAreaLow: 0,
      highVolumeNodes: [], lowVolumeNodes: [],
    };
  }

  const pipSize = getPipSize(symbol);
  const bucketSize = resolution * pipSize;

  // Build volume profile
  const minPrice = Math.min(...candles.map(c => c.low));
  const maxPrice = Math.max(...candles.map(c => c.high));
  const buckets: Map<number, number> = new Map();

  for (const c of candles) {
    const low = Math.floor(c.low / bucketSize) * bucketSize;
    const high = Math.ceil(c.high / bucketSize) * bucketSize;
    const numBuckets = Math.max(1, Math.round((high - low) / bucketSize));
    const volumePerBucket = c.volume / numBuckets;

    for (let price = low; price <= high; price += bucketSize) {
      const key = Math.round(price / bucketSize) * bucketSize;
      buckets.set(key, (buckets.get(key) || 0) + volumePerBucket);
    }
  }

  // Find POC (Point of Control)
  let pocPrice = 0;
  let pocVolume = 0;
  const entries: Array<{ price: number; volume: number }> = [];

  for (const [price, volume] of buckets) {
    entries.push({ price, volume });
    if (volume > pocVolume) {
      pocVolume = volume;
      pocPrice = price;
    }
  }

  entries.sort((a, b) => a.price - b.price);

  // Calculate Value Area (70% of total volume around POC)
  const totalVolume = entries.reduce((s, e) => s + e.volume, 0);
  const targetVolume = totalVolume * 0.7;

  // Expand outward from POC
  const pocIdx = entries.findIndex(e => e.price === pocPrice);
  let vaLow = pocIdx;
  let vaHigh = pocIdx;
  let vaVolume = entries[pocIdx]?.volume || 0;

  while (vaVolume < targetVolume && (vaLow > 0 || vaHigh < entries.length - 1)) {
    const addLow = vaLow > 0 ? entries[vaLow - 1].volume : 0;
    const addHigh = vaHigh < entries.length - 1 ? entries[vaHigh + 1].volume : 0;

    if (addLow >= addHigh && vaLow > 0) {
      vaLow--;
      vaVolume += entries[vaLow].volume;
    } else if (vaHigh < entries.length - 1) {
      vaHigh++;
      vaVolume += entries[vaHigh].volume;
    } else {
      break;
    }
  }

  const valueAreaLow = entries[vaLow]?.price || minPrice;
  const valueAreaHigh = entries[vaHigh]?.price || maxPrice;

  // High and low volume nodes
  const avgBucketVolume = totalVolume / entries.length;
  const highVolumeNodes = entries
    .filter(e => e.volume > avgBucketVolume * 1.5)
    .sort((a, b) => b.volume - a.volume)
    .slice(0, 5);

  const lowVolumeNodes = entries
    .filter(e => e.volume < avgBucketVolume * 0.5 && e.volume > 0)
    .sort((a, b) => a.volume - b.volume)
    .slice(0, 5);

  return {
    pointOfControl: pocPrice,
    valueAreaHigh,
    valueAreaLow,
    highVolumeNodes,
    lowVolumeNodes,
  };
}

function getPipSize(symbol: string): number {
  const s = symbol.toUpperCase();
  if (s.includes("JPY")) return 0.01;
  if (s.includes("XAU")) return 0.1;
  return 0.0001;
}
