"""Per-organisation enforcement mode at dispatch (CIT-217 slice 2, Python side).

Covers the org-override reader in ``hierarchy.py`` (``NAME#`` reservation row,
then the organisation row), the cache, the read-error floor (the deployment
mode, never a stale override), and
``load_governance_state(org_id=...)``: the state cache is keyed by
``(registry_id, effective_mode)`` and the per-org cutoff is applied on a copy
so the shared cached state is never mutated.

Rows come from ``backend/test/fixtures/governance-org-mode-parity.json``
(``orgRows`` and ``effective``), which the TypeScript parity test also reads.
"""

from __future__ import annotations

import json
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

from arbiter.governance import hierarchy  # noqa: E402
from arbiter.governance.hierarchy import (  # noqa: E402
    __reset_hierarchy_cache_for_test,
    load_governance_state,
)

_FIXTURE_PATH = os.path.join(
    _PROJECT_ROOT, "backend", "test", "fixtures", "governance-org-mode-parity.json"
)
with open(_FIXTURE_PATH, encoding="utf-8") as _fh:
    _FIXTURE = json.load(_fh)

_ORG_TABLE = "citadel-organisations-test"
_AUTHORITY_TABLE = "citadel-authority-units-test"

# The attributes the IAM grant on the organisation table allows a GetItem to
# project. The fake table refuses any other request, exactly as the
# dynamodb:Attributes condition does, so a reader that asks for more fails here.
_ALLOWED_ATTRIBUTES = {
    "orgId",
    "itemType",
    "reservedOrgId",
    "enforcementMode",
    "enforcementEffectiveAt",
}


class _AccessDenied(Exception):
    pass


class _FakeOrgTable:
    def __init__(self, owner: "_FakeDynamo") -> None:
        self._owner = owner

    def get_item(self, **kwargs: Any) -> dict[str, Any]:
        owner = self._owner
        owner.get_item_calls.append(kwargs)
        projection = kwargs.get("ProjectionExpression")
        if not projection:
            owner.denied += 1
            raise _AccessDenied("ProjectionExpression is mandatory")
        names = kwargs.get("ExpressionAttributeNames") or {}
        projected = [
            names.get(token.strip(), token.strip()) for token in projection.split(",")
        ]
        if not set(projected) <= _ALLOWED_ATTRIBUTES:
            owner.denied += 1
            raise _AccessDenied(f"attributes outside the grant: {projected}")
        if owner.fail_reads:
            raise RuntimeError("simulated DynamoDB failure")
        key = kwargs["Key"]["orgId"]
        row = owner.org_rows.get(key)
        if row is None:
            return {}
        return {"Item": {k: v for k, v in row.items() if k in projected}}


class _FakeScanTable:
    def __init__(self, owner: "_FakeDynamo") -> None:
        self._owner = owner

    def scan(self, **_kwargs: Any) -> dict[str, Any]:
        self._owner.scan_calls += 1
        return {"Items": []}


class _FakeDynamo:
    """Stand-in for ``boto3.resource('dynamodb')``."""

    def __init__(self) -> None:
        self.org_rows: dict[str, dict[str, Any]] = {}
        self.get_item_calls: list[dict[str, Any]] = []
        self.scan_calls = 0
        self.denied = 0
        self.fail_reads = False

    def Table(self, name: str) -> Any:  # noqa: N802 - boto3 API
        if name == _ORG_TABLE:
            return _FakeOrgTable(self)
        if name == _AUTHORITY_TABLE:
            return _FakeScanTable(self)
        raise AssertionError(f"unexpected table {name!r}")

    def add_org(
        self,
        name: str,
        org_id: str = "org-uuid-1",
        **attrs: Any,
    ) -> None:
        self.org_rows[f"NAME#{name}"] = {
            "orgId": f"NAME#{name}",
            "itemType": "name_reservation",
            "reservedOrgId": org_id,
        }
        self.org_rows[org_id] = {"orgId": org_id, **attrs}

    def org_reads(self) -> int:
        return len(self.get_item_calls)


class _Clock:
    def __init__(self) -> None:
        self.now = 1_700_000_000.0

    def __call__(self) -> float:
        return self.now


def _ssm(deployment_mode: str | None, effective_at: str | None = None) -> MagicMock:
    client = MagicMock()

    def get_parameter(Name: str, **_kw: Any) -> dict:  # noqa: N803 - boto3 keyword
        if Name.startswith("/citadel/governance/effective_at/"):
            return {"Parameter": {"Value": effective_at or "__EMPTY__"}}
        if deployment_mode is None:
            raise RuntimeError("simulated SSM failure")
        return {"Parameter": {"Value": deployment_mode}}

    client.get_parameter.side_effect = get_parameter
    return client


@pytest.fixture
def ddb(monkeypatch: pytest.MonkeyPatch) -> _FakeDynamo:
    fake = _FakeDynamo()
    monkeypatch.setattr(hierarchy, "_get_dynamodb_resource", lambda: fake)
    monkeypatch.setenv("ENVIRONMENT", "dev")
    monkeypatch.setenv("ORGANIZATIONS_TABLE", _ORG_TABLE)
    monkeypatch.setenv("AUTHORITY_UNITS_TABLE", _AUTHORITY_TABLE)
    for name in (
        "COMPOSITION_CONTRACTS_TABLE",
        "CASE_LAW_TABLE",
        "CONSTITUTIONAL_LAYERS_TABLE",
    ):
        monkeypatch.delenv(name, raising=False)
    return fake


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> _Clock:
    fake_clock = _Clock()
    monkeypatch.setattr(hierarchy.time, "time", fake_clock)
    return fake_clock


@pytest.fixture
def metrics(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    reasons: list[str] = []
    monkeypatch.setattr(hierarchy, "_emit_unresolved_metric", reasons.append)
    return reasons


@pytest.fixture(autouse=True)
def _reset_caches() -> Any:
    __reset_hierarchy_cache_for_test()
    yield
    __reset_hierarchy_cache_for_test()


def _deployment(
    monkeypatch: pytest.MonkeyPatch,
    mode: str | None,
    effective_at: str | None = None,
) -> None:
    monkeypatch.setattr(hierarchy, "_get_ssm_client", lambda: _ssm(mode, effective_at))


# ---- fixture parity: how rows are read -------------------------------------


@pytest.mark.parametrize("case", _FIXTURE["orgRows"], ids=lambda c: c["name"])
def test_reader_interprets_org_rows_like_the_fixture(
    case: dict, ddb: _FakeDynamo, clock: _Clock, metrics: list[str]
) -> None:
    if case["reservation"] is not None:
        ddb.org_rows["NAME#acme"] = case["reservation"]
    if case["row"] is not None:
        ddb.org_rows["org-uuid-1"] = case["row"]

    override = hierarchy._load_org_override("acme")

    assert (override.mode, override.effective_at) == (
        case["expectedMode"],
        case["expectedCutoff"],
    )
    assert ddb.denied == 0
    assert metrics == []


@pytest.mark.parametrize("case", _FIXTURE["effective"], ids=lambda c: c["name"])
def test_effective_state_matches_the_fixture(
    case: dict,
    ddb: _FakeDynamo,
    clock: _Clock,
    metrics: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deployment(monkeypatch, case["deploymentMode"], case["deploymentCutoff"])
    ddb.add_org("acme", **case["orgRow"])

    state = load_governance_state(org_id="acme")

    assert state.enforcement_mode == case["expectedMode"]
    assert state.effective_at == case["expectedCutoff"]


# ---- reader ----------------------------------------------------------------


def test_reader_resolves_the_reservation_then_the_org_row(
    ddb: _FakeDynamo, clock: _Clock
) -> None:
    ddb.add_org("acme", enforcementMode="strict")

    override = hierarchy._load_org_override("acme")

    assert override.mode == "strict"
    assert [c["Key"]["orgId"] for c in ddb.get_item_calls] == [
        "NAME#acme",
        "org-uuid-1",
    ]


def test_reader_never_asks_for_an_attribute_outside_the_grant(
    ddb: _FakeDynamo, clock: _Clock
) -> None:
    ddb.add_org("acme", enforcementMode="strict", externalId="s3cr3t")
    ddb.org_rows["EXTERNAL_ID#acme"] = {
        "orgId": "EXTERNAL_ID#acme",
        "externalId": "s3cr3t",
    }

    hierarchy._load_org_override("acme")

    assert ddb.denied == 0
    for call in ddb.get_item_calls:
        assert call["ProjectionExpression"]
        assert "ExpressionAttributeNames" not in call
        assert call["Key"]["orgId"].startswith(("NAME#", "org-uuid"))
        assert "externalId" not in json.dumps(call)


def test_missing_table_env_yields_no_override_and_a_metric(
    ddb: _FakeDynamo,
    clock: _Clock,
    metrics: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("ORGANIZATIONS_TABLE")
    ddb.add_org("acme", enforcementMode="strict")

    override = hierarchy._get_org_override("acme")

    assert (override.mode, override.effective_at) == (None, None)
    assert metrics == ["org_read_error"]
    assert ddb.org_reads() == 0


def test_missing_table_env_is_reported_once_per_cold_start(
    ddb: _FakeDynamo,
    clock: _Clock,
    metrics: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("ORGANIZATIONS_TABLE")

    for name in ("acme", "other", "acme"):
        hierarchy._get_org_override(name)

    assert metrics == ["org_read_error"]
    assert ddb.org_reads() == 0


def test_success_is_cached_for_the_success_ttl(ddb: _FakeDynamo, clock: _Clock) -> None:
    ddb.add_org("acme", enforcementMode="shadow")

    hierarchy._get_org_override("acme")
    reads = ddb.org_reads()
    clock.now += hierarchy._MODE_CACHE_TTL_SECONDS - 1
    hierarchy._get_org_override("acme")
    assert ddb.org_reads() == reads

    ddb.org_rows["org-uuid-1"]["enforcementMode"] = "strict"
    clock.now += 2
    assert hierarchy._get_org_override("acme").mode == "strict"


def test_read_error_without_a_cached_value_yields_no_override(
    ddb: _FakeDynamo, clock: _Clock, metrics: list[str]
) -> None:
    ddb.add_org("acme", enforcementMode="strict")
    ddb.fail_reads = True

    override = hierarchy._get_org_override("acme")

    assert (override.mode, override.effective_at) == (None, None)
    assert metrics == ["org_read_error"]


def test_read_error_floors_at_the_deployment_mode_not_the_stale_override(
    ddb: _FakeDynamo, clock: _Clock, metrics: list[str]
) -> None:
    ddb.add_org(
        "acme", enforcementMode="strict", enforcementEffectiveAt="2026-06-01T00:00:00Z"
    )
    assert hierarchy._get_org_override("acme").mode == "strict"
    ddb.fail_reads = True
    clock.now += hierarchy._MODE_CACHE_TTL_SECONDS + 1

    override = hierarchy._get_org_override("acme")

    assert (override.mode, override.effective_at) == (None, None)
    assert metrics == ["org_read_error"]


def test_read_error_stays_at_the_floor_inside_the_retry_window(
    ddb: _FakeDynamo, clock: _Clock, metrics: list[str]
) -> None:
    ddb.add_org("acme", enforcementMode="strict")
    hierarchy._get_org_override("acme")
    ddb.fail_reads = True
    clock.now += hierarchy._MODE_CACHE_TTL_SECONDS + 1
    hierarchy._get_org_override("acme")
    reads = ddb.org_reads()

    clock.now += hierarchy._MODE_FAILURE_RETRY_TTL_SECONDS - 1
    override = hierarchy._get_org_override("acme")

    assert override.mode is None
    assert ddb.org_reads() == reads
    assert metrics == ["org_read_error"]


def test_forced_reload_error_drops_a_fresh_override_to_the_floor(
    ddb: _FakeDynamo, clock: _Clock
) -> None:
    ddb.add_org("acme", enforcementMode="strict")
    assert hierarchy._get_org_override("acme").mode == "strict"
    ddb.fail_reads = True

    assert hierarchy._get_org_override("acme", force_reload=True).mode is None
    assert hierarchy._get_org_override("acme").mode is None


def test_read_error_is_logged_once_across_repeated_calls(
    ddb: _FakeDynamo,
    clock: _Clock,
    caplog: pytest.LogCaptureFixture,
) -> None:
    ddb.add_org("acme", enforcementMode="strict")
    hierarchy._get_org_override("acme")
    ddb.fail_reads = True
    clock.now += hierarchy._MODE_CACHE_TTL_SECONDS + 1

    with caplog.at_level("WARNING", logger=hierarchy.logger.name):
        for _ in range(5):
            hierarchy._get_org_override("acme")

    failures = [r for r in caplog.records if "enforcement override" in r.getMessage()]
    assert len(failures) == 1
    assert "deployment mode" in failures[0].getMessage()
    assert "last-known-good" not in failures[0].getMessage()


def test_recovery_after_a_read_error_restores_the_override(
    ddb: _FakeDynamo, clock: _Clock
) -> None:
    ddb.add_org("acme", enforcementMode="strict")
    hierarchy._get_org_override("acme")
    ddb.fail_reads = True
    clock.now += hierarchy._MODE_CACHE_TTL_SECONDS + 1
    assert hierarchy._get_org_override("acme").mode is None

    ddb.fail_reads = False
    clock.now += hierarchy._MODE_FAILURE_RETRY_TTL_SECONDS + 1

    assert hierarchy._get_org_override("acme").mode == "strict"


def test_failed_read_is_retried_only_after_the_failure_retry_ttl(
    ddb: _FakeDynamo, clock: _Clock, metrics: list[str]
) -> None:
    ddb.add_org("acme", enforcementMode="strict")
    ddb.fail_reads = True
    hierarchy._get_org_override("acme")
    reads = ddb.org_reads()

    clock.now += hierarchy._MODE_FAILURE_RETRY_TTL_SECONDS - 1
    hierarchy._get_org_override("acme")
    assert ddb.org_reads() == reads
    assert metrics == ["org_read_error"]

    ddb.fail_reads = False
    clock.now += 2
    assert hierarchy._get_org_override("acme").mode == "strict"


@pytest.mark.parametrize("org_id", [None, "", 7])
def test_an_unresolved_org_reads_nothing(
    org_id: Any, ddb: _FakeDynamo, clock: _Clock
) -> None:
    override = hierarchy._get_org_override(org_id)

    assert (override.mode, override.effective_at) == (None, None)
    assert ddb.org_reads() == 0


# ---- load_governance_state(org_id=...) --------------------------------------


def test_without_an_org_the_state_is_the_deployment_state(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow", "2026-05-15T00:00:00Z")

    first = load_governance_state()
    second = load_governance_state()

    assert first is second
    assert first.enforcement_mode == "shadow"
    assert first.effective_at == "2026-05-15T00:00:00Z"
    assert ddb.org_reads() == 0


@pytest.mark.parametrize("org_id", [None, ""])
def test_an_unresolved_org_uses_the_deployment_mode(
    org_id: Any, ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow")
    ddb.add_org("acme", enforcementMode="strict")

    state = load_governance_state(org_id=org_id)

    assert state.enforcement_mode == "shadow"
    assert ddb.org_reads() == 0


def test_an_unknown_org_name_uses_the_deployment_mode(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "permissive")

    state = load_governance_state(org_id="ghost")

    assert state.enforcement_mode == "permissive"


def test_an_org_read_failure_uses_the_deployment_mode(
    ddb: _FakeDynamo, clock: _Clock, metrics: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow")
    ddb.add_org("acme", enforcementMode="strict")
    ddb.fail_reads = True

    state = load_governance_state(org_id="acme")

    assert state.enforcement_mode == "shadow"
    assert "org_read_error" in metrics


def test_an_org_read_failure_after_a_good_strict_read_uses_the_deployment_mode(
    ddb: _FakeDynamo, clock: _Clock, metrics: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow")
    ddb.add_org("acme", enforcementMode="strict")
    assert load_governance_state(org_id="acme").enforcement_mode == "strict"
    ddb.fail_reads = True
    clock.now += hierarchy._MODE_CACHE_TTL_SECONDS + 1

    state = load_governance_state(org_id="acme")

    assert state.enforcement_mode == "shadow"
    assert "org_read_error" in metrics


def test_a_strict_org_tightens_a_shadow_deployment(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow")
    ddb.add_org("acme", enforcementMode="strict")

    assert load_governance_state(org_id="acme").enforcement_mode == "strict"


def test_the_org_override_never_lands_in_the_deployment_mode_cache(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "permissive")
    ddb.add_org("acme", enforcementMode="strict")

    load_governance_state(org_id="acme")

    assert hierarchy._mode_cache["dev"][0] == "permissive"
    assert load_governance_state().enforcement_mode == "permissive"


def test_orgs_with_different_effective_modes_get_different_states(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow")
    ddb.add_org("strict-org", org_id="org-s", enforcementMode="strict")
    ddb.add_org("plain-org", org_id="org-p")

    strict_state = load_governance_state(org_id="strict-org")
    plain_state = load_governance_state(org_id="plain-org")
    no_org_state = load_governance_state()

    assert strict_state.enforcement_mode == "strict"
    assert plain_state.enforcement_mode == "shadow"
    assert no_org_state.enforcement_mode == "shadow"
    assert plain_state is no_org_state
    assert strict_state is not plain_state


def test_orgs_with_the_same_effective_mode_share_one_table_scan(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow")
    ddb.add_org("one", org_id="org-1", enforcementMode="strict")
    ddb.add_org("two", org_id="org-2", enforcementMode="strict")

    load_governance_state(org_id="one")
    scans = ddb.scan_calls
    load_governance_state(org_id="two")
    load_governance_state(org_id="one")

    assert scans == 1
    assert ddb.scan_calls == 1


def test_the_state_cache_is_keyed_by_registry_and_effective_mode(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow")
    ddb.add_org("acme", enforcementMode="strict")

    load_governance_state(registry_id="app-1")
    load_governance_state(registry_id="app-1", org_id="acme")

    assert set(hierarchy._cache) == {("app-1", "shadow"), ("app-1", "strict")}


def test_a_shadow_org_does_not_get_a_state_built_under_strict(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow")
    ddb.add_org("strict-org", org_id="org-s", enforcementMode="strict")
    ddb.add_org("shadow-org", org_id="org-h", enforcementMode="shadow")

    strict_first = load_governance_state(org_id="strict-org")
    shadow_after = load_governance_state(org_id="shadow-org")
    strict_again = load_governance_state(org_id="strict-org")

    assert strict_first.enforcement_mode == "strict"
    assert shadow_after.enforcement_mode == "shadow"
    assert strict_again.enforcement_mode == "strict"


def test_the_org_cutoff_is_applied_on_a_copy_of_the_cached_state(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow", "2026-06-01T00:00:00Z")
    ddb.add_org(
        "early",
        org_id="org-e",
        enforcementEffectiveAt="2026-05-15T00:00:00Z",
    )

    base = load_governance_state()
    early = load_governance_state(org_id="early")
    base_again = load_governance_state()

    assert base.effective_at == "2026-06-01T00:00:00Z"
    assert early.effective_at == "2026-05-15T00:00:00Z"
    assert early is not base
    assert base_again is base
    assert base_again.effective_at == "2026-06-01T00:00:00Z"


def test_effective_at_differs_per_org_on_a_shared_entry(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow", "2026-06-01T00:00:00Z")
    ddb.add_org("early", org_id="org-e", enforcementEffectiveAt="2026-05-15T00:00:00Z")
    ddb.add_org("late", org_id="org-l", enforcementEffectiveAt="2026-07-01T00:00:00Z")

    early = load_governance_state(org_id="early")
    late = load_governance_state(org_id="late")

    assert early.effective_at == "2026-05-15T00:00:00Z"
    assert late.effective_at == "2026-06-01T00:00:00Z"
    assert ddb.scan_calls == 1


def test_a_strict_deployment_still_applies_the_org_cutoff(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "strict", "2026-06-01T00:00:00Z")
    ddb.add_org("early", enforcementEffectiveAt="2026-05-15T00:00:00Z")

    state = load_governance_state(org_id="early")

    assert state.enforcement_mode == "strict"
    assert state.effective_at == "2026-05-15T00:00:00Z"


def test_a_deployment_mode_change_is_not_masked_by_the_state_cache(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "permissive")
    assert load_governance_state().enforcement_mode == "permissive"

    _deployment(monkeypatch, "strict")
    hierarchy.__reset_mode_cache_for_test()

    assert load_governance_state().enforcement_mode == "strict"


def test_force_reload_rereads_the_org_row(
    ddb: _FakeDynamo, clock: _Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _deployment(monkeypatch, "shadow")
    ddb.add_org("acme", enforcementMode="shadow")
    assert load_governance_state(org_id="acme").enforcement_mode == "shadow"

    ddb.org_rows["org-uuid-1"]["enforcementMode"] = "strict"
    state = load_governance_state(org_id="acme", force_reload=True)

    assert state.enforcement_mode == "strict"
