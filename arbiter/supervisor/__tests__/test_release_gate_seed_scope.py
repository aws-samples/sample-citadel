"""Release gate on the supervisor path: seeded agents resolve the seed pointer (CIT-744).

A strict dispatch of an agent whose canonical row carries the all-organisations
sentinel resolves the seed pointer when the dispatching organisation has none.
No other agent falls back, and an organisation's own pointer wins. The real
``resolve_release`` runs against fake pointer and release tables.
"""
from __future__ import annotations


import os
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-table")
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
ReleaseResolutionStatus = supervisor_mod.ReleaseResolutionStatus
ReleaseResolution = supervisor_mod.ReleaseResolution

CUTOFF = "2026-05-15T00:00:00Z"
BEFORE_CUTOFF = "2026-01-01T00:00:00Z"
AFTER_CUTOFF = "2026-06-01T00:00:00Z"
RECORD_ID = "rec-0001"


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    for key in (
        "ARBITER_GOVERNANCE_BYPASS",
        "RELEASE_DEFAULT_ORG_ID",
        "REGISTRY_ENABLED",
        "REGISTRY_ID",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("RELEASE_DISPATCH_ENVIRONMENT", "PROD")
    monkeypatch.setattr(supervisor_mod, "_GOVERNANCE_AVAILABLE", True)


def _state(mode, effective_at=CUTOFF):
    state = MagicMock()
    state.authority_units = []
    state.composition_contracts = []
    state.case_law = []
    state.constitutional_layers = []
    state.enforcement_mode = mode
    state.effective_at = effective_at
    return state


def _agents(created_at=AFTER_CUTOFF, agent_id=RECORD_ID):
    cfg = {"name": "agent-a", "domain": "billing", "registryStatus": "APPROVED"}
    if agent_id is not None:
        cfg["agentId"] = agent_id
    if created_at is not None:
        cfg["createdAt"] = created_at
    return {"agents": [cfg]}


def _orch(org="org-a"):
    orch = {"orchestrationId": "orch-123"}
    if org is not None:
        orch["orgId"] = org
    return orch


def _dispatch(mode, agents, orch, resolve_return=None, resolve_impl=None):
    """Run one governed dispatch; returns (result, mock_resolve, mock_dispatch)."""
    finding = GovernanceFinding.create(
        workflow_id="wf-1",
        decision=ArbitrationDecision.PERMIT,
        requesting_agent="supervisor",
        target_agent="agent-a",
        reason="test",
        scope_evaluated="u-1",
    )
    resolve_kwargs = (
        {"side_effect": resolve_impl} if resolve_impl else {"return_value": resolve_return}
    )
    with patch.object(
        supervisor_mod, "load_governance_state", return_value=_state(mode)
    ), patch.object(
        supervisor_mod, "resolve_release_gate_mode", return_value=mode
    ), patch.object(supervisor_mod, "GovernanceEngine") as engine, patch.object(
        supervisor_mod, "write_finding"
    ), patch.object(
        supervisor_mod, "resolve_release", **resolve_kwargs
    ) as mock_resolve, patch.object(
        supervisor_mod, "process_agent_call", return_value={"dispatched": True}
    ) as mock_dispatch, patch.object(
        supervisor_mod, "_emit_release_dispatch_metric"
    ):
        engine.return_value.evaluate.return_value = finding
        result = supervisor_mod.governed_process_agent_call(
            agents, orch, "agent-a", {"x": 1}, "use-1",
        )
    return result, mock_resolve, mock_dispatch



NO_POINTER = ReleaseResolution(status=ReleaseResolutionStatus.NO_POINTER)
ALL_ORGS = "All Organizations"
ENV = "PROD"


def _seed_agents(org=ALL_ORGS, created_at=AFTER_CUTOFF):
    cfg = {
        "name": "agent-a", "domain": "billing", "registryStatus": "APPROVED",
        "agentId": RECORD_ID, "createdAt": created_at,
    }
    if org is not None:
        cfg["orgId"] = org
    return {"agents": [cfg]}


class _FakeTable:
    def __init__(self, rows):
        self._rows = rows

    def get_item(self, Key):
        key = tuple(Key[k] for k in sorted(Key))
        return {"Item": self._rows[key]} if key in self._rows else {}


class _FakeResource:
    def __init__(self, tables):
        self._tables = tables

    def Table(self, name):
        return _FakeTable(self._tables[name])


def _pointer(org, release_id, target=RECORD_ID):
    return (f"{target}#{ENV}", org), {
        "orgId": org,
        "agentTargetId_environment": f"{target}#{ENV}",
        "releaseId": release_id,
    }


@pytest.fixture
def tables(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT_RELEASE_POINTERS_TABLE", "pointers")
    monkeypatch.setenv("AGENT_RELEASES_TABLE", "releases")
    data = {
        "pointers": dict([_pointer(ALL_ORGS, "rel-seed")]),
        "releases": {
            ("rel-seed",): {"releaseId": "rel-seed", "orgId": ALL_ORGS},
            ("rel-own",): {
                "releaseId": "rel-own", "orgId": "org-a", "agentTargetId": RECORD_ID,
            },
        },
    }
    rr_module = sys.modules[supervisor_mod.resolve_release.__module__]
    monkeypatch.setattr(rr_module, "_get_resource", lambda: _FakeResource(data))
    return data


def _dispatch_real(mode, agents, orch):
    return _dispatch(
        mode, agents, orch,
        resolve_impl=sys.modules[supervisor_mod.resolve_release.__module__].resolve_release,
    )


class TestSeededAgentPassesThroughTheSeedPointer:
    def test_strict_dispatch_of_a_seeded_agent_from_any_organisation_proceeds(
        self, tables,
    ):
        for org in ("org-a", "org-b"):
            result, _, dispatch = _dispatch_real(
                "strict", _seed_agents(), _orch(org),
            )

            dispatch.assert_called_once()
            assert result == {"dispatched": True}, org

    def test_the_resolved_seed_release_is_stamped_on_the_orchestration(self, tables):
        orch = _orch("org-a")

        _dispatch_real("strict", _seed_agents(), orch)

        assert orch["resolvedReleaseId"] == "rel-seed"

    def test_a_seeded_agent_created_after_the_cutoff_is_not_refused(self, tables):
        # Strict would refuse it for its createdAt alone without a pointer.
        result, _, _ = _dispatch_real(
            "strict", _seed_agents(created_at=AFTER_CUTOFF), _orch("org-a"),
        )

        assert result == {"dispatched": True}

    def test_the_lookup_names_the_agent_org_of_the_row(self):
        resolved = ReleaseResolution(
            status=ReleaseResolutionStatus.RESOLVED, release={"releaseId": "r1"},
        )
        _, resolve, _ = _dispatch("strict", _seed_agents(), _orch("org-a"), resolved)

        assert resolve.call_args.kwargs["agent_org_id"] == ALL_ORGS
        assert resolve.call_args.kwargs["org_id"] == "org-a"


class TestNoOtherAgentFallsBack:
    def test_a_tenant_agent_with_no_pointer_is_still_refused(self, tables):
        result, _, dispatch = _dispatch_real(
            "strict", _seed_agents(org="org-a"), _orch("org-a"),
        )

        dispatch.assert_not_called()
        assert result["denied"] is True
        assert result["reason"] == "no_release_resolvable"

    def test_a_tenant_agent_whose_id_has_a_seed_pointer_is_still_refused(
        self, tables,
    ):
        # Same id, tenant org on the row: the sentinel scope is not read.
        result, _, dispatch = _dispatch_real(
            "strict", _seed_agents(org="org-b"), _orch("org-a"),
        )

        dispatch.assert_not_called()
        assert result["reason"] == "no_release_resolvable"

    def test_an_agent_row_with_no_org_is_still_refused(self, tables):
        result, _, dispatch = _dispatch_real(
            "strict", _seed_agents(org=None), _orch("org-a"),
        )

        dispatch.assert_not_called()
        assert result["reason"] == "no_release_resolvable"

    def test_a_seeded_agent_with_no_seed_pointer_is_refused_under_strict(
        self, tables,
    ):
        tables["pointers"].clear()

        result, _, dispatch = _dispatch_real(
            "strict", _seed_agents(), _orch("org-a"),
        )

        dispatch.assert_not_called()
        assert result["reason"] == "no_release_resolvable"

    def test_a_dispatch_with_no_organisation_is_still_refused(self, tables):
        result, resolve, dispatch = _dispatch(
            "strict", _seed_agents(), _orch(None), NO_POINTER,
        )

        resolve.assert_not_called()
        dispatch.assert_not_called()
        assert result["reason"] == "release_lookup_failed"


class TestTheOrganisationsOwnPointerWins:
    def test_the_own_pointer_resolves_before_the_seed_pointer(self, tables):
        tables["pointers"].update([_pointer("org-a", "rel-own")])
        orch = _orch("org-a")

        result, _, _ = _dispatch_real("strict", _seed_agents(), orch)

        assert result == {"dispatched": True}
        assert orch["resolvedReleaseId"] == "rel-own"

    def test_another_organisation_still_resolves_the_seed_pointer(self, tables):
        tables["pointers"].update([_pointer("org-a", "rel-own")])
        orch = _orch("org-b")

        _dispatch_real("strict", _seed_agents(), orch)

        assert orch["resolvedReleaseId"] == "rel-seed"
