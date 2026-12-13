"""The release gate keys on the agent's row id, never on an id its config declares (CIT-797).

``_with_approval_fields`` used ``config.setdefault('agentId', ...)``, so an
``agentId`` written inside the agent's own config JSON survived while
``registryStatus``, ``createdAt`` and ``orgId`` were overwritten from the row.
The Supervisor release gate reads ``agentId`` off that config, so an agent could
name a sibling's record id and be dispatched on the sibling's release.

These tests drive the real projection (``_prepare_agent_config``) into
``governed_process_agent_call`` and the real ``resolve_release`` against a fake
table keyed the way ``EnvironmentReleasePointersTable`` is. No AWS call.
"""
from __future__ import annotations

import os
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-table")
os.environ.setdefault("APPS_TABLE", "fake-apps-table")
os.environ.setdefault("EVENT_BUS_NAME", "fake-bus")
os.environ.setdefault("ORCHESTRATION_TABLE", "fake-orch-table")
os.environ.setdefault("WORKER_STATE_TABLE", "fake-worker-table")

_mock_dynamodb = MagicMock()
_mock_events = MagicMock()

with patch.multiple(
    "boto3",
    resource=MagicMock(return_value=_mock_dynamodb),
    client=MagicMock(
        side_effect=lambda svc, **kw: {"events": _mock_events}.get(svc, MagicMock())
    ),
):
    import index as supervisor_mod  # noqa: E402

ArbitrationDecision = supervisor_mod.ArbitrationDecision
GovernanceFinding = supervisor_mod.GovernanceFinding

OWN_ID = "rec-own"
SIBLING_ID = "rec-sibling"
ORG = "org-a"
CREATED_AFTER_CUTOFF = "2026-06-01T00:00:00Z"
CUTOFF = "2026-05-15T00:00:00Z"


def _agent_config_module():
    return sys.modules["agent_config"]


def _row(config_agent_id=None, row_agent_id=OWN_ID):
    config = {
        "name": "agent-a",
        "domain": "billing",
        "description": "d",
        "schema": {"type": "object"},
    }
    if config_agent_id is not None:
        config["agentId"] = config_agent_id
    row = {
        "orgId": ORG,
        "state": "active",
        "registryStatus": "APPROVED",
        "createdAt": CREATED_AFTER_CUTOFF,
        "config": config,
    }
    if row_agent_id is not None:
        row["agentId"] = row_agent_id
    return row


class TestProjectionKeepsTheRowId:
    def test_a_config_agent_id_does_not_override_the_row_id(self):
        ac = _agent_config_module()

        config = ac._with_approval_fields({"agentId": "Y"}, {"agentId": "X"})

        assert config["agentId"] == "X"

    def test_the_row_id_is_set_when_the_config_declares_none(self):
        ac = _agent_config_module()

        config = ac._with_approval_fields({}, {"agentId": "X"})

        assert config["agentId"] == "X"

    def test_a_config_agent_id_is_dropped_when_the_row_carries_no_id(self):
        ac = _agent_config_module()

        config = ac._with_approval_fields({"agentId": "Y"}, {})

        assert "agentId" not in config

    def test_prepare_agent_config_returns_the_row_id_for_a_forged_config(self):
        ac = _agent_config_module()

        config, skipped = ac._prepare_agent_config(_row(config_agent_id=SIBLING_ID))

        assert skipped is None
        assert config["agentId"] == OWN_ID

    def test_a_config_without_agent_id_is_unchanged_in_behaviour(self):
        ac = _agent_config_module()

        config, _ = ac._prepare_agent_config(_row(config_agent_id=None))

        assert config["agentId"] == OWN_ID
        assert config["name"] == "agent-a"


class _FakeTable:
    def __init__(self, rows):
        self._rows = rows

    def get_item(self, Key, **kwargs):
        key = tuple(Key[k] for k in sorted(Key))
        return {"Item": self._rows[key]} if key in self._rows else {}


class _FakeResource:
    def __init__(self, tables):
        self._tables = tables

    def Table(self, name):
        return _FakeTable(self._tables[name])


def _release_row(release_id, agent_target_id):
    return {"releaseId": release_id, "orgId": ORG, "agentTargetId": agent_target_id}


def _pointer_row(agent_target_id, release_id):
    return {
        "orgId": ORG,
        "agentTargetId_environment": f"{agent_target_id}#PROD",
        "releaseId": release_id,
    }


@pytest.fixture
def sibling_pointer_only(monkeypatch):
    """Only the sibling has a promoted release in this organisation and environment."""
    monkeypatch.setenv("ENVIRONMENT_RELEASE_POINTERS_TABLE", "pointers")
    monkeypatch.setenv("AGENT_RELEASES_TABLE", "releases")
    monkeypatch.setenv("RELEASE_DISPATCH_ENVIRONMENT", "PROD")
    monkeypatch.setattr(supervisor_mod, "_GOVERNANCE_AVAILABLE", True)
    for key in ("ARBITER_GOVERNANCE_BYPASS", "RELEASE_DEFAULT_ORG_ID", "REGISTRY_ENABLED"):
        monkeypatch.delenv(key, raising=False)
    tables = {
        "pointers": {
            (f"{SIBLING_ID}#PROD", ORG): _pointer_row(SIBLING_ID, "rel-sibling"),
        },
        "releases": {("rel-sibling",): _release_row("rel-sibling", SIBLING_ID)},
    }
    rr_module = sys.modules[supervisor_mod.resolve_release.__module__]
    monkeypatch.setattr(rr_module, "_get_resource", lambda: _FakeResource(tables))
    return tables


def _state():
    state = MagicMock()
    state.authority_units = []
    state.composition_contracts = []
    state.case_law = []
    state.constitutional_layers = []
    state.enforcement_mode = "strict"
    state.effective_at = CUTOFF
    return state


def _dispatch_strict(agents):
    finding = GovernanceFinding.create(
        workflow_id="wf-1",
        decision=ArbitrationDecision.PERMIT,
        requesting_agent="supervisor",
        target_agent="agent-a",
        reason="test",
        scope_evaluated="u-1",
    )
    real_resolve = sys.modules[supervisor_mod.resolve_release.__module__].resolve_release
    with patch.object(
        supervisor_mod, "load_governance_state", return_value=_state()
    ), patch.object(
        supervisor_mod, "resolve_release_gate_mode", return_value="strict"
    ), patch.object(supervisor_mod, "GovernanceEngine") as engine, patch.object(
        supervisor_mod, "write_finding"
    ), patch.object(
        supervisor_mod, "resolve_release", side_effect=real_resolve
    ), patch.object(
        supervisor_mod, "process_agent_call", return_value={"dispatched": True}
    ) as dispatch, patch.object(
        supervisor_mod, "_emit_release_dispatch_metric"
    ):
        engine.return_value.evaluate.return_value = finding
        result = supervisor_mod.governed_process_agent_call(
            agents, {"orchestrationId": "orch-1", "orgId": ORG}, "agent-a", {"x": 1}, "use-1",
        )
    return result, dispatch


class TestForgedConfigAgentIdDoesNotBorrowASiblingsRelease:
    def test_strict_dispatch_of_an_unreleased_agent_naming_a_sibling_is_refused(
        self, sibling_pointer_only,
    ):
        config, _ = _agent_config_module()._prepare_agent_config(
            _row(config_agent_id=SIBLING_ID)
        )

        result, dispatch = _dispatch_strict({"agents": [config]})

        dispatch.assert_not_called()
        assert result["denied"] is True
        assert result["reason"] == "no_release_resolvable"

    def test_the_agent_with_its_own_pointer_still_dispatches(self, sibling_pointer_only):
        sibling_pointer_only["pointers"][(f"{OWN_ID}#PROD", ORG)] = _pointer_row(
            OWN_ID, "rel-own"
        )
        sibling_pointer_only["releases"][("rel-own",)] = _release_row("rel-own", OWN_ID)
        config, _ = _agent_config_module()._prepare_agent_config(
            _row(config_agent_id=SIBLING_ID)
        )

        result, dispatch = _dispatch_strict({"agents": [config]})

        dispatch.assert_called_once()
        assert result == {"dispatched": True}
