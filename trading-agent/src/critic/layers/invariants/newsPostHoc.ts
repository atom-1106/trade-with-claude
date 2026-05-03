/**
 * News post-hoc rule (M5).
 *
 * The news enricher (`critic/enricher/news.ts`) attaches high-impact news
 * events that overlapped a loss's [entry-30min, exit+15min] window. This
 * rule re-categorises such losses as `loss_explained_by_news` so the
 * bucket separates "system bug" from "system met market reality".
 *
 * Detection convention: the enricher (or the worker) emits a
 * `trade_event` with `event === "news_during_window"` and
 * `data.impact === "high"`, scoped to the same setupId as the loss.
 */
import { clusterSigLayerA } from "../../clustering/signature.js";
import type { InvariantRule, RuleFinding } from "./rule.js";

const FILE_NEWS = "src/critic/enricher/news.ts";

export const lossExplainedByNews: InvariantRule = {
  id: "loss_explained_by_news",
  name: "Loss overlapped a high-impact news event",
  category: "news_post_hoc",
  baseSeverity: "low",
  escalates: false,
  detect(bundle): RuleFinding[] {
    const out: RuleFinding[] = [];
    // Build a per-setup news-event map for O(1) lookup.
    const newsBySetup = new Map<string, { ts: string; data: Record<string, unknown> }>();
    for (const ev of bundle.tradeEvents) {
      if (ev.event !== "news_during_window") continue;
      if ((ev.data?.["impact"]) !== "high") continue;
      const sid = ev.setupId ?? "_unknown";
      if (!newsBySetup.has(sid)) newsBySetup.set(sid, { ts: ev.ts, data: ev.data });
    }
    if (newsBySetup.size === 0) return out;
    for (const t of bundle.tradesCompleted) {
      if (t.outcome !== "loss") continue;
      const news = newsBySetup.get(t.setupId);
      if (!news) continue;
      const title = (news.data?.["title"] as string | undefined) ?? "high-impact event";
      out.push({
        ruleId: this.id,
        title: "Loss overlapped a high-impact news event",
        oneLine: `${t.symbol} ${t.tradeId} loss coincided with "${title}"`,
        detailed:
          `Trade ${t.tradeId} closed as a loss while a high-impact news event ("${title}") ` +
          `overlapped the trade window. The strategy itself may not be at fault — the system ` +
          `should have refused to trade through the event. Add a pre-news quiet window or ` +
          `a wider SL during scheduled releases for ${t.symbol}.`,
        severity: "low",
        codePointers: [
          { file: FILE_NEWS, symbol_name: "enrichFinding", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Calendar gate", command: "block entries within ±15min of high-impact events", expect: "0 such losses next 30d" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_NEWS, symbolName: "enrichFinding" }),
        extra: { tradeId: t.tradeId, setupId: t.setupId, newsTs: news.ts, newsTitle: title },
      });
    }
    return out;
  },
};

export const NEWS_POSTHOC_RULES: InvariantRule[] = [lossExplainedByNews];
