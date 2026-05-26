# Stage 0.4e — tools-mode shadow-run runbook

**Status**: code support shipped 2026-05-17. Operational rollout pending live session.

## What ships in code

- New env var: `AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS` (default empty).
  - Comma-separated list of symbols that always use `tools` interface,
    regardless of the global `AGENT_SETUP_INTERFACE` flag.
  - Case-insensitive; `/`, `_`, `-` are stripped when matching, so
    `EUR/USD` and `EUR_USD` are interchangeable.
- New helper: `resolveSetupInterface(cfg, symbol)` in [src/config/env.ts](../trading-agent/src/config/env.ts).
- Wired through 5 call sites:
  - `tick.ts`: `agentMeta.promptVersion`, `agentMeta.setupInterface`,
    envelope-skip branch, mutation-apply branch.
  - `claudeCodeRunner.ts`: system-prompt selection (`atlas.v2.9` vs `atlas.v3.0`).
- Tests: 4 new in [tests/config.env.test.ts](../trading-agent/tests/config.env.test.ts).

## Shadow-run procedure

### 1. Pick the shadow symbol

EUR/USD is the recommended default — highest tick volume in our feed,
so the sample size for one session is largest.

### 2. Enable

Either via env-file (process restart) or the dashboard `app_config`
overlay (live, no restart):

```
AGENT_SETUP_INTERFACE=envelope           # global stays on the safe default
AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS=EUR/USD
```

The worker will now route only EUR/USD through `M8_ProposeSetup` /
`M9_MutateSetup` and the `atlas.v3.0` system prompt. All other symbols
continue to use the envelope path.

### 3. Run one full London+NY session

Typical duration: 16h covering 12:00–04:00 UTC. The tick scheduler
fires every 5 minutes, so expect ~192 ticks per symbol.

### 4. Pull the side-by-side metrics

```sql
-- Per-symbol per-interface tick economics (last 24h)
SELECT
  symbol,
  payload->'agentMeta'->>'setupInterface'  AS setup_interface,
  COUNT(*)                                  AS ticks,
  AVG((payload->'agentMeta'->>'turns')::int)         AS avg_turns,
  AVG((payload->'agentMeta'->>'tools')::int)         AS avg_tool_calls,
  AVG((payload->'agentMeta'->>'usdCost')::numeric)   AS avg_usd,
  AVG((payload->'agentMeta'->>'cacheReadTokens')::int) AS avg_cache_reads,
  AVG((payload->'agentMeta'->>'durationMs')::int)    AS avg_duration_ms
FROM analyses
WHERE ts > NOW() - INTERVAL '24 hours'
  AND payload->'agentMeta' IS NOT NULL
GROUP BY symbol, setup_interface
ORDER BY symbol, setup_interface;
```

```sql
-- Rejection mix (envelope ring buffer + tools ring buffer share the
-- same Redis LIST key "setup_rejections:recent"; the source tag
-- distinguishes them).
-- Inspect with: LRANGE setup_rejections:recent 0 -1
```

### 5. Pass/fail bar before flipping the default

All of the following must hold for the shadow symbol over the session:

| Metric                              | Threshold                                 |
| ----------------------------------- | ----------------------------------------- |
| `insert_failed` rejections          | 0                                         |
| `setup_not_mutable` rejections      | 0                                         |
| First-call rejection rate           | ≤ 20%                                     |
| Total rejection rate                | ≤ envelope mode's silent-drop rate        |
| `agentMeta.turns` average           | > 1 (proves the tool-call loop activated) |
| `agentMeta.tools` average           | > 0                                       |
| `agentMeta.cacheReadTokens` average | > 0 (cache is engaging on multi-turn)     |
| Cost per tick                       | ≤ 3× envelope-mode baseline               |

### 6. If the bar is met

Flip the default:

```
AGENT_SETUP_INTERFACE=tools
AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS=        # clear the override list
```

Phase 0 closes when this default has been live for one full week
without regression.

### 7. If the bar is NOT met

Most likely failure modes and remedies:

- **High first-call rejection on `rr_below_threshold`** → prompt v3.0
  doesn't make the model compute RR before calling. Add a stronger
  instruction in `atlas.system.v3.ts` V3_ADDENDUM: "Before calling
  M8_ProposeSetup, compute `riskRewardR = |target-entry|/|entry-stop|`
  and reject your own proposal if it's below the floor surfaced in the
  bundle's `effectiveMinRr`. Only call the tool when you're ≥ floor."
- **High `duplicate_same_direction`** → model isn't reading
  `activeWatchlistIds[]` from the bundle. Strengthen the bundle
  preface or add an explicit "check M6 before M8" line.
- **Cache reads still 0** → check whether the tool-call loop is even
  multi-turn. If average turns is still 1, the model is calling the
  tool then immediately exiting; check that the tool response format
  doesn't terminate the conversation.

Leave the shadow-symbol on tools while iterating; iterate prompt
language only, not code, unless a structural bug surfaces.

## Reverting

At any point, clearing the override list returns the shadow symbol
to envelope mode within `OVERLAY_TTL_MS` (no restart):

```
AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS=
```
