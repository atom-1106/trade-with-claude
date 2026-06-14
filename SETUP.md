# Trading Agent — End-to-End Setup Guide

> **Audience**: anyone cloning this repository for the first time, or restarting
> after a reboot.
> **Goal**: a green dashboard at http://localhost:9103 with live ticks.
>
> Every command and file path below is verified against the source. If a step
> fails, the troubleshooting block at the bottom of that section explains why.

---

## Quick restart (already set up — e.g. after a PC reboot)

If you have run first-time setup before, you only need to bring infra services
back up, then start the Node/Python processes.

### 1. Confirm infra is running

```powershell
# Postgres — default on this machine is port 5434 (see trading-agent/.env)
$env:PGPASSWORD='trading'
psql -h localhost -p 5434 -U trading -d trading -c "SELECT 1"

# Redis (Memurai on Windows)
Get-Service Memurai | Select-Object Name, Status
# Status should be Running. If not:
#   Start-Service Memurai

# Optional: FalkorDB (Graphiti) — Podman container on port 6380
podman ps --filter name=falkordb --format "{{.Names}}  {{.Status}}  {{.Ports}}"
netstat -ano | findstr ":6380"
```

### 2. Start the trading stack

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
npm run build          # skip if you haven't changed code since last build
.\start-all.ps1
```

Open http://localhost:9103. The worker schedules its first tick within
`TICK_INTERVAL_MS` (15 min by default in the DB overlay; 5 min in `.env`).

**Using MT5 live execution?** Start the sidecar before enabling the toggle
(see [§10](#10-optional-mt5-live-execution)):

```powershell
cd e:\ClaudeCode\claude-code-main\mt5-broker
.\start-broker.ps1
Invoke-WebRequest http://127.0.0.1:8770/health -UseBasicParsing
```

### 3. Verify

```powershell
Invoke-WebRequest http://localhost:9103/api/setups/watchlist -UseBasicParsing | Select StatusCode
Invoke-WebRequest http://localhost:9100/health -UseBasicParsing | Select -ExpandProperty Content
Get-Content .worker.err.log -Tail 20
```

### Stop

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
.\stop-all.ps1

# MT5 sidecar (if running) — not stopped by stop-all.ps1
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -match 'mt5_broker' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host "Stopped MT5 broker PID $($_.ProcessId)" }
```

---

## 0. What this project actually is

Three independent runtime processes plus two datastores plus optional sidecars.
The trading-agent ingests OHLC candles from TwelveData, runs a deterministic
9-gate verdict pipeline, optionally calls an LLM ("Atlas agent") to propose
armed setups, persists everything to Postgres/Redis, and surfaces it through a
web dashboard.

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

| Process          | Port      | Purpose                                                |
| ---------------- | --------- | ------------------------------------------------------ |
| Worker           | 9102      | Tick loop: ingest → pipeline → agent → persist         |
| Critic health    | 9100      | `/health` endpoint (audit sidecar; isolated DB)        |
| Critic triage UI | 9101      | Triage dashboard (proxied by main dashboard)           |
| Dashboard        | 9103      | Browser UI — config editor, watchlist, postmortems     |
| Web (Next)       | 3000      | (Optional) richer Next.js frontend in [web/](web/)     |
| MT5 broker       | 8770      | (Optional) Python sidecar — live order execution when enabled in dashboard |
| Postgres         | 5432/5434 | TimescaleDB — candles + analyses + setups + lineage    |
| Redis            | 6379      | Hot tail, pubsub, lineage stream, rejection ring       |
| FalkorDB         | 6380      | (Optional) temporal knowledge graph (Graphiti sidecar) |
| Graphiti         | 8765      | (Optional) Python sidecar projecting lineage to graph  |

> **Port note**: some Windows apps (e.g. Logitech G Hub) bind `127.0.0.1:9100`.
> The critic binds `0.0.0.0:9100` and still works; health checks should use
> `http://localhost:9100/health` (not the loopback-only address).

---

## 1. Prerequisites

Install these on the host **before** anything else.

| Tool                         | Version   | Why                                               |
| ---------------------------- | --------- | ------------------------------------------------- |
| **Node.js**                  | 20.x–24.x | All TypeScript runtimes (worker/critic/dashboard) |
| **npm**                      | 9.x+      | Package manager                                   |
| **PostgreSQL + TimescaleDB** | 16+       | Primary datastore (hypertables for candles)       |
| **Redis-compatible server**  | 7.x       | Memurai on Windows, or Redis in Docker            |
| **Python**                   | 3.11+     | Graphiti projector + MT5 broker sidecars          |
| **Git**                      | any       | Cloning                                           |

**Optional** (only if you opt into the corresponding feature):

| Tool               | Needed when                                                    |
| ------------------ | -------------------------------------------------------------- |
| **Podman** (or Docker) | FalkorDB sidecar on Windows; full compose stack on Linux/macOS |
| **gcloud**         | Vertex AI routing (Gemini agent, post-mortem, critic enricher) |
| **MetaTrader 5**   | MT5 broker sidecar on Windows                                  |
| **psql**           | Direct DB inspection                                           |

### Verify

```powershell
node --version    # v20.x – v24.x
npm --version     # 9.x or higher
git --version
.\.venv\Scripts\python.exe --version   # 3.11+
```

---

## 2. Clone and install

```powershell
git clone <your-fork-url> claude-code
cd claude-code\trading-agent
npm ci
```

Also install Python deps for optional sidecars (once):

```powershell
cd e:\ClaudeCode\claude-code-main
.\.venv\Scripts\python.exe -m pip install -r trading-agent\graphiti-projector\requirements.txt
.\.venv\Scripts\python.exe -m pip install -r mt5-broker\requirements.txt   # Windows + MT5 only
```

> `npm ci` is faster and reproducible from `package-lock.json`. Use
> `npm install` only if you intend to modify dependencies.

---

## 3. Bring up the datastores

There are **two supported paths**. This repo's primary dev machine uses
**Path A (Windows native)**. Path B (Docker) works on Linux/macOS/WSL.

### Path A — Windows native (recommended on this machine)

#### 3A-1. PostgreSQL + TimescaleDB

Install PostgreSQL 16+ with the TimescaleDB extension. On this machine Postgres
18 listens on **port 5434** (not the default 5432 — another Postgres instance
occupies 5432).

One-time database setup:

```powershell
# Run as a superuser (adjust -p if your port differs)
psql -U postgres -p 5434 -c "CREATE USER trading WITH PASSWORD 'trading';"
psql -U postgres -p 5434 -c "CREATE DATABASE trading OWNER trading;"
psql -U postgres -p 5434 -c "CREATE DATABASE critic_db OWNER trading;"
psql -U postgres -p 5434 -d trading -c "CREATE EXTENSION IF NOT EXISTS timescaledb;"
```

Ensure the Windows service is running:

```powershell
Get-Service postgresql* | Format-Table Name, Status, DisplayName
# Start-Service postgresql-x64-18   # if stopped
```

Verify:

```powershell
$env:PGPASSWORD='trading'
psql -h localhost -p 5434 -U trading -d trading -c "\dt"
psql -h localhost -p 5434 -U trading -l | findstr "trading critic"
```

#### 3A-2. Redis — Memurai

Install [Memurai](https://www.memurai.com/) (Redis-compatible, runs as a
Windows service on port **6379**).

```powershell
Get-Service Memurai
Start-Service Memurai   # if stopped
```

Verify (requires `redis-cli` on PATH, or use the dashboard/worker boot logs):

```powershell
# If redis-cli is available:
redis-cli -h 127.0.0.1 -p 6379 ping
# PONG
```

#### 3A-3. FalkorDB (optional — only if `GRAPHITI_ENABLED=true`)

On this machine FalkorDB runs in **Podman** (WSL-backed `podman-machine-default`) on
port **6380**. Container name: `trading-falkordb`.

```powershell
# Start (from trading-agent/docker) — use podman compose on Windows
cd trading-agent\docker
podman compose up -d falkordb

# Or start an existing stopped container
podman start trading-falkordb
```

Verify:

```powershell
podman ps --filter name=trading-falkordb
netstat -ano | findstr ":6380"
```

> `docker compose` commands in this doc work the same with **`podman compose`**
> when Podman is your runtime (drop-in on this host).

---

### Path B — Compose stack (Linux / macOS / Podman / Docker)

The compose file lives at
[trading-agent/docker/docker-compose.yml](trading-agent/docker/docker-compose.yml).

Use `podman compose` or `docker compose` — same flags:

```powershell
cd trading-agent\docker
podman compose up -d timescale redis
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

Create the isolated Critic database (once):

```powershell
docker exec -e PGPASSWORD=trading trading-timescale `
  createdb -U trading critic_db
```

Optional sidecars:

```powershell
podman compose up -d falkordb graphiti-projector
```

> **Don't** `podman compose up worker critic` in dev — those build the agent
> inside Docker and re-run on every code change. Run them natively from Node
> (see step 6).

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

Get a free key at <https://twelvedata.com/account/api-keys>. The free tier
supports 8 requests/minute, enough for a single symbol.

**Match your Postgres port** — critical on Windows if not using Docker:

```ini
TIMESCALE_URL=postgres://trading:trading@localhost:5434/trading
CRITIC_DB_URL=postgres://trading:trading@localhost:5434/critic_db
REDIS_URL=redis://localhost:6379
```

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

#### Enable the Atlas LLM agent (Gemini-on-Vertex)

```ini
AGENT_MODE=claude_code
CLAUDE_CODE_MODEL=gemini-3.1-pro-preview
CLAUDE_CODE_USE_GEMINI=true
CLAUDE_CODE_GEMINI_PROJECT_ID=<your-gcp-project-id>
CLAUDE_CODE_GEMINI_REGION=global         # MUST be "global" for preview models
CLAUDE_CODE_DAILY_USD_CAP=10
CLAUDE_CODE_TURN_CAP=15
CLAUDE_CODE_TIMEOUT_MS=480000

VERTEX_PROJECT_ID=<your-gcp-project-id>
# Pin the Vertex project for the Claude Code CLI subprocess — prevents 403s
# when gcloud's default project differs from the billed project:
ANTHROPIC_VERTEX_PROJECT_ID=<your-gcp-project-id>
```

Authenticate gcloud once on the host:

```powershell
gcloud auth application-default login
gcloud config set project <your-gcp-project-id>
```

The worker reads ADC via `google-auth-library` automatically.

> **Alternative**: Anthropic-on-Vertex with `CLAUDE_CODE_USE_GEMINI=false`,
> `CLAUDE_CODE_MODEL=claude-opus-4-5`, `CLAUDE_CODE_VERTEX_REGION=us-east5`.

#### Enable the Critic auditor

```ini
CRITIC_DB_URL=postgres://trading:trading@localhost:5434/critic_db
CRITIC_LLM_PROVIDER=disabled             # Start without LLM enrichment
CRITIC_HEALTH_PORT=9100
CRITIC_ENABLED=true
```

#### Notifications (any/all optional)

```ini
WEBHOOK_URL=https://your-endpoint
WEBHOOK_MIN_GRADE=A
TELEGRAM_BOT_TOKEN=<bot-token-from-BotFather>
TELEGRAM_CHAT_ID=<your-chat-id>
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
NOTIFY_VERBOSE=true                      # Send every armed/mutated event to Telegram
```

#### Graphiti temporal knowledge graph (optional)

```ini
GRAPHITI_ENABLED=true
GRAPHITI_PROJECTOR_URL=http://localhost:8765
FALKORDB_URL=redis://localhost:6380
GRAPHITI_LLM_PROVIDER=vertex
GOOGLE_CLOUD_PROJECT=<your-gcp-project-id>
GOOGLE_CLOUD_LOCATION=us-central1
GCLOUD_ADC_DIR=C:/Users/<you>/AppData/Roaming/gcloud
PROJECTOR_REDIS_URL=redis://host.docker.internal:6379   # when projector runs in Docker
```

### 4c. Complete env reference

The authoritative schema is [trading-agent/src/config/env.ts](trading-agent/src/config/env.ts)
(Zod-validated at process start). If you're unsure what a variable does, read
its JSDoc there — every key has one.

> **Hot-reload**: most config keys written via the dashboard **Config** tab
> propagate without a restart (stored in `app_config` + Redis pubsub). Bootstrap
> keys (`TIMESCALE_URL`, `REDIS_URL`, `NODE_ENV`) still require a restart.

---

## 5. Run database migrations

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
npm run db:migrate
```

This applies all SQL files in
[trading-agent/src/db/migrations/](trading-agent/src/db/migrations/) in order:

```
001_init.sql                              Core schema + candles hypertable
002_decision_graphs.sql                   Decision graph trail tables
003_td_api_keys.sql                       TwelveData API key pool (multi-key rotation)
004_setup_lineage.sql                     Versioned setup mutations (audit trail)
005_setup_postmortems.sql                 Post-mortem analysis records
006_improvement_candidates.sql            Improvement-candidate suggestions
007_agent_script_runs.sql                 Agent-generated script execution log
008_app_config.sql                        DB-backed config table + audit log (hot-reload)
009_symbol_profiles.sql                   Symbol-specific profile overrides
010_be_stop_outcome.sql                   Break-even stop outcome enum
011_backfill_setup_rr.sql                 Backfill risk-reward on legacy setups
012_setups_cancelled_invariants.sql       Cancelled-setup invariants
013_setups_close_source.sql               Close-source tracking on setups
014_improvement_candidates_positive_kinds Positive improvement kinds
015_setups_entry_risk_distance.sql        Entry risk distance column
```

Migrations are idempotent — running twice is safe.

The **dashboard also runs migrations on boot** (`src/dashboard/index.ts`), so
starting the dashboard after a schema change is sufficient in most cases.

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

### 6b. Start all processes (recommended)

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
.\start-all.ps1
```

This starts worker, dashboard, and critic as background Node processes (logs
go to `.worker.err.log`, `.dashboard.err.log`, `.critic.err.log`). If
`GRAPHITI_ENABLED=true`, it also starts the Graphiti projector.

For interactive debugging with live reload:

```powershell
.\start-all.ps1 -Dev
# Opens three PowerShell windows running npm run worker:dev / dashboard:dev / critic:dev
```

Or start individually:

| Script                                     | npm equivalent            | Log file                   |
| ------------------------------------------ | ------------------------- | -------------------------- |
| `.\start-worker.ps1`                       | `npm run worker:start`    | `.worker.log`              |
| `.\start-dashboard.ps1`                    | `npm run dashboard:start` | `.dashboard.log`           |
| `.\start-critic.ps1`                       | `npm run critic:start`    | `.critic.log`              |
| `.\graphiti-projector\start-projector.ps1` | Python sidecar            | `graphiti-projector/logs/` |

### 6c. Expected boot output

**Worker** (within ~10 seconds):

```
[boot] worker starting symbols=EUR/USD profile=intraday_15min
[boot] DB pool open
[boot] Redis connected
[backfill] EUR/USD 15min: fetched N candles
[boot] operator UI listening port=9102
[scheduler] tick scheduled in 300000ms
```

If `[backfill]` reports zero candles on all timeframes, your
`TWELVEDATA_API_KEY` is missing or wrong. A single `1min HTTP 400` on free
tier is common and non-fatal — other timeframes still backfill.

**Dashboard**:

```
[dashboard] shell listening port=9103 operator=http://localhost:9102 critic=http://localhost:9101
```

Open http://localhost:9103. The dashboard can also **start/stop/restart** the
worker and critic from the UI (process supervisor in `src/dashboard/`).

**Critic**:

```
[critic] WAL writer ready dir=./.critic/wal
[critic] health server listening port=9100
[critic] triage UI listening port=9101
```

### 6d. Wait for the first tick

The worker schedules its first tick `TICK_INTERVAL_MS` after boot (5 min by
default in `.env`; the DB overlay may override to 15 min). To trigger sooner
while developing, restart the worker or lower `TICK_INTERVAL_MS` in the
dashboard Config tab.

You'll know a tick ran when `.worker.err.log` shows:

```
[EUR/USD abc123] ▸ tick EUR/USD  run=...  agent=claude_code  model=gemini-3.1-pro-preview
[EUR/USD abc123]   |- context built  evidence=22  candles=117  ...
[EUR/USD abc123]   |- envelope  armed=0  mutations=0  flags=[...]
[EUR/USD abc123]   `- done  turns=1  tools=0  tokens=...  cost=$...  ms=...
```

> Worker writes structured logs to **stderr** (`.worker.err.log`), not stdout.
> `.worker.log` (stdout) is normally empty.

---

## 7. Verify everything is wired

Run these from a third terminal.

### Postgres reachable

```powershell
$env:PGPASSWORD='trading'
psql -h localhost -p 5434 -U trading -d trading -c "\dt"
```

You should see ~15 tables including `analyses`, `app_config`, `candles`,
`setups`, `setup_postmortems`, `setup_lineage`, etc.

### Redis reachable

Worker boot log must show `Redis connected`. Or, if `redis-cli` is available:

```powershell
redis-cli -h 127.0.0.1 -p 6379 ping
# PONG
```

### Dashboard API

```powershell
Invoke-WebRequest http://localhost:9103/api/setups/watchlist | Select -ExpandProperty Content
```

### Critic health

```powershell
Invoke-WebRequest http://localhost:9100/health | Select -ExpandProperty Content
# {"status":"ok","walReady":true,"criticDbOk":true,...}
```

### Worker tick happened

```powershell
$env:PGPASSWORD='trading'
psql -h localhost -p 5434 -U trading -d trading -c `
  "SELECT id, symbol, ts, final_verdict FROM analyses ORDER BY id DESC LIMIT 5;"
```

If you see rows with recent timestamps, the full loop is healthy.

---

## 8. (Optional) Web frontend

The richer Next.js UI lives in [web/](web/).

```powershell
cd e:\ClaudeCode\claude-code-main\web
npm ci
npm run dev    # binds 0.0.0.0:3000
```

Open http://localhost:3000. The web app talks to the dashboard at 9103 —
**make sure step 6 is running** before opening this.

---

## 9. (Optional) Graphiti temporal knowledge graph

Only enable after the basic stack is green.

### 9a. Bring up FalkorDB + Python projector

**Native Python** (Windows dev — recommended when worker runs natively):

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent\graphiti-projector
..\start-all.ps1          # starts projector if GRAPHITI_ENABLED=true
# or directly:
.\start-projector.ps1     # returns PID; logs in logs/projector.{out,err}.log
```

**Compose** (projector + FalkorDB together in Podman/Docker):

```powershell
cd trading-agent\docker
podman compose up -d falkordb graphiti-projector
```

### 9b. Set env

See §4b Graphiti block. Restart the worker after enabling.

### 9c. Verify

```powershell
Invoke-WebRequest http://localhost:8765/health
# {"ok":true,"graphiti_configured":true}
```

---

## 10. (Optional) MT5 live execution

Atlas can place real MT5 orders when armed setups are created or mutated.
Paper/candle lifecycle still runs when live execution is **OFF**; when **ON**,
broker fill/close events are authoritative (candle trigger and outcome detection
are disabled).

Design reference: [docs/mt5-integration-design.md](docs/mt5-integration-design.md) ·
Implementation plan: [docs/mt5-live-execution-plan.md](docs/mt5-live-execution-plan.md) ·
Sidecar API: [mt5-broker/README.md](mt5-broker/README.md)

### 10a. Prerequisites

| Requirement | Notes |
| ----------- | ----- |
| **Windows** | MT5 terminal + Python sidecar run on Windows only |
| **MetaTrader 5** | Terminal open, demo or live account logged in |
| **Python 3.11+** | Shared repo venv (see [§2](#2-clone-and-install)) |
| **Worker running** | Migration `016_broker_exec_session.sql` applies on worker boot |

Install sidecar deps once:

```powershell
cd e:\ClaudeCode\claude-code-main
.\.venv\Scripts\python.exe -m pip install -r mt5-broker\requirements.txt
```

### 10b. Start the MT5 sidecar

```powershell
cd e:\ClaudeCode\claude-code-main\mt5-broker
.\start-broker.ps1
```

Verify health (`mt5_connected` must be `true` before enabling live execution):

```powershell
Invoke-WebRequest http://127.0.0.1:8770/health -UseBasicParsing |
  Select-Object -ExpandProperty Content
# Expect: {"ok":true,"data":{"ok":true,"mt5_connected":true,"account":{...},...}}
```

The sidecar is **not** started by `trading-agent/start-all.ps1` — run it
manually (or in a separate terminal) whenever you use live execution.

### 10c. Enable live execution in the dashboard

1. Open http://localhost:9103 → **Config** tab.
2. Expand **MT5 Live Execution**.
3. Set sidecar URL (default `http://127.0.0.1:8770`), magic number, timeout.
4. Click **Test Connection** on the MT5 Broker Sidecar sub-card.
5. Configure execution knobs (visible when enabled):
   - **Risk USD per Trade (SL$)** — default lot-sizing budget (`MT5_RISK_USD`, default 25)
   - **Risk USD by Symbol JSON** — per-symbol overrides, e.g. `{"BTC/USD":15,"XAU/USD":15}`
   - **Session Loss Cap (USD)** — auto-OFF when magic-filtered session P/L breaches cap (default 100)
   - **Max Drift (pips)** — fail closed if TwelveData↔MT5 basis exceeds this at place/modify
   - **Atlas Ref Max Age (ms)** — reject drift if Redis candle reference is stale
   - **Drift Timeframes** — comma list for multi-bar offset average (default `5min,15min,1h`)
   - **Tool Gate Shape Max Age (ms)** — when live ON, fall back to MT5 tick if Redis snapshot is stale (default 300000)
   - **Symbol Alias JSON** — map Atlas symbols to broker symbols, e.g. `{"EUR/USD":"EURUSD","BTC/USD":"BTCUSD"}`
6. Set **MT5 Live Execution Enabled** to `true` and save.

Saving the toggle runs a dedicated handler (not a plain config write):

- Pre-flight: sidecar `/health` must report `mt5_connected=true`
- Starts a new `broker_exec_session` row; session P/L counter resets to 0
- Worker picks up the flag within ~2s via `loadConfig()` (no restart required)

When live execution is **ON**, the **MT5 Execution Panel** card appears in the
same config group (balance, equity, session/today/week P/L, by-symbol table).
It polls `GET /api/broker/execution-panel` every 10s while the Config tab is open.

### 10d. What happens at runtime

| Event | Behavior (live ON) |
| ----- | ------------------ |
| Setup **created** (armed) | `brokerService.placeForSetup` — drift-translated pending order on MT5 |
| Setup **updated** | `modifyOrder` (armed) or `modifyPosition` (triggered_open) |
| Setup **cancelled** / reevaluator expiry | `cancelOrder` on pending ticket |
| Manual bail (triggered_open) | `closePosition` on MT5; lineage may record candle-based exit first — reconciler/`close-deal` path is authoritative for SL/TP broker exits |
| **Fill** | 30s reconciler → `triggered_open` (candle entry touch disabled) |
| **Exit** | Reconciler → `closed` via `/position/{ticket}/close-deal` fill price (candle outcome job disabled) |
| **Toggle OFF** | Cancels **pending** agent orders only; **open positions keep running** |
| **Loss cap hit** | Auto-OFF + cancel pending; never auto-ON; reset only on next manual ON |

Drift translation: at each place/modify, compare **the same bar** on TwelveData (Redis)
and MT5 at each configured timeframe (`MT5_DRIFT_TIMEFRAMES`, default
`5min,15min,1h`). For each TF, `offset = MT5_bar_close − TwelveData_bar_close`;
**drift** = average of offsets. Entry, stop, and target are shifted by that
average — Atlas signal columns in Postgres are **not** overwritten. Live MT5
tick mid is still read for limit/stop order-side selection only.

### 10e. Verify live execution wiring

```powershell
# Sidecar health + account
Invoke-WebRequest http://127.0.0.1:8770/health -UseBasicParsing
Invoke-WebRequest "http://127.0.0.1:8770/account/pnl-summary?magic=420692" -UseBasicParsing

# Close-deal route (fake ticket → CLOSE_DEAL_NOT_FOUND proves endpoint is live)
Invoke-WebRequest "http://127.0.0.1:8770/position/999999/close-deal?magic=420692" -UseBasicParsing

# Dashboard execution panel API (requires toggle ON)
Invoke-WebRequest http://localhost:9103/api/broker/execution-panel -UseBasicParsing

# Recent broker actions (after migration 016)
$env:PGPASSWORD='trading'
psql -h localhost -p 5434 -U trading -d trading -c `
  "SELECT action, result, ts FROM broker_action_log ORDER BY ts DESC LIMIT 10"
```

End-to-end lifecycle script (toggle OFF = plumbing only; ON + market hours = real tickets):

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
npx tsx scripts/mt5-lifecycle-walkthrough.ts
# Optional: $env:MT5_LIFECYCLE_SYMBOL='BTC/USD'
```

Worker log markers: `brokerReconciler`, `brokerReconciler.close_deal_pending`,
`mt5.session_loss_cap_breached`, `placeForSetup.lots_capped_at_max`, `payload.broker.lastError`.

### 10f. Troubleshooting (MT5)

| Problem | Fix |
| ------- | --- |
| Toggle save returns `sidecar_not_connected` | Start `mt5-broker/start-broker.ps1`; confirm MT5 terminal logged in |
| Orders not placed; setup stays armed | Check `payload.broker.lastError` in DB or execution panel — common: `DRIFT_EXCEEDED`, `STALE_ATLAS_REF`, `SYMBOL_ALIAS_MISSING` |
| Ghost `triggered_open` / double close | Ensure toggle is ON (disables candle trigger + outcome job) |
| Pending orders after OFF | Expected on first OFF if sidecar was down — toggle OFF again or cancel manually in MT5 |
| Cap auto-OFF | Session P/L = magic-filtered realized + unrealized only; re-enable manually to reset counter |
| `INVALID_STOPS` / `INSUFFICIENT_MARGIN` | Setup cancelled with `broker_rejected`; fix geometry or margin, re-arm |
| Lots capped at broker max | `placeForSetup.lots_capped_at_max` in worker log — order still placed at `max_lot`; lower `MT5_RISK_USD` or widen stop |
| Setup closed but wrong exit price | Ensure sidecar has `/position/{ticket}/close-deal`; if log shows `close_deal_pending`, wait for next reconciler tick |
| Stale walkthrough setups block M8 | `npx tsx scripts/cleanup-walkthrough-setups.ts` |
| `missing_broker_alias` on toggle ON | Add symbol to `MT5_SYMBOL_ALIAS_JSON` or use standard `EUR/USD`→`EURUSD` compact form |

---

## 11. Day-to-day operations

### Stop everything cleanly

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
.\stop-all.ps1

# MT5 sidecar (optional — not covered by stop-all.ps1)
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -match 'mt5_broker' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# Infra services keep running (Postgres, Memurai/Podman Redis). To stop FalkorDB:
cd docker
podman compose stop falkordb
# or: podman stop trading-falkordb
```

### Start everything (after first-time setup)

See **Quick restart** at the top of this document, or:

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
.\start-all.ps1
```

### Tail logs

```powershell
Get-Content e:\ClaudeCode\claude-code-main\trading-agent\.worker.err.log -Tail 30 -Wait
Get-Content e:\ClaudeCode\claude-code-main\trading-agent\.critic.err.log -Tail 30 -Wait
Get-Content e:\ClaudeCode\claude-code-main\trading-agent\graphiti-projector\logs\projector.err.log -Tail 30 -Wait
```

### Apply a code change

```powershell
cd e:\ClaudeCode\claude-code-main\trading-agent
npm run build
.\stop-all.ps1
.\start-all.ps1

# If you changed mt5-broker/ Python code, restart the sidecar too:
cd e:\ClaudeCode\claude-code-main\mt5-broker
# stop python mt5_broker process (see Quick restart → Stop), then:
.\start-broker.ps1
```

Or use `.\start-all.ps1 -Dev` during active development.

### Hot-reload config (no restart)

Edit values via the dashboard's **Config** tab (writes to `app_config` table,
publishes a Redis pubsub event, all subscribers refresh within 2 seconds).
Bootstrap keys (`TIMESCALE_URL`, `REDIS_URL`, `NODE_ENV`) require a restart.

---

## 12. Troubleshooting

### "TWELVEDATA_API_KEY required" on worker boot

The Zod schema in [trading-agent/src/config/env.ts](trading-agent/src/config/env.ts)
rejects empty values. Set the key in `.env` and restart.

### Worker starts but no candles ingest

- Check the API key: `curl "https://api.twelvedata.com/time_series?symbol=EUR/USD&interval=15min&apikey=YOUR_KEY&outputsize=1"`
- Free tier rate-limit is 8 req/min. Multiple symbols on free tier get throttled.
- A lone `1min HTTP 400` on backfill is common on free tier; other TFs still work.

### `connect ECONNREFUSED 127.0.0.1:5432` (or 5434)

Postgres isn't running, or `.env` points at the wrong port.

```powershell
Get-Service postgresql*
netstat -ano | findstr ":5432 :5434"
```

On this machine: Postgres **18** listens on **5434**; an unrelated Postgres 16
instance occupies **5432**. Match `TIMESCALE_URL` / `CRITIC_DB_URL` in `.env`.

Docker path: `docker compose ps` and confirm `trading-timescale` is
`Up (healthy)` on port 5432.

### `connect ECONNREFUSED 127.0.0.1:6379`

Memurai/Redis isn't running:

```powershell
Get-Service Memurai
Start-Service Memurai
```

### Dashboard shows "0 active setups" but ticks are happening

Open the **Active Watchlist** tab. If empty there too, the agent is returning
`armed=0` due to a breaker (look for `flags=[late_session,...]` in worker log)
or RR-floor rejection (search for `rr_below_threshold` or `no_valid_rr`). This
is correct behaviour during quiet sessions.

### `Cannot find module 'dist/worker/main.js'`

The entry file is `dist/worker/index.js` (not `main.js`). Run `npm run build`
and confirm `dist/worker/index.js` exists.

### Critic sidecar can't write WAL

Permissions on `./.critic/wal/`. Delete the directory and let the process
recreate it, or `mkdir .critic\wal` and re-run.

### LLM agent returns `403` from Vertex

Pin the billed GCP project in `.env`:

```ini
ANTHROPIC_VERTEX_PROJECT_ID=<your-gcp-project-id>
VERTEX_PROJECT_ID=<your-gcp-project-id>
```

Then `gcloud auth application-default login` and restart the worker.

### LLM agent always returns `armed=0` and `no_valid_rr`

The RR-floor system is refusing sub-floor geometry. Check `MIN_RR` in the
dashboard Config tab (default 2.0) and session-phase multipliers in
[sessionClassifier.ts](trading-agent/src/worker/sessionClassifier.ts).

### Dashboard at 9103 is unreachable

Check the dashboard process: `netstat -ano | findstr ":9103"`. Restart with
`.\start-dashboard.ps1` or override port:
`$env:DASHBOARD_PORT=9999; npm run dashboard:start`.

### Graphiti `/health` times out

The projector takes ~15–30 s to index on first boot. Check
`graphiti-projector/logs/projector.err.log`. Confirm FalkorDB is listening on
6380 and `GOOGLE_CLOUD_PROJECT` / ADC are set for Vertex mode.

### Podman / compose command not found (Windows)

This host uses **Podman 5.x** with a WSL machine (`podman machine start`).
Install Podman Desktop or the Podman CLI and ensure `podman` is on PATH.
FalkorDB only needs `podman start trading-falkordb` after a reboot if the
container exists but is stopped. The core trading loop (Path A) does not
require Podman unless `GRAPHITI_ENABLED=true`.

---

## 13. Project layout reference

```
e:\ClaudeCode\claude-code-main\
├── package.json                # Root: Claude Code CLI bundle
├── .venv/                      # Python venv (Graphiti + MT5 sidecars)
├── trading-agent/              # ⭐ The trading system itself
│   ├── package.json            # npm scripts: worker:start, db:migrate, etc.
│   ├── .env.example            # Copy → .env
│   ├── start-all.ps1           # ⮕ One-command stack start (Windows)
│   ├── stop-all.ps1            # ⮕ Stop worker/dashboard/critic/graphiti
│   ├── start-worker.ps1        # Individual process starters
│   ├── start-dashboard.ps1
│   ├── start-critic.ps1
│   ├── docker/
│   │   └── docker-compose.yml  # timescale, redis, falkordb, graphiti-projector
│   ├── src/
│   │   ├── worker/index.ts     # ⮕ Worker entry (operator UI on :9102)
│   │   ├── critic/index.ts     # ⮕ Critic entry (health :9100, triage :9101)
│   │   ├── dashboard/index.ts  # ⮕ Dashboard entry (port :9103)
│   │   ├── agent/prompts/atlas.system.v3.ts  # Atlas system prompt
│   │   ├── config/env.ts       # ⮕ Zod schema — every env var documented here
│   │   └── db/migrations/      # 001–015.sql
│   └── graphiti-projector/     # Python sidecar (native or Docker)
├── web/                        # Optional Next.js UI on port 3000
├── mt5-broker/                 # MT5 Python sidecar (port 8770) + live execution API
├── docs/                       # Architecture & deep-dive notes
├── graphify-out/               # Graphify codebase KG (graph.json, GRAPH_REPORT.md)
├── .graphifyignore             # Graphify scan exclusions
├── scripts/build-graphify.ps1  # Build / rebuild the repo knowledge graph
└── SETUP.md                    # ⮕ This file
```

---

## 14. What you should expect after a day of running

- `analyses` table: ~96 rows per symbol per day at 15-min ticks (288 at 5-min).
- `setups` table: highly variable — 0 to 50 per day depending on regime and
  `MIN_RR`. Sub-floor proposals are rejected and logged in the Redis
  `setup_rejections:recent` ring buffer, not persisted.
- `setup_postmortems` table: one row per closed setup, populated by the
  post-mortem worker (Gemini, capped by `LLM_POSTMORTEM_DAILY_USD_CAP`).
- Disk: ~50 MB/day in Postgres for a 3-symbol watchlist (mostly `candles`
  hypertable). TimescaleDB auto-compresses chunks older than 7 days.

---

## 15. Where to go next

- **Strategy tuning**: [trading-agent/src/profiles/](trading-agent/src/profiles/)
  for presets, [trading-agent/src/agent/prompts/atlas.system.v3.ts](trading-agent/src/agent/prompts/atlas.system.v3.ts)
  for prompt rules.
- **New symbols**: add to `SYMBOLS` env var or the dashboard Config tab. Free
  TwelveData tier is one symbol; paid tier supports more.
- **New gates**: see [trading-agent/src/worker/agentSetupPersistence.ts](trading-agent/src/worker/agentSetupPersistence.ts).
- **Integration tests**: [integration-tests.ps1](integration-tests.ps1) and
  `trading-agent/tests/` for unit/integration coverage.
- **MT5 live execution**: [§10](#10-optional-mt5-live-execution),
  [docs/mt5-integration-design.md](docs/mt5-integration-design.md),
  `trading-agent/src/broker/` (`brokerService.ts`, `driftTranslate.ts`).

---

## 16. Graphify — codebase knowledge graph (AI context)

> **Not the same as Graphiti.** Graphiti (§9) is the *runtime* temporal graph
> for setup lineage in FalkorDB. **Graphify** is a *static map of the repo*
> (code + DB schema) so Cursor/agents can `graphify query "..."` instead of
> re-reading the whole tree every session.
>
> Upstream: [safishamsi/graphify](https://github.com/safishamsi/graphify) · PyPI
> package **`graphifyy`** (CLI command: `graphify`).

### What you get

After a build, `graphify-out/` at the repo root contains:

| File | Purpose |
| ---- | ------- |
| `graph.json` | Full graph — query from CLI or MCP |
| `GRAPH_REPORT.md` | Architecture summary, communities, suggested questions |
| `graph.html` | Interactive browser viz (skipped when graph >5000 nodes) |

This repo’s graph (~19k nodes) includes **TypeScript/Python source** across
`trading-agent/`, `src/`, `web/`, `mcp-server/`, `mt5-broker/`, plus a live
**Postgres schema** introspection from `trading-agent` DB tables.

### One-time install

```powershell
# CLI (recommended)
uv tool install "graphifyy[sql,postgres,mcp,gemini]"

# Register Cursor + project skill + git hooks
cd e:\ClaudeCode\claude-code-main
graphify install --project
graphify cursor install --project
graphify hook install
```

This writes:

- `.cursor/rules/graphify.mdc` — always-on Cursor rule (query graph first)
- `.claude/skills/graphify/` — `/graphify` skill for Claude Code
- `.git/hooks/post-commit` — AST-only incremental update after commits

Ensure `%USERPROFILE%\.local\bin` is on PATH (uv tool install adds it).

### Build the graph (first time or full rebuild)

```powershell
cd e:\ClaudeCode\claude-code-main
.\scripts\build-graphify.ps1
```

The script extracts each major source tree, merges partial graphs, introspects
Postgres on `:5434`, and writes `graphify-out/GRAPH_REPORT.md`. Takes ~5 min
on this repo. Requires Postgres up (see §3A).

**Include markdown docs** (optional, needs an LLM for semantic extraction):

Graphify **0.8.36 does not yet ship `--backend vertex`** (tracked upstream as
[safishamsi/graphify#974](https://github.com/safishamsi/graphify/issues/974)).
Your existing **Vertex / gcloud ADC** setup (used by the trading agent) is
**not** picked up automatically by headless `graphify extract` today.

You have three practical options:

**Option A — Cursor / Claude Code (uses your existing agent model, recommended)**

In chat, run the Graphify skill (no separate API key):

```
/graphify . --update
```

Or ask the agent to rebuild docs after you edit markdown. Semantic extraction
uses whatever model your IDE session is already configured for (including
Gemini-on-Vertex in Claude Code).

**Option B — Gemini Developer API key (headless / CI)**

Create a key at [Google AI Studio](https://aistudio.google.com/apikey) (separate
from Vertex IAM, but can bill the same GCP project):

```powershell
$env:GOOGLE_API_KEY = "<your-gemini-api-key>"   # or GEMINI_API_KEY
# Edit .graphifyignore — remove or comment out the **/*.md block
.\scripts\build-graphify.ps1 -WithDocs
```

**Option C — wait for native Vertex backend**

When Graphify releases `--backend vertex`, the command will look like:

```powershell
$env:GOOGLE_CLOUD_PROJECT = "<your-gcp-project-id>"
$env:GOOGLE_CLOUD_LOCATION = "us-central1"
gcloud auth application-default login
graphify extract . --backend vertex --update
```

Until then, Option A or B is required for markdown in the graph.

### Day-to-day: query instead of grepping

```powershell
cd e:\ClaudeCode\claude-code-main
graphify query "how does lifecycleSweeper call agentSetupReevaluator?"
graphify path "tick" "persistArmedSetups"
graphify explain "listActiveWatchlist"
```

In **Cursor**, the rule in `.cursor/rules/graphify.mdc` tells the agent to
run these before reading raw files. You can also type `/graphify .` in Claude
Code to rebuild interactively.

### Update after code changes

```powershell
# Fast AST-only refresh (no LLM cost) — also runs automatically on git commit
# if you ran `graphify hook install`
graphify update .

# Or full rebuild via the project script
.\scripts\build-graphify.ps1
```

Check freshness: `GRAPH_REPORT.md` header shows the git commit the graph was
built from. Compare with `git rev-parse HEAD`.

### Optional: MCP server for Cursor

Expose the graph as an MCP tool (stdio):

```powershell
python -m graphify.serve graphify-out/graph.json
```

Or HTTP for a shared team endpoint:

```powershell
python -m graphify.serve graphify-out/graph.json --transport http --port 8080
```

### Team / git

Commit these (already configured):

- `graphify-out/graph.json`
- `graphify-out/GRAPH_REPORT.md`
- `.graphifyignore`
- `.cursor/rules/graphify.mdc`
- `.claude/skills/graphify/` (optional but recommended)
- `scripts/build-graphify.ps1`

Do **not** commit: `graphify-out/cost.json`, `graphify-out/cache/` (in
`.gitignore`).

### Troubleshooting

| Problem | Fix |
| ------- | --- |
| `graphify: command not found` | `uv tool install graphifyy` and add `~\.local\bin` to PATH |
| `no LLM API key` on `graphify extract .` | Use `.\scripts\build-graphify.ps1` (code-only), or set `GOOGLE_API_KEY` |
| Graph stale vs `HEAD` | `graphify update .` or `.\scripts\build-graphify.ps1` |
| No `graph.html` | Normal above 5000 nodes — use `graphify query` or MCP instead |
| Postgres nodes missing | Ensure DB on `:5434` is up before running build script |

---

**Last verified**: 2026-06-10 on Windows 11 with Postgres 18 (:5434), Memurai
(:6379), Podman FalkorDB (:6380), MT5 live execution (sidecar :8770, migration
016), Graphiti projector (:8765), and Graphify ~20k-node graph. If a default
value here disagrees with [trading-agent/src/config/env.ts](trading-agent/src/config/env.ts)
or [trading-agent/docker/docker-compose.yml](trading-agent/docker/docker-compose.yml),
trust the source — and please open a PR fixing this doc.
