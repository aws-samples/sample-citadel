"""Tests for arbiter/governance/policy_validation.py and its wiring.

Covers the pure validators (driven by ``fixtures/policy_validation_cases.json``),
the hierarchy loaders (strict skips/denies, shadow and permissive keep
behaviour, a WARNING plus the ``GovernancePolicyInvalid`` metric) and the
engine's unknown-operator branch.
"""
from __future__ import annotations

import json
import logging
import os
import sys
from decimal import Decimal
from pathlib import Path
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
    ConstitutionalLayer,
    DispatchRequest,
)
from arbiter.governance.policy_validation import (  # noqa: E402
    validate_case_law,
    validate_layer_rules,
    validate_rule,
    validate_unit_row,
    validate_unit_scope,
)

_FIXTURE = Path(__file__).parent / "fixtures" / "policy_validation_cases.json"
_CASES = json.loads(_FIXTURE.read_text())


def _codes(problems: list[str]) -> list[str]:
    return [policy_validation.problem_code(p) for p in problems]


def _case_ids(section: str) -> list[str]:
    return [c["name"] for c in _CASES[section]]


# ---------------------------------------------------------------------------
# Pure validators, driven by the shared fixture file
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("case", _CASES["rules"], ids=_case_ids("rules"))
def test_validate_rule_fixture_cases(case: dict[str, Any]) -> None:
    assert _codes(validate_rule(case["input"])) == case["problems"]


@pytest.mark.parametrize("case", _CASES["unit_scopes"], ids=_case_ids("unit_scopes"))
def test_validate_unit_scope_fixture_cases(case: dict[str, Any]) -> None:
    assert _codes(validate_unit_scope(case["input"])) == case["problems"]


@pytest.mark.parametrize("case", _CASES["unit_rows"], ids=_case_ids("unit_rows"))
def test_validate_unit_row_fixture_cases(case: dict[str, Any]) -> None:
    assert _codes(validate_unit_row(case["input"])) == case["problems"]


@pytest.mark.parametrize("case", _CASES["case_law"], ids=_case_ids("case_law"))
def test_validate_case_law_fixture_cases(case: dict[str, Any]) -> None:
    assert _codes(validate_case_law(case["input"])) == case["problems"]


def test_fixture_has_accept_and_reject_cases_in_every_section() -> None:
    for section in ("rules", "unit_scopes", "unit_rows", "case_law"):
        assert any(not c["problems"] for c in _CASES[section]), section
        assert any(c["problems"] for c in _CASES[section]), section


def test_decimal_numbers_from_dynamodb_are_numeric() -> None:
    assert validate_rule({"field": "x", "operator": "gt", "value": Decimal("3")}) == []
    scope = {"decision_type": "x", "domain": "*", "limits": {"amount": Decimal("10")}}
    assert validate_unit_scope(scope) == []


def test_layer_rules_blob_validation() -> None:
    assert validate_layer_rules([{"field": "x"}]) == []
    assert validate_layer_rules("[]") == []
    assert _codes(validate_layer_rules(None)) == ["rules_missing"]
    assert validate_layer_rules("[]") == []
    assert validate_layer_rules([]) == []
    assert _codes(validate_layer_rules("{bad")) == ["rules_unparsable"]
    assert _codes(validate_layer_rules({"field": "x"})) == ["rules_not_list"]


def test_engine_and_validator_share_the_operator_set() -> None:
    assert set(policy_validation.RULE_OPERATORS) == {
        "eq", "neq", "exists", "not_exists", "gt", "lt",
    }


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
    units: list[dict] | None = None,
    case_law: list[dict] | None = None,
    layers: list[dict] | None = None,
) -> hierarchy.GovernanceState:
    for k, v in _ENV.items():
        monkeypatch.setenv(k, v)
    tables = {
        _ENV["AUTHORITY_UNITS_TABLE"]: units or [],
        _ENV["CASE_LAW_TABLE"]: case_law or [],
        _ENV["CONSTITUTIONAL_LAYERS_TABLE"]: layers or [],
    }
    monkeypatch.setattr(hierarchy.boto3, "resource", lambda *_a, **_k: _Resource(tables))
    monkeypatch.setattr(hierarchy, "_resolve_enforcement_mode", lambda force_reload=False: mode)
    monkeypatch.setattr(hierarchy, "_resolve_effective_at", lambda force_reload=False: None)
    return load_governance_state(force_reload=True)


def _unit(unit_id: str, scope: Any, agent: str = "agent-1") -> dict:
    return {
        "unitId": unit_id,
        "agentId": agent,
        "registryId": "*GLOBAL*",
        "scope": scope,
        "riskRating": "low",
        "revoked": False,
    }


_GOOD_SCOPE = {"decision_type": "invoke_agent", "domain": "*", "conditions": {}, "limits": {}}


def _layer(rules: Any) -> dict:
    return {"layerId": "L1", "layerType": "global", "appliesTo": [], "rules": rules}


def _case(entry_id: str, pattern: Any) -> dict:
    return {
        "entryId": entry_id,
        "pattern": pattern,
        "resolution": ArbitrationDecision.PERMIT.value,
        "createdAt": "2026-01-01T00:00:00+00:00",
        "createdBy": "t",
        "precedence": 1,
    }


def _metric_calls(cw_mock: MagicMock) -> list[dict]:
    out = []
    for call in cw_mock.put_metric_data.call_args_list:
        for md in call.kwargs["MetricData"]:
            # The dimension-free total (see _total_metric_calls) is the alarm
            # input; this helper returns the per-(Kind, Reason) series.
            if md["MetricName"] == "GovernancePolicyInvalid" and md["Dimensions"]:
                out.append(
                    {
                        "namespace": call.kwargs["Namespace"],
                        "dims": {d["Name"]: d["Value"] for d in md["Dimensions"]},
                        "value": md["Value"],
                    }
                )
    return out


def _total_metric_calls(cw_mock: MagicMock) -> list[float]:
    """Values of the dimension-free GovernancePolicyInvalid total."""
    return [
        md["Value"]
        for call in cw_mock.put_metric_data.call_args_list
        for md in call.kwargs["MetricData"]
        if md["MetricName"] == "GovernancePolicyInvalid" and not md["Dimensions"]
    ]


def test_live_shapes_load_cleanly_in_strict_without_metric(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, caplog: pytest.LogCaptureFixture
) -> None:
    units = [
        _unit("app-1", _GOOD_SCOPE),
        _unit("worker-invoke-tool-all", {**_GOOD_SCOPE, "decision_type": "invoke_tool"}, agent="*"),
        _unit("as-json-string", json.dumps(_GOOD_SCOPE)),
    ]
    layers = [_layer([
        {"field": "audit_enabled", "operator": "eq", "value": True},
        {"field": "allow_x", "operator": "eq", "value": False},
    ])]
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = _load(monkeypatch, "strict", units=units, layers=layers)
    assert [u.unit_id for u in state.authority_units] == [
        "app-1", "worker-invoke-tool-all", "as-json-string",
    ]
    assert len(state.constitutional_layers[0].rules) == 2
    assert not any("policy" in r.getMessage().lower() for r in caplog.records)
    assert _metric_calls(cw) == []


@pytest.mark.parametrize(
    "bad_scope",
    ["{not json", {"decision_type": "invoke_agent"}, {"decision_type": "x", "domain": "*", "limits": {"a": "1"}}],
    ids=["unparsable", "missing-domain", "non-numeric-limit"],
)
def test_strict_skips_defective_unit(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, bad_scope: Any
) -> None:
    state = _load(monkeypatch, "strict", units=[_unit("bad", bad_scope), _unit("good", _GOOD_SCOPE)])
    assert [u.unit_id for u in state.authority_units] == ["good"]


def test_strict_defective_unit_grants_nothing(monkeypatch: pytest.MonkeyPatch, cw: MagicMock) -> None:
    state = _load(monkeypatch, "strict", units=[_unit("bad", "{not json", agent="agent-1")])
    engine = GovernanceEngine(state.authority_units, [], [], [])
    finding = engine.evaluate(
        DispatchRequest(
            workflow_id="w", agent_use_id="use-1", requesting_agent_id="agent-1", target_agent_id="agent-2",
            action_type="invoke_agent", domain="d",
        )
    )
    assert finding.decision != ArbitrationDecision.PERMIT


@pytest.mark.parametrize("mode", ["shadow", "permissive"])
def test_non_strict_keeps_defective_unit_warns_and_emits_metric(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, caplog: pytest.LogCaptureFixture, mode: str
) -> None:
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = _load(monkeypatch, mode, units=[_unit("bad", "{not json"), _unit("good", _GOOD_SCOPE)])
    assert sorted(u.unit_id for u in state.authority_units) == ["bad", "good"]
    bad = next(u for u in state.authority_units if u.unit_id == "bad")
    assert (bad.scope.decision_type, bad.scope.domain) == ("*", "*")  # behaviour unchanged
    assert any(
        r.levelno == logging.WARNING and "bad" in r.getMessage() and "scope_unparsable" in r.getMessage()
        for r in caplog.records
    )
    assert _metric_calls(cw) == [
        {
            "namespace": "Citadel/Workflows",
            "dims": {"Kind": "unit", "Reason": "scope_unparsable"},
            "value": 1,
        }
    ]


def test_strict_skips_unit_without_registry_id(monkeypatch: pytest.MonkeyPatch, cw: MagicMock) -> None:
    row = _unit("no-registry", _GOOD_SCOPE)
    del row["registryId"]
    state = _load(monkeypatch, "strict", units=[row, _unit("good", _GOOD_SCOPE)])
    assert [u.unit_id for u in state.authority_units] == ["good"]
    assert [m["dims"] for m in _metric_calls(cw)] == [{"Kind": "unit", "Reason": "missing_registry"}]


def test_strict_also_emits_metric(monkeypatch: pytest.MonkeyPatch, cw: MagicMock) -> None:
    _load(monkeypatch, "strict", units=[_unit("bad", "{not json")])
    assert [m["dims"] for m in _metric_calls(cw)] == [{"Kind": "unit", "Reason": "scope_unparsable"}]


def test_metric_value_counts_rows_per_kind_and_reason(monkeypatch: pytest.MonkeyPatch, cw: MagicMock) -> None:
    _load(monkeypatch, "shadow", units=[_unit("b1", "{x"), _unit("b2", "{y"), _unit("b3", {"domain": "*"})])
    by_dims = {tuple(sorted(m["dims"].items())): m["value"] for m in _metric_calls(cw)}
    assert by_dims[(("Kind", "unit"), ("Reason", "scope_unparsable"))] == 2
    assert by_dims[(("Kind", "unit"), ("Reason", "missing_decision_type"))] == 1


def test_metric_failure_never_breaks_loading(monkeypatch: pytest.MonkeyPatch, cw: MagicMock) -> None:
    cw.put_metric_data.side_effect = RuntimeError("cw down")
    state = _load(monkeypatch, "shadow", units=[_unit("bad", "{x")])
    assert [u.unit_id for u in state.authority_units] == ["bad"]


def test_strict_skips_empty_pattern_case_law(monkeypatch: pytest.MonkeyPatch, cw: MagicMock) -> None:
    state = _load(monkeypatch, "strict", case_law=[_case("empty", {}), _case("ok", {"action_type": "invoke_agent"})])
    assert [c.case_id for c in state.case_law] == ["ok"]
    assert [m["dims"] for m in _metric_calls(cw)] == [{"Kind": "case_law", "Reason": "empty_pattern"}]


def test_shadow_keeps_empty_pattern_case_law_and_emits_metric(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = _load(monkeypatch, "shadow", case_law=[_case("empty", {}), _case("ok", {"action_type": "invoke_agent"})])
    assert sorted(c.case_id for c in state.case_law) == ["empty", "ok"]
    assert any(r.levelno == logging.WARNING and "empty" in r.getMessage() for r in caplog.records)
    assert [m["dims"] for m in _metric_calls(cw)] == [{"Kind": "case_law", "Reason": "empty_pattern"}]


# -- CIT-465: pattern keys the engine cannot match ---------------------------

_LEGACY_PATTERN = {"agent": "payments-agent", "target": "fraud-agent"}
_ENGINE_PATTERN = {
    "requesting_agent_id": "payments-agent",
    "target_agent_id": "fraud-agent",
}


def _unknown_key_warnings(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [
        r
        for r in caplog.records
        if r.levelno == logging.WARNING and "unknown_pattern_key" in r.getMessage()
    ]


@pytest.mark.parametrize("mode", ["strict", "shadow", "permissive"])
def test_legacy_keyed_case_law_row_is_skipped_in_every_mode(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, mode: str
) -> None:
    state = _load(
        monkeypatch,
        mode,
        case_law=[_case("legacy", _LEGACY_PATTERN), _case("ok", _ENGINE_PATTERN)],
    )

    assert [c.case_id for c in state.case_law] == ["ok"]


def test_legacy_keyed_row_logs_one_structured_warning_naming_the_row(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        _load(monkeypatch, "shadow", case_law=[_case("legacy-1", _LEGACY_PATTERN)])

    warnings = _unknown_key_warnings(caplog)
    assert len(warnings) == 1
    record = warnings[0]
    assert "legacy-1" in record.getMessage()
    assert "action=skipped" in record.getMessage()
    assert record.governance_policy_invalid is True
    assert record.policy_kind == "case_law"
    assert record.policy_id == "legacy-1"
    assert record.policy_reason == "unknown_pattern_key"


def test_legacy_keyed_row_warning_names_the_replacement_keys(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        _load(monkeypatch, "shadow", case_law=[_case("legacy-1", _LEGACY_PATTERN)])

    message = _unknown_key_warnings(caplog)[0].getMessage()
    assert "requesting_agent_id" in message
    assert "target_agent_id" in message


def test_legacy_keyed_row_increments_the_policy_invalid_counter(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    _load(
        monkeypatch,
        "shadow",
        case_law=[_case("l1", _LEGACY_PATTERN), _case("l2", {"agent": "x"})],
    )

    calls = [(m["dims"], m["value"]) for m in _metric_calls(cw)]
    assert calls == [({"Kind": "case_law", "Reason": "unknown_pattern_key"}, 2)]


def test_legacy_keyed_row_as_json_string_is_skipped(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    state = _load(
        monkeypatch, "shadow", case_law=[_case("legacy", json.dumps(_LEGACY_PATTERN))]
    )

    assert state.case_law == []


def test_legacy_keyed_row_never_matches_but_does_not_stop_other_rows(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    state = _load(
        monkeypatch,
        "strict",
        case_law=[
            _case("legacy", _LEGACY_PATTERN),
            {**_case("deny-it", _ENGINE_PATTERN), "resolution": "deny"},
        ],
    )
    engine = GovernanceEngine(
        authority_units=[],
        composition_contracts=[],
        case_law=state.case_law,
        constitutional_layers=[],
    )
    request = DispatchRequest(
        workflow_id="w",
        agent_use_id="u",
        requesting_agent_id="payments-agent",
        target_agent_id="fraud-agent",
        action_type="invoke_agent",
        domain="d",
    )

    finding = engine.evaluate(request)

    assert finding.reason == "case_law:deny-it"


def test_context_evidence_keys_are_not_flagged(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    state = _load(
        monkeypatch, "shadow", case_law=[_case("ctx", {"audit.record_produced": False})]
    )

    assert [c.case_id for c in state.case_law] == ["ctx"]
    assert _metric_calls(cw) == []


def _request(**context: Any) -> DispatchRequest:
    return DispatchRequest(
        workflow_id="w", agent_use_id="use-1", requesting_agent_id="agent-1", target_agent_id="agent-2",
        action_type="invoke_agent", domain="d", context=context,
    )


def _permit_engine(state: hierarchy.GovernanceState) -> GovernanceEngine:
    from arbiter.governance.models import AuthorityScope, AuthorityUnit

    unit = AuthorityUnit(
        unit_id="u", agent_id="*", scope=AuthorityScope(decision_type="*", domain="*"),
        registry_id="*GLOBAL*",
    )
    return GovernanceEngine([unit], [], [], state.constitutional_layers)


def test_strict_defective_rule_denies(monkeypatch: pytest.MonkeyPatch, cw: MagicMock) -> None:
    state = _load(monkeypatch, "strict", layers=[_layer([{"field": "x", "operator": "regex", "value": "a"}])])
    finding = _permit_engine(state).evaluate(_request(x="a"))
    assert finding.decision == ArbitrationDecision.DENY
    assert "constitutional_review:L1" in finding.reason
    assert [m["dims"] for m in _metric_calls(cw)] == [{"Kind": "rule", "Reason": "unknown_operator"}]


@pytest.mark.parametrize(
    "rule",
    [
        {"operator": "eq", "value": 1},
        {"field": "x", "operator": "gt", "value": "10"},
        "not-a-dict",
    ],
    ids=["missing-field", "non-numeric-operand", "not-object"],
)
def test_strict_every_rule_defect_denies(monkeypatch: pytest.MonkeyPatch, cw: MagicMock, rule: Any) -> None:
    state = _load(monkeypatch, "strict", layers=[_layer([rule])])
    assert _permit_engine(state).evaluate(_request(x=1)).decision == ArbitrationDecision.DENY


def test_strict_unparsable_rules_blob_denies(monkeypatch: pytest.MonkeyPatch, cw: MagicMock) -> None:
    state = _load(monkeypatch, "strict", layers=[_layer("{broken")])
    assert _permit_engine(state).evaluate(_request()).decision == ArbitrationDecision.DENY
    assert [m["dims"] for m in _metric_calls(cw)] == [{"Kind": "rule", "Reason": "rules_unparsable"}]


@pytest.mark.parametrize("mode", ["shadow", "permissive"])
def test_non_strict_defective_rule_still_passes_warns_and_emits_metric(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, caplog: pytest.LogCaptureFixture, mode: str
) -> None:
    bad = {"field": "x", "operator": "regex", "value": "a"}
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = _load(monkeypatch, mode, layers=[_layer([bad])])
    assert state.constitutional_layers[0].rules == [bad]  # not rewritten
    assert _permit_engine(state).evaluate(_request(x="a")).decision == ArbitrationDecision.PERMIT
    assert any(
        r.levelno == logging.WARNING and "unknown_operator" in r.getMessage() for r in caplog.records
    )
    assert [m["dims"] for m in _metric_calls(cw)] == [{"Kind": "rule", "Reason": "unknown_operator"}]


def test_strict_valid_rules_in_same_layer_still_evaluate(monkeypatch: pytest.MonkeyPatch, cw: MagicMock) -> None:
    good = {"field": "audit", "operator": "eq", "value": True}
    state = _load(monkeypatch, "strict", layers=[_layer([good])])
    engine = _permit_engine(state)
    assert engine.evaluate(_request(audit=True)).decision == ArbitrationDecision.PERMIT
    assert engine.evaluate(_request(audit=False)).decision == ArbitrationDecision.DENY


def test_loader_uses_resolved_mode_not_a_default(monkeypatch: pytest.MonkeyPatch, cw: MagicMock) -> None:
    seen: list[str] = []
    real = hierarchy._resolve_enforcement_mode

    def _spy(force_reload: bool = False) -> str:
        seen.append("shadow")
        return "shadow"

    for k, v in _ENV.items():
        monkeypatch.setenv(k, v)
    tables = {_ENV["AUTHORITY_UNITS_TABLE"]: [_unit("bad", "{x")]}
    monkeypatch.setattr(hierarchy.boto3, "resource", lambda *_a, **_k: _Resource(tables))
    monkeypatch.setattr(hierarchy, "_resolve_enforcement_mode", _spy)
    monkeypatch.setattr(hierarchy, "_resolve_effective_at", lambda force_reload=False: None)
    state = load_governance_state(force_reload=True)
    assert seen and state.enforcement_mode == "shadow"
    assert [u.unit_id for u in state.authority_units] == ["bad"]
    assert real is not _spy


# ---------------------------------------------------------------------------
# Engine: unknown-operator branch delegates to the validator
# ---------------------------------------------------------------------------


def test_engine_unknown_operator_warning_carries_validator_problem(
    caplog: pytest.LogCaptureFixture,
) -> None:
    layer = ConstitutionalLayer(
        layer_id="L9", layer_type="global", rules=[{"field": "x", "operator": "regex", "value": "a"}]
    )
    from arbiter.governance.models import AuthorityScope, AuthorityUnit

    unit = AuthorityUnit(
        unit_id="u", agent_id="*", scope=AuthorityScope(decision_type="*", domain="*"), registry_id="*GLOBAL*"
    )
    engine = GovernanceEngine([unit], [], [], [layer])
    with caplog.at_level(logging.WARNING):
        finding = engine.evaluate(_request(x="a"))
    assert finding.decision == ArbitrationDecision.PERMIT
    assert any("unknown_operator" in r.getMessage() for r in caplog.records)


def test_engine_fail_closed_flag_denies_only_when_validator_still_fails() -> None:
    from arbiter.governance.models import AuthorityScope, AuthorityUnit

    unit = AuthorityUnit(
        unit_id="u", agent_id="*", scope=AuthorityScope(decision_type="*", domain="*"), registry_id="*GLOBAL*"
    )
    flagged_bad = {"field": "x", "operator": "regex", "value": "a", policy_validation.FAIL_CLOSED_KEY: True}
    flagged_ok = {"field": "x", "operator": "eq", "value": 1, policy_validation.FAIL_CLOSED_KEY: True}
    deny = GovernanceEngine([unit], [], [], [ConstitutionalLayer("L", "global", rules=[flagged_bad])])
    assert deny.evaluate(_request(x=1)).decision == ArbitrationDecision.DENY
    ok = GovernanceEngine([unit], [], [], [ConstitutionalLayer("L", "global", rules=[flagged_ok])])
    assert ok.evaluate(_request(x=1)).decision == ArbitrationDecision.PERMIT


# ---------------------------------------------------------------------------
# CIT-576: the remaining fail-open paths (expiry, unset tables, missing rules)
# ---------------------------------------------------------------------------

_ARBITER_NAN = float("nan")


def _unit_with_expiry(unit_id: str, expiry: Any) -> dict:
    return {**_unit(unit_id, _GOOD_SCOPE), "expiryTimestamp": expiry}


@pytest.mark.parametrize(
    "expiry",
    [
        "never",
        "",
        "2030-01-01T00:00:00Z",
        "nan",
        "inf",
        float("nan"),
        float("inf"),
        True,
        [1],
    ],
    ids=[
        "word",
        "empty",
        "iso-date",
        "nan-str",
        "inf-str",
        "nan",
        "inf",
        "bool",
        "list",
    ],
)
def test_strict_drops_unit_with_unusable_expiry_and_grants_nothing(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, expiry: Any
) -> None:
    state = _load(
        monkeypatch,
        "strict",
        units=[
            _unit_with_expiry("bad", expiry),
            _unit("good", _GOOD_SCOPE, agent="other"),
        ],
    )
    assert [u.unit_id for u in state.authority_units] == ["good"]
    assert [m["dims"] for m in _metric_calls(cw)] == [
        {"Kind": "unit", "Reason": "expiry_not_numeric"}
    ]


@pytest.mark.parametrize("mode", ["shadow", "permissive"])
def test_non_strict_keeps_unit_with_unusable_expiry_as_never_expiring_and_reports_it(
    monkeypatch: pytest.MonkeyPatch,
    cw: MagicMock,
    caplog: pytest.LogCaptureFixture,
    mode: str,
) -> None:
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = _load(
            monkeypatch,
            mode,
            units=[
                _unit_with_expiry("bad", "never"),
                _unit_with_expiry("nan", _ARBITER_NAN),
            ],
        )
    assert sorted(u.unit_id for u in state.authority_units) == ["bad", "nan"]
    # Unchanged behaviour outside strict: no expiry, and NaN is normalised to
    # "no expiry" instead of a value that can never compare as expired.
    assert [u.expiry_timestamp for u in state.authority_units] == [None, None]
    assert any("expiry_not_numeric" in r.getMessage() for r in caplog.records)
    assert {tuple(m["dims"].items()) for m in _metric_calls(cw)} == {
        (("Kind", "unit"), ("Reason", "expiry_not_numeric"))
    }


@pytest.mark.parametrize(
    "expiry",
    [None, 1893456000, 1893456000.5, Decimal("1893456000"), "1893456000"],
    ids=["none", "int", "float", "decimal", "numeric-string"],
)
def test_strict_keeps_unit_with_usable_expiry_without_metric(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, expiry: Any
) -> None:
    state = _load(monkeypatch, "strict", units=[_unit_with_expiry("ok", expiry)])
    assert [u.unit_id for u in state.authority_units] == ["ok"]
    expected = None if expiry is None else float(expiry)
    assert state.authority_units[0].expiry_timestamp == expected
    assert _metric_calls(cw) == []


def test_strict_expired_numeric_unit_still_loads_and_is_invalid_not_dropped(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    state = _load(monkeypatch, "strict", units=[_unit_with_expiry("old", 1)])
    assert [u.unit_id for u in state.authority_units] == ["old"]
    assert state.authority_units[0].is_valid() is False


_TABLE_ENV_VARS = sorted(_ENV)


@pytest.mark.parametrize("env_var", _TABLE_ENV_VARS)
def test_strict_unset_policy_table_refuses_every_dispatch_naming_the_table(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, env_var: str
) -> None:
    for k, v in _ENV.items():
        monkeypatch.setenv(k, v)
    monkeypatch.delenv(env_var)
    tables = {
        _ENV["AUTHORITY_UNITS_TABLE"]: [],
        _ENV["CONSTITUTIONAL_LAYERS_TABLE"]: [],
    }
    monkeypatch.setattr(
        hierarchy.boto3, "resource", lambda *_a, **_k: _Resource(tables)
    )
    monkeypatch.setattr(
        hierarchy, "_resolve_enforcement_mode", lambda force_reload=False: "strict"
    )
    monkeypatch.setattr(
        hierarchy, "_resolve_effective_at", lambda force_reload=False: None
    )
    state = load_governance_state(force_reload=True)

    finding = _permit_engine(state).evaluate(_request())

    assert finding.decision == ArbitrationDecision.DENY
    assert f"policy_table_unset:{env_var}" in finding.reason
    assert [m["dims"] for m in _metric_calls(cw)] == [
        {"Kind": "table", "Reason": "table_unset"}
    ]


@pytest.mark.parametrize("mode", ["shadow", "permissive"])
def test_non_strict_unset_policy_table_keeps_loading_empty_and_reports_it(
    monkeypatch: pytest.MonkeyPatch,
    cw: MagicMock,
    caplog: pytest.LogCaptureFixture,
    mode: str,
) -> None:
    for k, v in _ENV.items():
        monkeypatch.setenv(k, v)
    monkeypatch.delenv("CONSTITUTIONAL_LAYERS_TABLE")
    monkeypatch.setattr(hierarchy.boto3, "resource", lambda *_a, **_k: _Resource({}))
    monkeypatch.setattr(
        hierarchy, "_resolve_enforcement_mode", lambda force_reload=False: mode
    )
    monkeypatch.setattr(
        hierarchy, "_resolve_effective_at", lambda force_reload=False: None
    )
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = load_governance_state(force_reload=True)

    assert state.constitutional_layers == []
    assert (
        _permit_engine(state).evaluate(_request()).decision
        == ArbitrationDecision.PERMIT
    )
    assert any("CONSTITUTIONAL_LAYERS_TABLE" in r.getMessage() for r in caplog.records)
    assert [m["dims"] for m in _metric_calls(cw)] == [
        {"Kind": "table", "Reason": "table_unset"}
    ]


def test_strict_all_policy_tables_set_adds_no_refusal_layer(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    state = _load(monkeypatch, "strict", layers=[_layer([])])
    assert [layer.layer_id for layer in state.constitutional_layers] == ["L1"]
    assert _metric_calls(cw) == []


@pytest.mark.parametrize(
    "row",
    [
        {"layerId": "L1", "layerType": "global", "appliesTo": []},
        {"layerId": "L1", "layerType": "global", "appliesTo": [], "rules": None},
    ],
    ids=["attribute-absent", "attribute-null"],
)
def test_strict_layer_without_rules_attribute_denies(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, row: dict
) -> None:
    state = _load(monkeypatch, "strict", layers=[row])
    finding = _permit_engine(state).evaluate(_request())
    assert finding.decision == ArbitrationDecision.DENY
    assert "constitutional_review:L1" in finding.reason
    assert [m["dims"] for m in _metric_calls(cw)] == [
        {"Kind": "rule", "Reason": "rules_missing"}
    ]


@pytest.mark.parametrize("mode", ["shadow", "permissive"])
def test_non_strict_layer_without_rules_attribute_passes_and_reports_it(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock, mode: str
) -> None:
    row = {"layerId": "L1", "layerType": "global", "appliesTo": []}
    state = _load(monkeypatch, mode, layers=[row])
    assert (
        _permit_engine(state).evaluate(_request()).decision
        == ArbitrationDecision.PERMIT
    )
    assert [m["dims"] for m in _metric_calls(cw)] == [
        {"Kind": "rule", "Reason": "rules_missing"}
    ]


def test_strict_layer_with_explicit_empty_rules_is_valid_and_silent(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    state = _load(monkeypatch, "strict", layers=[_layer([])])
    assert (
        _permit_engine(state).evaluate(_request()).decision
        == ArbitrationDecision.PERMIT
    )
    assert _metric_calls(cw) == []


def test_policy_invalid_total_is_one_dimension_free_series_summing_every_row(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    _load(
        monkeypatch,
        "shadow",
        units=[_unit("b1", "{x"), _unit("b2", "{y"), _unit_with_expiry("b3", "never")],
        layers=[{"layerId": "L1", "layerType": "global", "appliesTo": []}],
    )
    # Three unit rows and one layer: the alarm cannot enumerate Reason values,
    # so it reads this single series.
    assert sorted(_total_metric_calls(cw)) == [1, 3]


def test_policy_invalid_total_is_silent_when_no_row_is_defective(
    monkeypatch: pytest.MonkeyPatch, cw: MagicMock
) -> None:
    _load(monkeypatch, "strict", units=[_unit("ok", _GOOD_SCOPE)], layers=[_layer([])])
    assert _total_metric_calls(cw) == []
