# Audit Fix Plan — Setups #461–#490 (May 25–26, 2026)

Derived from the 30‑setup deep audit. Net window result: **−3.19R / 30 setups**,
sustained only by a single +2.59R win (#479 USD/JPY short). 100% of positive R
came from the deterministic BE+/MFE trail rule, not from LLM reasoning.

This plan does **not** alter the trail manager. Every fix either tightens
entry quality or kills wasteful churn.

---

## 0. P0 — Infrastructure

### P0.2 — Freeze R denominator at trigger time _(ship FIRST — data trust)_

- **Failure mode:** `realized_r` and live `mfeR` / `unrealizedR` compute against
  the **current** SL, so trail moves inflate R numbers and corrupt every
  downstream decision and report.
- **Evidence:** Setup **#454** USD/JPY long — stored `realized_r = 10.42`
  vs true **+0.526R** (exit 158.92652, entry 158.864, original SL 158.745
  → 11.9-pip risk denominator; but the DB used the trailed BE+ SL 158.870
  → 0.6-pip denominator, a ~20× inflation). The v19 rationale's
  _"mfeR 2.56 → 1.85"_ text is the same bug bleeding into agent
  decisions in real time.
- **Files:**
  - `trading-agent/src/agent/postmortem/outcomeJob.ts` — `evaluateOutcome`
    is the writer of `realized_r`.
  - `trading-agent/src/worker/liveSetupStatus.ts` — live `mfeR` /
    `unrealizedR` calc.
  - `trading-agent/src/db/migrations/` — new migration adding
    `entry_risk_distance` column to `setups`.
  - Any dashboard reader that aggregates `SUM(realized_r)`.
- **Change:**
  1. Add column `entry_risk_distance NUMERIC` to `setups`, populated
     once at the `triggered` lineage event from
     `|entry − stop_loss_at_trigger|`.
  2. In `outcomeJob.evaluateOutcome`:
     `realized_r = (exit_price − entry) × dirSign / entry_risk_distance`.
  3. In `liveSetupStatus`, compute `mfeR`, `maeR`, `unrealizedR` against
     the same frozen denominator.
  4. Backfill:
     `UPDATE setups SET entry_risk_distance = ABS(entry − stop) WHERE entry_risk_distance IS NULL;`
     then recompute `realized_r` for every closed row inside a
     transaction.
  5. Introduce a separate derived metric `trail_locked_r` =
     `(current_sl − entry) × dirSign / entry_risk_distance` for
     "what the trail has guaranteed" — different concept, different
     name, never overloaded onto `realized_r`.
- **Expected save:** Not R-recovery — **data-trust recovery**. Re-runs
  the May 25–26 audit honestly. Likely revises the net result _down_
  from −3.19R (most wins were trail-heavy and over-counted).
- **Risk:** Medium — touches reporting and a backfill. Wrap the backfill
  in a single transaction, snapshot pre-backfill values to
  `setups_realized_r_pre_p0_2` for audit.
- **Why it ships first:** every other fix below claims an R-impact;
  those claims cannot be validated until R is honest.

### P0.1 — Outcome-job latency / SL miss detection

- **Failure mode:** #8 outcome_job gap.
- **Evidence:** #486 candle stream showed SL touched 15:00 UTC; lineage
  shows `closed/sl_organic` at 16:30 UTC (71-min lag). Turned a BE+0.6R
  trail-lock into a −1R book.
- **Files:**
  - `trading-agent/src/agent/postmortem/outcomeJob.ts`
  - `trading-agent/src/worker/lifecycleSweeper.ts`
- **Change:**
  1. Heartbeat log `{symbol, cursor, candleCount, sweepLatencyMs}` per
     sweep; alert if `nowMs − cursorMs > 5 × SWEEP_INTERVAL_MS`.
  2. Persist `firstTouchTs` and `detectedTs` on the close lineage
     `extras` so the gap is auditable forever.
  3. Forced full-history re-scan fallback when
     `lastOutcomeCheckTs > max(2 × expectedHoldMinutes, 30 min)`.
- **Expected save:** 0.6–1.0R per missed detection.
- **Risk:** Low (telemetry + fallback only).

---

## 1. High-leverage fixes (ship first)

### H1 — Kill RR-gate gaming

- **Failure mode:** #3 (auto_deepen / auto_stretch / adaptive ceiling).
- **Evidence:** #464, #467, #469, #471, #478, #487. Net **−1.6R**.
  The agent itself wrote in #487’s cancel rationale:
  _“adaptive_rr armed at ceiling — math fit but structure didn’t.”_
- **Files:**
  - `trading-agent/src/worker/gateChain.ts` (P5 block, ~L265–L390 and
    R8 block at ~L380)
  - `trading-agent/src/agent/prompts/atlas.system.v2.ts` §RR rules
- **Change:**
  1. `auto_stretched_tp` must come from `stretchCandidates` AND new TP
     must clear the next structural level by ≥ `0.5 × ltfAtr`.
  2. `auto_deepened_entry` must stay inside the cited zone band AND
     deepen distance ≤ `0.3 × ltfAtr`.
  3. Reject ceiling-gamed setups when
     `working.riskRewardR < configuredMinRr × 0.85`
     with `rr_ceiling_floor_gamed`.
  4. Surface every applied adjustment in lineage
     `extras.gateChain.adjustmentsApplied`.
- **Expected save:** +1.6R + ~$5 compute.
- **Risk:** Med — ship behind `GATE_STRICT_RR=true`, shadow 24h.

### H2 — Hard-gate premium long when HTF range usage > 70%

- **Failure mode:** #1 premium long against HTF.
- **Evidence:** #471, #476, #485, #488. Net **−3.0R**.
- **Files:**
  - `trading-agent/src/worker/gateChain.ts` (new gate P3.5)
  - `trading-agent/src/agent/context/marketContextBlock.ts` already
    computes `calculatePremiumDiscount` (~L231)
  - `trading-agent/src/worker/tick.ts` plumbs context already
  - `trading-agent/src/agent/prompts/atlas.system.v2.ts` §H3
- **Change:**
  1. New gate **P3.5 `htf_range_polarity`** — reject
     `direction==='long' && htfRange.positionPct > 0.70`
     (mirror for shorts < 0.30).
  2. Override only if rationale cites a `discount FVG mitigation`
     AND the cited FVG id resolves structurally to the discount half.
  3. Prompt: note that persistence layer now enforces H3.
- **Expected save:** +3.0R.
- **Risk:** Low — promoting a prompt rule to a gate.

### H3 — Front-run pre-check on entry vs spot

- **Failure mode:** #2 TP/entry front-run.
- **Evidence:** #463, #468, #474, #481, #483. 0R but ~$13 compute
  waste and 5 wasted setup slots.
- **Files:**
  - `trading-agent/src/worker/gateChain.ts`
  - `trading-agent/src/worker/agentSetupReevaluator.ts`
- **Change:**
  1. New gate **R9 `entry_too_far_from_spot`** — reject if
     `|entry − spot| > min(2 × ltfAtr, 0.8 × distanceToCitedZone)`.
  2. Reevaluator auto-cancel: setup armed ≥90 min and price never
     came within `1.5 × ltfAtr` of `entry`
     → `cancel reason: staleness_floor_breached`.
- **Expected save:** $13 + ~0.5R opportunity.
- **Risk:** Low.

---

## 2. Medium-leverage fixes

### M1 — In-trade SL tightening guard

- **Failure mode:** #4 (wash → loss via LLM tighten).
- **Evidence:** #471 (−1R), #478 (−1R from +0.4R), #486 (−1R from
  +0.6R). Net **−1.8R**.
- **Files:**
  - `trading-agent/src/tools/setup/proposeMutate.ts` (SL-update branch
    ~L600–L700)
  - `trading-agent/src/worker/agentSetupMutations.ts`
- **Change:** Reject SL tightens that
  - move SL closer than `max(0.7 × originalRiskDistance, currentMinStopDistance)` from spot, OR
  - shorten distance from spot by > 40% in one mutation.
    Reason code `sl_tighten_excessive`. Trail manager bypasses this.
- **Expected save:** +1.0–1.8R.
- **Risk:** Low — trail logic is on a separate path.

### M2 — Session-realized-R hard gate (≤ −2R = no new setups)

- **Failure mode:** #7 counter-trend after −2R session.
- **Evidence:** #477, #481, #482, #485. Net **−1.0R**.
- **Files:**
  - `trading-agent/src/tools/circuit-breakers/index.ts`
    (new `B5_SessionRealizedRGate`)
  - `trading-agent/src/worker/tick.ts` already loads
    `getSessionPnlForSymbol` (~L367)
  - `trading-agent/src/workflow/steps/step02-preflight.ts` — invoke
    right after B2
- **Change:** Fail-closed if `sessionPnl.realizedR ≤ −2.0R` per symbol.
- **Expected save:** +1.0R.
- **Risk:** Low — mirrors B2 plumbing.

### M3 — Zone polarity registry

- **Failure mode:** #5 zone identity drift.
- **Evidence:** #465, #470, #472, #480, #489. ~$15 compute, no R but
  consumed reasoner cycles.
- **Files:**
  - `trading-agent/src/tools/zones/detectMitigationBlock.ts` already
    has `polarityFlippedRecentlyAt`
  - `trading-agent/src/agent/context/marketContextBlock.ts`
  - `trading-agent/src/worker/gateChain.ts`
- **Change:**
  - In-memory variant first: extend `bundle.zones` with
    `recentPolarityFlips[]`, gate **D5 `zone_polarity_drift`** rejects
    if cited zone’s bucket has an opposing polarity within last 4h.
  - If the in-memory variant proves insufficient, add Postgres table
    `zone_polarity_history(symbol, bucket, polarity, last_seen_ts)`.
- **Expected save:** ~$15 compute + bad-setup churn.
- **Risk:** Med — start with in-memory.

---

## 3. Low-leverage fixes

### L1 — Enforce B3 dead-session at _create_ time

- **Failure mode:** #6 dead-session arming.
- **Evidence:** #466, #467, #490. ~$8 compute.
- **Files:**
  - `trading-agent/src/tools/setup/proposeMutate.ts` create-handler
  - `trading-agent/src/tools/circuit-breakers/index.ts`
- **Change:** Call `checkSessionFilter` at create-time; reject
  `dead_session_arm_blocked` if `sessionQuality === "dead"`.
- **Expected save:** $8.
- **Risk:** Low.

### L2 — Noise-distance stop floor on 5p-ATR pairs

- **Failure mode:** #9 (0.7–7 pip stops).
- **Evidence:** #469, #471, #476, #478, #485. ~−3.82R (overlaps with
  H1/H2; ~+0.5R net incremental).
- **Files:**
  - `trading-agent/src/worker/tick.ts` (~L953–L1021) — raise
    `SYMBOL_ABSOLUTE_FLOOR` and the ATR multiple from 1.5 to **1.8**.
  - `trading-agent/src/agent/prompts/atlas.system.v2.ts`
- **Expected save:** ~+0.5R incremental.
- **Risk:** Low.

---

## Implementation order

| Wave | Fix                           | Why                                                                                             |
| ---- | ----------------------------- | ----------------------------------------------------------------------------------------------- |
| 1    | **P0.2 R-denominator freeze** | Every R number is suspect until this lands. Found via #454 (10.42R → 0.526R, ~20× inflation).   |
| 1    | P0.1 telemetry                | Need outcome-gap data before measuring anything.                                                |
| 2    | H1, H2                        | Together flip the audited window from −3.19R to **+1.4R** (numbers to be re-checked post-P0.2). |
| 3    | H3, M1                        | Stop the compute bleed and wash → loss pattern.                                                 |
| 4    | M2, M3                        | Behavioral guardrails on existing plumbing.                                                     |
| 5    | L1, L2                        | Polish.                                                                                         |

## Quick-win PR — `GATE_STRICT_V1=true`

Ship **H1 + H2 + M1** together:

- All in `gateChain.ts` + `proposeMutate.ts`.
- Combined expected R recovery: **+5.4R / comparable 30-setup window**.
- ~150 LoC. Single rollback switch.

## Validation harness

Add `trading-agent/src/db/cli/replayGateChain.ts`:

1. Read a setup id, reconstruct `GateChainContext` from lineage
   `extras` snapshot at create time.
2. Run current `gateChain` and patched `gateChain` side-by-side.
3. Emit a CSV diff. Replay all 30 audited setups; assert expected
   accept/reject pattern before merging each fix.

## Explicitly out of scope

- Touching the BE+/MFE trail manager (the only profitable component).
- Prompt-only fixes for items already in the prompt that the agent
  walked past (premium-long, dead-session, zone polarity).
- More LLM reasoning steps — fixes move enforcement into
  deterministic gates.
- New tables unless absolutely required (M3 in-memory first).
