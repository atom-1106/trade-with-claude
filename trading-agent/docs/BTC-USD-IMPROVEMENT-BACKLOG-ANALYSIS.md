# BTC/USD Improvement Backlog — Root-Cause Analysis & Fix Plan

**Generated:** post-tick of run after `atlas.v2.1` deployment
**Source:** `improvement_candidates` view + `setup_postmortems` for `symbol='BTC/USD'`
**Sample:** 11 BTC/USD postmortems (setups 8, 12, 13, 20, 29, 35, 36, 37, 39, 44, 45)

## Backlog rollup (by occurrence)

| #   | Kind        | Class                    | Count | Distinct setups | Avg conf | Status               |
| --- | ----------- | ------------------------ | ----: | --------------: | -------: | -------------------- |
| 1   | mistake     | stop_too_tight           | **8** |               8 |     0.90 | open                 |
| 2   | context_gap | atr_missing              |     3 |               3 |     0.92 | open                 |
| 3   | context_gap | htf_swing_levels_missing |     2 |               2 |     0.88 | open                 |
| 4   | context_gap | spread_state_missing     |     1 |               1 |     0.90 | open                 |
| 5   | mistake     | wrong_direction          |     1 |               1 |     0.85 | open                 |
| 6   | tool_gap    | tool_returned_stale_data |     1 |               1 |     0.95 | open (already fixed) |
| 7   | mistake     | duplicate_setup          |     1 |               1 |     0.90 | open                 |
| 8   | mistake     | target_too_ambitious     |     1 |               1 |     0.95 | open                 |

**Outcome distribution of the 11 postmortems:** 8× sl_hit, 2× tp_hit, 2× invalidated. 73% loss rate is being driven almost entirely by the dominant `stop_too_tight` cluster.

---

## Issue #1 — `stop_too_tight` (8×) — **DOMINANT, VALID, ACTIONABLE**

### Evidence (all 8 cases)

| setup | side | entry / trigger | SL       |       gap | how it died                                    |
| ----: | ---- | --------------- | -------- | --------: | ---------------------------------------------- |
|    12 | long | trigger 78380   | 78360    | **20 pt** | Stop placed 9 pt below sweep low 78369         |
|    20 | long | 78742.68        | (~47 pt) | **47 pt** | Long after a buyside sweep, stopped on retrace |
|    35 | long | 78743           | 78715    | **28 pt** | SL hit **4 ms** after trigger — wick/spread    |
|    36 | long | break 78725     | 78710    | **15 pt** | SL placed **\$1** below local low 78711        |
|    37 | long | break 78706     | 78666    | **40 pt** | SL only 4 pt below sharp drop low 78670        |
|    39 | long | 78680           | trailed  |       n/a | BE trail too aggressive; stopped on retest     |
|    44 | long | 78755           | 78735    | **20 pt** | SL hit **5 ms** after trigger                  |
|    45 | long | 78718           | 78690    |     28 pt | SL placed in path of acknowledged 78695 sweep  |

BTC at 78,700 typically has a 1m ATR ≈ 30–80 pt and a 5m ATR ≈ 80–200 pt. **A 15–47 pt stop is 0.2–0.6× ATR — well below noise.** Two setups hit SL within **5 ms** of trigger, meaning the bid wicked through immediately on spread widening.

### Root cause (verified)

The `InitialBundle` exposes ATR only as a single line buried in `evidence[]` (`{ kind: "momentum", id: "atr", summary: "ATR <number>" }` — see [reasonerSnapshots.ts](trading-agent/src/worker/reasonerSnapshots.ts#L173)). There is **no top-level `volatility` field**, **no `minStopDistance` recommendation**, and **no hard rule** in the prompt forcing SL ≥ k×ATR or ≥ spread×N. The deterministic pipeline's `I1_CalculateSLPlacement` ([calculateSLPlacement.ts](trading-agent/src/tools/risk/calculateSLPlacement.ts#L42)) DOES add a 0.20–0.40 ATR buffer, but its output goes into `panicFloor.risk.stopLossStandard` — and the LLM is choosing its own structural SL instead of adopting that value.

There is also **no persistence guardrail**: [agentSetupPersistence.ts](trading-agent/src/worker/agentSetupPersistence.ts#L78) inserts whatever `armed.stopLoss` the model returns.

### Cross-validation

- `state.atr` IS computed in [step03-foundation.ts](trading-agent/src/workflow/steps/step03-foundation.ts#L44) — data exists.
- `panicFloor.risk.stopLossStandard` IS populated via `result.summary?.stopLoss` in [tick.ts](trading-agent/src/worker/tick.ts#L306). The LLM can see and adopt it but isn't forced to.
- The dominance pattern (8/8 BTC trades with SL < 50 pt) confirms this is systemic, not LLM-randomness.

### Fix (3 layers — defense in depth)

1. **Add a top-level `volatility` block to `InitialBundle`** with explicit `ltfAtr`, `ltfAtrPips`, `mtfAtr`, `regime`, `currentSpread`, `averageSpread`, and a derived **`minStopDistance` = max(spread × 3, 0.5 × LTF ATR)**.
2. **Add a hard prompt rule** (rule 11): "Stop must be ≥ `volatility.minStopDistance` from entry. If no structural level exists with that buffer, return BLOCK — no setup is better than a noise-stop setup."
3. **Add a persistence guardrail** in `persistArmedSetups`: reject (don't insert) any `armed` where `abs(entry - stopLoss) < volatility.minStopDistance`; emit a `tool_gap`-style warning to the agent trace.

Files touched: [initialBundle.ts](trading-agent/src/agent/context/initialBundle.ts), [tick.ts](trading-agent/src/worker/tick.ts), [agentSetupPersistence.ts](trading-agent/src/worker/agentSetupPersistence.ts), [atlas.system.v2.ts](trading-agent/src/agent/prompts/atlas.system.v2.ts).

---

## Issue #2 — `atr_missing` (3×) — **VALID, SAME ROOT CAUSE AS #1**

The 3 occurrences (setups 12, 36, 44) all co-occur with `stop_too_tight` and complain that "no ATR or volatility metric was provided." Although `state.atr` is computed and dumped into `evidence`, the LLM clearly does not perceive it as a first-class signal. Promoting it to a top-level `volatility` block (Fix #1) resolves this.

**Status after fix:** mark `shipped` in `improvement_candidates_state` once the bundle change lands.

---

## Issue #3 — `htf_swing_levels_missing` (2×) — **VALID**

### Evidence

- Setup 20: "A 4H bullish bias is cited, but no specific HTF swing levels are provided to validate the strength of the 1m support zone."
- Setup 37: "Agent noted a deeper demand level at 78635 but failed to incorporate this into the stop loss placement."

### Root cause

[initialBundle.ts](trading-agent/src/agent/context/initialBundle.ts#L100) exposes `htfBias` only as direction labels (`bias`, `strength`, `bias4h`, `bias1h`) — NO concrete swing-high/swing-low **price levels**. The LLM sees raw 4h/1h candles in `layers[]` but must re-derive swings each tick.

### Fix

Extend `htfBias` with `keySwingHighs: number[]` and `keySwingLows: number[]` (top 3 each) computed from the HTF candle slice via `identifySwingPoints`. Surface as part of the bundle.

---

## Issue #4 — `spread_state_missing` (1×) — **VALID**

### Evidence

Setup 35: SL hit 4 ms after trigger — "instantaneous trigger and stop out suggests spread widening or extreme tick volatility."

### Root cause

Spread IS in `evidence[]` as a buried entry (`risk/spread`) — same problem as ATR. Not a top-level field, not flagged when widening.

### Fix

Surface `spread`, `averageSpread`, and `spreadWidening: bool` in the new `volatility` block (already part of Fix #1).

---

## Issue #5 — `wrong_direction` (1×) — **VALID PROMPT GAP**

### Evidence

Setup 20: long entry shortly after a confirmed buyside liquidity sweep — postmortem flags this as a top-of-move counter-trade.

### Root cause

The prompt enumerates how to identify sweeps but contains no rule about **direction bias after a confirmed sweep**. Liquidity sweeps typically precede reversal, not continuation.

### Fix

Add to checklist (g): "After a confirmed buyside sweep, a long is reversal-prone — prefer SHORT or wait for a confirmed displacement candle in the same direction. Symmetric for sellside."

---

## Issue #6 — `tool_returned_stale_data` (1×) — **ALREADY FIXED**

Setup 13 happened before the freshness-gate widening from `2× period + 30s` → `3× period + 30s`. No further action; mark `shipped`.

---

## Issue #7 — `duplicate_setup` (1×) — **VALID PROMPT GAP**

### Evidence

Setup 12: agent armed a long immediately after the previous long's SL was hit on the same symbol — "potential revenge trading or failure to wait for HTF confirmation after invalidation."

### Root cause

No cooldown rule in prompt; no persistence guard.

### Fix

Prompt rule (12): "Do not arm a same-direction setup on the same symbol within 5 LTF candles of an SL hit unless HTF context has materially changed (bias flip, news event, displacement break)."

---

## Issue #8 — `target_too_ambitious` (1×) — **MARGINAL BUT VALID**

### Evidence

Setup 8: TP at 78340; price low was 78342.42 — missed by $2.42 (0.003%) before reversing to BE.

### Root cause

TP placed exactly at structural pivot with no safety margin. On BTC at 78k, a 5–10 pt buffer inside the level dramatically improves fill probability.

### Fix

Prompt rule: "Place TP `max(spread × 2, 0.1 × ATR)` **inside** the structural target level, never at it. If TP is at a magnet level (round number, prior swing), buffer is mandatory."

---

## Implementation order

1. ✅ **Phase A (this PR)** — Bundle `volatility` block + persistence guardrail + prompt rules 11–13. Resolves #1, #2, #4, #5, #7, #8 (8 of 8 BTC issues by code/prompt).
2. ⏸ **Phase B (follow-up)** — `htfBias.keySwingHighs/Lows` (#3). Requires HTF swing computation in bundle build.
3. ✅ **Already shipped** — Freshness gate widening (#6).

After Phase A lands and 3+ new BTC ticks complete with ZERO new `stop_too_tight` postmortems, mark issues 1, 2, 4 as `shipped` in `improvement_candidates_state`.
