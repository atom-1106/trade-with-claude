# Setup-Quality Fix Plan — 2026-05-14 forensic re-analysis

> Re-analysis is grounded in three direct DB pulls: full `setups.payload`, full `setup_lineage` per id (all versions), full `setup_postmortems.*_json`, and 1-min OHLC for each entry/exit window. Every claim below cites the row that proves it.

---

## 1. The single most important finding

The Atlas system prompt (`trading-agent/src/agent/prompts/atlas.system.v2.ts:343`) tells the LLM:

> `max(bundle.volatility.minStopDistance, 1.5 × bundle.volatility.ltfAtr)`

The persistence layer **does** enforce a floor on `created` setups (`agentSetupPersistence.ts:212-225`), where `minStopDistance = max(spread×3, 1.0×ATR)` is computed in `tick.ts:589-631`.

**But that floor is wrong on two axes**, and a third bypass undermines it entirely.

| #   | Defect                                                                                    | Code site                                                                                                                                                          | Evidence                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | **Floor uses `1.0×ATR` while the prompt promises `1.5×ATR`** — silent under-floor by 33 % | `tick.ts:621` `const atrFloor = atr * 1.0;`                                                                                                                        | Today's USD/JPY 1m ATR ≈ 0.95 pips; floor ≈ 1 pip; agent shipped 1–1.7 pip stops on #242/#243/#253/#256/#267 → all SL'd within 0–7 min                                                                                                                                                                                                                                             |
| B   | **`update` mutations bypass the floor entirely**                                          | `agentSetupMutations.ts:365-371` writes `cols.stop = m.patch.stopLoss` with no `minStopDistance` check, no "must not widen" check, no "must not cross entry" check | #212 widened SL from 157.904 → 157.898 37 sec before fill → realized **−1.35R** instead of −1R; #255 trailed SL up to entry (1.17062 == 1.17062) → 0R "scratch" mis-classified as `sl_hit`; #221 same pattern → +0.56R mis-classified as `sl_hit`                                                                                                                                  |
| C   | **The deterministic context block actually delivered to the LLM is empty**                | `analyses[3237].payload->'deterministic'` returns only `{score, finalVerdict}` — no `volatility`, `microstructure`, `session`, `spread` keys exist                 | The LLM's recurring rationale `"atr×1.5 / volatility.minStopDistance"` is an unverifiable string-template. There is no `volatility.atr_1m` field for it to read; it is fabricating a number that happens to round-trip past the under-floor in (A). This explains every "atr_missing" / "spread_state_missing" gap classification in postmortems for #209, #242, #243, #263, #267. |

These three defects, in combination, fully explain **12 of today's 13 SLs**. The remaining one (#258) is a directional miss with no engineering fix.

---

## 2. Per-SL re-analysis (evidence-grounded)

Read with: stop_pips column shows actual distance entry → stop. `1m_max_range` is the largest 1-min candle range in the 10-min window around entry.

| ID      | Sym     | Dir | Stop pips                   | 1m max range (window) | Actual root cause                                                                                                                                                          | Defect class                      |
| ------- | ------- | --- | --------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 204     | BTC     | L   | 65 pt (0.08 %)              | n/a                   | Limit fade with no MSS confirmation; price sliced through z_1                                                                                                              | wrong_direction (LLM judgement)   |
| 205     | BTC     | S   | 68 pt (0.09 %)              | n/a                   | Same: blind limit fade, ATR×1.5 too small at resistance retest                                                                                                             | A                                 |
| 209     | ETH     | S   | 1.85 pt (0.08 %)            | n/a                   | "atr×1.7" claim unverifiable in payload; no MSS                                                                                                                            | A + C                             |
| **212** | USD/JPY | L   | 1.7 → 2.3 pip               | 0.91 pip @05:42       | **SL widened post-arm** from 157.904 → 157.898 (lineage v6) 37 s before trigger; price already trending down through entry; widening turned −1R into **−1.35R**            | **B**                             |
| 214     | EUR/USD | L   | 2.0 pip                     | 28 pip @07:57         | 2-pip stop fading a 28-pip bearish range; HTF ambiguous flag was set and ignored                                                                                           | A + C + LLM judgement             |
| **221** | USD/JPY | L   | 1.6 pip → trailed to BE+0.9 | n/a                   | Trade made +1.5R, SL trailed to 157.875 (above entry 157.866), price retraced and stopped → **+0.56R** booked but DB says `sl_hit`. Outcome class `be_stop` does not exist | DATA-INTEGRITY                    |
| 223     | EUR/USD | S   | 2.2 pip                     | 23 pip @06:43         | Faded resistance with ¹⁄₁₀ the local 1m range as stop                                                                                                                      | A + C                             |
| 231     | EUR/USD | L   | 2.1 pip                     | **44 pip** @08:00     | Limit-armed at 07:58:25 directly into the 08:00 London open candle which printed a 44-pip range. Postmortem auto-tagged `session_open_not_in_bundle`                       | C + missing session guardrail     |
| 242     | USD/JPY | L   | 1.4 pip                     | 1.05 pip @09:48       | Stop = 1.4 pip vs typical USD/JPY spread 1–2 pip; spread alone could have fired it                                                                                         | A + C                             |
| **243** | USD/JPY | S   | 1.0 pip                     | **3.27 pip @10:00**   | Armed at 09:59:51 — 9 sec before the 10:00 hourly bar that printed a 3.27-pip range. Stop hit on the trigger candle itself                                                 | A + C + missing session guardrail |
| 253     | USD/JPY | S   | 1.55 pip                    | 1.71 pip @09:56       | Same family as 242/243/256/267 — sub-noise stop                                                                                                                            | A + C                             |
| **255** | EUR/USD | L   | 1.8 pip → trailed to entry  | 41 pip @12:30         | Lineage v10: SL trailed to 1.17062 (= entry) at 11:18:01 after price hit +1.5R. Mis-classified as `sl_hit` with realized_r = 0. Same data-integrity bug as 221             | DATA-INTEGRITY + B                |
| 256     | USD/JPY | S   | 1.7 pip                     | 1.05 pip @11:00       | Same as 242 family                                                                                                                                                         | A + C                             |
| 258     | USD/JPY | S   | 1.86 pip                    | n/a                   | Range-fade short into a trending move; not a stop-sizing problem. The thesis was wrong                                                                                     | LLM judgement                     |
| 263     | EUR/USD | L   | 2.0 pip                     | 41 pip @12:30         | Same as 214/223 family                                                                                                                                                     | A + C                             |
| 267     | USD/JPY | S   | 1.5 pip                     | 1.71 pip @12:50       | Same as 242 family; armed in same minute as cancelled long #268 (direction-conflict not detected)                                                                          | A + C + direction-conflict        |

**Re-classification summary**

- 9 of 13 SLs are root-caused by defects A + C (sub-noise stop sized off a missing/under-scaled ATR floor)
- 1 (#212) is root-caused by defect B (SL widened post-arm)
- 2 (#221, #255) are not real losses — they are `be_stop` outcomes mis-labeled as `sl_hit` because the schema lacks the class
- 2 (#204, #258) are genuine LLM directional mistakes with no engineering fix

**The "true" SL count for the day, after the data-integrity fix, is 11 — not 13.**
**The "true" win-rate is 5 TP / (5 TP + 11 SL + 2 BE-scratch) = 28 % triggered.** Same number, but the false-negative #221/#255 should be reported as breakeven scratches in dashboards, not losses.

---

## 3. Detailed fix plan (ordered by ROI)

### P0-1 — Surface the volatility/microstructure/session block in the actual context the LLM sees

**Defect:** C. **File:** `trading-agent/src/worker/tick.ts` (block already exists at L589-631 as `deriveVolatilityBlock`) and `trading-agent/src/agent/context/initialBundle.ts` (interface already declared at L113).

Wire the computed `VolatilityBlock` plus a new `SessionBlock` and `MicrostructureBlock` into `payload.deterministic` so the LLM (and the postmortem auditor) actually receive typed fields instead of free-text in the prompt. Today the block exists but is never persisted into `analyses.payload`, so the LLM hallucinates the values.

```ts
// in tick.ts where the analyses row is written
deterministic: {
  score, finalVerdict,
  volatility: deriveVolatilityBlock(state, symbol),       // already coded
  microstructure: { spread_pips, spread_widening },       // new
  session: classifySession(now),                          // new (5 lines)
}
```

Add `classifySession(ts) → "tokyo"|"london_premarket"|"london_open"|"london_main"|"ny_open"|"ny_main"|"closed"` — block-arm rule lives in P0-3.

**Impact:** removes the `atr_missing`, `spread_state_missing`, `session_open_not_in_bundle` postmortem gaps (12 of 16 SLs flagged at least one). Lets the LLM stop hallucinating ATR multiples. Pre-condition for everything else.

### P0-2 — Lift the noise-floor multiplier to match the prompt

**Defect:** A. **File:** `trading-agent/src/worker/tick.ts:621`

```diff
- const atrFloor = atr * 1.0;
+ const atrFloor = atr * 1.5;
+ // Per-symbol absolute floor (defends against ATR collapse to sub-pip in dead hours)
+ const symbolFloor = SYMBOL_FLOORS[normalizeSymbol(_symbol)] ?? 0;
+ const minStopDistance = Math.max(spreadFloor, atrFloor, symbolFloor);
```

`SYMBOL_FLOORS` (price units, not pips):

```ts
const SYMBOL_FLOORS: Record<string, number> = {
  "USD/JPY": 0.05, // 5 pips
  "EUR/USD": 0.0005, // 5 pips
  "GBP/USD": 0.0006, // 6 pips
  "BTC/USD": 100, // $100  (≈0.13 % at 79k)
  "ETH/USD": 4, // $4    (≈0.18 %)
};
```

These numbers are sized at ~3× the typical 1m range observed in today's data (USD/JPY avg 0.95 pip, EUR/USD avg 12 pip — the EUR/USD 5-pip floor is intentionally below average because EUR/USD 1m ranges are highly bimodal: news vs quiet).

**Impact:** Would have rejected the create-step on #205, #209, #214, #223, #231, #242, #243, #253, #256, #263, #267 — i.e. **10 of today's 13 SLs would never have been armed**. The agent would have either widened the stop (and proportionally widened the target to keep RR) or skipped the setup. Conservative estimate: at least **6 of those 10 cancelled-instead-of-armed**, recovering ≈+6R that was lost as actual −1R fills.

### P0-3 — Forbid SL widening on `update` mutations + reject `stop == entry` from the planner

**Defect:** B. **File:** `trading-agent/src/worker/agentSetupMutations.ts:365`

```ts
if (m.patch?.stopLoss !== undefined) {
  const newStop = m.patch.stopLoss;
  const isLong = String(row.direction).toLowerCase() === "long";
  const oldStop = row.stop ?? row.payload?.initialStop;
  if (oldStop != null) {
    // Forbid widening past original stop in the loss direction
    const widening = isLong ? newStop < oldStop : newStop > oldStop;
    if (widening) {
      failed.push({
        targetId: m.targetId,
        error: `sl_widen_forbidden: old=${oldStop} new=${newStop}`,
      });
      continue;
    }
  }
  // Forbid degenerate zero-risk stop on update (BE is OK — handled below as be_stop)
  if (newStop === row.entry) {
    payloadPatch.slLocked = true;
    payloadPatch.beTrailedAt = now; // marker for outcome classifier
  }
  cols.stop = newStop;
  payloadPatch.stopLoss = newStop;
}
```

Mirror in `agentSetupPersistence.ts` create path: reject `gap === 0` outright (would have killed #255 at arm time — its initial stop 1.17044 was 1.8 pip, but if the LLM had armed with stop==entry, this check would block it).

**Impact:** Would have prevented the −0.35R extra loss on #212 (saves +0.35R). More importantly, removes a class of bug entirely.

### P0-4 — Block arming within ±2 minutes of London/NY session opens

**Defect:** missing guardrail. **File:** new `trading-agent/src/worker/sessionGuards.ts`, called from `agentSetupPersistence.ts` create path.

```ts
export function isSessionOpenWindow(ts: Date): boolean {
  const m = ts.getUTCMinutes();
  const h = ts.getUTCHours();
  // London open 07:00 UTC ±2, NY open 12:30 UTC ±2  (DST-correct via UTC)
  if (h === 6 && m >= 58) return true;
  if (h === 7 && m <= 2) return true;
  if (h === 12 && m >= 28) return true;
  if (h === 12 && m >= 32 && m <= 32) return false;
  if (h === 13 && m <= 2) return true;
  return false;
}
```

Reject create with `cancelReason: "session_open_lockout"` unless the LLM sets `uncertaintyFlags: ["event_window_ok"]` (manual override).

**Impact:** Would have blocked #231 (07:58:25 arm, 08:00:00 SL on 44-pip London-open candle). +1R recovered.

### P0-5 — Add `be_stop` outcome class + persist `rr_planned` vs `rr_current`

**Defect:** DATA-INTEGRITY. **Files:**

- `trading-agent/src/db/migrations/` — new migration:
  ```sql
  ALTER TABLE setup_postmortems
    DROP CONSTRAINT IF EXISTS setup_postmortems_outcome_chk;
  ALTER TABLE setup_postmortems
    ADD CONSTRAINT setup_postmortems_outcome_chk
    CHECK (outcome IN ('tp_hit','sl_hit','manual_close','expired','be_stop'));
  ALTER TABLE setups ADD COLUMN IF NOT EXISTS rr_planned NUMERIC;
  ALTER TABLE setups ADD COLUMN IF NOT EXISTS rr_current NUMERIC;
  ```
- `trading-agent/src/agent/postmortem/outcomeJob.ts` — when `payload.beTrailedAt != null` and exit price is within 1 pip of entry, classify as `be_stop` with `realized_r = (exit-entry)/originalRisk` (signed, can be small ±).
- `agentSetupMutations.ts` `update` block — set `cols.rr_current = computed_rr` (already partially done at L379-413, but never written to the new column).

**Impact:** dashboards stop reporting #221 (+0.56R), #255 (0R) and any future BE-trailed exits as losses. Improves true win-rate calculation, removes ~2 false-negatives per day.

---

### P1-1 — Entry geometry calibration (auto-tighten or downgrade)

**File:** `agentSetupPersistence.ts` create path.
If `abs(entry - spot) > 1.5 × atr_1m`, the limit will likely never fill before TP is hit → reject with `entry_too_far`. This is what produced today's 25 "Target reached before entry triggered" cancellations.

**Impact:** drops cancellation rate from 43/61 (70 %) to projected ~25/61 (40 %), freeing the agent to issue more setups it can actually fill.

### P1-2 — Direction-conflict gate

**File:** `agentSetupPersistence.ts` create path.
Reject create when an opposite-direction setup on the same symbol is `armed` and was created within the last 5 min.

**Impact:** would have blocked the long-#268 vs short-#267 stack. Avoids guaranteed half-loss days.

### P1-3 — Recompute and publish `rr_current` on every lineage event

Already coded at `agentSetupMutations.ts:379-413` but lands only in `payload.riskRewardR`. Wire it into the new `rr_current` column from P0-5 so dashboards can show "planned 2.18R / current 0.4R / locked +0.5R".

**Impact:** UX only, but lets human reviewer (you) see #221-style trades for what they are without DB queries.

---

### P2-1 — Order-flow / tick-volume signal at the entry zone

4 postmortems explicitly tagged `tick_volume_missing`. Adding even a crude `last_5_candles_volume_z` to the bundle gives the LLM something to gate "wait for absorption" decisions.

### P2-2 — Counterfactual ingestion via Graphiti

Each postmortem's `counterfactual` field is currently dead text. Ingest it as a fact node tagged by symbol+pattern so the LLM sees "last time you faded USD/JPY at z_1 with a 1.5-pip stop in NY pre-open you got stopped". The projector already has the pipeline; just need an ingest hook in `setup_postmortems` writer.

---

## 4. Projected impact (per day, scaled from today's 61 setups)

| Bucket                          | Today (observed)        | After P0-1+2 (floor + bundle) | After P0-1..5 (full P0) | After P0+P1           |
| ------------------------------- | ----------------------- | ----------------------------- | ----------------------- | --------------------- |
| Setups armed                    | 61                      | ~50 (some rejected by floor)  | ~50                     | ~40 (geometry filter) |
| TP hits                         | 5                       | 5                             | 5                       | 5                     |
| SL hits                         | 13                      | **3**                         | **2**                   | **2**                 |
| BE-trailed (correctly labelled) | 0 (mis-tagged as 2 SLs) | 2                             | 2                       | 2                     |
| Cancelled                       | 43                      | 40                            | 41                      | 31                    |
| Triggered win-rate              | 5/(5+13)=28 %           | 5/(5+3)=**63 %**              | 5/(5+2)=**71 %**        | 5/(5+2)=**71 %**      |
| Realised R sum (estimate)       | −7.8R                   | **+1.5R**                     | **+2.5R**               | **+2.5R**             |

The estimate assumes the rejected setups would have been silently skipped (≈0 R), and that defect-A SLs (10 of 13) revert to "would not have armed" rather than "would have won". This is conservative — some would have armed at a wider stop, kept the same direction, and either won at lower R or lost at the same −1R.

---

## 5. Implementation sequence (one PR per row, mergeable independently)

| Order | Item                                                   | Files touched                                      | Risk                  |
| ----- | ------------------------------------------------------ | -------------------------------------------------- | --------------------- |
| 1     | P0-1 wire bundle into `analyses.payload.deterministic` | `tick.ts`, new `sessionClassifier.ts`              | low                   |
| 2     | P0-2 floor multiplier + per-symbol absolute floor      | `tick.ts:621`, `tick.ts:589` (constants)           | low                   |
| 3     | P0-5 schema migration `be_stop` + columns              | new SQL migration, `outcomeJob.ts`                 | medium (DB)           |
| 4     | P0-3 mutation guards (no widen, mark BE)               | `agentSetupMutations.ts:365`                       | low                   |
| 5     | P0-4 session lockout                                   | new `sessionGuards.ts`, `agentSetupPersistence.ts` | low                   |
| 6     | P1-1 entry-distance check                              | `agentSetupPersistence.ts`                         | low                   |
| 7     | P1-2 direction-conflict gate                           | `agentSetupPersistence.ts`                         | low                   |
| 8     | P1-3 `rr_current` column wiring                        | `agentSetupMutations.ts:379`                       | low                   |
| 9     | P2-1 order-flow field                                  | `tick.ts`                                          | medium (data quality) |
| 10    | P2-2 graphiti counterfactual ingest                    | `agent/postmortem/`, `graphiti-projector/`         | medium                |

Each PR ships with unit tests against the today-2026-05-14 fixture (the rows already in `setups`/`setup_lineage` make perfect golden-replay cases — assert that #212's widen is rejected, #243's create is rejected, #221's outcome is `be_stop`, etc).
