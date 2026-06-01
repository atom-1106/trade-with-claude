"""Tests for the retcode → canonical error code mapping."""
from __future__ import annotations

from mt5_broker.retcodes import is_success, map_retcode


def test_invalid_stops_maps_to_canonical():
    assert map_retcode(10016) == "INVALID_STOPS"
    assert map_retcode(10015) == "INVALID_STOPS"


def test_no_money_maps_to_insufficient_margin():
    assert map_retcode(10019) == "INSUFFICIENT_MARGIN"


def test_market_closed():
    assert map_retcode(10018) == "MARKET_CLOSED"


def test_requote_maps_to_requote():
    assert map_retcode(10004) == "REQUOTE"
    assert map_retcode(10020) == "REQUOTE"
    assert map_retcode(10021) == "REQUOTE"


def test_volume_invalid():
    assert map_retcode(10014) == "INVALID_VOLUME"


def test_timeout_codes():
    assert map_retcode(10031) == "TIMEOUT"
    assert map_retcode(10028) == "TIMEOUT"


def test_unknown_falls_through_to_rejected():
    assert map_retcode(99999) == "REJECTED"


def test_success_codes():
    assert is_success(10009)
    assert is_success(10008)
    assert is_success(10010)
    assert not is_success(10004)
