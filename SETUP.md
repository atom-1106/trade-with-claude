# Trading Agent — End-to-End Setup Guide

> **Audience**: anyone cloning this repository for the first time.
> **Goal**: a green dashboard at http://localhost:9103 with live ticks, in under 30 minutes.
>
> Every command and file path below is verified against the source. No
> guessing. No "should work". If a step fails, the troubleshooting block
> at the bottom of that section explains why.

---

## 0. What this project actually is

Three independent runtime processes plus three datastores plus an optional
LLM agent. The trading-agent ingests OHLC candles from TwelveData, runs a
deterministic 9-gate verdict pipeline, optionally calls an LLM ("Atlas
agent") to propose armed setups, persists everything to Postgres/Redis,
and surfaces it through a web dashboard.

```
TwelveData (REST) ──► Worker ──► Postgres (TimescaleDB)
                       │            ▲
                       ├──► Redis ──┤
                       │  (pubsub,  │
                       │  hot tail) │
                       │            │
                       ├──► Claude Code CLI (agent, optional)
                       │
                       └──► Critic (audit sidecar, optional)

                Dashboard ──► reads Postgres + Redis
                (port 9103)    serves UI to browser
```

| Process    | Port | Purpose                                                |
| ---------- | ---- | ------------------------------------------------------ |
| Worker     | 9102 | Tick loop: ingest → pipeline → agent → persist         |
| Critic     | 9100 | Health endpoint (audit sidecar; isolated DB)           |
| Critic UI  | 9101 | Triage dashboard (proxied by main dashboard)           |
| Dashboard  | 9103 | Browser UI — config editor, watchlist, postmortems     |
| Web (Next) | 3000 | (Optional) richer Next.js frontend in [web/](web/)     |
| Postgres   | 5432 | TimescaleDB — candles + analyses + setups + lineage    |
| Redis      | 6379 | Hot tail, pubsub, lineage stream, rejection ring       |
| FalkorDB   | 6380 | (Optional) temporal knowledge graph (Graphiti sidecar) |
| Graphiti   | 8765 | (Optional) Python sidecar projecting lineage to graph  |

---

## 1. Prerequisites

Install these on the host **before** anything else.

| Tool                           | Version      | Why                                               |
| ------------------------------ | ------------ | ------------------------------------------------- |
| **Node.js**                    | 20.x or 22.x | All TypeScript runtimes (worker/critic/dashboard) |
| **npm**                        | 10.x+        | Package manager                                   |
| **Docker Desktop**             | 24.x+        | Recommended path for Postgres + Redis + sidecars  |
| **PostgreSQL client** (`psql`) | 16.x         | Optional — for poking the DB directly             |
| **Git**                        | any          | Cloning                                           |

**Optional** (only if you opt into the corresponding feature):

| Tool             | Needed when                                                      |
| ---------------- | ---------------------------------------------------------------- |
| **gcloud**       | You'll route the LLM through Vertex AI (Gemini or Claude on GCP) |
| **Bun**          | You want to rebuild the bundled Claude Code CLI from source      |
| **Python 3.11+** | You'll run the Graphiti projector natively (not in Docker)       |

### Verify

```powershell
node --version    # v20.x or v22.x
npm --version     # 10.x or higher
docker --version  # 24.x or higher
git --version
```

---

## 2. Clone and install

```powershell
git clone <your-fork-url> claude-code
cd claude-code\trading-agent
npm ci
```

> `npm ci` is faster and reproducible from `package-lock.json`. Use
> `npm install` only if you intend to modify dependencies.

---

## 3. Bring up the datastores (Docker)

The compose file lives at [trading-agent/docker/docker-compose.yml](trading-agent/docker/docker-compose.yml).

### 3a. Datastores only (recommended for development)

```powershell
cd trading-agent\docker
docker compose up -d timescale redis
```

This starts:

- **timescale** — TimescaleDB on port **5432**, user `trading`, password `trading`, db `trading`.
- **redis** — Redis 7 on port **6379**, persistent volume.

Verify:

```powershell
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
# trading-timescale  Up (healthy)  0.0.0.0:5432->5432/tcp
# trading-redis      Up (healthy)  0.0.0.0:6379->6379/tcp
```

### 3b. Create the isolated Critic database

The critic uses its **own** logical database on the same Postgres instance
so a critic-side migration cannot corrupt trading data.

```powershell
docker exec -e PGPASSWORD=trading trading-timescale `
  createdb -U trading critic_db
```

Verify:

```powershell
docker exec -e PGPASSWORD=trading trading-timescale `
  psql -U trading -l | findstr "trading critic_db"
# critic_db | trading | UTF8 | ...
# trading   | trading | UTF8 | ...
```

### 3c. Optional sidecars (only if you want the temporal-KG features)

```powershell
docker compose up -d falkordb graphiti-projector
```

Skip this in your first run. The worker tolerates these being absent
(`GRAPHITI_ENABLED=false` is the default).

> **Don't** `docker compose up worker critic` in dev — those build the
> agent inside Docker and re-run on every code change. Run them natively
> from Node so edits are live (see step 6).

---

## 4. Configure environment variables

Copy the example env file and fill in the **only required** value:

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
copy .env.example .env
```

Open [trading-agent/.env](trading-agent/.env) in your editor.

### 4a. Minimum-viable config (no LLM, no notifications)

You only **must** set one variable for the worker to boot:

```ini
TWELVEDATA_API_KEY=<your-key-from-twelvedata.com>
```

Get a free key at <https://twelvedata.com/account/api-keys>. The free
tier supports 8 requests/minute, enough for a single symbol.

Then optionally adjust:

```ini
SYMBOLS=EUR/USD                          # Comma-separated. Free tier = 1 symbol.
PROFILE=intraday_15min                   # Strategy preset (see src/profiles/*.ts)
TICK_INTERVAL_MS=300000                  # 5 minutes between ticks
BACKFILL_DAYS=30                         # Historical data ingest on first start
AGENT_MODE=disabled                      # No LLM — pure deterministic verdict
```

This config produces verdicts (TRADE/BLOCK/ABORTED) and persists candles,
but does **not** arm any LLM-driven setups. Useful for validating ingest
and the dashboard before adding LLM cost.

### 4b. Full config — agent + critic + notifications

Once minimum-viable works, layer these in:

#### Enable the Atlas LLM agent (Gemini-on-Vertex, free Google credits)

```ini
AGENT_MODE=claude_code
CLAUDE_CODE_MODEL=gemini-3.1-pro-preview
CLAUDE_CODE_USE_GEMINI=true
CLAUDE_CODE_GEMINI_PROJECT_ID=<your-gcp-project-id>
CLAUDE_CODE_GEMINI_REGION=global         # MUST be "global" for preview models
CLAUDE_CODE_DAILY_USD_CAP=10             # Hard cap; agent stops when hit
CLAUDE_CODE_TURN_CAP=8
CLAUDE_CODE_TIMEOUT_MS=120000

VERTEX_PROJECT_ID=<your-gcp-project-id>  # Used by post-mortem worker too
```

Then authenticate gcloud once on the host:

```powershell
gcloud auth application-default login
gcloud config set project <your-gcp-project-id>
```

The worker reads ADC via `google-auth-library` automatically.

> **Alternative**: Anthropic-on-Vertex with `CLAUDE_CODE_USE_GEMINI=false`,
> `CLAUDE_CODE_MODEL=claude-opus-4-5`, `CLAUDE_CODE_VERTEX_REGION=us-east5`.

#### Enable the Critic auditor

```ini
CRITIC_DB_URL=postgres://trading:trading@localhost:5432/critic_db
CRITIC_LLM_PROVIDER=disabled             # Start without LLM enrichment
CRITIC_HEALTH_PORT=9100
```

#### Notifications (any/all optional)

```ini
WEBHOOK_URL=https://your-endpoint
WEBHOOK_MIN_GRADE=A                      # Only A+ / A trigger
TELEGRAM_BOT_TOKEN=<bot-token-from-BotFather>
TELEGRAM_CHAT_ID=<your-chat-id>
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
```

### 4c. Complete env reference

The authoritative schema is [trading-agent/src/config/env.ts](trading-agent/src/config/env.ts)
(Zod-validated at process start). If you're unsure what a variable does,
read its JSDoc there — every key has one.

---

## 5. Run database migrations

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
npm run db:migrate
```

This applies all 10 SQL files in [trading-agent/src/db/migrations/](trading-agent/src/db/migrations/)
in order:

```
001_init.sql                  Core schema: candles (hypertable), analyses, setups, htf_bias_history
002_decision_graphs.sql       Decision graph trail tables
003_td_api_keys.sql           TwelveData API key pool (multi-key rotation)
004_setup_lineage.sql         Versioned setup mutations (audit trail)
005_setup_postmortems.sql     Post-mortem analysis records
006_improvement_candidates.sql Improvement-candidate suggestions
007_agent_script_runs.sql     Agent-generated script execution log
008_app_config.sql            DB-backed config table + audit log (hot-reload)
009_symbol_profiles.sql       Symbol-specific profile overrides
010_be_stop_outcome.sql       Break-even stop outcome enum
```

Migrations are idempotent — running twice is safe.

### Critic-side migrations (only if you enabled the critic)

```powershell
npm run critic:migrate
```

---

## 6. Build and start the processes

### 6a. Build once

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
npm run build
```

This runs `tsc` then copies non-TS assets (HTML/JS dashboard files) from
[trading-agent/src/](trading-agent/src/) to [trading-agent/dist/](trading-agent/dist/).

### 6b. Start the three processes

**Each in its own terminal**, from `e:\ClaudeCode\claude-code-main\trading-agent\`:

#### Terminal 1 — Worker (always required)

```powershell
node dist/worker/index.js
# or for dev with auto-reload:
npx tsx src/worker/index.ts
```

You should see within 5 seconds:

```
[boot] worker starting symbols=EUR/USD profile=intraday_15min
[boot] DB pool open
[boot] Redis connected
[backfill] EUR/USD 1min: fetched 432 candles
[boot] operator UI listening port=9102
[scheduler] tick scheduled in 300000ms
```

If `[backfill]` reports zero candles, your `TWELVEDATA_API_KEY` is missing
or wrong — check the worker stderr for the API response.

#### Terminal 2 — Dashboard (always required for UI)

```powershell
node dist/dashboard/index.js
# or:
npx tsx src/dashboard/index.ts
```

Expect:

```
[dashboard] shell listening port=9103 operator=http://localhost:9102 critic=http://localhost:9101
```

Open <http://localhost:9103> in a browser. You should see the Overview tab
with KPIs and (after the first tick) symbol cards.

#### Terminal 3 — Critic (optional but recommended)

```powershell
node dist/critic/index.js
# or:
npx tsx src/critic/index.ts
```

Expect:

```
[critic] WAL writer ready dir=./.critic/wal
[critic] health server listening port=9100
[critic] triage UI listening port=9101
```

### 6c. Wait for the first tick

The worker schedules its first tick `TICK_INTERVAL_MS` after boot (5 min
by default). To trigger immediately while developing, restart the worker
or set `TICK_INTERVAL_MS=60000` (1 min) in `.env`.

You'll know it ran when:

```
[GBP/USD afb023] ▸ tick GBP/USD  run=052540afb023  agent=claude_code  model=gemini-3.1-pro-preview
[GBP/USD afb023]   |- context built  evidence=22  candles=117  tokens≈5,825  HTF=0/MTF=0/LTF=3
[GBP/USD afb023]   |- envelope  armed=0  mutations=0  flags=[late_session]
[GBP/USD afb023]   `- done  turns=1  tools=0  tokens=33,685  cost=$0.1710  ms=18207
```

The dashboard will populate within 2 seconds of the tick completing.

---

## 7. Verify everything is wired

Run these from a third terminal to confirm.

### Postgres reachable

```powershell
$env:PGPASSWORD='trading'
psql -h localhost -p 5432 -U trading -d trading -c "\dt"
```

You should see ~12 tables: `analyses`, `app_config`, `app_config_audit`,
`candles`, `htf_bias_history`, `improvement_candidates`,
`setup_lineage`, `setup_postmortems`, `setups`, `symbol_profiles`,
`td_api_keys`, etc.

### Redis reachable

```powershell
docker exec trading-redis redis-cli ping
# PONG
docker exec trading-redis redis-cli keys "candles:*" | Select-Object -First 5
```

### Dashboard API

```powershell
Invoke-WebRequest http://localhost:9103/api/setups/watchlist | Select -ExpandProperty Content
```

### Worker tick happened

```powershell
$env:PGPASSWORD='trading'
psql -h localhost -p 5432 -U trading -d trading -c `
  "SELECT id, symbol, ts, final_verdict FROM analyses ORDER BY id DESC LIMIT 5;"
```

If you see rows with timestamps within the last few minutes, the full
loop is healthy.

---

## 8. (Optional) Web frontend

The richer Next.js UI lives in [web/](web/).

```powershell
cd e:\ClaudeCode\claude-code-main\web
npm ci
npm run dev    # binds 0.0.0.0:3000
```

Open <http://localhost:3000>. The web app talks to the dashboard at
9103 — **make sure step 6b is running** before opening this.

---

## 9. (Optional) Graphiti temporal knowledge graph

Only enable after the basic stack is green for at least a day.

### 9a. Bring up FalkorDB + Python projector

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent\docker
docker compose up -d falkordb graphiti-projector
```

### 9b. Set env

```ini
GRAPHITI_ENABLED=true
GRAPHITI_PROJECTOR_URL=http://localhost:8765
FALKORDB_URL=redis://localhost:6380
GRAPHITI_LLM_PROVIDER=gemini_api
GOOGLE_API_KEY=<your-gemini-api-key>
LLM_GRAPHITI_DAILY_USD_CAP=5
```

### 9c. Restart the worker

The worker now writes lineage events to `stream:setup_lineage` and the
projector consumes them and projects entities into FalkorDB.

Verify:

```powershell
Invoke-WebRequest http://localhost:8765/health
docker exec trading-falkordb redis-cli GRAPH.QUERY atlas_lineage "MATCH (n) RETURN count(n)"
```

---

## 10. Day-to-day operations

### Stop everything cleanly

```powershell
# Stop Node processes by PID (find with `Get-Process node`)
Get-Process node | Where-Object { $_.MainWindowTitle -eq '' } | Stop-Process

# Stop Docker stack
cd e:\ClaudeCode\claude-code-main\trading-agent\docker
docker compose down
# Add -v to also wipe volumes (⚠ DESTROYS all data):
# docker compose down -v
```

### Start everything (after first-time setup)

```powershell
# Datastores
cd e:\ClaudeCode\claude-code-main\trading-agent\docker
docker compose up -d timescale redis

# Trading processes
cd ..
Start-Process node -ArgumentList 'dist/worker/index.js'    -RedirectStandardOutput .worker.log    -RedirectStandardError .worker.err.log    -WindowStyle Hidden
Start-Process node -ArgumentList 'dist/critic/index.js'    -RedirectStandardOutput .critic.log    -RedirectStandardError .critic.err.log    -WindowStyle Hidden
Start-Process node -ArgumentList 'dist/dashboard/index.js' -RedirectStandardOutput .dashboard.log -RedirectStandardError .dashboard.err.log -WindowStyle Hidden
```

### Tail logs

```powershell
Get-Content e:\ClaudeCode\claude-code-main\trading-agent\.worker.err.log -Tail 30 -Wait
```

> Worker writes plain text to **stderr** (the `log.info/warn/error`
> facility), not stdout. `.worker.log` (stdout) is normally empty.

### Apply a code change

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
npm run build                                        # rebuild dist/
Get-Process -Id <worker-pid> | Stop-Process -Force   # stop old
Start-Process node -ArgumentList 'dist/worker/index.js' -RedirectStandardOutput .worker.log -RedirectStandardError .worker.err.log -WindowStyle Hidden
```

### Hot-reload config (no restart)

Edit values via the dashboard's **Config** tab (writes to `app_config`
table, publishes a Redis pubsub event, all subscribers refresh within 2
seconds). Bootstrap keys (`TIMESCALE_URL`, `REDIS_URL`, `NODE_ENV`)
require a restart — everything else is hot-swappable.

---

## 11. Troubleshooting

### "TWELVEDATA_API_KEY required" on worker boot

The Zod schema in [trading-agent/src/config/env.ts](trading-agent/src/config/env.ts)
rejects empty values. Set the key in `.env` and restart.

### Worker starts but no candles ingest

- Check the API key works: `curl "https://api.twelvedata.com/time_series?symbol=EUR/USD&interval=1min&apikey=YOUR_KEY&outputsize=1"`
- Free tier rate-limit is 8 req/min. If you set `SYMBOLS` to multiple pairs on free tier you'll get throttled.

### `connect ECONNREFUSED 127.0.0.1:5432` (worker, critic, or migrate)

Postgres isn't running. `docker compose ps` and confirm `trading-timescale`
is `Up (healthy)`. If Docker is fine, check `TIMESCALE_URL` in `.env` matches
the host port mapped by compose (default `5432`). The earlier sessions in
this repo ran Postgres on **5434** — that's a local override; the compose
file ships **5432**.

### Dashboard shows "0 active setups" but ticks are happening

Open the **Active Watchlist** tab. If empty there too, the agent is
returning `armed=0` due to a breaker (look for `flags=[late_session,...]`
in worker log) or RR-floor rejection (search worker log for
`rr_below_threshold` or `no_valid_rr`). This is correct behaviour during
quiet sessions.

### `Cannot find module 'dist/worker/main.js'`

The entry file is `dist/worker/index.js` (not `main.js`). Make sure you
ran `npm run build` and check `dist/worker/index.js` exists.

### Critic sidecar can't write WAL

Permissions on `./.critic/wal/`. Either delete the directory and let the
process recreate it, or `mkdir -p .critic/wal` and re-run.

### LLM agent always returns `armed=0` and the message says `no_valid_rr`

The RR-floor + adaptive-floor system (R7/R8 in this repo) is refusing
sub-floor geometry. Check `bundle.structuralRrCeiling` in the worker log
— if it's < 1.30 the regime genuinely has no viable trades. If it's ≥ 1.30
the agent is being over-cautious; check `MIN_RR` in `.env` (default 2.0)
and the session-phase multiplier in [sessionClassifier.ts](trading-agent/src/worker/sessionClassifier.ts).

### Dashboard at 9103 is unreachable

Check the dashboard process is running (Terminal 2 in step 6b). The
default port is 9103; override with `DASHBOARD_PORT=9999 node dist/dashboard/index.js`.

---

## 12. Project layout reference

```
e:\ClaudeCode\claude-code-main\
├── package.json                # Root: Claude Code CLI bundle (Bun)
├── trading-agent/              # ⭐ The trading system itself
│   ├── package.json            # Node scripts: worker:start, critic:start, dashboard:start, db:migrate
│   ├── .env.example            # Copy → .env
│   ├── docker/
│   │   ├── docker-compose.yml  # timescale, redis, worker, critic, falkordb, graphiti-projector
│   │   ├── Dockerfile.worker   # Built image for worker + critic
│   │   └── ...
│   ├── src/
│   │   ├── worker/             # Tick loop, scheduler, persistence
│   │   │   ├── index.ts        # ⮕ Worker entry (runs on 9102)
│   │   │   ├── tick.ts         # Per-symbol per-tick orchestrator
│   │   │   ├── agentSetupPersistence.ts  # RR-floor, R3/R4 mutations, R8 sizing
│   │   │   ├── rrSupport.ts    # adaptiveMinRr, computeRrCeilingByZone, etc.
│   │   │   └── sessionClassifier.ts      # ny_main / london_open / closed / etc.
│   │   ├── critic/             # Audit sidecar (own DB)
│   │   │   └── index.ts        # ⮕ Critic entry (health on 9100, UI on 9101)
│   │   ├── dashboard/
│   │   │   └── index.ts        # ⮕ Dashboard entry (port 9103)
│   │   ├── agent/              # LLM agent integration
│   │   │   ├── prompts/atlas.system.v2.ts  # System prompt (rules 1-20)
│   │   │   ├── context/initialBundle.ts    # Bundle the LLM sees
│   │   │   └── runnerTypes.ts  # Spawns Claude Code CLI
│   │   ├── config/env.ts       # ⭐ Zod schema — every env var has a JSDoc here
│   │   ├── db/
│   │   │   ├── migrations/     # 001-010.sql
│   │   │   └── cli/migrate.ts  # `npm run db:migrate`
│   │   ├── ingest/             # TwelveData client + backfill
│   │   ├── profiles/           # intraday_15min etc.
│   │   └── prompts/tradingAgent.user.ts  # Shared types (EvidenceRef etc.)
│   └── graphiti-projector/     # Python sidecar (Dockerized)
├── web/                        # Optional Next.js UI on port 3000
│   └── package.json
├── mcp-server/                 # Standalone MCP server (independent)
├── docker/                     # Root-level Dockerfile for the Claude Code CLI bundle
├── docs/                       # Architecture & deep-dive notes
├── agent-scripts/              # Per-tick scratch dirs created by the LLM
└── SETUP.md                    # ⮕ This file
```

---

## 13. What you should expect after a day of running

- `analyses` table: ~288 rows per symbol per day (one per tick).
- `setups` table: highly variable — 0 to 50 per day depending on regime
  and `MIN_RR`. Sub-floor proposals are rejected and logged in the Redis
  `setup_rejections:recent` ring buffer, not persisted.
- `setup_postmortems` table: one row per closed setup, populated by the
  post-mortem worker (Gemini Flash, ~$0.005 per analysis, capped at $5/day
  by `LLM_POSTMORTEM_DAILY_USD_CAP`).
- Disk: ~50 MB/day in Postgres for a 3-symbol watchlist (mostly
  `candles` hypertable). TimescaleDB will auto-compress chunks older
  than 7 days.

---

## 14. Where to go next

- **Strategy tuning**: edit [trading-agent/src/profiles/](trading-agent/src/profiles/)
  for new presets, [trading-agent/src/agent/prompts/atlas.system.v2.ts](trading-agent/src/agent/prompts/atlas.system.v2.ts)
  for prompt rules.
- **New symbols**: add to `SYMBOLS` env var. Free TwelveData tier is one
  symbol; `Free Watchlist` paid tier supports up to 8.
- **New gates**: see [trading-agent/src/worker/agentSetupPersistence.ts](trading-agent/src/worker/agentSetupPersistence.ts)
  for the existing RR-floor / stop-too-tight / entry-too-far / direction-conflict
  guardrails as templates.
- **Integration tests**: see [integration-tests.ps1](integration-tests.ps1)
  and the `integration-test-*.txt` series in the root for the existing
  end-to-end test plan.

---

**Last verified**: 2026-05-15 against the source at this commit. If a
default value here disagrees with [trading-agent/src/config/env.ts](trading-agent/src/config/env.ts)
or [trading-agent/docker/docker-compose.yml](trading-agent/docker/docker-compose.yml),
trust the source — and please open a PR fixing this doc.
