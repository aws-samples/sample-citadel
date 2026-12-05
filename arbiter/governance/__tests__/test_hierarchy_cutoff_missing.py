"""G27: a shadow/strict state with no usable cutoff emits ``cutoff_missing``.

Covers ``load_governance_state`` -> ``_note_cutoff_missing`` for each mode x
cutoff kind (``__EMPTY__``, absent, unparseable, valid), once-per-window
emission, and that the decision the state feeds is not grandfathered.
"""
from __future__ import annotations

import os
import sys
from typing import Any
from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..")
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance import hierarchy  # noqa: E402
from arbiter.governance.grandfathering import decide_grandfathered  # noqa: E402
from arbiter.governance.hierarchy import (  # noqa: E402
    __reset_hierarchy_cache_for_test,
    __reset_mode_cache_for_test,
    load_governance_state,
)

_ABSENT = object()


@pytest.fixture(autouse=True)
def _reset_caches() -> None:
    __reset_hierarchy_cache_for_test()
    __reset_mode_cache_for_test()
    yield
    __reset_hierarchy_cache_for_test()
    __reset_mode_cache_for_test()


class _Aws:
    """Fake boto3.client: answers SSM for both parameters, records metrics."""

    def __init__(self, mode: str, effective_at: Any) -> None:
        self.cloudwatch = MagicMock()
        self.ssm = MagicMock()

        def _get_parameter(Name: str, **_kw: Any) -> Any:
            if Name.startswith("/citadel/governance/enforce/"):
                return {"Parameter": {"Value": mode}}
            if effective_at is _ABSENT:
                raise ClientError(
                    {"Error": {"Code": "ParameterNotFound", "Message": "x"}},
                    "GetParameter",
                )
            return {"Parameter": {"Value": effective_at}}

        self.ssm.get_parameter.side_effect = _get_parameter

    def client(self, service: str, *a: Any, **kw: Any) -> Any:
        return self.ssm if service == "ssm" else self.cloudwatch

    def reasons(self) -> list[str]:
        """Reasons of every GovernanceModeUnresolved datapoint, in order."""
        out = []
        for call in self.cloudwatch.put_metric_data.call_args_list:
            datum = call.kwargs["MetricData"][0]
            if datum["MetricName"] != "GovernanceModeUnresolved":
                continue  # e.g. GovernancePolicyInvalid for the unset tables
            assert call.kwargs["Namespace"] == "Citadel/Workflows"
            out.append(datum["Dimensions"][0]["Value"])
        return out


def _install(monkeypatch: pytest.MonkeyPatch, mode: str, effective_at: Any) -> _Aws:
    monkeypatch.setenv("ENVIRONMENT", "test-env")
    for name in (
        "AUTHORITY_UNITS_TABLE",
        "COMPOSITION_CONTRACTS_TABLE",
        "CASE_LAW_TABLE",
        "CONSTITUTIONAL_LAYERS_TABLE",
    ):
        monkeypatch.delenv(name, raising=False)
    aws = _Aws(mode, effective_at)
    monkeypatch.setattr(hierarchy.boto3, "client", aws.client)
    return aws


_MISSING_KINDS = [
    pytest.param("__EMPTY__", id="__EMPTY__"),
    pytest.param(_ABSENT, id="absent"),
    pytest.param("not-a-date", id="unparseable"),
]


@pytest.mark.parametrize("mode", ["shadow", "strict"])
@pytest.mark.parametrize("effective_at", _MISSING_KINDS)
def test_missing_cutoff_under_shadow_or_strict_emits_cutoff_missing_once(
    monkeypatch: pytest.MonkeyPatch, mode: str, effective_at: Any
) -> None:
    aws = _install(monkeypatch, mode, effective_at)

    state = load_governance_state()
    load_governance_state()  # cached state, same retry window
    load_governance_state(force_reload=True)

    assert state.enforcement_mode == mode
    assert aws.reasons().count("cutoff_missing") == 1
    decision = decide_grandfathered("2020-01-01T00:00:00Z", state.effective_at, mode)
    assert decision.grandfathered is False
    assert decision.reason == "cutoff_missing"


@pytest.mark.parametrize("effective_at", _MISSING_KINDS)
def test_missing_cutoff_under_permissive_emits_nothing_and_still_grandfathers(
    monkeypatch: pytest.MonkeyPatch, effective_at: Any
) -> None:
    aws = _install(monkeypatch, "permissive", effective_at)

    state = load_governance_state()

    assert "cutoff_missing" not in aws.reasons()
    if effective_at != "not-a-date":
        # absent and __EMPTY__ resolve to None: the pre-flip rule is unchanged.
        assert state.effective_at is None
        decision = decide_grandfathered("2030-01-01T00:00:00Z", None, "permissive")
        assert decision.grandfathered is True
        assert decision.reason is None


@pytest.mark.parametrize("mode", ["shadow", "strict"])
def test_valid_cutoff_emits_nothing_and_keeps_the_pure_rule(
    monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    aws = _install(monkeypatch, mode, "2026-05-15T00:00:00Z")

    state = load_governance_state()

    assert "cutoff_missing" not in aws.reasons()
    assert decide_grandfathered(
        "2026-05-10T00:00:00Z", state.effective_at, mode
    ).grandfathered is True
    assert decide_grandfathered(
        "2026-05-20T00:00:00Z", state.effective_at, mode
    ).grandfathered is False


def test_emission_repeats_after_the_retry_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    aws = _install(monkeypatch, "strict", "__EMPTY__")
    clock = [1000.0]
    monkeypatch.setattr(hierarchy.time, "time", lambda: clock[0])

    load_governance_state()
    clock[0] += hierarchy._MODE_FAILURE_RETRY_TTL_SECONDS - 1
    load_governance_state()
    assert aws.reasons().count("cutoff_missing") == 1

    clock[0] += 2
    load_governance_state()
    assert aws.reasons().count("cutoff_missing") == 2


def test_unset_environment_does_not_double_count(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """ENVIRONMENT unset already emits environment_unset; no cutoff_missing."""
    aws = _install(monkeypatch, "strict", "__EMPTY__")
    monkeypatch.delenv("ENVIRONMENT", raising=False)

    load_governance_state()

    assert "cutoff_missing" not in aws.reasons()
    assert aws.reasons() == ["environment_unset"]


def test_org_cutoff_fills_a_missing_deployment_cutoff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The check runs on the cutoff the caller will use, org cutoff included."""
    aws = _install(monkeypatch, "strict", "__EMPTY__")
    override = hierarchy._OrgOverride(mode="strict", effective_at="2026-05-15T00:00:00Z")
    monkeypatch.setattr(hierarchy, "_get_org_override", lambda *a, **k: override)

    state = load_governance_state(org_id="acme")

    assert state.effective_at == "2026-05-15T00:00:00Z"
    assert "cutoff_missing" not in aws.reasons()
