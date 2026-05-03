/**
 * Window Resolver — Combines profile + tool window config
 *
 * For each tool, determines how many candles to slice from the shared cache.
 *
 * - Profile defines: entry/HTF candle counts per timeframe
 * - ToolWindow defines: window category per tool
 * - Category map defines: how many candles each category means for each TF
 */

import { TradingProfile } from "./profiles.js";
import { TOOL_WINDOWS, WindowCategory } from "./toolWindows.js";

export interface WindowCategoryMap {
  [category: string]: number;
}

export interface WindowResolverConfig {
  entryTimeframe: string;
  entryCandleCount: number;
  htfTimeframes: string[];
  htfCandleCounts: Record<string, number>;
  categoryMap?: Partial<Record<WindowCategory, number>>;
}

// Default category sizes for entry TF
export const DEFAULT_CATEGORY_MAP: Record<WindowCategory, number> = {
  FULL: 300,
  STRUCTURE: 200,
  RECENT: 100,
  INDICATOR: 20,
  PATTERN: 5,
  NONE: 0,
};

/**
 * Given a tool name and profile, returns how many candles to use for that tool.
 */
export function resolveWindow(tool: string, profile: TradingProfile, categoryMap?: Partial<Record<WindowCategory, number>>): number {
  const cat: WindowCategory = TOOL_WINDOWS[tool] || "FULL";
  const map = { ...DEFAULT_CATEGORY_MAP, ...categoryMap };
  if (cat === "FULL") return profile.entryCandleCount;
  return Math.min(map[cat], profile.entryCandleCount);
}

/**
 * For HTF tools, returns how many candles to use for that TF
 */
export function resolveHTFWindow(tool: string, tf: string, profile: TradingProfile, categoryMap?: Partial<Record<WindowCategory, number>>): number {
  const cat: WindowCategory = TOOL_WINDOWS[tool] || "FULL";
  const map = { ...DEFAULT_CATEGORY_MAP, ...categoryMap };
  const max = profile.htfCandleCounts[tf] || 100;
  if (cat === "FULL") return max;
  return Math.min(map[cat], max);
}
