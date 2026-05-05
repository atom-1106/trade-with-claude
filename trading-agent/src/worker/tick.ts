/**
 * Per-symbol tick:
 *  1. Fetch only bars after latest stored ts for each TF.
 *  2. Ingest to Timescale + Redis.
 *  3. If no new bars and last analysis is fresh → skip.
 *  4. Build HTF context (cached).
 *  5. Hydrate candles from Redis tail.
 *  6. Run orchestrator with htfContext.
 *  7. Persist analysis row + emit pubsub events for setups.
 */
import type { OHLC, Timeframe } from "../types.js";
import { TIMEFRAME_MINUTES } from "../types.js";
import { getProfile } from "../optimization/profiles.js";
import {
  resolveHtfPair,
  resolveTimeframesForProfile,
  resolveSyncTimeframes,
  buildHTFContext,
} from "../workflow/htfContext.js";
import { runPipeline, emitCriticPostPipeline } from "../workflow/orchestrator.js";
import type { PipelineConfig } from "../workflow/types.js";

import { fetchCandles } from "../ingest/twelvedataClient.js";
import { ingestCandles } from "../ingest/candleStore.js";
import {
  getCandleTail,
  acquireLock, releaseLock, k,
  setLastAnalysis, getLastAnalysis, publish, channels,
} from "../db/redis.js";
import { getLatestCandleTs } from "../db/timescale.js";
import { insertAnalysis, insertSetup, insertHtfBiasHistory, insertDecisionGraph, listActiveAtlasWatchlist } from "../db/queries.js";
import { loadConfig } from "../config/env.js";
import { log } from "../utils/log.js";
import { isCriticEnabled } from "../critic/enabled.js";
import { tapTickBoundary } from "../critic/tap.js";
import { buildDecisionGraph } from "../workflow/decisionGraph.js";
import { runLlmAgentTick, type AgentTickOutcome } from "./agentTick.js";
import { emitRevalidatedUnchanged } from "./revalidatedUnchanged.js";
import { detectOutcomes } from "../agent/postmortem/outcomeJob.js";
import { runPostmortemBatch } from "../agent/postmortem/postmortemJob.js";
import { persistArmedSetups } from "./agentSetupPersistence.js";
import { applySetupMutations } from "./agentSetupMutations.js";
import { reevaluateAtlasSetups } from "./agentSetupReevaluator.js";
import { snapshotAccount, snapshotBreakers, collectEvidence } from "./reasonerSnapshots.js";

const HOT_CAP_N = 500;

export interface TickReport {
  symbol: string;
  fetched: number;
  ingested: number;
  skipped: boolean;
  verdict: string;
  grade?: string | null;
  score?: number | null;
  tradeClass?: string | null;
  htfBias?: string;
  durationMs: number;
  reason?: string;
  error?: string;
}

export async function runSymbolTick(symbol: string): Promise<TickReport> {
  const cfg = loadConfig();
  const start = Date.now();
  const lockKey = k.tickLock(symbol);
  const criticOn = isCriticEnabled();

  const got = await acquireLock(lockKey, 60);
  if (!got) {
    return { symbol, fetched: 0, ingested: 0, skipped: true, verdict: "skipped_locked", durationMs: 0, reason: "another tick in progress" };
  }

  if (criticOn) {
    tapTickBoundary({ runId: `tick-${symbol}-${start}`, symbol, phase: "start" });
  }

  try {
    const profile = getProfile(cfg.PROFILE);
    // Always keep the full standard timeframe set in sync, not just the
    // profile's entry+HTF set. Lets the operator flip profiles without
    // gaps in 1m/5m/15m/1h/4h/1d data.
    const tfs = resolveSyncTimeframes(cfg.PROFILE);

    // ── 1+2. Fetch + ingest gap for each TF ─────────────────────────────────
    let totalFetched = 0;
    let totalIngested = 0;
    const now = new Date();
    for (const tf of tfs) {
      const latest = await getLatestCandleTs(symbol, tf);
      const intervalMs = TIMEFRAME_MINUTES[tf] * 60_000;
      let from: Date;
      if (!latest) {
        // Cold start safety — small recent slice; full backfill is a separate concern.
        from = new Date(now.getTime() - 10 * intervalMs);
      } else if (now.getTime() - latest.getTime() < intervalMs) {
        continue; // already current
      } else {
        from = new Date(latest.getTime() + intervalMs);
      }
      // Don't request a window where the ONLY bar is still forming — 12data
      // returns "No data available" when every candle in the range is incomplete.
      if (now.getTime() - from.getTime() < intervalMs) continue;
      const candles = await fetchCandles(symbol, tf, { from, to: now });
      totalFetched += candles.length;
      const { added } = await ingestCandles(symbol, tf, candles, HOT_CAP_N);
      totalIngested += added;
    }

    // ── 3. Skip if no new entry-TF bars and last analysis fresh ─────────────
    const entryTf = profile.entryTimeframe as Timeframe;
    if (totalIngested === 0) {
      const last = await getLastAnalysis<{ ts: string }>(symbol, entryTf);
      if (last) {
        log.info("tick skip — no new bars + cached analysis", { symbol });
        return {
          symbol, fetched: totalFetched, ingested: 0, skipped: true,
          verdict: "skipped_no_new_data", durationMs: Date.now() - start,
        };
      }
    }

    // ── 4. Build HTF context (cached in Redis 15 min) ───────────────────────
    const { h4, h1 } = resolveHtfPair(cfg.PROFILE);
    const h4Tail = await getCandleTail(symbol, h4, profile.htfCandleCounts[h4] ?? 60);
    const h1Tail = await getCandleTail(symbol, h1, profile.htfCandleCounts[h1] ?? 100);
    const htfContext = (h4Tail.length && h1Tail.length)
      ? await buildHTFContext({ symbol, h4Candles: h4Tail, h1Candles: h1Tail })
      : undefined;
    if (!htfContext) {
      log.warn("htf context unavailable — h4/h1 Redis cache empty (cold start or missing backfill)", { symbol, h4Len: h4Tail.length, h1Len: h1Tail.length });
    }

    if (htfContext && !htfContext.cached) {
      try {
        await insertHtfBiasHistory({
          symbol,
          ts: new Date(htfContext.builtAt),
          bias_4h: htfContext.bias4h,
          bias_1h: htfContext.bias1h,
          combined: htfContext.bias,
          exhaustion: htfContext.exhaustion,
          payload: htfContext.rawBias,
        });
      } catch (err) {
        log.warn("htf_bias_history insert failed", { symbol, msg: (err as Error).message });
      }
    }

    // ── 5. Hydrate entry + HTF candles from Redis tail ─────────────────────
    const entryCandles = await getCandleTail(symbol, entryTf, profile.entryCandleCount);
    const htfCandleMap: Record<string, OHLC[]> = {};
    for (const tf of profile.htfTimeframes) {
      htfCandleMap[tf] = await getCandleTail(symbol, tf as Timeframe, profile.htfCandleCounts[tf] ?? 60);
    }

    if (!entryCandles.length) {
      const msg = "no entry candles available — run backfill";
      log.warn("tick abort", { symbol, msg });
      return { symbol, fetched: totalFetched, ingested: totalIngested, skipped: true, verdict: "no_data", durationMs: Date.now() - start, reason: msg };
    }

    // ── 5a. Re-evaluate armed atlas setups against the latest candle ──────
    // Runs every tick (regardless of AGENT_MODE) so triggered/expired flags
    // are reflected in `recentSetups` before any agent or pipeline reads
    // them. Errors are logged + swallowed; reevaluator never throws.
    try {
      const reevalRes = await reevaluateAtlasSetups({
        symbol,
        latestCandle: entryCandles[entryCandles.length - 1],
        runId: `tick-${symbol}-${start}`,
      });
      if (reevalRes.triggered.length > 0 || reevalRes.expired.length > 0) {
        log.info("atlas reevaluator", {
          symbol,
          scanned: reevalRes.scanned,
          triggered: reevalRes.triggered.length,
          expired: reevalRes.expired.length,
          failed: reevalRes.failed.length,
        });
      }
    } catch (err) {
      log.warn("atlas reevaluator failed", { symbol, msg: (err as Error).message });
    }

    // ── 5b. Outcome detection (Phase 2.5b) ────────────────────────────
    // For each triggered_open atlas setup, evaluate latest candle vs.
    // TP/SL. On hit → records outcome metadata + writes `closed` lineage
    // (status flips to `closed` atomically). The post-mortem worker picks
    // these up out-of-band; tick.ts is fire-and-forget here.
    try {
      const outcomeRes = await detectOutcomes({
        symbol,
        latestCandle: entryCandles[entryCandles.length - 1],
        runId: `tick-${symbol}-${start}`,
      });
      if (outcomeRes.closed.length > 0) {
        log.info("atlas outcome", {
          symbol,
          scanned: outcomeRes.scanned,
          closed: outcomeRes.closed.length,
          failed: outcomeRes.failed.length,
        });
      }
    } catch (err) {
      log.warn("atlas outcome detector failed", { symbol, msg: (err as Error).message });
    }

    // ── 5c. Post-mortem batch (Phase 2.5b) ─────────────────────
    // Picks up status='closed' setups without a post_mortem row, calls
    // Gemini Flash, writes setup_postmortems + lineage 'post_mortem'.
    // Daily cap + per-row try/catch are inside the worker; tick is
    // strictly fire-and-forget here.
    try {
      const pmRes = await runPostmortemBatch({});
      if (pmRes.written > 0 || pmRes.failed.length > 0 || pmRes.skipped.length > 0) {
        log.info("atlas postmortem", {
          symbol,
          scanned: pmRes.scanned,
          written: pmRes.written,
          skipped: pmRes.skipped.length,
          failed: pmRes.failed.length,
          spentUsd: pmRes.spentUsd.toFixed(4),
        });
      }
    } catch (err) {
      log.warn("atlas postmortem batch failed", { symbol, msg: (err as Error).message });
    }

    // ── 6. Run pipeline ─────────────────────────────────────────────────────
    const config: PipelineConfig = buildPipelineConfig({ symbol, entryTf, entryCandles, htfCandleMap, htfContext, profile });
    const result = runPipeline(config);

    if (criticOn) {
      // Always-on snapshot + pipeline_end. Awaited so a snapshot failure
      // surfaces in tick logs but does not propagate (writeSnapshot swallows).
      await emitCriticPostPipeline({
        result,
        config,
        entryCandlesTail: entryCandles.slice(-100),
        htfCandlesTail: Object.fromEntries(
          Object.entries(htfCandleMap).map(([tf, c]) => [tf, c.slice(-60)])
        ),
        htfContext: htfContext as unknown as Record<string, unknown> | undefined,
      });
    }

    // ── 6a. Claude Code agent (atlas.v2) ───────────────────────────────────
    // When AGENT_MODE=claude_code, run the Claude Code CLI agent. The
    // deterministic pipeline result is preserved verbatim in
    // analyses.payload.deterministic; the agent's envelope (when ok) is
    // stored alongside in analyses.payload.agentEnvelope.
    let agentOutcome: AgentTickOutcome | null = null;

    if (cfg.AGENT_MODE === "claude_code") {
      // Phase 2.5a item 11 — fetch active watchlist (status-filtered atlas
      // setups, post-mortem-excluded) so the agent always sees its own
      // open positions before deciding mutations vs. new arms. Failures
      // collapse to []; the agent can still operate without prior context.
      const watchlistRows = await listActiveAtlasWatchlist(symbol, 50);
      const activeWatchlist = watchlistRows.map((r) => {
        const p = r.payload ?? {};
        return {
          id: r.id,
          symbol: r.symbol,
          ts: r.ts,
          status: r.status,
          direction: r.direction,
          entry: r.entry,
          stop: r.stop,
          target: r.target,
          rr: r.rr,
          clientSetupId: typeof p.clientSetupId === "string" ? p.clientSetupId : null,
          trigger: p.trigger ?? null,
          expiresAt: typeof p.expiresAt === "string" ? p.expiresAt : null,
          rationale: typeof p.rationale === "string" ? p.rationale : null,
        };
      });
      try {
        agentOutcome = await runLlmAgentTick({
          symbol,
          runId: result.runId ?? `tick-${symbol}-${start}`,
          bundleInput: {
            symbol,
            profile: {
              name: profile.name,
              riskPercent: 1.0,
              maxOpenPositions: 3,
              entryTimeframe: profile.entryTimeframe,
              htfTimeframes: profile.htfTimeframes,
              style: profile.style,
              expectedHoldMinutes: profile.expectedHoldMinutes,
              rrFloor: profile.rrFloor,
              expiryHoursDefault: profile.expiryHoursDefault,
            },
            htfContext,
            candlesByTf: {
              [entryTf]: entryCandles,
              ...Object.fromEntries(
                Object.entries(htfCandleMap).map(([tf, c]) => [tf, c]),
              ),
            } as Record<Timeframe, OHLC[]>,
            account: snapshotAccount(config),
            pipeline: {
              finalVerdict: result.finalVerdict as "TRADE" | "BLOCK" | "ABORTED",
              direction: result.state.proposedDirection,
              grade: deriveGrade(result.summary?.setupScore) as "A+" | "A" | "B" | "C" | null,
              score: result.summary?.setupScore ?? null,
            },
            risk: {
              entry: result.summary?.entry ?? null,
              stopLossStandard: result.summary?.stopLoss ?? null,
              takeProfit1: result.summary?.takeProfit1 ?? null,
              riskRewardTP1: result.summary?.riskRewardRatio ?? null,
            },
            breakers: snapshotBreakers(result.state),
            evidence: collectEvidence(result),
            activeWatchlist,
            volatility: deriveVolatilityBlock(result.state, symbol),
          },
          pipelineConfig: config,
        });
        log.info("claude_code outcome", {
          symbol,
          kind: agentOutcome.kind,
          ...(agentOutcome.kind === "ok" || agentOutcome.kind === "envelope_invalid" || agentOutcome.kind === "exhausted" || agentOutcome.kind === "error"
            ? { turns: agentOutcome.turns, usd: agentOutcome.usdCost }
            : {}),
        });

        // Phase 2.5a item 11 — emit `revalidated_unchanged` lineage rows for
        // any pre-tick watchlist setup the agent left alone. Best-effort:
        // failures log inside the helper and do not affect the tick.
        if (activeWatchlist.length > 0) {
          try {
            await emitRevalidatedUnchanged({
              symbol,
              runId: result.runId ?? `tick-${symbol}-${start}`,
              watchlistIds: activeWatchlist.map((w) => w.id),
            });
          } catch (err) {
            log.warn("emitRevalidatedUnchanged threw (unexpected)", {
              symbol,
              msg: (err as Error).message,
            });
          }
        }
      } catch (err) {
        log.warn("claude_code threw — falling back to deterministic", {
          symbol,
          msg: (err as Error).message,
        });
        agentOutcome = null;
      }
    }

    // The agent envelope (when ok) is the sole source of LLM-side narrative
    // for the deterministic-TRADE event. Keeping a single binding here makes
    // the persistence + publish blocks below symmetric.
    const agentEnvelope =
      agentOutcome && agentOutcome.kind === "ok" ? agentOutcome.envelope : null;

    // ── 7. Persist + emit ───────────────────────────────────────────────────
    const grade = deriveGrade(result.summary?.setupScore);
    const verdict = result.finalVerdict;
    const analysisId = await insertAnalysis({
      symbol,
      profile: profile.name,
      verdict,
      grade,
      score: result.summary?.setupScore ?? null,
      trade_class: (result.state.tradeClass as string | undefined) ?? null,
      htf_bias: htfContext?.bias ?? null,
      payload: {
        summary: result.summary,
        abortedAt: result.abortedAt,
        abortReason: result.abortReason,
        htfReason: result.state.htfAlignment?.reason,
        deterministic: {
          finalVerdict: result.finalVerdict,
          direction: result.state.proposedDirection,
          score: result.summary?.setupScore ?? null,
        },
        agentEnvelope,
        agentOutcomeKind: agentOutcome?.kind ?? null,
      },
    });
    await setLastAnalysis(symbol, entryTf, { ts: result.endTime, verdict, grade });

    let setupId: number | null = null;
    if (verdict === "TRADE" && result.state.proposedDirection) {
      // Prefer the agent's analysis as the operator narrative when the agent
      // armed at least one setup (i.e. it concurs with the deterministic
      // TRADE). When the agent armed nothing, fall back to the deterministic
      // narrative — the Δ is still recorded in analyses.payload.agentEnvelope.
      const narrative =
        agentEnvelope && agentEnvelope.armedSetups.length > 0
          ? agentEnvelope.analysis
          : result.summary?.narrative;
      setupId = await insertSetup({
        symbol,
        grade: grade ?? "C",
        direction: result.state.proposedDirection,
        entry: result.summary?.entry ?? null,
        stop: result.summary?.stopLoss ?? null,
        target: result.summary?.takeProfit1 ?? null,
        rr: result.summary?.riskRewardRatio ?? null,
        trade_class: (result.state.tradeClass as string | undefined) ?? null,
        payload: { ...result.summary, agentEnvelope },
      });
      await publish(channels.setups, {
        id: setupId,
        symbol,
        grade,
        direction: result.state.proposedDirection,
        score: result.summary?.setupScore,
        tradeClass: result.state.tradeClass,
        entry: result.summary?.entry,
        stop: result.summary?.stopLoss,
        target: result.summary?.takeProfit1,
        rr: result.summary?.riskRewardRatio,
        narrative,
        agentEnvelope,
      });
    }

    // ── 7a. Persist + publish atlas.v2 armedSetups ─────────────────────────
    // When the LLM agent returned a valid envelope, each armedSetup gets its
    // own row in `setups` (tagged atlas:true) and a `kind:"armed"` event on
    // channels.setups. Independent of the deterministic TRADE block above —
    // both can fire on the same tick (the dashboard groups by source).
    if (
      cfg.AGENT_MODE === "claude_code" &&
      agentOutcome &&
      agentOutcome.kind === "ok" &&
      agentOutcome.envelope.armedSetups.length > 0
    ) {
      try {
        const armedRes = await persistArmedSetups({
          symbol,
          analysisId,
          runId: result.runId ?? `tick-${symbol}-${start}`,
          envelope: agentOutcome.envelope,
          minStopDistance: deriveVolatilityBlock(result.state, symbol)?.minStopDistance ?? null,
        });
        log.info("agent_armed persisted", {
          symbol,
          persisted: armedRes.persisted.length,
          failed: armedRes.failed.length,
        });
      } catch (err) {
        log.warn("persistArmedSetups threw", { symbol, msg: (err as Error).message });
      }
    }

    // Apply setupMutations — update / cancel previously-armed atlas setups.
    if (
      cfg.AGENT_MODE === "claude_code" &&
      agentOutcome &&
      agentOutcome.kind === "ok" &&
      agentOutcome.envelope.setupMutations.length > 0
    ) {
      try {
        const mutRes = await applySetupMutations({
          symbol,
          analysisId,
          runId: result.runId ?? `tick-${symbol}-${start}`,
          envelope: agentOutcome.envelope,
        });
        log.info("agent_mutations applied", {
          symbol,
          applied: mutRes.applied.length,
          notFound: mutRes.notFound.length,
          failed: mutRes.failed.length,
        });
      } catch (err) {
        log.warn("applySetupMutations threw", { symbol, msg: (err as Error).message });
      }
    }

    // ── 7b. Persist decision graph (full per-trade reasoning lineage) ──────
    // Built from the in-memory PipelineResult; failure is logged but never
    // propagated so a graph-write hiccup cannot block trade emission.
    try {
      const graph = buildDecisionGraph(result);
      await insertDecisionGraph({
        analysis_id: analysisId,
        setup_id: setupId,
        symbol,
        run_id: result.runId,
        profile: profile.name,
        entry_tf: entryTf,
        graph,
      });
    } catch (err) {
      log.warn("decision_graph insert failed", { symbol, msg: (err as Error).message });
    }

    return {
      symbol,
      fetched: totalFetched,
      ingested: totalIngested,
      skipped: false,
      verdict,
      grade,
      score: result.summary?.setupScore ?? null,
      tradeClass: (result.state.tradeClass as string | undefined) ?? null,
      htfBias: htfContext?.bias,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const msg = (err as Error).message;
    log.error("tick failed", { symbol, msg });
    try {
      await insertAnalysis({
        symbol, profile: loadConfig().PROFILE,
        verdict: "error",
        payload: { stack: (err as Error).stack },
        error: msg,
      });
    } catch { /* swallow */ }
    return { symbol, fetched: 0, ingested: 0, skipped: false, verdict: "error", durationMs: Date.now() - start, error: msg };
  } finally {
    if (criticOn) {
      tapTickBoundary({
        runId: `tick-${symbol}-${start}`,
        symbol,
        phase: "end",
        durationMs: Date.now() - start,
      });
    }
    await releaseLock(lockKey);
  }
}

function deriveGrade(score?: number | null): string | null {
  if (score == null) return null;
  if (score >= 9) return "A+";
  if (score >= 8) return "A";
  if (score >= 7) return "B";
  if (score >= 5) return "C";
  return null;
}

/**
 * Build the top-level `volatility` block embedded in the Atlas bundle.
 * Drives the noise-stop guardrail — `minStopDistance = max(spread×3, 0.5×ATR)`.
 * Resolves Improvement Backlog issues: `stop_too_tight`, `atr_missing`,
 * `spread_state_missing`. Returns `undefined` only when ATR is missing
 * (legacy fallback — guardrail then bypasses).
 */
function deriveVolatilityBlock(
  state: any, // eslint-disable-line @typescript-eslint/no-explicit-any
  _symbol: string,
): import("../agent/context/initialBundle.js").VolatilityBlock | undefined {
  const atrRaw = state?.atrResult ?? state?.bulk?.foundation?.atr;
  const atr = typeof state?.atr === "number" ? state.atr : (typeof atrRaw?.atr === "number" ? atrRaw.atr : null);
  if (atr == null || !Number.isFinite(atr) || atr <= 0) return undefined;
  const atrPips = typeof atrRaw?.atrPips === "number" ? atrRaw.atrPips : atr;
  const percentile = typeof atrRaw?.percentile === "number" ? atrRaw.percentile : 50;
  const regime: "squeeze" | "normal" | "expansion" =
    percentile <= 25 ? "squeeze" : percentile >= 75 ? "expansion" : "normal";

  const sp = state?.spreadResult as { currentSpread?: number; averageSpread?: number } | undefined;
  const currentSpread = typeof sp?.currentSpread === "number" ? sp.currentSpread : null;
  const averageSpread = typeof sp?.averageSpread === "number" ? sp.averageSpread : null;
  const spreadWidening = currentSpread != null && averageSpread != null && averageSpread > 0
    ? currentSpread > averageSpread * 1.5
    : false;

  const spreadFloor = (currentSpread ?? averageSpread ?? 0) * 3;
  const atrFloor = atr * 0.5;
  const minStopDistance = Math.max(spreadFloor, atrFloor);
  const minStopPips = atrPips > 0 && atr > 0 ? (minStopDistance / atr) * atrPips : minStopDistance;

  return {
    ltfAtr: atr,
    ltfAtrPips: atrPips,
    ltfAtrPercentile: percentile,
    regime,
    currentSpread,
    averageSpread,
    spreadWidening,
    minStopDistance,
    minStopPips,
  };
}

function buildPipelineConfig(args: {
  symbol: string;
  entryTf: Timeframe;
  entryCandles: OHLC[];
  htfCandleMap: Record<string, OHLC[]>;
  htfContext: import("../workflow/htfContext.js").HTFContext | undefined;
  profile: ReturnType<typeof getProfile>;
}): PipelineConfig {
  // Sensible defaults — production worker reads risk profile from env in future.
  return {
    symbol: args.symbol,
    entryTimeframe: args.entryTf,
    htfTimeframes: args.profile.htfTimeframes as Timeframe[],
    candleCount: args.profile.entryCandleCount,

    accountBalance: 10_000,
    riskPercent: 1.0,
    maxDailyLossPercent: 2,
    maxWeeklyLossPercent: 5,
    maxConsecutiveLosses: 3,
    maxOpenPositions: 3,
    pipValue: 10,

    currentSpread: 1,
    averageSpread: 1,
    dailyPnL: 0,
    dailyPnLPercent: 0,
    weeklyPnLPercent: 0,
    existingExposurePercent: 0,
    openPositions: [],
    recentTrades: [],

    entryCandles: args.entryCandles,
    htfCandleMap: args.htfCandleMap,

    htfContext: args.htfContext,
  } as unknown as PipelineConfig;
}
