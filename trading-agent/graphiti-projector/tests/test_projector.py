"""Tests for the consumer loop using a fake Redis."""
from __future__ import annotations

import json
from typing import Any

import pytest

from graphiti_projector.config import Settings
from graphiti_projector.cost_bucket import CostBucket
from graphiti_projector.projector import consume_loop, project_one


class FakeRedis:
    """Minimal in-memory stub of the redis.asyncio client surface we use."""

    def __init__(self, batches: list[list[tuple[str, dict]]]):
        # batches[i] = the messages returned by xreadgroup on the i-th call.
        self._batches = batches
        self._call = 0
        self.acked: list[str] = []
        self.created_groups: list[tuple[str, str]] = []

    async def xgroup_create(self, stream_key, group, id, mkstream):  # noqa: A002
        self.created_groups.append((stream_key, group))

    async def xreadgroup(self, *, groupname, consumername, streams, count, block):
        if self._call >= len(self._batches):
            return []
        batch = self._batches[self._call]
        self._call += 1
        if not batch:
            return []
        stream_key = next(iter(streams.keys()))
        return [(stream_key, batch)]

    async def xack(self, _stream, _group, msg_id):
        self.acked.append(msg_id)


def _make_settings(**over) -> Settings:
    base = dict(GRAPHITI_PROJECT_REVALIDATIONS=False, LLM_GRAPHITI_DAILY_USD_CAP=5.0)
    base.update(over)
    return Settings(**base)


@pytest.mark.asyncio
async def test_project_one_acks_skipped_revalidations():
    bucket = CostBucket(cap_usd=5.0)
    calls: list[Any] = []

    async def add(ep):
        calls.append(ep)
        return 0.0

    event = {"eventKind": "revalidated_unchanged", "setupId": 1, "version": 1,
             "at": "2026-05-01T12:00:00Z", "payload": {}}
    acked, reason = await project_one(event, project_revalidations=False, add_episode=add, cost_bucket=bucket)
    assert acked is True
    assert "skipped" in reason
    assert calls == []


@pytest.mark.asyncio
async def test_project_one_acks_malformed_event():
    bucket = CostBucket(cap_usd=5.0)
    async def add(_): return 0.0
    acked, reason = await project_one({}, project_revalidations=True, add_episode=add, cost_bucket=bucket)
    assert acked is True
    assert "malformed" in reason


@pytest.mark.asyncio
async def test_project_one_nacks_on_add_episode_error():
    bucket = CostBucket(cap_usd=5.0)
    async def add(_): raise RuntimeError("falkordb down")
    event = {"eventKind": "created", "setupId": 1, "version": 1,
             "at": "2026-05-01T12:00:00Z", "payload": {"symbol": "X"}}
    acked, reason = await project_one(event, project_revalidations=False, add_episode=add, cost_bucket=bucket)
    assert acked is False
    assert "falkordb" in reason


@pytest.mark.asyncio
async def test_project_one_calls_narrative_when_budget_available():
    bucket = CostBucket(cap_usd=5.0)
    calls = []
    async def add(ep):
        calls.append(ep.source)
        return 0.0
    event = {
        "eventKind": "post_mortem", "setupId": 7, "version": 2,
        "at": "2026-05-01T12:00:00Z",
        "payload": {"narrative": "agent entered too early", "outcome": "sl_hit"},
    }
    acked, _ = await project_one(event, project_revalidations=False, add_episode=add, cost_bucket=bucket)
    assert acked is True
    assert calls == ["json", "text"]


@pytest.mark.asyncio
async def test_project_one_skips_narrative_when_cap_breached():
    bucket = CostBucket(cap_usd=0.0)  # zero cap
    calls = []
    async def add(ep):
        calls.append(ep.source)
        return 0.0
    event = {
        "eventKind": "post_mortem", "setupId": 7, "version": 2,
        "at": "2026-05-01T12:00:00Z",
        "payload": {"narrative": "x", "outcome": "sl_hit"},
    }
    acked, _ = await project_one(event, project_revalidations=False, add_episode=add, cost_bucket=bucket)
    assert acked is True
    assert calls == ["json"]  # narrative skipped


@pytest.mark.asyncio
async def test_consume_loop_processes_one_batch_then_returns():
    settings = _make_settings()
    payload = json.dumps({
        "kind": "lineage", "eventKind": "created", "setupId": 1, "version": 1,
        "lineageId": 100, "runId": "r1", "source": "llm_agent",
        "at": "2026-05-01T12:00:00Z",
        "payload": {"symbol": "EUR/USD"},
    })
    fake = FakeRedis(batches=[[("0-1", {b"payload": payload.encode()})]])
    seen: list[Any] = []
    async def add(ep):
        seen.append(ep.name)
        return 0.0

    processed = await consume_loop(fake, settings, add_episode=add, max_iters=1)
    assert processed == 1
    assert seen == ["setup_1_created_v1"]
    assert fake.acked == ["0-1"]
    assert fake.created_groups == [(settings.GRAPHITI_STREAM_KEY, settings.GRAPHITI_CONSUMER_GROUP)]


@pytest.mark.asyncio
async def test_consume_loop_acks_invalid_json():
    settings = _make_settings()
    fake = FakeRedis(batches=[[("0-1", {b"payload": b"not json"})]])
    processed = await consume_loop(fake, settings, max_iters=1)
    assert processed == 1
    assert fake.acked == ["0-1"]
