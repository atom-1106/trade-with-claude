"""Unit tests for the deterministic episode builder.

Pure-Python tests — no Redis, no FalkorDB, no graphiti-core needed.
Run via `pytest graphiti-projector/tests/` from the projector dir, or
`cd graphiti-projector && pytest`.
"""
from __future__ import annotations

from datetime import datetime, timezone

import pytest

from graphiti_projector.episode_builder import (
    build_episode,
    build_narrative_episode,
    should_project,
)


@pytest.fixture
def created_event() -> dict:
    return {
        "kind": "lineage",
        "eventKind": "created",
        "setupId": 42,
        "version": 1,
        "lineageId": 100,
        "runId": "tick-EUR/USD-1",
        "source": "llm_agent",
        "at": "2026-05-01T12:00:00Z",
        "payload": {
            "symbol": "EUR/USD",
            "regime": "trending",
            "side": "long",
            "entry": 1.10,
            "stop": 1.09,
            "target": 1.13,
            "rr": 3.0,
            "prompt_version": "atlas.v2.3",
            "operator_note": "lower-tf confirmation present",
        },
    }


@pytest.fixture
def post_mortem_event() -> dict:
    return {
        "kind": "lineage",
        "eventKind": "post_mortem",
        "setupId": 4471,
        "version": 5,
        "lineageId": 14512,
        "runId": "post-mortem-job-1",
        "source": "post_mortem_job",
        "at": "2026-05-01T14:32:00Z",
        "payload": {
            "outcome": "sl_hit",
            "realized_r": -1.0,
            "mistakes": [{"class": "premature_entry"}],
            "context_gaps": [{"class": "daily_vwap_not_in_bundle"}],
            "prompt_issues": [],
            "tool_gaps": [],
            "schema_gaps": [],
            "narrative": "Entered before HTF reclaim confirmed.",
            "model": "gemini-2.5-flash",
            "prompt_version": "1.0.0",
        },
    }


class TestShouldProject:
    def test_skips_revalidated_unchanged_by_default(self):
        assert should_project("revalidated_unchanged", project_revalidations=False) is False

    def test_includes_revalidated_unchanged_when_flag_set(self):
        assert should_project("revalidated_unchanged", project_revalidations=True) is True

    def test_projects_post_mortem(self):
        assert should_project("post_mortem", project_revalidations=False) is True

    def test_rejects_unknown_kind(self):
        assert should_project("not_a_thing", project_revalidations=True) is False


class TestBuildEpisode:
    def test_returns_none_when_eventKind_missing(self):
        assert build_episode({"setupId": 1, "version": 1, "at": "2026-05-01T12:00:00Z"}) is None

    def test_returns_none_when_setupId_not_int(self, created_event):
        bad = {**created_event, "setupId": "42"}
        assert build_episode(bad) is None

    def test_returns_none_when_at_unparseable(self, created_event):
        bad = {**created_event, "at": "not-a-date"}
        assert build_episode(bad) is None

    def test_stable_idempotent_name(self, created_event):
        ep = build_episode(created_event)
        assert ep is not None
        assert ep.name == "setup_42_created_v1"
        # Building twice yields identical name → graphiti upsert is a no-op.
        assert build_episode(created_event).name == ep.name

    def test_promotes_known_payload_keys_to_body_root(self, created_event):
        ep = build_episode(created_event)
        assert ep is not None
        assert isinstance(ep.episode_body, dict)
        body = ep.episode_body
        assert body["symbol"] == "EUR/USD"
        assert body["regime"] == "trending"
        assert body["entry"] == 1.10
        assert body["prompt_version"] == "atlas.v2.3"
        # Non-promoted keys go under extras
        assert body["extras"] == {"operator_note": "lower-tf confirmation present"}

    def test_uses_json_source_for_structured_payload(self, created_event):
        ep = build_episode(created_event)
        assert ep is not None
        assert ep.source == "json"

    def test_reference_time_parsed_to_utc(self, created_event):
        ep = build_episode(created_event)
        assert ep is not None
        assert ep.reference_time == datetime(2026, 5, 1, 12, 0, 0, tzinfo=timezone.utc)

    def test_post_mortem_promotes_class_arrays(self, post_mortem_event):
        ep = build_episode(post_mortem_event)
        assert ep is not None
        assert isinstance(ep.episode_body, dict)
        body = ep.episode_body
        assert body["outcome"] == "sl_hit"
        assert body["realized_r"] == -1.0
        assert body["mistakes"] == [{"class": "premature_entry"}]
        assert body["context_gaps"] == [{"class": "daily_vwap_not_in_bundle"}]
        # Narrative is NOT in the structured body; it's a separate episode
        assert "narrative" not in body

    def test_narrative_flagged_for_separate_episode(self, post_mortem_event):
        ep = build_episode(post_mortem_event)
        assert ep is not None
        assert ep.has_narrative is True
        assert ep.narrative == "Entered before HTF reclaim confirmed."

    def test_event_without_narrative_not_flagged(self, created_event):
        ep = build_episode(created_event)
        assert ep is not None
        assert ep.has_narrative is False
        assert ep.narrative is None

    def test_metadata_fields_preserved(self, post_mortem_event):
        ep = build_episode(post_mortem_event)
        assert ep is not None
        body = ep.episode_body
        assert isinstance(body, dict)
        assert body["lineage_id"] == 14512
        assert body["run_id"] == "post-mortem-job-1"
        assert body["source_subsystem"] == "post_mortem_job"
        assert body["event_kind"] == "post_mortem"


class TestBuildNarrativeEpisode:
    def test_returns_none_when_no_narrative(self, created_event):
        parent = build_episode(created_event)
        assert parent is not None
        assert build_narrative_episode(parent) is None

    def test_emits_text_episode_with_stable_name(self, post_mortem_event):
        parent = build_episode(post_mortem_event)
        assert parent is not None
        narr = build_narrative_episode(parent)
        assert narr is not None
        assert narr.source == "text"
        assert narr.episode_body == "Entered before HTF reclaim confirmed."
        assert narr.name == "setup_4471_narrative_v5"
        assert narr.reference_time == parent.reference_time
