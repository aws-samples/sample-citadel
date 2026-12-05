"""Tests for the pure grandfathering rule (release-aware dispatch).

Byte-for-byte port of the deterministic branches in
``backend/src/utils/is-grandfathered.ts``'s ``isGrandfatheredPure`` — same
rule, same branch order, same conservative-bypass posture on malformed
input. This is the ONLY grandfathering rule in the codebase; Python does
not invent a second one, it applies the same one the TS side already
owns, using whatever created-at signal is actually available to a caller
(see release_resolution.py, which has none today and always passes
``created_at=None``).
"""
from __future__ import annotations

import os
import sys

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..")
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance.grandfathering import is_grandfathered_pure  # noqa: E402


# ---------------------------------------------------------------------------
# Pre-shadow-flip (no cutoff) -> everyone grandfathered
# ---------------------------------------------------------------------------


def test_none_effective_at_with_normal_created_at_is_true() -> None:
    assert is_grandfathered_pure("2026-05-10T00:00:00Z", None) is True


def test_empty_string_effective_at_with_normal_created_at_is_true() -> None:
    assert is_grandfathered_pure("2026-05-10T00:00:00Z", "") is True


def test_distant_future_created_at_with_none_cutoff_still_grandfathered() -> None:
    assert is_grandfathered_pure("9999-12-31T23:59:59Z", None) is True


# ---------------------------------------------------------------------------
# ISO-8601 lexicographic comparison
# ---------------------------------------------------------------------------


def test_created_at_before_effective_at_is_true() -> None:
    assert is_grandfathered_pure("2026-05-10T00:00:00Z", "2026-05-15T00:00:00Z") is True


def test_created_at_equal_to_effective_at_is_false() -> None:
    assert is_grandfathered_pure("2026-05-15T00:00:00Z", "2026-05-15T00:00:00Z") is False


def test_created_at_after_effective_at_is_false() -> None:
    assert is_grandfathered_pure("2026-05-20T00:00:00Z", "2026-05-15T00:00:00Z") is False


# ---------------------------------------------------------------------------
# Malformed created_at -> conservative bypass (True)
# ---------------------------------------------------------------------------


def test_none_created_at_is_true() -> None:
    assert is_grandfathered_pure(None, "2026-05-15T00:00:00Z") is True


def test_empty_string_created_at_is_true() -> None:
    assert is_grandfathered_pure("", "2026-05-15T00:00:00Z") is True


def test_non_string_created_at_is_true() -> None:
    # Defensive: a caller could pass a non-string by mistake (e.g. an int
    # epoch); this must bypass conservatively, not raise or misbehave.
    assert is_grandfathered_pure(12345, "2026-05-15T00:00:00Z") is True  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# G27: mode-aware decision (outside the PARITY-GUARD region)
# ---------------------------------------------------------------------------

import pytest  # noqa: E402

from arbiter.governance.grandfathering import (  # noqa: E402
    CUTOFF_MISSING,
    EFFECTIVE_AT_UNRESOLVED,
    GrandfatherDecision,
    decide_grandfathered,
    is_cutoff_missing,
)


@pytest.mark.parametrize(
    "value",
    [None, "", "__EMPTY__", EFFECTIVE_AT_UNRESOLVED, "not-a-date", "2026-13-45T00:00:00Z", 12345, {}],
)
def test_is_cutoff_missing_true_for_unusable_values(value) -> None:
    assert is_cutoff_missing(value) is True


@pytest.mark.parametrize(
    "value",
    ["2026-05-15T00:00:00Z", "2026-05-15T00:00:00+00:00", "2026-05-15T00:00:00.123Z", "2026-05-15"],
)
def test_is_cutoff_missing_false_for_values_the_ssm_reader_accepts(value) -> None:
    assert is_cutoff_missing(value) is False


def test_decision_is_immutable_and_defaults_to_no_reason() -> None:
    decision = decide_grandfathered("2026-05-10T00:00:00Z", "2026-05-15T00:00:00Z", "strict")
    assert decision == GrandfatherDecision(grandfathered=True, reason=None)
    with pytest.raises(Exception):
        decision.grandfathered = False  # type: ignore[misc]


def test_cutoff_missing_reason_literal() -> None:
    assert CUTOFF_MISSING == "cutoff_missing"


def test_decision_does_not_change_the_pure_rule() -> None:
    """The pure rule still grandfathers a null cutoff: only the mode-aware
    layer withholds it, so the PARITY-GUARD region is untouched."""
    assert is_grandfathered_pure("2026-05-10T00:00:00Z", None) is True
    assert decide_grandfathered("2026-05-10T00:00:00Z", None, "permissive").grandfathered is True
    assert decide_grandfathered("2026-05-10T00:00:00Z", None, "strict").grandfathered is False
