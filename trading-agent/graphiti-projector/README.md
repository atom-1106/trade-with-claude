# Atlas v2 — Graphiti Projector (Phase 2.5c)

A small Python sidecar that reads `setup_lineage` events from a Redis stream
and projects them into a temporal knowledge graph (FalkorDB) via
[graphiti-core](https://github.com/getzep/graphiti).

It also exposes an HTTP API the TypeScript critic queries for cross-setup
pattern lookup (`/search`, `/health`).

## Why a separate process?

graphiti-core is a Python library that depends on a particular set of
Python ML packages (numpy, sentence-transformers via plug-in providers, etc).
Embedding that into the Bun/Node worker process would couple the runtime
versions and force the worker to ship Python. Running it as a sidecar keeps
both processes simple.

## Storage split (the contract)

- **Postgres** holds the verbatim source of truth (full envelope, TA snapshot,
  tool I/O, candle context, post-mortem).
- **Graphiti** (this sidecar) holds a structured, lossy projection — entities
  (Setup, Mistake, ContextGap, Symbol, Regime, …) and edges with bitemporal
  validity. Used for pattern lookup, never for replay.
- **Critic invariant**: any claim about _this specific setup's_ numbers comes
  from Postgres; any claim about _recurring patterns across setups_ comes
  from Graphiti.

## How it runs

```
   Worker (Bun)                     Redis                        Sidecar (Python)
   ┌──────────┐   XADD stream      ┌────────┐   XREADGROUP      ┌─────────────┐
   │  agent   │ ─────────────────▶ │ stream │ ◀──────────────── │  projector  │
   │ tick.ts  │   payload <json>   │  KEY   │                   │  loop       │
   └──────────┘                    └────────┘                   │      │      │
                                                                │      ▼      │
                                                                │ episode_    │
                                                                │ builder.py  │
                                                                │      │      │
                                                                │      ▼      │
   ┌──────────┐                                                 │ graphiti.   │
   │ critic   │ ──── HTTP /search ─────────────────────────────▶│ add_episode │
   │  TS      │ ◀─── results JSON ──────────────────────────────│             │
   └──────────┘                                                 │      │      │
                                                                │      ▼      │
                                                                │ FalkorDB    │
                                                                │ (Redis      │
                                                                │  module)    │
                                                                └─────────────┘
```

## Running locally

```bash
# 1. Start FalkorDB (Redis with the FalkorDB module). Compose handles this
#    in production. Locally:
docker run -d -p 6380:6379 falkordb/falkordb:latest

# 2. Start the projector sidecar:
cd graphiti-projector
pip install -r requirements.txt
export REDIS_URL=redis://localhost:6379
export FALKORDB_URL=redis://localhost:6380
export GOOGLE_API_KEY=...           # for Gemini Flash extraction
python -m graphiti_projector.main
```

Sidecar starts an HTTP server on `:8765` (`/health`, `/search`) and a
background loop that consumes `stream:setup_lineage` via a consumer group
named `graphiti-projector`.

## Episode payload shape

The TS-side `appendSetupLineage` writes JSON like this to the stream:

```json
{
  "kind": "lineage",
  "eventKind": "post_mortem",
  "setupId": 4471,
  "version": 5,
  "lineageId": 14512,
  "runId": "post-mortem-job-2026-05-01",
  "source": "post_mortem_job",
  "at": "2026-05-01T14:32:00Z",
  "payload": {
    "outcome": "sl_hit",
    "realized_r": -1.0,
    "mistakes": [{ "class": "premature_entry" }],
    "context_gaps": [{ "class": "daily_vwap_not_in_bundle" }],
    "prompt_issues": [],
    "tool_gaps": [],
    "schema_gaps": [],
    "narrative": "Entered before HTF reclaim confirmed.",
    "model": "gemini-2.5-flash",
    "prompt_version": "1.0.0"
  }
}
```

`episode_builder.build_episode_body(event)` turns this into the
`add_episode(name, episode_body, source, reference_time)` call. Where
possible we feed `source="json"` so graphiti's deterministic upserter
runs and we skip the expensive LLM extraction; for free-text `narrative`
we fall back to `source="text"`.

## Cost budget

`LLM_GRAPHITI_DAILY_USD_CAP` (default $5/day). When breached, the projector
keeps consuming the stream but switches to JSON-only mode (no LLM extraction
of free text) for the rest of the UTC day. Graceful degradation.

## Failure modes

| Failure              | Effect                                                                               |
| -------------------- | ------------------------------------------------------------------------------------ |
| Sidecar down         | Projection lag; **no data loss** (Postgres is source of truth, stream buffers)       |
| FalkorDB down        | Sidecar logs + retries with exponential backoff; XREADGROUP advances on success only |
| LLM cap reached      | Free-text fields not enriched; deterministic upserts still happen                    |
| Critic query timeout | Critic emits finding with `pattern_lookup_unavailable=true` flag (see rootCause.ts)  |

## Testing

```bash
pytest graphiti-projector/tests/
```

The deterministic episode-builder logic is unit-tested with no Redis or
FalkorDB needed. Integration tests against a live FalkorDB live in the
top-level docker-compose dev stack.
