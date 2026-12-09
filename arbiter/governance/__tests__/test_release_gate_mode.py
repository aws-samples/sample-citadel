"""Tests for the release-gate mode reader (CIT-734).

``resolve_release_gate_mode`` reads ``RELEASE_GATE_MODE_PARAMETER`` from SSM the
way ``hierarchy._resolve_deployment_enforcement_mode`` reads the shared mode,
and takes the stricter of that value and the dispatching organisation's
override.
"""
from __future__ import annotations

import os
import sys
from typing import Any
from unittest.mock import MagicMock

import pytest

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..")
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance import hierarchy, release_gate_mode  # noqa: E402
from arbiter.governance.release_gate_mode import (  # noqa: E402
    resolve_release_gate_mode,
)

PARAM = "/citadel/governance/release-gate/dev"


@pytest.fixture(autouse=True)
def _reset(monkeypatch: pytest.MonkeyPatch) -> Any:
    hierarchy.__reset_hierarchy_cache_for_test()
    release_gate_mode.__reset_release_gate_mode_cache_for_test()
    monkeypatch.setenv("RELEASE_GATE_MODE_PARAMETER", PARAM)
    monkeypatch.setenv("ENVIRONMENT", "dev")
    monkeypatch.delenv("ORGANIZATIONS_TABLE", raising=False)
    yield
    hierarchy.__reset_hierarchy_cache_for_test()
    release_gate_mode.__reset_release_gate_mode_cache_for_test()


def _fake_ssm(monkeypatch: pytest.MonkeyPatch, value: Any) -> MagicMock:
    """SSM that answers the release-gate parameter with ``value``; the
    ``Exception`` instance is raised instead of returned."""
    client = MagicMock()

    def _get_parameter(Name: str, **_kw: Any) -> Any:
        if isinstance(value, Exception):
            raise value
        return {"Parameter": {"Value": value}}

    client.get_parameter.side_effect = _get_parameter
    monkeypatch.setattr(hierarchy.boto3, "client", lambda *_a, **_k: client)
    return client


def _org_override(monkeypatch: pytest.MonkeyPatch, mode: str | None) -> None:
    monkeypatch.setattr(
        hierarchy,
        "_get_org_override",
        lambda org_id, force_reload=False: hierarchy._OrgOverride(mode=mode),
    )


@pytest.mark.parametrize("value", ["permissive", "shadow", "strict"])
def test_each_allowed_value_is_returned(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    client = _fake_ssm(monkeypatch, value)
    assert resolve_release_gate_mode() == value
    client.get_parameter.assert_called_once_with(Name=PARAM)


def test_reads_the_release_gate_parameter_not_the_shared_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _fake_ssm(monkeypatch, "shadow")
    resolve_release_gate_mode()
    names = [c.kwargs["Name"] for c in client.get_parameter.call_args_list]
    assert names == [PARAM]
    assert not any("/governance/enforce/" in n for n in names)


def test_unreadable_parameter_reads_strict(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_ssm(monkeypatch, RuntimeError("AccessDenied"))
    assert resolve_release_gate_mode() == "strict"


def test_missing_parameter_reads_strict(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_ssm(monkeypatch, Exception("ParameterNotFound"))
    assert resolve_release_gate_mode() == "strict"


@pytest.mark.parametrize("bad", ["", "STRICT", "off", "true", None])
def test_value_outside_the_allowed_set_reads_strict(
    monkeypatch: pytest.MonkeyPatch, bad: Any
) -> None:
    _fake_ssm(monkeypatch, bad)
    assert resolve_release_gate_mode() == "strict"


def test_unset_parameter_name_reads_strict_without_an_ssm_read(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("RELEASE_GATE_MODE_PARAMETER")
    client = _fake_ssm(monkeypatch, "shadow")
    assert resolve_release_gate_mode() == "strict"
    client.get_parameter.assert_not_called()


def test_unset_parameter_name_warns_and_emits_once_across_two_reads(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.delenv("RELEASE_GATE_MODE_PARAMETER")
    emitted: list[str] = []
    monkeypatch.setattr(hierarchy, "_emit_unresolved_metric", emitted.append)
    with caplog.at_level("WARNING", logger=release_gate_mode.logger.name):
        assert resolve_release_gate_mode() == "strict"
        assert resolve_release_gate_mode() == "strict"
    warnings = [r for r in caplog.records if "not set" in r.getMessage()]
    assert len(warnings) == 1
    assert emitted == ["environment_unset"]


def test_unresolved_read_emits_governance_mode_unresolved(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _fake_ssm(monkeypatch, RuntimeError("boom"))
    emitted: list[str] = []
    monkeypatch.setattr(hierarchy, "_emit_unresolved_metric", emitted.append)
    resolve_release_gate_mode()
    assert emitted == ["ssm_error"]


def test_successful_read_is_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    client = _fake_ssm(monkeypatch, "shadow")
    assert resolve_release_gate_mode() == "shadow"
    assert resolve_release_gate_mode() == "shadow"
    assert client.get_parameter.call_count == 1


def test_cache_expires_after_the_ttl(monkeypatch: pytest.MonkeyPatch) -> None:
    client = _fake_ssm(monkeypatch, "shadow")
    now = [1000.0]
    monkeypatch.setattr(release_gate_mode.time, "time", lambda: now[0])
    resolve_release_gate_mode()
    now[0] += hierarchy._MODE_CACHE_TTL_SECONDS + 1
    resolve_release_gate_mode()
    assert client.get_parameter.call_count == 2


def test_operator_flip_is_seen_after_the_ttl(monkeypatch: pytest.MonkeyPatch) -> None:
    box = {"value": "shadow"}
    client = MagicMock()
    client.get_parameter.side_effect = lambda Name, **_k: {
        "Parameter": {"Value": box["value"]}
    }
    monkeypatch.setattr(hierarchy.boto3, "client", lambda *_a, **_k: client)
    now = [1000.0]
    monkeypatch.setattr(release_gate_mode.time, "time", lambda: now[0])
    assert resolve_release_gate_mode() == "shadow"
    box["value"] = "strict"
    now[0] += hierarchy._MODE_CACHE_TTL_SECONDS + 1
    assert resolve_release_gate_mode() == "strict"


def test_failed_refresh_serves_last_known_good(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    box: dict[str, Any] = {"value": "shadow"}

    def _get_parameter(Name: str, **_kw: Any) -> Any:
        if isinstance(box["value"], Exception):
            raise box["value"]
        return {"Parameter": {"Value": box["value"]}}

    client = MagicMock()
    client.get_parameter.side_effect = _get_parameter
    monkeypatch.setattr(hierarchy.boto3, "client", lambda *_a, **_k: client)
    now = [1000.0]
    monkeypatch.setattr(release_gate_mode.time, "time", lambda: now[0])
    assert resolve_release_gate_mode() == "shadow"
    box["value"] = RuntimeError("throttled")
    now[0] += hierarchy._MODE_CACHE_TTL_SECONDS + 1
    assert resolve_release_gate_mode() == "shadow"


def test_failed_read_is_retried_after_the_retry_window_not_every_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _fake_ssm(monkeypatch, RuntimeError("boom"))
    now = [1000.0]
    monkeypatch.setattr(release_gate_mode.time, "time", lambda: now[0])
    resolve_release_gate_mode()
    resolve_release_gate_mode()
    assert client.get_parameter.call_count == 1
    now[0] += hierarchy._MODE_FAILURE_RETRY_TTL_SECONDS + 1
    resolve_release_gate_mode()
    assert client.get_parameter.call_count == 2


def test_force_reload_bypasses_the_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    client = _fake_ssm(monkeypatch, "shadow")
    resolve_release_gate_mode()
    resolve_release_gate_mode(force_reload=True)
    assert client.get_parameter.call_count == 2


# --- organisation override: tightens, never loosens ----------------------


@pytest.mark.parametrize(
    "parameter,override,expected",
    [
        ("shadow", "strict", "strict"),
        ("permissive", "strict", "strict"),
        ("permissive", "shadow", "shadow"),
        ("shadow", "shadow", "shadow"),
        ("shadow", None, "shadow"),
    ],
)
def test_org_override_tightens(
    monkeypatch: pytest.MonkeyPatch,
    parameter: str,
    override: str | None,
    expected: str,
) -> None:
    _fake_ssm(monkeypatch, parameter)
    _org_override(monkeypatch, override)
    assert resolve_release_gate_mode(org_id="org-a") == expected


@pytest.mark.parametrize("override", ["permissive", "shadow"])
def test_org_override_cannot_loosen_strict(
    monkeypatch: pytest.MonkeyPatch, override: str
) -> None:
    _fake_ssm(monkeypatch, "strict")
    _org_override(monkeypatch, override)
    assert resolve_release_gate_mode(org_id="org-a") == "strict"


def test_org_override_cannot_loosen_an_unreadable_parameter(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _fake_ssm(monkeypatch, RuntimeError("boom"))
    _org_override(monkeypatch, "permissive")
    assert resolve_release_gate_mode(org_id="org-a") == "strict"


def test_no_org_means_no_override(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_ssm(monkeypatch, "shadow")
    seen: list[Any] = []

    def _override(org_id: Any, force_reload: bool = False) -> Any:
        seen.append(org_id)
        return hierarchy._NO_ORG_OVERRIDE

    monkeypatch.setattr(hierarchy, "_get_org_override", _override)
    assert resolve_release_gate_mode(org_id=None) == "shadow"
    assert resolve_release_gate_mode() == "shadow"


def test_org_override_is_read_through_the_shared_organisation_reader(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The real override reader (organisation row) feeds the result."""
    _fake_ssm(monkeypatch, "shadow")
    monkeypatch.setenv("ORGANIZATIONS_TABLE", "orgs")
    monkeypatch.setattr(
        hierarchy,
        "_load_org_override",
        lambda name: hierarchy._OrgOverride(mode="strict"),
    )
    assert resolve_release_gate_mode(org_id="org-a") == "strict"


def test_unreadable_org_row_leaves_the_parameter_as_the_floor(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _fake_ssm(monkeypatch, "shadow")
    monkeypatch.setenv("ORGANIZATIONS_TABLE", "orgs")

    def _boom(name: str) -> Any:
        raise RuntimeError("dynamodb down")

    monkeypatch.setattr(hierarchy, "_load_org_override", _boom)
    assert resolve_release_gate_mode(org_id="org-a") == "shadow"
