"""Sidecar entrypoint.

Starts the consumer loop + the FastAPI HTTP server in the same asyncio
event loop. Single process; SIGTERM-clean.

graphiti-core / falkordb are imported lazily so this module imports cleanly
in test environments where those deps aren't installed.
"""
from __future__ import annotations

import asyncio
import logging
import signal
import sys

import uvicorn

from .config import get_settings
from .projector import consume_loop
from .query_api import create_app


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


async def _build_graphiti_callables(settings):
    """Lazy import of graphiti-core. Returns (add_episode, search) or
    (None, None) if not installed/configured. Sidecar still starts in
    dry-run mode so the worker can keep XADDing without errors."""
    try:
        # graphiti-core's API surface; pinned in requirements.txt.
        from graphiti_core import Graphiti  # type: ignore[import-not-found]
    except ImportError:
        logging.getLogger(__name__).warning(
            "graphiti-core not installed; running in dry-run mode (XACK only)",
        )
        return None, None
    if not settings.GOOGLE_API_KEY:
        logging.getLogger(__name__).warning(
            "GOOGLE_API_KEY not set; running in dry-run mode",
        )
        return None, None
    # NOTE: graphiti-core's exact constructor / driver wiring for FalkorDB
    # depends on the version. This is the v0.1 stub — we keep the dry-run
    # fallback so the projector boots cleanly until ops verify the wiring.
    g = Graphiti(
        uri=settings.FALKORDB_URL,
        graph_name=settings.FALKORDB_GRAPH,
    )

    async def add_episode(ep) -> float:
        await g.add_episode(
            name=ep.name,
            episode_body=ep.episode_body,
            source=ep.source,
            reference_time=ep.reference_time,
        )
        # graphiti-core does not currently surface per-call cost; we
        # estimate via input length × Gemini Flash rate. Refine later.
        body_len = len(ep.episode_body) if isinstance(ep.episode_body, str) else len(str(ep.episode_body))
        return (body_len / 1_000_000) * 0.075  # ~$0.075 / 1M chars rough estimate

    async def search(query: str, filters: dict, limit: int) -> list[dict]:
        # graphiti-core search signature varies by version; thin wrapper.
        results = await g.search(query=query, num_results=limit, group_ids=None)
        out: list[dict] = []
        for r in results:
            out.append({
                "fact": getattr(r, "fact", None),
                "valid_at": getattr(r, "valid_at", None),
                "invalid_at": getattr(r, "invalid_at", None),
                "score": getattr(r, "score", None),
                "metadata": getattr(r, "metadata", {}),
            })
        # Apply post-filter on metadata. graphiti's structured filters live
        # behind a different API in newer versions; this is the v0.1 path.
        if filters:
            out = [r for r in out if all(r.get("metadata", {}).get(k) == v for k, v in filters.items())]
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
    for t in pending:
        t.cancel()
    for t in done:
        try:
            t.result()
        except asyncio.CancelledError:
            pass


def main() -> None:
    try:
        asyncio.run(amain())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
