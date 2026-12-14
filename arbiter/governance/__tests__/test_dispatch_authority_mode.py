"""Tests for the mode of the dispatch authority gate (CIT-817).

``resolve_dispatch_authority_mode`` reads ``DISPATCH_AUTHORITY_MODE_PARAMETER``
the way the release gate reads its own parameter (same cache, same
fail-closed rule) and takes the stricter of that value and the dispatching
organisation's override. The two parameters never stand in for each other.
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

from arbiter.governance import (  # noqa: E402
    dispatch_authority_mode,
    hierarchy,
    release_gate_mode,
)
from arbiter.governance.dispatch_authority_mode import (  # noqa: E402
    resolve_dispatch_authority_mode,
)
from arbiter.governance.release_gate_mode import (  # noqa: E402
    resolve_release_gate_mode,
)

AUTHORITY_PARAM = "/citadel/governance/dispatch-authority/dev"
RELEASE_PARAM = "/citadel/governance/release-gate/dev"


@pytest.fixture(autouse=True)
def _reset(monkeypatch: pytest.MonkeyPatch) -> Any:
    hierarchy.__reset_hierarchy_cache_for_test()
    release_gate_mode.__reset_release_gate_mode_cache_for_test()
    monkeypatch.setenv("DISPATCH_AUTHORITY_MODE_PARAMETER", AUTHORITY_PARAM)
    monkeypatch.setenv("RELEASE_GATE_MODE_PARAMETER", RELEASE_PARAM)
    monkeypatch.setenv("ENVIRONMENT", "dev")
    monkeypatch.delenv("ORGANIZATIONS_TABLE", raising=False)
    yield
    hierarchy.__reset_hierarchy_cache_for_test()
    release_gate_mode.__reset_release_gate_mode_cache_for_test()


def _fake_ssm(monkeypatch: pytest.MonkeyPatch, values: dict[str, Any]) -> MagicMock:
    """SSM that answers each parameter name with its value from ``values``;
    an ``Exception`` instance is raised instead of returned."""
    client = MagicMock()

    def _get_parameter(Name: str, **_kw: Any) -> Any:
        value = values[Name]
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
    client = _fake_ssm(monkeypatch, {AUTHORITY_PARAM: value})
    assert resolve_dispatch_authority_mode() == value
    client.get_parameter.assert_called_once_with(Name=AUTHORITY_PARAM)


def test_reads_its_own_parameter_not_the_release_gate_or_the_shared_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _fake_ssm(
        monkeypatch, {AUTHORITY_PARAM: "shadow", RELEASE_PARAM: "strict"}
    )
    assert resolve_dispatch_authority_mode() == "shadow"
    names = [c.kwargs["Name"] for c in client.get_parameter.call_args_list]
    assert names == [AUTHORITY_PARAM]


def test_the_release_gate_still_reads_only_its_own_parameter(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _fake_ssm(
        monkeypatch, {AUTHORITY_PARAM: "strict", RELEASE_PARAM: "shadow"}
    )
    assert resolve_release_gate_mode() == "shadow"
    names = [c.kwargs["Name"] for c in client.get_parameter.call_args_list]
    assert names == [RELEASE_PARAM]


def test_the_two_parameters_are_cached_apart(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _fake_ssm(monkeypatch, {AUTHORITY_PARAM: "strict", RELEASE_PARAM: "shadow"})
    assert resolve_release_gate_mode() == "shadow"
    assert resolve_dispatch_authority_mode() == "strict"
    assert resolve_release_gate_mode() == "shadow"


def test_unreadable_parameter_reads_strict(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_ssm(monkeypatch, {AUTHORITY_PARAM: RuntimeError("AccessDenied")})
    assert resolve_dispatch_authority_mode() == "strict"


@pytest.mark.parametrize("bad", ["", "STRICT", "off", "true", None])
def test_value_outside_the_allowed_set_reads_strict(
    monkeypatch: pytest.MonkeyPatch, bad: Any
) -> None:
    _fake_ssm(monkeypatch, {AUTHORITY_PARAM: bad})
    assert resolve_dispatch_authority_mode() == "strict"


def test_unset_parameter_name_reads_strict_without_an_ssm_read(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("DISPATCH_AUTHORITY_MODE_PARAMETER")
    client = _fake_ssm(monkeypatch, {AUTHORITY_PARAM: "shadow"})
    assert resolve_dispatch_authority_mode() == "strict"
    client.get_parameter.assert_not_called()


def test_an_unset_authority_parameter_does_not_silence_the_release_gate_warning(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.delenv("DISPATCH_AUTHORITY_MODE_PARAMETER")
    monkeypatch.delenv("RELEASE_GATE_MODE_PARAMETER")
    emitted: list[str] = []
    monkeypatch.setattr(hierarchy, "_emit_unresolved_metric", emitted.append)
    with caplog.at_level("WARNING", logger=release_gate_mode.logger.name):
        assert resolve_dispatch_authority_mode() == "strict"
        assert resolve_release_gate_mode() == "strict"
    messages = [r.getMessage() for r in caplog.records if "not set" in r.getMessage()]
    assert any("DISPATCH_AUTHORITY_MODE_PARAMETER" in m for m in messages)
    assert any("RELEASE_GATE_MODE_PARAMETER" in m for m in messages)
    assert emitted == ["environment_unset", "environment_unset"]


def test_an_organisation_override_can_tighten_the_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _fake_ssm(monkeypatch, {AUTHORITY_PARAM: "shadow"})
    _org_override(monkeypatch, "strict")
    assert resolve_dispatch_authority_mode("org-a") == "strict"


def test_an_organisation_override_cannot_loosen_the_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _fake_ssm(monkeypatch, {AUTHORITY_PARAM: "strict"})
    _org_override(monkeypatch, "permissive")
    assert resolve_dispatch_authority_mode("org-a") == "strict"


def test_the_reader_is_exported_by_the_module() -> None:
    assert dispatch_authority_mode.PARAMETER_ENV_VAR == "DISPATCH_AUTHORITY_MODE_PARAMETER"
