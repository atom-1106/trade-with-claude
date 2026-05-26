"""Sidecar entrypoint.

Starts the consumer loop + the FastAPI HTTP server in the same asyncio
event loop. Single process; SIGTERM-clean.

graphiti-core / falkordb are imported lazily so this module imports cleanly
in test environments where those deps aren't installed.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import signal
import sys
from urllib.parse import urlparse

import uvicorn

from .config import get_settings
from .projector import consume_loop
from .query_api import create_app


# ── Single-graph KG with per-pair provenance tagging ──────────────────
# All episodes land in ONE Graphiti group ("atlas") so the underlying
# FalkorDB graph stays unified — cheaper ops, easier cross-pair queries,
# and graphiti-core's group_id→separate-graph routing isn't triggered.
#
# Per-pair identifiability is encoded in:
#   1. Episode `name` prefix:           "[EURUSD] <orig name>"
#   2. `source_description` property:   "setup_lineage:<src> symbol=EUR/USD"
#   3. Search-time embedding boost:     query is prefixed with "symbol:EURUSD"
#
# This lets a Cypher query filter by pair without splitting the graph:
#   MATCH (e:Episodic) WHERE e.name STARTS WITH '[EURUSD]' RETURN e
# while still letting cross-pair retrieval work via vector search.
GROUP_ATLAS = "atlas"
_SYM_RE = re.compile(r"[^A-Z0-9]+")


def _normalize_symbol(symbol: str | None) -> str | None:
    """BTC/USD → BTCUSD, EUR/USD → EURUSD, etc. Returns None for falsy/non-str."""
    if not symbol or not isinstance(symbol, str):
        return None
    norm = _SYM_RE.sub("", symbol.upper())
    return norm or None


def _setup_logging(level: str) -> None:
    lvl = getattr(logging, level.upper(), logging.INFO)
    logging.basicConfig(
        level=lvl,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
        stream=sys.stdout,
    )


async def _build_redis(url: str):
    """Lazy import of redis.asyncio so unit tests don't need it."""
    from redis.asyncio import Redis  # type: ignore[import-not-found]
    return Redis.from_url(url)


def _resolve_vertex_env(settings) -> tuple[str | None, str | None]:
    """Return (project, location), accepting either GOOGLE_CLOUD_* or the
    legacy VERTEX_* aliases. Only used when provider == 'vertex'."""
    project = settings.GOOGLE_CLOUD_PROJECT or settings.VERTEX_PROJECT_ID
    location = (
        settings.GOOGLE_CLOUD_LOCATION
        if settings.GOOGLE_CLOUD_LOCATION and settings.GOOGLE_CLOUD_LOCATION != "us-central1"
        else (settings.VERTEX_LOCATION or settings.GOOGLE_CLOUD_LOCATION)
    )
    return project, location


async def _build_graphiti_callables(settings):
    """Lazy import of graphiti-core. Returns (add_episode, search) or
    (None, None) if not installed/configured. Sidecar still starts in
    dry-run mode so the worker can keep XADDing without errors.

    Wires FalkorDriver + Gemini{Client,Embedder,Reranker}. Provider switch:
      - GRAPHITI_LLM_PROVIDER=gemini_api → uses GOOGLE_API_KEY
      - GRAPHITI_LLM_PROVIDER=vertex     → sets GOOGLE_GENAI_USE_VERTEXAI=true
                                           plus GOOGLE_CLOUD_PROJECT/LOCATION
                                           and (optionally) ADC JSON path.
    """
    log = logging.getLogger(__name__)
    try:
        from graphiti_core import Graphiti  # type: ignore[import-not-found]
        from graphiti_core.driver.falkordb_driver import FalkorDriver  # type: ignore[import-not-found]
        from graphiti_core.llm_client.config import LLMConfig  # type: ignore[import-not-found]
        from graphiti_core.llm_client.gemini_client import GeminiClient  # type: ignore[import-not-found]
        from graphiti_core.embedder.gemini import (  # type: ignore[import-not-found]
            GeminiEmbedder,
            GeminiEmbedderConfig,
        )
        from graphiti_core.cross_encoder.gemini_reranker_client import (  # type: ignore[import-not-found]
            GeminiRerankerClient,
        )
        from graphiti_core.nodes import EpisodeType  # type: ignore[import-not-found]
    except ImportError as exc:
        log.warning("graphiti-core not installed (%s); running in dry-run mode (XACK only)", exc)
        return None, None

    provider = (settings.GRAPHITI_LLM_PROVIDER or "gemini_api").lower()
    api_key: str | None = None

    if provider == "vertex":
        project, location = _resolve_vertex_env(settings)
        if not project:
            log.warning(
                "GRAPHITI_LLM_PROVIDER=vertex but GOOGLE_CLOUD_PROJECT/VERTEX_PROJECT_ID is unset; dry-run mode",
            )
            return None, None
        os.environ["GOOGLE_GENAI_USE_VERTEXAI"] = "true"
        os.environ["GOOGLE_CLOUD_PROJECT"] = project
        os.environ["GOOGLE_CLOUD_LOCATION"] = location or "us-central1"
        if settings.GOOGLE_APPLICATION_CREDENTIALS:
            os.environ["GOOGLE_APPLICATION_CREDENTIALS"] = settings.GOOGLE_APPLICATION_CREDENTIALS
        # In Vertex mode the google-genai client must NOT receive an api_key —
        # any non-empty string is interpreted as a Vertex Express API key and
        # bypasses ADC. Leave api_key=None so the client routes via
        # GOOGLE_GENAI_USE_VERTEXAI + GOOGLE_CLOUD_PROJECT/LOCATION + ADC.
        api_key = None
        log.info("Vertex AI enabled: project=%s location=%s adc=%s",
                 project, os.environ["GOOGLE_CLOUD_LOCATION"],
                 settings.GOOGLE_APPLICATION_CREDENTIALS or "<default>")
    else:
        if not settings.GOOGLE_API_KEY:
            log.warning(
                "GRAPHITI_LLM_PROVIDER=gemini_api but GOOGLE_API_KEY is unset; dry-run mode",
            )
            return None, None
        api_key = settings.GOOGLE_API_KEY
        os.environ.pop("GOOGLE_GENAI_USE_VERTEXAI", None)
        log.info("Gemini API key mode enabled (model=%s)", settings.GRAPHITI_LLM_MODEL)

    # FalkorDB connection: parse REDIS-style URL → (host, port).
    parsed = urlparse(settings.FALKORDB_URL)
    fdb_host = parsed.hostname or "localhost"
    fdb_port = parsed.port or 6379
    driver = FalkorDriver(
        host=fdb_host,
        port=fdb_port,
        username=parsed.username,
        password=parsed.password,
        database=settings.FALKORDB_GRAPH,
    )

    llm_config = LLMConfig(api_key=api_key, model=settings.GRAPHITI_LLM_MODEL)
    llm_client = GeminiClient(config=llm_config)
    # text-embedding-004 supports 1..768 dimensions; graphiti default is 1024.
    embedder = GeminiEmbedder(
        config=GeminiEmbedderConfig(
            api_key=api_key,
            embedding_model=settings.GRAPHITI_EMBEDDING_MODEL,
            embedding_dim=768,
        )
    )
    reranker = GeminiRerankerClient(
        config=LLMConfig(api_key=api_key, model=settings.GRAPHITI_RERANKER_MODEL)
    )

    g = Graphiti(
        graph_driver=driver,
        llm_client=llm_client,
        embedder=embedder,
        cross_encoder=reranker,
    )
    # Build indices/constraints once on startup. Idempotent — safe to re-run.
    try:
        await g.build_indices_and_constraints()
    except Exception as exc:  # pragma: no cover — logged, non-fatal
        log.warning("build_indices_and_constraints failed: %s", exc)

    def _to_episode_type(src: str):
        if src == "json":
            return EpisodeType.json
        return EpisodeType.text

    def _serialize_body(body) -> str:
        if isinstance(body, str):
            return body
        return json.dumps(body, default=str, separators=(",", ":"))

    async def add_episode(ep) -> float:
        body_str = _serialize_body(ep.episode_body)
        # Single-graph design: everything lands in GROUP_ATLAS. Per-pair
        # provenance is encoded in the episode `name` prefix and in
        # `source_description` so downstream Cypher/text filters can
        # scope by symbol without partitioning the graph.
        body_obj = ep.episode_body if isinstance(ep.episode_body, dict) else {}
        raw_sym = body_obj.get("symbol") if isinstance(body_obj, dict) else None
        sym = raw_sym if isinstance(raw_sym, str) and raw_sym else None
        norm = _normalize_symbol(sym)
        if norm:
            tagged_name = f"[{norm}] {ep.name}"
            tagged_desc = f"setup_lineage:{ep.source} symbol={sym}"
        else:
            tagged_name = ep.name
            tagged_desc = f"setup_lineage:{ep.source}"
        await g.add_episode(
            name=tagged_name,
            episode_body=body_str,
            source=_to_episode_type(ep.source),
            source_description=tagged_desc,
            reference_time=ep.reference_time,
            group_id=GROUP_ATLAS,
        )
        # graphiti-core does not currently surface per-call cost; estimate
        # via input length × Gemini Flash rate. Refine later when the LLM
        # client surfaces token-level usage via g.token_tracker.
        return (len(body_str) / 1_000_000) * 0.075  # ≈ $0.075 per 1M chars

    async def search(query: str, filters: dict, limit: int) -> list[dict]:
        # Single-graph design: always search GROUP_ATLAS. When the caller
        # supplied a symbol, prepend "symbol:<NORM>" to the query so the
        # embedding ranking biases toward edges/nodes whose source_description
        # contains that token. Symbol is also kept in eff_filters so any
        # downstream metadata exact-match still applies.
        eff_filters = dict(filters or {})
        sym = eff_filters.pop("symbol", None)
        norm = _normalize_symbol(sym) if isinstance(sym, str) else None
        eff_query = f"symbol:{norm} {query}" if norm else query
        edges = await g.search(query=eff_query, num_results=limit, group_ids=[GROUP_ATLAS])
        out: list[dict] = []
        for r in edges:
            out.append({
                "fact": getattr(r, "fact", None),
                "valid_at": getattr(r, "valid_at", None),
                "invalid_at": getattr(r, "invalid_at", None),
                "score": getattr(r, "score", None),
                "metadata": getattr(r, "attributes", {}) or {},
            })
        if eff_filters:
            out = [r for r in out if all(r.get("metadata", {}).get(k) == v for k, v in eff_filters.items())]
        return out

    return add_episode, search


async def amain() -> None:
    settings = get_settings()
    _setup_logging(settings.LOG_LEVEL)
    log = logging.getLogger("graphiti_projector")
    log.info("starting", extra={
        "stream": settings.GRAPHITI_STREAM_KEY,
        "falkordb_graph": settings.FALKORDB_GRAPH,
        "cap_usd": settings.LLM_GRAPHITI_DAILY_USD_CAP,
    })

    redis = await _build_redis(settings.REDIS_URL)
    add_episode, search = await _build_graphiti_callables(settings)
    app = create_app(graphiti_search=search)

    server = uvicorn.Server(uvicorn.Config(
        app=app,
        host=settings.HTTP_HOST,
        port=settings.HTTP_PORT,
        log_level=settings.LOG_LEVEL.lower(),
    ))

    stop = asyncio.Event()

    def _on_signal(*_):
        log.info("shutdown signal received")
        stop.set()
        server.should_exit = True

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            asyncio.get_running_loop().add_signal_handler(sig, _on_signal)
        except NotImplementedError:
            # Windows can't add asyncio signal handlers; signal module fallback.
            signal.signal(sig, _on_signal)

    consumer_task = asyncio.create_task(
        consume_loop(redis, settings, add_episode=add_episode),
        name="consumer-loop",
    )
    server_task = asyncio.create_task(server.serve(), name="http-server")

    done, pending = await asyncio.wait(
        {consumer_task, server_task},
        return_when=asyncio.FIRST_COMPLETED,
    )
    # FIRST_COMPLETED with no shutdown signal means one task died unexpectedly.
    # Log loudly so a supervisor / operator notices — previously this exited
    # silently and the projector appeared "down" with no error trail.
    if not stop.is_set():
        for t in done:
            name = t.get_name()
            try:
                t.result()
                log.error("task '%s' exited unexpectedly with no error; shutting down", name)
            except Exception as exc:  # pragma: no cover
                log.exception("task '%s' crashed: %s", name, exc)
    for t in pending:
        t.cancel()
    for t in done:
        try:
            t.result()
        except asyncio.CancelledError:
            pass
        except Exception:
            # Already logged above; swallow so amain returns cleanly and
            # the process exits non-zero via the surrounding wrapper.
            pass
    # Non-zero exit when we died unexpectedly so a process supervisor
    # (systemd, pm2, NSSM) can restart us. Clean SIGTERM keeps exit 0.
    if not stop.is_set():
        sys.exit(1)


def main() -> None:
    try:
        asyncio.run(amain())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
