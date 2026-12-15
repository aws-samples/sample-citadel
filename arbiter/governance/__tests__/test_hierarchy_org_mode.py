"""Per-organisation enforcement mode (Python side of the parity contract).

The org override can only TIGHTEN the deployment mode (permissive < shadow <
strict), and the grandfathering cutoff is the earliest non-null of the
deployment and org cutoffs. Rows come from
``backend/test/fixtures/governance-org-mode-parity.json``, which the
TypeScript test ``backend/test/governance-org-mode-parity.test.ts`` also
reads, so both runtimes are pinned to the same table.

Slice 1 only: ``_resolve_enforcement_mode`` takes an optional supplier. No
DynamoDB read of the organisation row happens here yet.
"""
from __future__ import annotations

import json
import os
import sys
from unittest.mock import MagicMock

import pytest

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..")
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance import hierarchy  # noqa: E402
from arbiter.governance.grandfathering import EFFECTIVE_AT_UNRESOLVED  # noqa: E402
from arbiter.governance.hierarchy import (  # noqa: E402
    __reset_effective_at_cache_for_test,
    __reset_mode_cache_for_test,
    effective_enforcement_mode,
    effective_grandfathering_cutoff,
)

_FIXTURE_PATH = os.path.join(
    _PROJECT_ROOT, "backend", "test", "fixtures", "governance-org-mode-parity.json"
)
with open(_FIXTURE_PATH, encoding="utf-8") as _fh:
    _FIXTURE = json.load(_fh)

_MODES = ["permissive", "shadow", "strict"]


@pytest.fixture(autouse=True)
def _reset_caches(monkeypatch: pytest.MonkeyPatch) -> None:
    __reset_mode_cache_for_test()
    __reset_effective_at_cache_for_test()
    monkeypatch.setenv("ENVIRONMENT", "dev")
    yield
    __reset_mode_cache_for_test()
    __reset_effective_at_cache_for_test()


def _ssm(values: dict[str, str]) -> MagicMock:
    client = MagicMock()

    def get_parameter(Name: str) -> dict:  # noqa: N803 - boto3 keyword
        return {"Parameter": {"Value": values[Name]}}

    client.get_parameter.side_effect = get_parameter
    return client


def test_fixture_sentinel_matches_python_sentinel() -> None:
    assert _FIXTURE["unresolvedCutoff"] == EFFECTIVE_AT_UNRESOLVED


def test_fixture_covers_the_full_three_by_three_table() -> None:
    seen = {(r["deployment"], r["orgOverride"]) for r in _FIXTURE["modes"]}
    for deployment in _MODES:
        for override in _MODES:
            assert (deployment, override) in seen


@pytest.mark.parametrize(
    "row",
    _FIXTURE["modes"],
    ids=lambda r: f"{r['deployment']}+{r['orgOverride']}",
)
def test_effective_enforcement_mode_matches_fixture(row: dict) -> None:
    assert (
        effective_enforcement_mode(row["deployment"], row["orgOverride"])
        == row["expected"]
    )


@pytest.mark.parametrize(
    "row",
    _FIXTURE["cutoffs"],
    ids=lambda r: f"{r['deployment']}+{r['org']}",
)
def test_effective_grandfathering_cutoff_matches_fixture(row: dict) -> None:
    assert (
        effective_grandfathering_cutoff(row["deployment"], row["org"])
        == row["expected"]
    )


def test_a_looser_override_never_loosens_the_deployment_mode() -> None:
    for deployment in _MODES:
        for override in _MODES:
            result = effective_enforcement_mode(deployment, override)
            assert _MODES.index(result) >= _MODES.index(deployment)
            assert _MODES.index(result) >= _MODES.index(override)


# ---- _resolve_enforcement_mode supplier wiring -----------------------------


def _deployment_mode(monkeypatch: pytest.MonkeyPatch, mode: str) -> None:
    monkeypatch.setattr(
        hierarchy,
        "_get_ssm_client",
        lambda: _ssm({"/citadel/governance/enforce/dev": mode}),
    )


def test_resolve_without_supplier_returns_the_deployment_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deployment_mode(monkeypatch, "shadow")
    assert hierarchy._resolve_enforcement_mode() == "shadow"


def test_supplier_can_tighten_the_deployment_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deployment_mode(monkeypatch, "permissive")
    assert (
        hierarchy._resolve_enforcement_mode(org_override_supplier=lambda: "strict")
        == "strict"
    )


def test_supplier_cannot_loosen_the_deployment_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deployment_mode(monkeypatch, "strict")
    assert (
        hierarchy._resolve_enforcement_mode(
            org_override_supplier=lambda: "permissive"
        )
        == "strict"
    )


def test_supplier_failure_floors_at_the_deployment_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deployment_mode(monkeypatch, "shadow")

    def boom() -> str:
        raise RuntimeError("org read failed")

    assert hierarchy._resolve_enforcement_mode(org_override_supplier=boom) == "shadow"


def test_supplier_result_is_not_cached_into_the_deployment_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deployment_mode(monkeypatch, "permissive")
    assert (
        hierarchy._resolve_enforcement_mode(org_override_supplier=lambda: "strict")
        == "strict"
    )
    assert hierarchy._resolve_enforcement_mode() == "permissive"


def test_supplier_is_not_consulted_when_the_deployment_is_already_strict(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deployment_mode(monkeypatch, "strict")
    supplier = MagicMock(return_value="shadow")
    assert hierarchy._resolve_enforcement_mode(org_override_supplier=supplier) == (
        "strict"
    )
    supplier.assert_not_called()


def test_resolve_effective_at_applies_the_org_cutoff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        hierarchy,
        "_get_ssm_client",
        lambda: _ssm(
            {"/citadel/governance/effective_at/dev": "2026-06-01T00:00:00Z"}
        ),
    )
    assert (
        hierarchy._resolve_effective_at(
            org_cutoff_supplier=lambda: "2026-05-15T00:00:00Z"
        )
        == "2026-05-15T00:00:00Z"
    )
    assert hierarchy._resolve_effective_at() == "2026-06-01T00:00:00Z"


# ---- resolve_enforcement_mode_for_org (mode only, no table scans) -----------


def _org_override(monkeypatch: pytest.MonkeyPatch, mode: str | None) -> MagicMock:
    getter = MagicMock(return_value=hierarchy._OrgOverride(mode=mode))
    monkeypatch.setattr(hierarchy, "_get_org_override", getter)
    return getter


def test_mode_for_org_is_the_stricter_of_the_deployment_and_the_org_override(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deployment_mode(monkeypatch, "permissive")
    getter = _org_override(monkeypatch, "strict")
    assert hierarchy.resolve_enforcement_mode_for_org("org-a") == "strict"
    getter.assert_called_once_with("org-a")


def test_mode_for_org_never_loosens_the_deployment_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deployment_mode(monkeypatch, "strict")
    _org_override(monkeypatch, "permissive")
    assert hierarchy.resolve_enforcement_mode_for_org("org-a") == "strict"


def test_mode_for_org_without_an_override_is_the_deployment_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deployment_mode(monkeypatch, "shadow")
    _org_override(monkeypatch, None)
    assert hierarchy.resolve_enforcement_mode_for_org("org-a") == "shadow"


def test_mode_for_org_uses_the_deployment_mode_when_the_org_is_unresolved(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deployment_mode(monkeypatch, "permissive")
    assert hierarchy.resolve_enforcement_mode_for_org(None) == "permissive"
    assert hierarchy.resolve_enforcement_mode_for_org("") == "permissive"


def test_mode_for_org_is_strict_when_the_deployment_mode_is_unreadable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = MagicMock()
    client.get_parameter.side_effect = RuntimeError("ssm down")
    monkeypatch.setattr(hierarchy, "_get_ssm_client", lambda: client)
    _org_override(monkeypatch, None)
    assert hierarchy.resolve_enforcement_mode_for_org("org-a") == "strict"
