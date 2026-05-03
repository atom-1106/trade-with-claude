/**
 * Pure helpers that translate the live `PipelineResult` + `PipelineConfig`
 * into the prompt's `ReasoningContext` building blocks.
 *
 * Kept pure (no I/O, no globals) so they're trivially testable. The live
 * worker calls them once per tick; tests call them with hand-crafted
 * fixtures.
 *
 * Three exports:
 *   - snapshotAccount(config)   → AccountState
 *   - snapshotBreakers(state)   → BreakerState[]
 *   - collectEvidence(result)   → EvidenceRef[]
 */

import type { PipelineConfig, PipelineResult, PipelineState } from "../workflow/types.js";
import type { AccountState, BreakerState, EvidenceRef } from "../prompts/tradingAgent.user.js";

// ── Account ────────────────────────────────────────────────────────────

/**
 * Project the parts of `PipelineConfig` the prompt actually consumes.
 * The config is the source of truth for account state today (it's where
 * tick.ts hardcodes balance/PnL etc.). When a real account-state service
 * lands, this is the only function that needs to change.
 */
export function snapshotAccount(config: PipelineConfig): AccountState {
  // PipelineConfig has these fields but typed loosely; read defensively.
  const c = config as unknown as Record<string, unknown>;
  return {
    equity:             readNumber(c.accountBalance, 0),
    balance:            readNumber(c.accountBalance, 0),
    openPositions:      Array.isArray(c.openPositions) ? (c.openPositions as unknown[]).length : 0,
    dailyPnlPct:        readNumber(c.dailyPnLPercent, 0),
    weeklyPnlPct:       readNumber(c.weeklyPnLPercent, 0),
    consecutiveLosses:  countConsecutiveLosses(c.recentTrades),
  };
}

// ── Breakers ───────────────────────────────────────────────────────────

/**
 * Map the four pre-flight tool outputs (step 2) into canonical B1-B4
 * envelope shape. Names B1-B4 must stay stable: the prompt cites them
 * verbatim and the schema validator pairs reasons↔ids.
 */
export function snapshotBreakers(state: PipelineState): BreakerState[] {
  const s = state as unknown as Record<string, unknown>;
  const dd = s.drawdownResult as Record<string, unknown> | undefined;
  const cl = s.consecutiveLossesResult as Record<string, unknown> | undefined;
  const ses = s.sessionResult as Record<string, unknown> | undefined;
  const news = s.newsResult as Record<string, unknown> | undefined;

  return [
    {
      id: "B1",
      tripped: trippedFrom(dd?.canTrade, state.drawdownOk),
      reason: typeof dd?.reason === "string" ? dd.reason : undefined,
    },
    {
      id: "B2",
      tripped: trippedFrom(cl?.canTrade, state.consecutiveLossesOk),
      reason:
        typeof cl?.reason === "string" ? cl.reason :
        typeof cl?.recommendation === "string" ? `recommendation: ${cl.recommendation}` :
        undefined,
    },
    {
      id: "B3",
      tripped: trippedFrom(ses?.canTrade, state.inSession),
      reason:
        typeof ses?.reason === "string" ? ses.reason :
        typeof ses?.sessionQuality === "string" ? `session: ${ses.sessionQuality}` :
        undefined,
    },
    {
      id: "B4",
      tripped: trippedFrom(news?.canTrade, state.noNews),
      reason: typeof news?.reason === "string" ? news.reason : undefined,
    },
  ];
}

// ── Evidence ───────────────────────────────────────────────────────────

/**
 * Walk the pipeline result and turn its key intermediate outputs into
 * stable evidence refs the LLM can cite. Every id follows the regex
 * /^[a-z_]+:[A-Za-z0-9_.-]+$/ enforced by the agent envelope schema.
 *
 * Stable ordering is important — tests compare deterministically.
 */
export function collectEvidence(result: PipelineResult): EvidenceRef[] {
  const refs: EvidenceRef[] = [];
  const state = result.state;
  const summary = result.summary;

  // Pipeline-level
  refs.push({
    kind: "pipeline",
    id: "verdict",
    summary: `Pipeline finalVerdict=${result.finalVerdict}${result.abortReason ? ` (${result.abortReason})` : ""}`,
  });
  if (result.abortReason) {
    refs.push({ kind: "pipeline", id: "abortReason", summary: result.abortReason });
  }

  // Trends
  const trend = state.trend as Record<string, unknown> | undefined;
  if (trend) {
    refs.push({
      kind: "trend",
      id: result.timeframe,
      summary: trendSummary(trend),
      data: pickKnown(trend, ["direction", "maturity", "strength", "structure"]),
    });
  }
  const htfBias = state.htfBias as Record<string, unknown> | undefined;
  if (htfBias) {
    refs.push({
      kind: "trend",
      id: "htf",
      summary: `HTF bias ${String(htfBias.combined ?? htfBias.direction ?? htfBias.bias ?? "n/a")}`,
      data: pickKnown(htfBias, ["combined", "direction", "bias", "bias4h", "bias1h", "exhaustion"]),
    });
  }

  // Structure
  pushArray(refs, "bos", state.bos as unknown, 5);
  pushArray(refs, "choch", state.choch as unknown, 5);

  // Zones (top by strength if present)
  const zones = (state.allZones ?? []) as Array<Record<string, unknown>>;
  const topZones = [...zones]
    .sort((a, b) => readNumber(b.strength, 0) - readNumber(a.strength, 0))
    .slice(0, 8);
  topZones.forEach((z, i) => {
    refs.push({
      kind: "zone",
      id: stableId(z, `z_${i + 1}`),
      summary: zoneSummary(z),
      data: pickKnown(z, ["type", "level", "high", "low", "strength", "status", "freshness", "direction"]),
    });
  });

  // Liquidity / FVGs (top 5)
  pushArray(refs, "fvg", state.fvgs as unknown, 5);
  pushArray(refs, "pool", state.liquidityPools as unknown, 5);
  pushArray(refs, "sweep", state.liquiditySweeps as unknown, 3);

  // Patterns — only the best-entry signal is referenced
  const best = state.bestEntrySignal as Record<string, unknown> | undefined;
  if (best) {
    refs.push({
      kind: "pattern",
      id: stableId(best, "p_best"),
      summary: `Best entry signal: ${String(best.type ?? best.kind ?? "n/a")}`,
      data: pickKnown(best, ["type", "kind", "direction", "score", "price", "strength"]),
    });
  }

  // Confluence
  const confluence = state.confluence as Record<string, unknown> | undefined;
  if (confluence) {
    refs.push({
      kind: "confluence",
      id: "summary",
      summary: `${readNumber(confluence.confluenceCount, 0)} confluence factors`,
      data: pickKnown(confluence, ["confluenceCount", "factors", "score"]),
    });
  }

  // Momentum
  if (typeof state.atr === "number") {
    refs.push({ kind: "momentum", id: "atr", summary: `ATR ${state.atr}` });
  }
  if (typeof state.rsiCurrent === "number") {
    refs.push({ kind: "momentum", id: "rsi", summary: `RSI ${state.rsiCurrent}` });
  }
  const div = state.rsiDivergence as Record<string, unknown> | undefined;
  if (div && (div.detected === true || div.present === true)) {
    refs.push({
      kind: "momentum",
      id: "rsi_divergence",
      summary: `RSI divergence ${String(div.type ?? "detected")}`,
      data: pickKnown(div, ["type", "detected", "present", "strength"]),
    });
  }

  // Risk
  if (state.slPlacement) {
    refs.push({
      kind: "risk",
      id: "slPlacement",
      summary: "SL placement (3 tiers)",
      data: state.slPlacement,
    });
  }
  if (state.tpTargets) {
    refs.push({
      kind: "risk",
      id: "tpTargets",
      summary: "TP targets",
      data: state.tpTargets,
    });
  }
  if (state.riskReward) {
    refs.push({
      kind: "risk",
      id: "riskReward",
      summary: `RR ratio ${readNumber((state.riskReward as Record<string, unknown>).rr, summary.riskRewardRatio ?? 0)}`,
      data: state.riskReward,
    });
  }
  if (state.positionSize) {
    refs.push({ kind: "risk", id: "positionSize", summary: "Position sizing", data: state.positionSize });
  }

  // Spread / safety
  const spread = state.spreadResult as Record<string, unknown> | undefined;
  if (spread) {
    refs.push({
      kind: "risk",
      id: "spread",
      summary: `spread ${String(spread.currentSpread ?? "n/a")} vs avg ${String(spread.averageSpread ?? "n/a")}`,
      data: pickKnown(spread, ["currentSpread", "averageSpread", "canTrade", "ratio"]),
    });
  }

  // Scoring
  const scoring = state.setupScore as Record<string, unknown> | undefined;
  if (scoring) {
    refs.push({
      kind: "gate",
      id: "K3.scoring",
      summary: `score=${readNumber(scoring.score, summary.setupScore ?? 0)} grade=${String(scoring.grade ?? "")}`,
      data: pickKnown(scoring, ["score", "grade", "deductions", "contributions"]),
    });
  }
  const checklist = state.preEntryChecklist as Record<string, unknown> | undefined;
  if (checklist) {
    refs.push({
      kind: "gate",
      id: "K3.checklist",
      summary: `checklist ${String(checklist.passed ?? checklist.passedCount ?? "?")} / ${String(checklist.total ?? checklist.totalCount ?? "?")}`,
      data: pickKnown(checklist, ["passed", "total", "passedCount", "totalCount", "items", "passesChecklist"]),
    });
  }

  return refs;
}

// ── Internal helpers ───────────────────────────────────────────────────

function readNumber(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function trippedFrom(canTrade: unknown, ok: boolean | undefined): boolean {
  if (typeof canTrade === "boolean") return !canTrade;
  if (typeof ok === "boolean") return !ok;
  return false;
}

function countConsecutiveLosses(recent: unknown): number {
  if (!Array.isArray(recent)) return 0;
  let n = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const t = recent[i] as Record<string, unknown> | undefined;
    if (!t) break;
    const outcome = t.outcome ?? t.result;
    if (outcome === "loss" || outcome === "L") n += 1;
    else break;
  }
  return n;
}

function pushArray(refs: EvidenceRef[], kind: string, raw: unknown, max: number): void {
  if (!Array.isArray(raw)) return;
  raw.slice(0, max).forEach((item, i) => {
    const obj = item as Record<string, unknown>;
    refs.push({
      kind,
      id: stableId(obj, `${kindShort(kind)}_${i + 1}`),
      summary: structureSummary(kind, obj),
      data: obj,
    });
  });
}

function kindShort(kind: string): string {
  const map: Record<string, string> = {
    bos: "b", choch: "c", fvg: "fvg", pool: "lp", sweep: "sw",
  };
  return map[kind] ?? kind;
}

function stableId(item: Record<string, unknown>, fallback: string): string {
  // Sanitise to fit /^[A-Za-z0-9_.-]+$/.
  const raw = item.id ?? item.key ?? item.name;
  if (typeof raw === "string" && /^[A-Za-z0-9_.-]+$/.test(raw)) return raw;
  return fallback;
}

function pickKnown(obj: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

function trendSummary(trend: Record<string, unknown>): string {
  const dir = trend.direction ?? trend.bias ?? "?";
  const mat = trend.maturity ?? "";
  return `${String(dir)}${mat ? ` (${String(mat)})` : ""}`;
}

function zoneSummary(z: Record<string, unknown>): string {
  const type = z.type ?? "zone";
  const level = z.level ?? z.high ?? "?";
  const strength = z.strength ?? "?";
  return `${String(type)} @ ${String(level)} (str ${String(strength)})`;
}

function structureSummary(kind: string, item: Record<string, unknown>): string {
  if (kind === "bos" || kind === "choch") {
    return `${kind} ${String(item.direction ?? "?")} @ ${String(item.level ?? item.price ?? "?")}`;
  }
  if (kind === "fvg") {
    return `FVG ${String(item.direction ?? "?")} ${String(item.bottom ?? "?")} – ${String(item.top ?? "?")}`;
  }
  if (kind === "pool") {
    return `pool ${String(item.type ?? "?")} @ ${String(item.level ?? "?")}`;
  }
  if (kind === "sweep") {
    return `sweep ${String(item.type ?? item.direction ?? "?")} @ ${String(item.level ?? "?")}`;
  }
  return kind;
}
