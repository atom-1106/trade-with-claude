"""Pure, deterministic episode builder.

Maps a `setup_lineage` stream event into the data passed to
`graphiti.add_episode(name, episode_body, source, reference_time)`.

Why "pure": this module has zero I/O. It contains all the logic for
deciding what entities/edges should be projected for each event_kind,
which means it can be unit-tested without Redis, FalkorDB, or the
graphiti-core library. The projector loop wraps these results in actual
`add_episode` calls.

Design rules:
  1. Use `source="json"` (deterministic upserter) wherever the payload is
     fully structured. Reserve `source="text"` for free-text fields like
     `payload.narrative` from post-mortems.
  2. Skip `revalidated_unchanged` unless the caller explicitly wants them.
  3. Episode name is stable for a given event so re-projection (replay) is
     idempotent on graphiti's side.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Literal, Mapping

EventKind = Literal[
    "created",
    "revalidated_unchanged",
    "updated",
    "cancelled",
    "triggered",
    "expired",
    "closed",
    "post_mortem",
]

EpisodeSource = Literal["json", "text"]


@dataclass(frozen=True)
class Episode:
    """Args ready for `graphiti.add_episode(...)`."""

    name: str
    episode_body: Mapping[str, Any] | str
    source: EpisodeSource
    reference_time: datetime
    # Side-channel hint: when True, projector should ALSO call add_episode
    # for the free-text narrative as a separate text episode. Keeps the
    # structured upsert deterministic + cheap; only narrative pays LLM cost.
    has_narrative: bool = False
    narrative: str | None = None


def _parse_iso(s: str) -> datetime:
    # `setupLineage.ts` always emits ISO with trailing Z; tolerate +00:00 too.
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    return datetime.fromisoformat(s).astimezone(timezone.utc)


def should_project(event_kind: str, project_revalidations: bool) -> bool:
    """Decide whether this event_kind warrants a Graphiti episode."""
    if event_kind == "revalidated_unchanged":
        return project_revalidations
    valid = {
        "created",
        "updated",
        "cancelled",
        "triggered",
        "expired",
        "closed",
        "post_mortem",
        "revalidated_unchanged",
    }
    return event_kind in valid


def build_episode(event: Mapping[str, Any]) -> Episode | None:
    """Map one stream event → one Episode (or None to skip).

    `event` is the JSON object pushed by the TS-side `appendSetupLineage`:
      { kind, eventKind, setupId, version, lineageId, runId, source, at,
        payload }
    """
    event_kind = event.get("eventKind")
    if not isinstance(event_kind, str):
        return None
    # The TS-side `appendSetupLineage` serialises setupId/version as strings
    # (DB autonumber → string). Accept both int and numeric-string forms.
    def _coerce_int(v: Any) -> int | None:
        if isinstance(v, bool):
            return None
        if isinstance(v, int):
            return v
        if isinstance(v, str) and v.strip().lstrip("-").isdigit():
            try:
                return int(v)
            except ValueError:
                return None
        return None

    setup_id = _coerce_int(event.get("setupId"))
    version = _coerce_int(event.get("version"))
    if setup_id is None or version is None:
        return None
    at_str = event.get("at")
    if not isinstance(at_str, str):
        return None
    try:
        ref_time = _parse_iso(at_str)
    except ValueError:
        return None
    payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}

    # Stable name = idempotent on replay (graphiti uses name for upsert keying).
    name = f"setup_{setup_id}_{event_kind}_v{version}"

    # Build the structured body. This is deliberately a flat dict so
    # graphiti's deterministic upserter can extract entities/edges by key.
    body: dict[str, Any] = {
        "setup_id": setup_id,
        "version": version,
        "event_kind": event_kind,
        "lineage_id": event.get("lineageId"),
        "run_id": event.get("runId"),
        "source_subsystem": event.get("source"),
        "occurred_at": ref_time.isoformat(),
    }

    # Promote selected payload fields up to the body root so graphiti
    # picks them up as entity attributes / edge sources. Anything not
    # promoted lives under `extras` for full-fidelity replay.
    promoted_keys = (
        "symbol",
        "regime",
        "timeframe",
        "side",
        "entry",
        "stop",
        "target",
        "rr",
        "outcome",
        "realized_r",
        "exit_price",
        "exit_ts",
        "prompt_version",
        "model",
        "gates_marginal",
        "mistakes",
        "context_gaps",
        "prompt_issues",
        "tool_gaps",
        "schema_gaps",
        "cancel_reason",
        "expiry_reason",
        "trigger_reason",
    )
    extras: dict[str, Any] = {}
    for k, v in payload.items():
        if k in promoted_keys:
            body[k] = v
        elif k == "narrative":
            continue  # handled below as a separate text episode
        else:
            extras[k] = v
    if extras:
        body["extras"] = extras

    narrative = payload.get("narrative") if isinstance(payload.get("narrative"), str) else None
    return Episode(
        name=name,
        episode_body=body,
        source="json",
        reference_time=ref_time,
        has_narrative=bool(narrative),
        narrative=narrative,
    )


def build_narrative_episode(parent: Episode) -> Episode | None:
    """Spin off the free-text narrative as a separate `source="text"` episode.

    Linked to the parent by sharing the `setup_id` in the name; graphiti's
    extractor will then attach the inferred entities to the same Setup node.
    """
    if not parent.has_narrative or not parent.narrative:
        return None
    body = parent.episode_body
    setup_id = body["setup_id"] if isinstance(body, dict) else None
    if setup_id is None:
        return None
    return Episode(
        name=f"setup_{setup_id}_narrative_v{body.get('version', 0) if isinstance(body, dict) else 0}",
        episode_body=parent.narrative,
        source="text",
        reference_time=parent.reference_time,
        has_narrative=False,
    )
