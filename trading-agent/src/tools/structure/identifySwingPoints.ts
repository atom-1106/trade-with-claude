/**
 * C1. IdentifySwingPoints
 *
 * The FOUNDATION of the entire system. Every tool downstream depends on correct
 * swing point identification. A swing high/low is a fractal point where price
 * reversed direction, confirmed by N candles on each side.
 *
 * A professional trader marks swings as the skeleton of the chart. Major swings
 * define the trend (their breaks = BOS/CHoCH). Minor swings are pullback structure.
 *
 * Uses the fractal method with configurable strength:
 *  - strength=2: sensitive, good for 5m entries (lots of noise)
 *  - strength=3: standard, good for 15m structure
 *  - strength=5: conservative, good for 1H trends
 *
 * Structure labels:
 *  HH = Higher High, HL = Higher Low (bullish structure)
 *  LH = Lower High, LL = Lower Low (bearish structure)
 *  EH = Equal High, EL = Equal Low (range/liquidity signature)
 */

import type { OHLC, SwingPoint, SwingType, SwingClassification, StructureLabel } from "../../types.js";
import { applyDecay } from "../../optimization/freshnessDecay.js";

export interface IdentifySwingPointsInput {
  candles: OHLC[];
  timeframe: string;
  strength: number;         // confirming candles each side (default: 3)
  classifySwingType: boolean; // tag as major/minor (default: true)
}

export interface IdentifySwingPointsOutput {
  swings: Array<SwingPoint & { age: number; freshnessWeight: number; role: 'actionable' | 'context' }>;
  majorSwings: Array<SwingPoint & { age: number; freshnessWeight: number; role: 'actionable' | 'context' }>;
  minorSwings: Array<SwingPoint & { age: number; freshnessWeight: number; role: 'actionable' | 'context' }>;
}

// Pip tolerance for "equal" high/low detection
const EQUAL_TOLERANCE_FACTOR = 0.0003; // 0.03% of price

export function identifySwingPoints(input: IdentifySwingPointsInput): IdentifySwingPointsOutput {
  const { candles, timeframe, classifySwingType = true } = input;
  const strength = Math.max(1, Math.min(input.strength ?? 3, 10));

  if (candles.length < strength * 2 + 1) {
    return { swings: [], majorSwings: [], minorSwings: [] };
  }

  // ──────────────────────────────────────────────────────────────────────
  // Step 1: Find raw fractal swing points
  // ──────────────────────────────────────────────────────────────────────
  const rawSwings: Array<{ type: SwingType; price: number; index: number; time: string; confirmedBy: number }> = [];

  for (let i = strength; i < candles.length - strength; i++) {
    const candle = candles[i];

    // Check swing high: candles[i].high >= all surrounding candles' highs
    let isSwingHigh = true;
    let highConfirmations = 0;
    for (let j = 1; j <= strength; j++) {
      if (candles[i - j].high > candle.high || candles[i + j].high > candle.high) {
        isSwingHigh = false;
        break;
      }
      if (candles[i - j].high < candle.high) highConfirmations++;
      if (candles[i + j].high < candle.high) highConfirmations++;
    }

    // Check swing low: candles[i].low <= all surrounding candles' lows
    let isSwingLow = true;
    let lowConfirmations = 0;
    for (let j = 1; j <= strength; j++) {
      if (candles[i - j].low < candle.low || candles[i + j].low < candle.low) {
        isSwingLow = false;
        break;
      }
      if (candles[i - j].low > candle.low) lowConfirmations++;
      if (candles[i + j].low > candle.low) lowConfirmations++;
    }

    if (isSwingHigh) {
      rawSwings.push({
        type: "swing_high",
        price: candle.high,
        index: i,
        time: candle.timestamp,
        confirmedBy: highConfirmations,
      });
    }

    if (isSwingLow) {
      rawSwings.push({
        type: "swing_low",
        price: candle.low,
        index: i,
        time: candle.timestamp,
        confirmedBy: lowConfirmations,
      });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Step 2: Remove duplicate swings that are too close together
  // Keep the more extreme one (highest high or lowest low)
  // ──────────────────────────────────────────────────────────────────────
  const filteredSwings = deduplicateSwings(rawSwings, strength);

  // ──────────────────────────────────────────────────────────────────────
  // Step 3: Label structure (HH, HL, LH, LL, EH, EL)
  // ──────────────────────────────────────────────────────────────────────
  const labeledSwings = labelStructure(filteredSwings, candles);

  // ──────────────────────────────────────────────────────────────────────
  // Step 4: Classify as major or minor
  //
  // Major swings = define the trend. Their break creates BOS/CHoCH.
  // Minor swings = within a pullback. Not trend-defining.
  //
  // Heuristic: A swing is major if:
  //   - It's at least 2x the average swing-to-swing distance
  //   - OR it held as a boundary for at least `strength * 2` candles
  //   - OR it created a structure label change (trend pivot)
  // ──────────────────────────────────────────────────────────────────────
  const classifiedSwings = classifySwingType
    ? classifyMajorMinor(labeledSwings, candles)
    : labeledSwings.map(s => ({ ...s, classification: "major" as SwingClassification }));

  const majorSwings = classifiedSwings.filter(s => s.classification === "major");
  const minorSwings = classifiedSwings.filter(s => s.classification === "minor");

  // Apply step decay — swings older than 100 candles become 'context', not 'actionable'
  const totalCandles = candles.length;
  const withAge = classifiedSwings.map(s => ({ ...s, age: totalCandles - s.index }));
  const decayed = applyDecay(withAge, { model: 'step', maxAge: totalCandles, steps: [50, 150] });
  const enriched = decayed.map(s => ({
    ...s,
    freshnessWeight: s.weight,
    role: (s.weight >= 0.7 ? 'actionable' : 'context') as 'actionable' | 'context',
  }));

  return {
    swings: enriched,
    majorSwings: enriched.filter(s => s.classification === "major"),
    minorSwings: enriched.filter(s => s.classification === "minor"),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal Helpers
// ─────────────────────────────────────────────────────────────────────────────

interface RawSwing {
  type: SwingType;
  price: number;
  index: number;
  time: string;
  confirmedBy: number;
}

/**
 * Remove swing points that are too close together.
 * When two highs (or two lows) are within `strength` candles of each other,
 * keep the more extreme one.
 */
function deduplicateSwings(swings: RawSwing[], strength: number): RawSwing[] {
  if (swings.length <= 1) return swings;

  const result: RawSwing[] = [];
  let i = 0;

  while (i < swings.length) {
    let best = swings[i];
    let j = i + 1;

    // Look ahead for same-type swings within proximity
    while (j < swings.length && swings[j].type === best.type && swings[j].index - best.index <= strength) {
      const candidate = swings[j];
      if (best.type === "swing_high" && candidate.price > best.price) {
        best = candidate;
      } else if (best.type === "swing_low" && candidate.price < best.price) {
        best = candidate;
      }
      j++;
    }

    result.push(best);
    i = j;
  }

  return result;
}

/**
 * Label each swing point with structure labels (HH, HL, LH, LL, EH, EL).
 * Compares each swing to the previous swing of the same type.
 */
function labelStructure(
  swings: RawSwing[],
  candles: OHLC[],
): Array<Omit<SwingPoint, "classification">> {
  const labeled: Array<Omit<SwingPoint, "classification">> = [];
  let lastHigh: RawSwing | null = null;
  let lastLow: RawSwing | null = null;

  for (const swing of swings) {
    let label: StructureLabel;

    if (swing.type === "swing_high") {
      if (!lastHigh) {
        label = "HH"; // First high, default
      } else {
        const tolerance = lastHigh.price * EQUAL_TOLERANCE_FACTOR;
        if (Math.abs(swing.price - lastHigh.price) <= tolerance) {
          label = "EH"; // Equal high (liquidity signature)
        } else if (swing.price > lastHigh.price) {
          label = "HH"; // Higher high
        } else {
          label = "LH"; // Lower high
        }
      }
      lastHigh = swing;
    } else {
      if (!lastLow) {
        label = "HL"; // First low, default
      } else {
        const tolerance = lastLow.price * EQUAL_TOLERANCE_FACTOR;
        if (Math.abs(swing.price - lastLow.price) <= tolerance) {
          label = "EL"; // Equal low (liquidity signature)
        } else if (swing.price > lastLow.price) {
          label = "HL"; // Higher low
        } else {
          label = "LL"; // Lower low
        }
      }
      lastLow = swing;
    }

    labeled.push({
      type: swing.type,
      structureLabel: label,
      price: swing.price,
      index: swing.index,
      time: swing.time,
      strength: swing.confirmedBy,
    });
  }

  return labeled;
}

/**
 * Classify swings as major or minor.
 *
 * A swing is MAJOR when:
 * 1. The distance from the previous swing of the OPPOSITE type is >= 1.5x the
 *    average swing-to-swing distance (it created a significant move).
 * 2. It represents a structure shift (e.g., first LH after HH sequence).
 * 3. It held as a boundary for a significant number of candles.
 *
 * Everything else is MINOR (pullback noise).
 */
function classifyMajorMinor(
  swings: Array<Omit<SwingPoint, "classification">>,
  candles: OHLC[],
): SwingPoint[] {
  if (swings.length < 3) {
    return swings.map(s => ({ ...s, classification: "major" as SwingClassification }));
  }

  // Calculate average swing-to-swing price distance
  const distances: number[] = [];
  for (let i = 1; i < swings.length; i++) {
    distances.push(Math.abs(swings[i].price - swings[i - 1].price));
  }
  const avgSwingDistance = distances.length > 0
    ? distances.reduce((a, b) => a + b, 0) / distances.length
    : 0;

  // Calculate average swing-to-swing candle distance
  const candleDistances: number[] = [];
  for (let i = 1; i < swings.length; i++) {
    candleDistances.push(swings[i].index - swings[i - 1].index);
  }
  const avgCandleDistance = candleDistances.length > 0
    ? candleDistances.reduce((a, b) => a + b, 0) / candleDistances.length
    : 0;

  const result: SwingPoint[] = [];
  let prevStructureSequence: StructureLabel[] = [];

  for (let i = 0; i < swings.length; i++) {
    const swing = swings[i];
    let classification: SwingClassification = "minor";

    // Criterion 1: Significant price move from previous opposite swing
    const prevOppIdx = findPreviousOpposite(swings, i);
    if (prevOppIdx >= 0) {
      const dist = Math.abs(swing.price - swings[prevOppIdx].price);
      if (dist >= avgSwingDistance * 1.5) {
        classification = "major";
      }
    }

    // Criterion 2: Structure shift detection
    // If this is the first LH after a sequence of HHs, or first HL after LLs,
    // it represents a potential trend change — always major
    if (isStructureShift(swing.structureLabel, prevStructureSequence)) {
      classification = "major";
    }

    // Criterion 3: Time in play — if this swing held for longer than average
    if (i < swings.length - 1) {
      const holdDuration = swings[i + 1].index - swing.index;
      if (holdDuration >= avgCandleDistance * 2) {
        classification = "major";
      }
    }

    // First and last swings are always major (trend boundaries)
    if (i <= 1 || i >= swings.length - 2) {
      classification = "major";
    }

    prevStructureSequence.push(swing.structureLabel);
    if (prevStructureSequence.length > 6) prevStructureSequence.shift();

    result.push({ ...swing, classification });
  }

  return result;
}

/**
 * Find the index of the previous swing of the opposite type.
 */
function findPreviousOpposite(
  swings: Array<Omit<SwingPoint, "classification">>,
  currentIdx: number,
): number {
  const currentType = swings[currentIdx].type;
  for (let i = currentIdx - 1; i >= 0; i--) {
    if (swings[i].type !== currentType) return i;
  }
  return -1;
}

/**
 * Detect if a new structure label represents a shift from the recent pattern.
 * E.g., first "LH" after a sequence of "HH" → bullish to bearish shift.
 */
function isStructureShift(
  label: StructureLabel,
  recentLabels: StructureLabel[],
): boolean {
  if (recentLabels.length < 2) return false;

  // Look at the last 4 labels of the same type (highs or lows)
  const isHighLabel = ["HH", "LH", "EH"].includes(label);
  const sameType = recentLabels.filter(l =>
    isHighLabel
      ? ["HH", "LH", "EH"].includes(l)
      : ["HL", "LL", "EL"].includes(l),
  );

  if (sameType.length < 2) return false;

  // If previous same-type labels were all bullish and this is bearish (or vice versa)
  const allBullish = sameType.every(l => l === "HH" || l === "HL");
  const allBearish = sameType.every(l => l === "LH" || l === "LL");

  if (allBullish && (label === "LH" || label === "LL")) return true;
  if (allBearish && (label === "HH" || label === "HL")) return true;

  return false;
}
