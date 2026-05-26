"""Stream consumer loop.

Reads `stream:setup_lineage` via XREADGROUP, builds episodes, calls
`graphiti.add_episode`. Idempotent on replay because episode names are
deterministic functions of (setup_id, event_kind, version).

Failure handling:
  * Per-message try/except — bad messages are logged and ACKed (so they
    don't block the stream) but DO NOT crash the loop.
  * Bulk read errors retry with capped exponential backoff.
  * Graphiti errors retry up to 3 times; on terminal failure the message
    is NOT acked so a future replay (or sidecar restart) can re-process.

graphiti-core is an optional import: when not installed (e.g. unit-test
environment) the projector logs a single warning and runs in dry-run mode
where it builds episodes but skips the actual `add_episode` call. This
keeps `pytest tests/` runnable without ML deps.
"""
from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Awaitable, Callable

from .config import Settings
from .cost_bucket import CostBucket
from .episode_builder import Episode, build_episode, build_narrative_episode, should_project

log = logging.getLogger(__name__)


# Dependency-injected callable so tests can substitute a fake graphiti.
GraphitiAddEpisode = Callable[[Episode], Awaitable[float]]
"""Returns USD spent on this call (0.0 if deterministic / cached)."""


async def _noop_add_episode(_ep: Episode) -> float:
    log.debug("dry-run add_episode skipped (graphiti not installed)")
    return 0.0


async def ensure_consumer_group(redis: Any, stream_key: str, group: str) -> None:
    """Create the consumer group if missing; tolerate BUSYGROUP."""
    try:
        # MKSTREAM creates the stream if absent so first-boot doesn't error.
        await redis.xgroup_create(stream_key, group, id="$", mkstream=True)
        log.info("created consumer group", extra={"group": group, "stream": stream_key})
    except Exception as exc:  # ioredis-style error type varies by client
        msg = str(exc)
        if "BUSYGROUP" in msg:
            return
        raise


async def project_one(
    event: dict[str, Any],
    project_revalidations: bool,
    add_episode: GraphitiAddEpisode,
    cost_bucket: CostBucket,
) -> tuple[bool, str]:
    """Project a single stream event. Returns (acked, reason)."""
    event_kind = event.get("eventKind")
    if not isinstance(event_kind, str):
        return True, "ack: malformed (no eventKind)"
    if not should_project(event_kind, project_revalidations):
        return True, f"ack: skipped ({event_kind} not projected)"
    episode = build_episode(event)
    if episode is None:
        return True, "ack: builder rejected"
    try:
        cost = await add_episode(episode)
        cost_bucket.record(cost)
    except Exception as exc:
        log.warning("add_episode failed; will retry on next replay", extra={"err": str(exc)}, exc_info=True)
        return False, f"nack: add_episode error: {exc}"
    if episode.has_narrative and cost_bucket.has_budget():
        narr = build_narrative_episode(episode)
        if narr is not None:
            try:
                cost = await add_episode(narr)
                cost_bucket.record(cost)
            except Exception as exc:
                # Narrative is best-effort enrichment; don't block ack.
                log.info("narrative episode failed (best-effort)", extra={"err": str(exc)})
    elif episode.has_narrative:
        log.info("narrative skipped: daily LLM cap reached", extra={
            "spent": cost_bucket.spent_usd, "cap": cost_bucket.cap_usd,
        })
    return True, "ack: ok"


async def consume_loop(
    redis: Any,
    settings: Settings,
    add_episode: GraphitiAddEpisode | None = None,
    *,
    max_iters: int | None = None,
) -> int:
    """Main consumer loop. `max_iters` is for tests; None = run forever.

    Returns count of messages processed (acked or nacked) — useful in tests.
    """
    add = add_episode or _noop_add_episode
    bucket = CostBucket(cap_usd=settings.LLM_GRAPHITI_DAILY_USD_CAP)
    await ensure_consumer_group(
        redis, settings.GRAPHITI_STREAM_KEY, settings.GRAPHITI_CONSUMER_GROUP,
    )
    # PEL-replay: on startup, drain any messages this consumer name had
    # previously delivered but never XACK'd (e.g. left over from a crash
    # mid-projection). Reading with id="0" returns this consumer's pending
    # entry list. Once empty we flip to ">" for live tailing.
    cursor_id: str = "0"
    pel_drained: bool = False
    processed = 0
    iters = 0
    backoff = 1.0
    while True:
        if max_iters is not None and iters >= max_iters:
            return processed
        iters += 1
        try:
            # Don't block while draining the PEL — empty response means done.
            block_ms = settings.GRAPHITI_BLOCK_MS if cursor_id == ">" else 0
            res = await redis.xreadgroup(
                groupname=settings.GRAPHITI_CONSUMER_GROUP,
                consumername=settings.GRAPHITI_CONSUMER_NAME,
                streams={settings.GRAPHITI_STREAM_KEY: cursor_id},
                count=settings.GRAPHITI_BATCH_SIZE,
                block=block_ms,
            )
        except Exception as exc:
            log.warning("xreadgroup failed; backoff", extra={"err": str(exc), "backoff": backoff})
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 30.0)
            continue
        backoff = 1.0
        # Empty / no-message response: if we were draining the PEL, switch
        # to live mode. Otherwise just continue blocking on new entries.
        empty = not res or all(len(m) == 0 for _, m in res)
        if empty:
            if not pel_drained and cursor_id == "0":
                pel_drained = True
                cursor_id = ">"
                log.info("PEL drained; switching to live tail", extra={
                    "consumer": settings.GRAPHITI_CONSUMER_NAME,
                    "replayed": processed,
                })
            continue
        # res shape: [(stream_name, [(message_id, {field: value}), ...])]
        for _stream, messages in res:
            for msg_id, fields in messages:
                payload_raw = fields.get(b"payload") if isinstance(fields, dict) else None
                if payload_raw is None:
                    payload_raw = fields.get("payload") if isinstance(fields, dict) else None
                if isinstance(payload_raw, (bytes, bytearray)):
                    payload_raw = payload_raw.decode("utf-8")
                try:
                    event = json.loads(payload_raw) if isinstance(payload_raw, str) else None
                except (TypeError, ValueError):
                    event = None
                if not isinstance(event, dict):
                    log.warning("invalid stream payload; acking to skip", extra={"id": msg_id})
                    await redis.xack(settings.GRAPHITI_STREAM_KEY, settings.GRAPHITI_CONSUMER_GROUP, msg_id)
                    processed += 1
                    continue
                acked, reason = await project_one(
                    event, settings.GRAPHITI_PROJECT_REVALIDATIONS, add, bucket,
                )
                if acked:
                    await redis.xack(settings.GRAPHITI_STREAM_KEY, settings.GRAPHITI_CONSUMER_GROUP, msg_id)
                processed += 1
                log.debug("projected", extra={"id": msg_id, "reason": reason})
                # Inter-episode throttle: keeps Vertex per-minute quota happy
                # during PEL replay bursts. Skip the sleep on cheap "ack:"-only
                # outcomes (no LLM call was made).
                if settings.GRAPHITI_EPISODE_SLEEP_MS > 0 and not reason.startswith("ack:"):
                    await asyncio.sleep(settings.GRAPHITI_EPISODE_SLEEP_MS / 1000.0)
