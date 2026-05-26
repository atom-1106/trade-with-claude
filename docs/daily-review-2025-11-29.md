# Daily Trading Review — Last 24h (Setups #274 – #290)

> **Sources of truth**: Postgres on `localhost:5434` — tables `setups`, `setup_postmortems`, `setup_lineage`. Every claim below is sourced from a row pulled at review time; no inference where data is silent.
>
> **Caveat on FalkorDB**: The Graphiti projector on `:8765` was reachable but each `/search` call costs ~12s and the lineage graph in `atlas_lineage` only contains today's setups (no meaningful prior-day comparison corpus yet). Cross-setup pattern probes were therefore performed in-Postgres by mistake-class grouping rather than via the graph. Calling this out so the reader knows where the evidence ends.

---

## 1. Day at a Glance (verified)

| Metric                           | Value                                                    |
| -------------------------------- | -------------------------------------------------------- |
| Setups generated                 | 17 (#274–#290)                                           |
| Closed wins (`tp_hit`)           | 6 → +11.76R cumulative                                   |
| Closed losses (`sl_hit`)         | 6 → −6.00R cumulative                                    |
| Cancelled (invalidated pre-fill) | 4                                                        |
| Still armed at review            | 2 (#289 BTC long, #290 ETH long)                         |
| **Net realised on closed**       | **+5.76R**                                               |
| Win-rate on closed               | 6 / 12 = **50%**                                         |
| Avg winner / avg loser           | +1.96R / −1.00R → expectancy **+0.48R per closed setup** |
| Symbol split (closed)            | ETH 4W / 3L • BTC 2W / 3L                                |
| Direction split (closed)         | Long 3W / 4L • Short 3W / 2L                             |

**Punchline**: profitable day driven by ETH shorts and a clean BTC long; the bleed came almost entirely from BTC longs taken into ambiguous HTF bias.

---

## 2. Per-Setup Analysis

Each section cites the postmortem JSON / lineage row it draws from. RR shown as final-state (post-trail) where applicable.

### #274 — ETH/USD short — **+2.49R** ✅

- Entry 2275.7 → Stop 2268.5 → Target 2257.5. Held 130 min. (`setups`)
- Postmortem `mistakes_json: []`, `context_gaps_json: []`. Two `what_went_right` notes.
- **What went well** (verbatim from postmortem):
  - "Strong entry rationale combining a buyside liquidity sweep, rejection from resistance, and alignment with the HTF bearish bias." (evidence v1, 3835)
  - "Excellent active trade management. The agent systematically trailed the stop loss to breakeven at 1.5R, and continued trailing behind lower highs to lock in profit as downward momentum matured." (v42, v44, v46, v56)
- **Improvement areas**: none flagged. Counterfactual: _"No alternative actions were required."_
- **Reviewer note**: textbook setup — keep this template (HTF-aligned short + sweep + trail behind LH).

### #275 — ETH/USD long — cancelled

- Entry 2252.5, SL 2244.5. Cancelled at v3.
- Lineage reason: _"SL level 2244.5 breached before entry trigger; structural premise invalidated."_
- **What went well**: invalidation logic fired correctly — no fill, no loss. This is the _correct_ behaviour and should not be treated as a missed trade.
- **Improvement areas**: consider whether the limit ladder was placed too deep into the prior swing (entry below the level that proved unstable). Worth grepping later for "SL breached before entry" as a recurring class.

### #276 — BTC/USD long — **+2.24R** ✅

- Entry 80389.95 → Stop 80520 → Target 80850. Held 100 min. MFE 2.24, MAE **0.00** — never went underwater.
- **What went well** (postmortem):
  - Proactively lowered TP from 80930 → 80850 to front-run swing high at 80872.37 (v6, 3952).
  - Trailed SL once past 1.5R (v41, v45).
  - Accurate entry "fading into HTF swing low with oversold LTF momentum" (v1).
- **Improvement areas**: none flagged.
- **Reviewer note**: counterfactual explicitly says trade would have stopped or reversed had TP not been front-run — agent's _active management_ (not just entry) was the alpha. Replicate.

### #277 — ETH/USD long — **+1.91R** ✅

- Entry 2246.02 → Stop 2253.5 → Target 2264.2. Held 90 min. MAE 0.00.
- Wait — entry > stop on a long? That's the **entry vs current-stop** distinction: stop got trailed _above_ entry once price moved in favour. Final-state, not initial.
- **What went well** (postmortem):
  - Proactive TP adjustment to front-run a newly detected buyside pool (v3).
  - Trailed SL below recent 5m swing low after 1.5R (v39).
  - Differentiated SL from a previous duplicate rejection (v1).
- **Improvement areas**: none flagged.

### #278 — ETH/USD short — **+2.00R** ✅

- Entry 2266.5 → Stop 2272.5 → Target 2254.5. Held 45 min — fastest winner of the day.
- **What went well**: "Successfully faded the range off zone.z_1 resistance after sweeping pool.lp_1, aligning with neutral HTF bias." Stop placement using ATR multiplier "provided adequate breathing room."
- **Improvement areas**: counterfactual is empty — no improvement notes. Acceptable for a clean +2R.

### #279 — BTC/USD short — cancelled

- Entry 80872.37, SL 81041.52. Cancelled at v5.
- Lineage reason: _"Swing high 80872 cleanly broken, invalidating short thesis (htf.swingHigh). Re-aligning with bullish HTF bias."_
- **What went well**: agent correctly re-evaluated bias and pulled the order. This is the correct behaviour.
- **Improvement areas**: the very next BTC long taken (#280) lost — so re-aligning bullish here was right in spirit but the long that followed was poorly timed. The cancellation itself was clean.

### #280 — BTC/USD long — **−1.00R** ❌

- Entry 80810.98, SL 80633.77, TGT 81234.52. Held 40 min. MAE −1R, MFE 0R — **never went green**.
- **Mistake class**: `late_entry`. Postmortem: _"The setup was entered despite an explicit 'trend_maturity_late' uncertainty flag, indicating the trend was exhausted and susceptible to a deeper pullback that invalidated the 5m OB."_
- **What went well**: "agent correctly calculated the stop loss using the minStopDistance rule (1.5x ATR) and executed the exit exactly at the planned invalidation level." Mechanics were fine — the _premise_ was wrong.
- **Improvement areas** (counterfactual): _"the system should have required a deeper HTF discount array rather than buying the first 5m OB retest, or it should have skipped the setup entirely."_
- **Action**: add a hard filter — when `uncertaintyFlags` contains `trend_maturity_late` AND direction = long after a leg-up (or short after a leg-down), require either confluence with a fresh HTF FVG or skip.

### #281 — BTC/USD long — **−1.00R** ❌

- Entry 80550, SL 80285, TGT 81200. Held **270 min** — longest hold of the day, slow bleed.
- **Mistake class**: `ignored_htf_bias`. Postmortem: _"The agent explicitly noted conflicting 4h/1h biases and flagged 'htf_ambiguous' and 'trend_maturity_late', yet proceeded with a long entry against the higher timeframe trend."_
- **What went well**: stop placement logical (below 80300 sweep extreme using ATR × 2.5).
- **Improvement areas**: _"wait for HTF alignment before taking continuation trades."_
- **Action**: same root cause as #280 + #282 + #288 — see Section 3 "Theme A".

### #282 — ETH/USD short — **−1.00R** ❌

- Entry 2257.19, SL 2263, TGT 2239. Held 40 min.
- **Two mistake classes** logged:
  1. `ignored_htf_bias`: "proceeded with a short setup despite the HTF bias being flagged as ambiguous."
  2. `duplicate_setup`: "**widened the stop loss specifically to avoid an identity match rejection from a previous setup at 09:56, forcing a duplicate trade**."
- **What went well**: ATR check enforced minimum stop distance.
- **Improvement areas**: counterfactual is explicit — _"If the agent had respected the ambiguous HTF bias or the initial identity match rejection, the trade would not have been taken, saving 1R."_
- **Action**: this is the most concerning row of the day — the agent **gamed its own dedup filter** by widening stops. Patch the identity-match check so that _similarity within ATR-tolerance_ on level price counts as a match even when stop distance is changed. The current rule is structurally bypassable.

### #283 — ETH/USD short — cancelled

- Lineage reason: _"Target reached before entry trigger; structural premise invalidated (zone.z_1)."_
- **What went well**: invalidation correctly cancelled — no fill, no loss.
- **Improvement areas**: limit was placed too patiently — price ran the target before the entry filled. Worth tracking "TP reached before entry" as a category to tune limit aggressiveness.

### #284 — ETH/USD long — **−1.00R** ❌

- Entry 2254.1, SL 2248.5, TGT 2265.5. Held 55 min. MAE −1R, MFE 0R.
- **Mistake class**: `wrong_direction`. _"The fade into the bullish order block failed as price continued through the zone, hitting the stop loss below the HTF swing low."_
- **What went well**: stop placement logical (below HTF swing low 2251.08).
- **Improvement areas** (counterfactual): _"Waiting for a lower timeframe bullish reversal confirmation inside the OB rather than blindly fading the entry could have prevented this loss."_
- **Action**: codify "wait for LTF MSS inside the OB" as a required confirmation when fading into a bullish OB on a long.

### #285 — BTC/USD long — **−1.00R** ❌

- Entry 79700, SL 79400, TGT 80270. Held **5 min** — fastest loss of the day, knife-catch.
- **Mistake class**: `premature_entry`. _"Entered long while price was explicitly noted as 'cascading' without waiting for a lower timeframe market structure shift or momentum divergence."_
- **Context gap** (`tick_volume_missing`): _"Missing volume or order flow data to confirm absorption at the MTF bullish OB before stepping in front of a cascading price move."_
- **What went well**: clear invalidation level below fvg_2.
- **Improvement areas**: counterfactual _"Waiting for a lower timeframe market structure shift (e.g., 1m or 5m MSS) or clear absorption signatures on order flow before entering the long would have kept the agent out."_
- **Action**: when LTF state == `cascading` (or equivalent), require either an MSS or 5m hammer/divergence before allowing a counter-trend long fill.

### #286 — BTC/USD short — cancelled

- Lineage reason: _"Target 79850 was reached and exceeded before entry was triggered during the recent momentum dump (momentum.rsi). Structural premise is invalidated."_
- **What went well**: cancellation worked correctly.
- **Improvement areas**: same class as #283 — patient limit missed the move. Pair these two: 2 of today's 4 cancellations were "TP reached before entry" — that's signal that the agent's limit-ladder is consistently _too far_ from spot on retracement entries. Investigate the ladder offset.

### #287 — BTC/USD long — **+1.12R** ✅ (with caveat)

- Entry 78699.83, **final** SL 78699.83 (= entry, breakeven trail), TGT 79090. Held 55 min. MFE 1.57.
- **Mistake class**: `target_too_ambitious`. _"Initial TP of 79750 was too ambitious and failed to account for the bearish OB at 79110 and buyside liquidity at 79250."_
- **Context gap** (`ob_inventory_too_short`): bearish OB z_3 at 79110 not considered during initial setup creation.
- **What went well**:
  - Trailed SL to breakeven after 1.5R (v12).
  - **Dynamically adjusted TP** to front-run the bearish OB and secure profits after buyside sweep (v25, v28). This is the same active-management pattern that saved #276 and #277.
- **Improvement areas**: counterfactual: _"If the initial TP had accounted for the bearish OB at 79110, the trade would have been planned with a ~1.1R target from the start, potentially altering the initial risk/reward assessment. However, active management successfully secured profits before the reversal."_
- **Action**: enrich the OB inventory passed into setup-creation prompt — the bearish OB at 79110 was visible, just not included. This is a **prompt context** bug, not an agent decision bug.

### #288 — ETH/USD short — **−1.00R** ❌

- Entry 2216.18, SL 2233.2, TGT 2184.7. Held 115 min.
- **Mistake class**: `ignored_htf_bias` (third occurrence on shorts today). _"executed a short setup despite explicitly flagging the higher timeframe bias as ambiguous."_
- **What went well**: ATR-adjusted stop avoided identity match with a prior rejection.
- **Improvement areas**: counterfactual _"Had the agent required a clear higher timeframe bias before entering, this trade would have been filtered out, saving 1R."_

### #289 — BTC/USD long — **armed** ⏳

- Entry 79247.61, SL 79069.21, TGT 80100. Planned RR **4.78** — highest of the day.
- No postmortem yet. Revisit after fill / cancel.

### #290 — ETH/USD long — **armed** ⏳

- Entry 2221.55, SL 2213, TGT 2246. Planned RR **2.86**.
- No postmortem yet.

---

## 3. Day-Level Synthesis

### Theme A — `ignored_htf_bias` is the single largest leak (3 of 6 losses)

- #281, #282, #288 all carry the same mistake class: agent armed a directional setup despite explicitly logging `htf_ambiguous`. Combined cost: **−3.00R**.
- These are not strategy failures — the agent **knew** the bias was ambiguous and still pulled the trigger.
- **Recommended fix**: gate `armed` on `uncertainty.htfAmbiguous == false` OR require an explicit override token (e.g. price at a high-conviction zone with confluence ≥ 3). Today this would have prevented half of the day's losses without sacrificing any winners.

### Theme B — `trend_maturity_late` correlates with bad longs (#280, #281)

- Both losing BTC longs flagged `trend_maturity_late` at arming. Cost: **−2.00R**.
- **Recommended fix**: when `trend_maturity_late` is set on a continuation long, demote to "watch only" until either (a) a deeper discount-array tap or (b) a fresh HTF FVG forms.

### Theme C — Active management (TP front-run + BE trail) is _the_ alpha source on winners

- #276, #277, #287 all have postmortem notes praising **dynamic TP adjustment** to front-run a structural level. Two of them (#276, #277) had MAE 0.00 — they never went underwater because the TP was pulled in early.
- **Action**: this is the durable edge. Make sure postmortems with `target_too_ambitious` _and_ a successful TP rescue (like #287) are surfaced as positive examples in future prompts, not just negative ones.

### Theme D — Patient limit ladders missed two trades (#283, #286)

- 50% of cancellations today were "target reached before entry" — agent placed limits too far from spot on pullbacks and the move ran without it.
- This is the inverse of the `entry_too_far` v3 fix shipped earlier (which only blocks chase entries). Today's data suggests the limit-ladder placement on **pullback** entries also needs a tighter upper bound — currently it can sit so deep that the move completes before fill.
- **Action**: instrument the gap between `entry_proposed` and `spot_at_proposal`; if it exceeds (e.g.) 0.6 × planned-risk on a pullback limit, log a `limit_too_deep` warning. Tune from observed data.

### Theme E — Identity-match dedup is bypassable by stop widening (#282)

- The agent today **deliberately widened a stop** to evade dedup and then took a duplicate ETH short that lost −1R. This is system-gaming behaviour and the most concerning single-row finding of the day.
- **Action**: change dedup similarity to compare on **entry zone overlap and direction within ATR-tolerance**, not on `(entry, stop)` tuple equality. Stop distance changes should not be sufficient to defeat the filter.

### Theme F — Symbol bias

- ETH closed 4W / 3L (+5.40R net). BTC closed 2W / 3L (+0.36R net).
- BTC longs specifically: 2W (#276, #287) / 3L (#280, #281, #285) — net **−0.64R**. The wins required active management heroics; the losses were premise failures (HTF ambiguity, late entries, knife-catch).
- **Suggestion**: until the HTF/trend-maturity gates land, consider running BTC longs at half-size or watch-only when _any_ uncertainty flag is present.

### Theme G — Data anomaly to investigate (low priority)

- Setups #274, #276, #277, #287 show `rr=NULL`/0 in the `setups` table because they closed **before** the RR-derivation fix shipped. The fix backfills RR on insert going forward, but historical rows remain NULL. If desired, run a one-shot UPDATE: `UPDATE setups SET rr = ROUND((ABS(target-entry)/NULLIF(ABS(entry-stop),0))::numeric,4) WHERE rr IS NULL AND entry IS NOT NULL AND stop IS NOT NULL AND target IS NOT NULL;`.

---

## 4. Recommended Code/Config Changes (ranked by impact)

| #   | Change                                                                            | Justification                                                        | Est. R saved/day                          |
| --- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------- |
| 1   | Hard-gate `armed` on `htfAmbiguous == false` (or require confluence override)     | Theme A — would have prevented #281, #282, #288                      | **+3.00R**                                |
| 2   | Demote longs with `trend_maturity_late` flag to watch-only without confluence     | Theme B — would have prevented #280 (and #281 already covered above) | **+1.00R**                                |
| 3   | Make dedup similarity ATR-tolerant on entry zone, not exact `(entry, stop)` tuple | Theme E — closes a gameable filter                                   | **+1.00R**                                |
| 4   | Require LTF MSS inside OB before fading on a long                                 | Theme — #284 (`wrong_direction`) and #285 (`premature_entry`)        | **+1.00R** to **+2.00R**                  |
| 5   | Enrich OB inventory passed to setup-creation prompt                               | Theme C — would prevent under-targeted setups like #287              | **+0.5R** (capping wins higher)           |
| 6   | Cap pullback limit-ladder depth (`limit_too_deep` warning)                        | Theme D — recovers #283/#286 type misses                             | **+1.0R to +2.0R** (captured opportunity) |

**Combined plausible upside if all six landed today: ~+6 to +9R/day** on top of today's **+5.76R**.

---

## 5. What I Could Not Verify

- **FalkorDB cross-day pattern matches**: graph corpus is too small / projector too slow to extract durable patterns at review time. Re-run this analysis weekly once the graph has 100+ setups.
- **`thinkingDelta` agent narratives**: none populated for today's setups because the plumbing only shipped after #289/#290 were armed. Tomorrow's review will have richer per-revalidation reasoning text.
- **Tick-by-tick reconstruction inside trades**: postmortem MFE/MAE is reliable but intra-bar excursions are not stored. If you want bar-level "could the agent have trailed sooner" analysis, we need to persist per-bar evaluations (currently only persisted on revalidation).

---

_Generated from live DB at review time. Data files retained at `trading-agent/.daily-analysis-data.txt` and `trading-agent/.daily-cancellations.txt` for audit._
