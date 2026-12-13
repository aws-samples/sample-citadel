"""Release gate on the supervisor path: createdAt by record id, pointers by org (CIT-713).

Before this change ``_resolve_agent_created_at`` passed the agent NAME where the
registry lookup expects a record id, so it always returned None, the None
grandfathered every agent, and a strict NO_POINTER dispatch never refused. Both
dispatch paths also read the pointers of the deployment-wide
``RELEASE_DEFAULT_ORG_ID`` for every tenant.

These tests drive ``governed_process_agent_call`` and leave
``_resolve_agent_created_at`` unpatched, so they prove the stored agent row is
what decides grandfathering. The pointer tests run the real ``resolve_release``
against a fake table keyed the way ``EnvironmentReleasePointersTable`` is
(orgId, ``<agentTargetId>#<environment>``).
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


class TestCreatedAtComesFromTheStoredAgentRow:
    def test_strict_agent_created_after_cutoff_with_no_pointer_is_refused(self):
        result, _, dispatch = _dispatch("strict", _agents(AFTER_CUTOFF), _orch(), NO_POINTER)

        dispatch.assert_not_called()
        assert result["denied"] is True
        assert result["reason"] == "no_release_resolvable"

    def test_strict_agent_created_before_cutoff_with_no_pointer_is_grandfathered(self):
        result, _, dispatch = _dispatch("strict", _agents(BEFORE_CUTOFF), _orch(), NO_POINTER)

        dispatch.assert_called_once()
        assert result == {"dispatched": True}

    def test_strict_agent_created_exactly_at_cutoff_is_refused(self):
        result, _, dispatch = _dispatch("strict", _agents(CUTOFF), _orch(), NO_POINTER)

        dispatch.assert_not_called()
        assert result["reason"] == "no_release_resolvable"

    def test_strict_agent_with_unreadable_created_at_is_refused_not_grandfathered(self):
        result, _, dispatch = _dispatch("strict", _agents(None), _orch(), NO_POINTER)

        dispatch.assert_not_called()
        assert result["denied"] is True
        assert result["reason"] == "no_release_resolvable"
        assert result["grandfather_reason"] == "created_at_unresolved"

    @pytest.mark.parametrize("mode", ["permissive", "shadow"])
    def test_non_strict_agent_with_unreadable_created_at_still_dispatches(self, mode):
        result, _, dispatch = _dispatch(mode, _agents(None), _orch(), NO_POINTER)

        dispatch.assert_called_once()
        assert result == {"dispatched": True}

    def test_registry_lookup_is_not_called_with_the_agent_name(self, monkeypatch):
        """The old code asked the registry for a record whose id was the agent name."""
        monkeypatch.setenv("REGISTRY_ENABLED", "true")
        monkeypatch.setenv("REGISTRY_ID", "reg-1")
        get_record = MagicMock(return_value={"createdAt": BEFORE_CUTOFF})
        with patch.dict(
            sys.modules,
            {"catalog.registry_client": MagicMock(get_agent_record=get_record)},
        ):
            _dispatch("strict", _agents(AFTER_CUTOFF), _orch(), NO_POINTER)

        for call in get_record.call_args_list:
            assert call.args[1] != "agent-a"


class TestPointersAreReadForTheDispatchOrganisation:
    def test_resolve_release_gets_the_orchestration_org_and_the_record_id(self):
        resolved = ReleaseResolution(
            status=ReleaseResolutionStatus.RESOLVED, release={"releaseId": "r1"},
        )
        _, resolve, _ = _dispatch("strict", _agents(), _orch("org-a"), resolved)

        assert resolve.call_args.kwargs["org_id"] == "org-a"
        assert resolve.call_args.kwargs["agent_target_id"] == RECORD_ID

    def test_the_deployment_default_org_is_not_used_for_the_lookup(self, monkeypatch):
        monkeypatch.setenv("RELEASE_DEFAULT_ORG_ID", "Default")
        resolved = ReleaseResolution(
            status=ReleaseResolutionStatus.RESOLVED, release={"releaseId": "r1"},
        )
        _, resolve, _ = _dispatch("strict", _agents(), _orch("org-b"), resolved)

        assert resolve.call_args.kwargs["org_id"] == "org-b"

    def test_target_id_falls_back_to_the_agent_name_when_the_row_has_no_agent_id(self):
        resolved = ReleaseResolution(
            status=ReleaseResolutionStatus.RESOLVED, release={"releaseId": "r1"},
        )
        _, resolve, _ = _dispatch("strict", _agents(agent_id=None), _orch(), resolved)

        assert resolve.call_args.kwargs["agent_target_id"] == "agent-a"

    def test_strict_dispatch_with_no_organisation_is_refused_without_a_lookup(self):
        result, resolve, dispatch = _dispatch("strict", _agents(), _orch(None), NO_POINTER)

        resolve.assert_not_called()
        dispatch.assert_not_called()
        assert result["denied"] is True
        assert result["reason"] == "release_lookup_failed"

    def test_shadow_dispatch_with_no_organisation_proceeds_without_a_lookup(self):
        result, resolve, dispatch = _dispatch("shadow", _agents(), _orch(None), NO_POINTER)

        resolve.assert_not_called()
        dispatch.assert_called_once()
        assert result == {"dispatched": True}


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


@pytest.fixture
def pointer_tables(monkeypatch):
    """A pointer written for org-a / RECORD_ID / PROD and its release row."""
    monkeypatch.setenv("ENVIRONMENT_RELEASE_POINTERS_TABLE", "pointers")
    monkeypatch.setenv("AGENT_RELEASES_TABLE", "releases")
    tables = {
        "pointers": {
            (f"{RECORD_ID}#PROD", "org-a"): {
                "orgId": "org-a",
                "agentTargetId_environment": f"{RECORD_ID}#PROD",
                "releaseId": "rel-1",
            },
        },
        "releases": {
            ("rel-1",): {"releaseId": "rel-1", "orgId": "org-a", "agentTargetId": RECORD_ID},
        },
    }
    rr_module = sys.modules[supervisor_mod.resolve_release.__module__]
    monkeypatch.setattr(rr_module, "_get_resource", lambda: _FakeResource(tables))
    return tables


def _dispatch_with_real_resolver(mode, agents, orch):
    return _dispatch(
        mode, agents, orch,
        resolve_impl=sys.modules[supervisor_mod.resolve_release.__module__].resolve_release,
    )


class TestPointerWrittenForOneOrgDoesNotResolveForAnother:
    def test_the_owning_org_resolves_the_pointer_and_dispatches(self, pointer_tables):
        result, _, dispatch = _dispatch_with_real_resolver(
            "strict", _agents(AFTER_CUTOFF), _orch("org-a"),
        )

        dispatch.assert_called_once()
        assert result == {"dispatched": True}

    def test_another_org_does_not_see_the_pointer_and_is_refused(self, pointer_tables):
        result, _, dispatch = _dispatch_with_real_resolver(
            "strict", _agents(AFTER_CUTOFF), _orch("org-b"),
        )

        dispatch.assert_not_called()
        assert result["denied"] is True
        assert result["reason"] == "no_release_resolvable"

    def test_another_org_does_not_see_the_pointer_even_when_it_is_the_default_org(
        self, pointer_tables, monkeypatch,
    ):
        monkeypatch.setenv("RELEASE_DEFAULT_ORG_ID", "org-a")
        result, _, dispatch = _dispatch_with_real_resolver(
            "strict", _agents(AFTER_CUTOFF), _orch("org-b"),
        )

        dispatch.assert_not_called()
        assert result["reason"] == "no_release_resolvable"
