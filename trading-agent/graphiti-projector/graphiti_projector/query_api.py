"""HTTP query API the TS critic calls.

Two endpoints:
  GET /health            → liveness + cost bucket + last-projected info
  POST /search           → graphiti search wrapper

Search payload:
  { "query": "premature_entry choppy regime",
    "filters": { "mistake_class": "premature_entry", "regime": "choppy" },
    "limit": 10 }

Response:
  { "results": [ { ... } ], "pattern_lookup_unavailable": false }

When graphiti is not configured / the graph is empty, returns
  { "results": [], "pattern_lookup_unavailable": true }
so the critic can degrade gracefully.
"""
from __future__ import annotations

import logging
from typing import Any

from fastapi import FastAPI
from pydantic import BaseModel, Field

log = logging.getLogger(__name__)


class SearchRequest(BaseModel):
    query: str = Field(default="")
    filters: dict[str, Any] = Field(default_factory=dict)
    limit: int = Field(default=10, ge=1, le=50)


class SearchResponse(BaseModel):
    results: list[dict[str, Any]]
    pattern_lookup_unavailable: bool


def create_app(graphiti_search=None) -> FastAPI:
    """Build the FastAPI app. `graphiti_search` is an injectable callable
    `(query, filters, limit) → list[dict]`. When None, all searches return
    `pattern_lookup_unavailable=true`."""
    app = FastAPI(title="atlas-graphiti-projector", version="0.1.0")

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "ok": True,
            "graphiti_configured": graphiti_search is not None,
        }

    @app.post("/search", response_model=SearchResponse)
    async def search(req: SearchRequest) -> SearchResponse:
        if graphiti_search is None:
            return SearchResponse(results=[], pattern_lookup_unavailable=True)
        try:
            results = await graphiti_search(req.query, req.filters, req.limit)
        except Exception as exc:
            log.warning("graphiti search failed", extra={"err": str(exc)})
            return SearchResponse(results=[], pattern_lookup_unavailable=True)
        return SearchResponse(results=results, pattern_lookup_unavailable=False)

    return app
