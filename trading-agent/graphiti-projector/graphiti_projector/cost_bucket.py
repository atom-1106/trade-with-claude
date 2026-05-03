"""Daily USD spend bucket — same pattern as the TS-side cost guards.

In-memory, keyed by UTC day. Single sidecar process per deployment so an
in-memory bucket is sufficient. Multi-replica deployments would need to
move this to Redis (out of scope for v0.1).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone


def _utc_day_key(now: datetime | None = None) -> str:
    n = now or datetime.now(timezone.utc)
    return n.strftime("%Y-%m-%d")


@dataclass
class CostBucket:
    cap_usd: float
    day_key: str = field(default_factory=_utc_day_key)
    spent_usd: float = 0.0

    def reset_if_new_day(self, now: datetime | None = None) -> None:
        today = _utc_day_key(now)
        if today != self.day_key:
            self.day_key = today
            self.spent_usd = 0.0

    def has_budget(self, now: datetime | None = None) -> bool:
        self.reset_if_new_day(now)
        return self.spent_usd < self.cap_usd

    def record(self, usd: float, now: datetime | None = None) -> None:
        self.reset_if_new_day(now)
        self.spent_usd += max(0.0, usd)
