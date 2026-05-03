"""Tests for the FastAPI query endpoint."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from graphiti_projector.query_api import create_app


def test_health_reports_unconfigured_when_no_search():
    client = TestClient(create_app(graphiti_search=None))
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json() == {"ok": True, "graphiti_configured": False}


def test_search_returns_unavailable_when_no_search():
    client = TestClient(create_app(graphiti_search=None))
    r = client.post("/search", json={"query": "x", "filters": {}, "limit": 5})
    assert r.status_code == 200
    body = r.json()
    assert body["pattern_lookup_unavailable"] is True
    assert body["results"] == []


def test_search_invokes_graphiti_when_configured():
    captured = {}
    async def fake_search(query, filters, limit):
        captured["q"] = query
        captured["f"] = filters
        captured["l"] = limit
        return [{"fact": "setup #1 had mistake premature_entry", "score": 0.9}]
    client = TestClient(create_app(graphiti_search=fake_search))
    r = client.post("/search", json={"query": "premature_entry", "filters": {"regime": "choppy"}, "limit": 7})
    assert r.status_code == 200
    body = r.json()
    assert body["pattern_lookup_unavailable"] is False
    assert body["results"] == [{"fact": "setup #1 had mistake premature_entry", "score": 0.9}]
    assert captured == {"q": "premature_entry", "f": {"regime": "choppy"}, "l": 7}


def test_search_degrades_gracefully_when_search_throws():
    async def boom(*_a, **_kw):
        raise RuntimeError("graphiti down")
    client = TestClient(create_app(graphiti_search=boom))
    r = client.post("/search", json={"query": "x", "filters": {}, "limit": 3})
    assert r.status_code == 200
    body = r.json()
    assert body["pattern_lookup_unavailable"] is True
    assert body["results"] == []
