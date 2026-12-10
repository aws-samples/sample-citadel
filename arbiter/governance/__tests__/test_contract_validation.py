"""CIT-687: composition-contract validation and the descriptive contract/layer fields.

Covers the pure ``validate_contract``, the loader wiring (strict refuses and
counts ``GovernancePolicyInvalid``; shadow and permissive warn and count), the
engine's refusal of a contract the loader flagged, and the guarantee that the
fields the engine never reads (``invariants``, ``stopRights``, ``layerType``,
``appliesTo``, ``parentLayerId``) are no longer loaded, while rows that carry
them (seeds set them) still load.
"""
from __future__ import annotations

import logging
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

from arbiter.governance import hierarchy, policy_validation  # noqa: E402
from arbiter.governance.engine import GovernanceEngine  # noqa: E402
from arbiter.governance.hierarchy import (  # noqa: E402
    __reset_hierarchy_cache_for_test,
    load_governance_state,
)
from arbiter.governance.models import (  # noqa: E402
    ArbitrationDecision,
    AuthorityScope,
    AuthorityUnit,
    CompositionContract,
    ConflictResolution,
    DispatchRequest,
)
from arbiter.governance.policy_validation import validate_contract  # noqa: E402


def _codes(problems: list[str]) -> list[str]:
    return [policy_validation.problem_code(p) for p in problems]


def _row(**overrides: Any) -> dict:
    row: dict[str, Any] = {
        "contractId": "c1",
        "partyA": "agent-a",
        "partyB": "agent-b",
        "authorityPrecedence": "agent-a",
        "conflictResolution": "default_deny",
        "scope": {"decision_type": "*", "domain": "*"},
    }
    row.update(overrides)
    return row


# ---------------------------------------------------------------------------
# validate_contract (pure)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "row",
    [
        _row(),
        {"contractId": "c1", "partyA": "a", "partyB": "b"},
        _row(conflictResolution="halt_and_escalate"),
        _row(conflictResolution="precedence_resolution"),
        # Shape the demo seed writes: every descriptive field set.
        _row(
            invariants=["no_double_spend", "audit_trail_required"],
            stopRights=["agent-b"],
            escalationPath="arn:aws:sns:r:123456789012:t",
        ),
        _row(invariants='["x"]', stopRights="[]"),
        _row(invariants=None, stopRights=None),
        _row(invariants=[], stopRights=[]),
    ],
    ids=[
        "full",
        "minimal",
        "halt",
        "precedence",
        "descriptive-fields-set",
        "lists-as-json-strings",
        "lists-null",
        "lists-empty",
    ],
)
def test_validate_contract_accepts_valid_rows(row: dict) -> None:
    assert validate_contract(row) == []


@pytest.mark.parametrize(
    ("row", "codes"),
    [
        (_row(conflictResolution="collaborate"), ["unknown_conflict_resolution"]),
        (_row(conflictResolution="DEFAULT_DENY"), ["unknown_conflict_resolution"]),
        (_row(conflictResolution=""), ["unknown_conflict_resolution"]),
        (_row(conflictResolution=None), ["unknown_conflict_resolution"]),
        (_row(conflictResolution=3), ["unknown_conflict_resolution"]),
        (_row(partyA=7), ["invalid_party_a"]),
        (_row(partyA=""), ["invalid_party_a"]),
        (_row(partyB=["x"]), ["invalid_party_b"]),
        (_row(partyB=None), ["invalid_party_b"]),
        (_row(invariants="{not json"), ["invariants_unparsable"]),
        (_row(invariants={"a": 1}), ["invariants_not_list"]),
        (_row(stopRights=5), ["stop_rights_not_list"]),
        (_row(stopRights="{bad"), ["stop_rights_unparsable"]),
        ("not-a-dict", ["contract_not_object"]),
        (None, ["contract_not_object"]),
    ],
)
def test_validate_contract_reports_each_defect(row: Any, codes: list[str]) -> None:
    assert _codes(validate_contract(row)) == codes


def test_validate_contract_lists_party_defects_before_the_rest() -> None:
    problems = validate_contract(_row(partyA=1, conflictResolution="x", invariants=3))
    assert _codes(problems) == [
        "invalid_party_a",
        "unknown_conflict_resolution",
        "invariants_not_list",
    ]


def test_validator_accepts_exactly_the_enum_values() -> None:
    for member in ConflictResolution:
        assert validate_contract(_row(conflictResolution=member.value)) == []


# ---------------------------------------------------------------------------
# Loader wiring
# ---------------------------------------------------------------------------

_ENV = {
    "AUTHORITY_UNITS_TABLE": "units-t",
    "COMPOSITION_CONTRACTS_TABLE": "contracts-t",
    "CASE_LAW_TABLE": "case-law-t",
    "CONSTITUTIONAL_LAYERS_TABLE": "layers-t",
}


class _Table:
    def __init__(self, items: list[dict]) -> None:
        self._items = items

    def scan(self, **_: Any) -> dict[str, Any]:
        return {"Items": list(self._items)}


class _Resource:
    def __init__(self, tables: dict[str, list[dict]]) -> None:
        self._tables = tables

    def Table(self, name: str) -> _Table:  # noqa: N802
        return _Table(self._tables.get(name, []))


@pytest.fixture(autouse=True)
def _reset() -> Any:
    __reset_hierarchy_cache_for_test()
    yield
    __reset_hierarchy_cache_for_test()


@pytest.fixture
def cw(monkeypatch: pytest.MonkeyPatch) -> MagicMock:
    mock = MagicMock()
    monkeypatch.setattr(hierarchy.boto3, "client", lambda svc, *a, **kw: mock)
    return mock


def _load(
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
    *,
    contracts: list[dict] | None = None,
    layers: list[dict] | None = None,
) -> hierarchy.GovernanceState:
    for k, v in _ENV.items():
        monkeypatch.setenv(k, v)
    tables = {
        _ENV["COMPOSITION_CONTRACTS_TABLE"]: contracts or [],
        _ENV["CONSTITUTIONAL_LAYERS_TABLE"]: layers or [],
    }
    monkeypatch.setattr(hierarchy.boto3, "resource", lambda *_a, **_k: _Resource(tables))
    monkeypatch.setattr(hierarchy, "_resolve_enforcement_mode", lambda force_reload=False: mode)
    monkeypatch.setattr(hierarchy, "_resolve_effective_at", lambda force_reload=False: None)
    return load_governance_state(force_reload=True)


def _metric_calls(cw_mock: MagicMock) -> list[dict]:
    out = []
    for call in cw_mock.put_metric_data.call_args_list:
        for md in call.kwargs["MetricData"]:
            if md["MetricName"] == "GovernancePolicyInvalid" and md["Dimensions"]:
                out.append(
                    {
                        "dims": {d["Name"]: d["Value"] for d in md["Dimensions"]},
                        "value": md["Value"],
                    }
                )
    return out


def _units() -> list[AuthorityUnit]:
    return [
        AuthorityUnit(
            unit_id=f"u-{agent}",
            agent_id=agent,
            scope=AuthorityScope(decision_type="*", domain="*"),
            registry_id="*GLOBAL*",
        )
        for agent in ("agent-a", "agent-b")
    ]


def _request() -> DispatchRequest:
    return DispatchRequest(
        requesting_agent_id="agent-a",
        target_agent_id="agent-b",
        action_type="invoke_agent",
        domain="d",
        workflow_id="wf",
        agent_use_id="use",
    )


def _decide(state: hierarchy.GovernanceState) -> Any:
    engine = GovernanceEngine(
        _units(),
        state.composition_contracts,
        state.case_law,
        state.constitutional_layers,
    )
    return engine.evaluate(_request())


def test_strict_unknown_conflict_resolution_is_refused_and_counted(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    state = _load(monkeypatch, "strict", contracts=[_row(conflictResolution="collaborate")])
    finding = _decide(state)
    assert finding.decision == ArbitrationDecision.DENY
    assert finding.reason == "composition_contract_invalid:c1"
    assert finding.contract_evaluated == "c1"
    assert [m["dims"] for m in _metric_calls(cw)] == [
        {"Kind": "contract", "Reason": "unknown_conflict_resolution"}
    ]


def test_strict_refusal_does_not_drop_the_contract(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    # Dropping it would let the pair fall through to the single-domain permit.
    state = _load(monkeypatch, "strict", contracts=[_row(conflictResolution="collaborate")])
    assert [c.contract_id for c in state.composition_contracts] == ["c1"]
    assert state.composition_contracts[0].fail_closed is True


@pytest.mark.parametrize("mode", ["shadow", "permissive"])
def test_non_strict_unknown_conflict_resolution_warns_counts_and_decides_as_before(
    monkeypatch: pytest.MonkeyPatch,
    cw: MagicMock,
    caplog: pytest.LogCaptureFixture,
    mode: str,
) -> None:
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = _load(monkeypatch, mode, contracts=[_row(conflictResolution="collaborate")])
    contract = state.composition_contracts[0]
    assert contract.conflict_resolution == ConflictResolution.DEFAULT_DENY
    assert contract.fail_closed is False
    assert any(
        getattr(r, "governance_policy_invalid", False)
        and r.policy_kind == "contract"
        and r.policy_reason == "unknown_conflict_resolution"
        for r in caplog.records
    )
    assert [m["dims"] for m in _metric_calls(cw)] == [
        {"Kind": "contract", "Reason": "unknown_conflict_resolution"}
    ]
    valid = _load(monkeypatch, mode, contracts=[_row()])
    assert _decide(state).decision == _decide(valid).decision
    assert _decide(state).reason == _decide(valid).reason


@pytest.mark.parametrize("mode", ["strict", "shadow", "permissive"])
def test_unusable_party_is_skipped_in_every_mode_and_counted(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, mode: str
) -> None:
    # A list party is unhashable: it would break the engine's contract index.
    state = _load(
        monkeypatch,
        mode,
        contracts=[_row(contractId="bad", partyA=["x"]), _row(contractId="ok")],
    )
    assert [c.contract_id for c in state.composition_contracts] == ["ok"]
    assert [m["dims"] for m in _metric_calls(cw)] == [
        {"Kind": "contract", "Reason": "invalid_party_a"}
    ]
    assert _decide(state).decision in set(ArbitrationDecision)


@pytest.mark.parametrize("mode", ["strict", "shadow", "permissive"])
def test_valid_contract_is_silent_and_decides_as_before(
    monkeypatch: pytest.MonkeyPatch,
    cw: MagicMock,
    caplog: pytest.LogCaptureFixture,
    mode: str,
) -> None:
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = _load(monkeypatch, mode, contracts=[_row()])
    contract = state.composition_contracts[0]
    assert contract.fail_closed is False
    assert not any("policy" in r.getMessage().lower() for r in caplog.records)
    assert _metric_calls(cw) == []
    finding = _decide(state)
    assert finding.reason.startswith("unilateral_sovereignty")


def test_malformed_list_in_strict_is_refused_when_the_contract_governs(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    state = _load(monkeypatch, "strict", contracts=[_row(stopRights={"a": 1})])
    assert _decide(state).reason == "composition_contract_invalid:c1"
    assert [m["dims"] for m in _metric_calls(cw)] == [
        {"Kind": "contract", "Reason": "stop_rights_not_list"}
    ]


# ---------------------------------------------------------------------------
# Engine: the refusal is scoped to the contract that governs the request
# ---------------------------------------------------------------------------


def test_flagged_contract_denies_only_requests_it_governs() -> None:
    flagged = CompositionContract(
        contract_id="bad",
        party_a="agent-a",
        party_b="agent-b",
        authority_precedence="agent-a",
        fail_closed=True,
    )
    engine = GovernanceEngine(_units(), [flagged], [], [])
    assert engine.evaluate(_request()).decision == ArbitrationDecision.DENY
    other = DispatchRequest(
        requesting_agent_id="agent-a",
        target_agent_id="agent-a",
        action_type="invoke_agent",
        domain="d",
        workflow_id="wf",
        agent_use_id="use",
    )
    assert engine.evaluate(other).decision == ArbitrationDecision.PERMIT


def test_contract_is_not_fail_closed_by_default() -> None:
    contract = CompositionContract(
        contract_id="c", party_a="a", party_b="b", authority_precedence="none"
    )
    assert contract.fail_closed is False


# ---------------------------------------------------------------------------
# Descriptive fields are still accepted (seeds set them)
# ---------------------------------------------------------------------------


_UNREAD_CONTRACT_FIELDS = {"invariants", "stop_rights"}
_UNREAD_LAYER_FIELDS = {"layer_type", "applies_to", "parent_layer_id"}


def test_models_do_not_carry_the_fields_the_engine_never_reads() -> None:
    import dataclasses

    from arbiter.governance.models import ConstitutionalLayer

    contract_fields = {f.name for f in dataclasses.fields(CompositionContract)}
    layer_fields = {f.name for f in dataclasses.fields(ConstitutionalLayer)}
    assert not contract_fields & _UNREAD_CONTRACT_FIELDS
    assert not layer_fields & _UNREAD_LAYER_FIELDS
    assert layer_fields == {"layer_id", "rules"}


def test_seeded_descriptive_fields_still_load_but_are_not_carried(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    contract = _row(
        invariants=["no_double_spend", "audit_trail_required"], stopRights=["agent-b"]
    )
    layers = [
        {
            "layerId": "L-domain",
            "layerType": "domain",
            "appliesTo": ["payment"],
            "rules": [],
            "parentLayerId": "L-global",
        },
        {"layerId": "L-global", "layerType": "global", "appliesTo": [], "rules": []},
    ]
    state = _load(monkeypatch, "strict", contracts=[contract], layers=layers)
    loaded = state.composition_contracts[0]
    assert loaded.contract_id == "c1"
    assert loaded.fail_closed is False
    for name in _UNREAD_CONTRACT_FIELDS:
        assert not hasattr(loaded, name)
    assert [l.layer_id for l in state.constitutional_layers] == ["L-domain", "L-global"]
    for layer in state.constitutional_layers:
        for name in _UNREAD_LAYER_FIELDS:
            assert not hasattr(layer, name)
    assert _metric_calls(cw) == []
    plain = _load(monkeypatch, "strict", contracts=[_row()], layers=[])
    assert _decide(state).decision == _decide(plain).decision


def test_a_row_with_malformed_unread_fields_still_fails_the_list_shape_check(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    # validate_contract runs on the raw row, so a bad value is still a defect
    # even though the loaded object no longer carries the field.
    state = _load(monkeypatch, "strict", contracts=[_row(invariants={"a": 1})])
    assert state.composition_contracts[0].fail_closed is True
    assert _decide(state).reason == "composition_contract_invalid:c1"
    assert [m["dims"] for m in _metric_calls(cw)] == [
        {"Kind": "contract", "Reason": "invariants_not_list"}
    ]


def test_models_docstring_does_not_promise_an_evaluation_order() -> None:
    from arbiter.governance import models

    doc = " ".join((models.ConstitutionalLayer.__doc__ or "").split())
    assert "pairwise first" not in doc
    assert "table-scan order" in doc or "scan order" in doc
    assert "descriptive" in doc
    assert "does not load them" in doc
    contract_doc = " ".join((models.CompositionContract.__doc__ or "").split())
    assert "descriptive" in contract_doc
    assert "does not load them" in contract_doc
