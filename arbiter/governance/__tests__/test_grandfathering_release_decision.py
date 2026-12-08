"""Tests for ``decide_release_grandfathered`` (release dispatch gate, CIT-713).

The release gate used to read "no created_at" as "predates the cutoff"
(``is_grandfathered_pure`` bypasses a malformed or absent ``created_at``). Under
strict that turned every unreadable creation time into a free pass. This decision
refuses to grandfather an agent whose creation time cannot be read, in strict
only; permissive and shadow keep the plain rule.
"""
from __future__ import annotations

import os
import sys

import pytest

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..")
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance.grandfathering import (  # noqa: E402
    CREATED_AT_UNRESOLVED,
    CUTOFF_MISSING,
    decide_release_grandfathered,
)

CUTOFF = "2026-05-15T00:00:00Z"


@pytest.mark.parametrize("created_at", [None, "", 12345, {"a": 1}])
def test_strict_unreadable_created_at_is_not_grandfathered(created_at) -> None:
    decision = decide_release_grandfathered(created_at, CUTOFF, "strict")

    assert decision.grandfathered is False
    assert decision.reason == CREATED_AT_UNRESOLVED


@pytest.mark.parametrize("mode", ["permissive", "shadow", None])
def test_non_strict_unreadable_created_at_keeps_the_plain_rule(mode) -> None:
    decision = decide_release_grandfathered(None, CUTOFF, mode)

    assert decision.grandfathered is True
    assert decision.reason is None


def test_strict_created_before_cutoff_is_grandfathered() -> None:
    decision = decide_release_grandfathered("2026-01-01T00:00:00Z", CUTOFF, "strict")

    assert decision.grandfathered is True
    assert decision.reason is None


def test_strict_created_at_cutoff_is_not_grandfathered_and_has_no_reason() -> None:
    decision = decide_release_grandfathered(CUTOFF, CUTOFF, "strict")

    assert decision.grandfathered is False
    assert decision.reason is None


def test_strict_created_after_cutoff_is_not_grandfathered() -> None:
    decision = decide_release_grandfathered("2026-06-01T00:00:00Z", CUTOFF, "strict")

    assert decision.grandfathered is False


@pytest.mark.parametrize("cutoff", [None, "", "__EMPTY__", "not-a-date"])
def test_strict_missing_cutoff_reports_cutoff_missing_even_for_unreadable_created_at(
    cutoff,
) -> None:
    decision = decide_release_grandfathered(None, cutoff, "strict")

    assert decision.grandfathered is False
    assert decision.reason == CUTOFF_MISSING
