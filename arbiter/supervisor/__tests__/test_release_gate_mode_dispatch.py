"""The Supervisor's release gate runs in its own mode (CIT-734).

``governed_process_agent_call`` step 5b used to follow the shared governance
mode (``state.enforcement_mode``). It now follows
``resolve_release_gate_mode``: ``/citadel/governance/release-gate/{env}`` tightened
by the dispatching organisation's override. Every other gate keeps the shared
mode. These tests set the two apart and check which one each decision reads.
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
AFTER_CUTOFF = "2026-06-01T00:00:00Z"
NO_POINTER = ReleaseResolution(status=ReleaseResolutionStatus.NO_POINTER)
LOOKUP_FAILED = ReleaseResolution(
    status=ReleaseResolutionStatus.LOOKUP_FAILED, error="throttled"
)
RESOLVED = ReleaseResolution(
    status=ReleaseResolutionStatus.RESOLVED, release={"releaseId": "r1"}
)


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    for key in ("ARBITER_GOVERNANCE_BYPASS", "RELEASE_DEFAULT_ORG_ID"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("RELEASE_DISPATCH_ENVIRONMENT", "DEV")
    monkeypatch.setattr(supervisor_mod, "_GOVERNANCE_AVAILABLE", True)


def _state(shared_mode):
    state = MagicMock()
    state.authority_units = []
    state.composition_contracts = []
    state.case_law = []
    state.constitutional_layers = []
    state.enforcement_mode = shared_mode
    state.effective_at = CUTOFF
    return state


_AGENTS = {
    "agents": [
        {
            "name": "agent-a",
            "agentId": "rec-0001",
            "domain": "billing",
            "registryStatus": "APPROVED",
            "createdAt": AFTER_CUTOFF,
        }
    ]
}
_ORCH = {"orchestrationId": "orch-1", "orgId": "org-a"}


def _dispatch(shared_mode, release_mode, resolution=NO_POINTER, decision=None,
              orch=_ORCH, patch_metric=True, **extra_patches):
    """One governed dispatch with the shared mode and the release-gate mode set
    apart. Returns (result, mocks) where mocks has gate_mode/dispatch/metric."""
    finding = GovernanceFinding.create(
        workflow_id="wf-1",
        decision=decision or ArbitrationDecision.PERMIT,
        requesting_agent="supervisor",
        target_agent="agent-a",
        reason="test",
        scope_evaluated="u-1",
    )
    patches = [
        patch.object(supervisor_mod, "load_governance_state",
                     return_value=_state(shared_mode)),
        patch.object(supervisor_mod, "resolve_release_gate_mode",
                     return_value=release_mode),
        patch.object(supervisor_mod, "GovernanceEngine"),
        patch.object(supervisor_mod, "write_finding"),
        patch.object(supervisor_mod, "resolve_release", return_value=resolution),
        patch.object(supervisor_mod, "process_agent_call",
                     return_value={"dispatched": True}),
    ]
    if patch_metric:
        patches.append(patch.object(supervisor_mod, "_emit_release_dispatch_metric"))
    for name, value in extra_patches.items():
        patches.append(patch.object(supervisor_mod, name, **value))
    from contextlib import ExitStack

    with ExitStack() as stack:
        entered = [stack.enter_context(p) for p in patches]
        entered[2].return_value.evaluate.return_value = finding
        result = supervisor_mod.governed_process_agent_call(
            _AGENTS, orch, "agent-a", {"x": 1}, "use-1",
        )
        mocks = {
            "gate_mode": entered[1],
            "dispatch": entered[5],
            "metric": entered[6] if patch_metric else None,
        }
    return result, mocks


class TestReleaseGateFollowsItsOwnMode:
    def test_shared_strict_with_release_gate_shadow_dispatches(self):
        result, m = _dispatch("strict", "shadow")

        m["dispatch"].assert_called_once()
        assert result == {"dispatched": True}

    def test_shadow_records_would_block_for_the_refusal_strict_would_make(self):
        _, m = _dispatch("strict", "shadow")

        kwargs = m["metric"].call_args.kwargs
        assert kwargs["mode"] == "shadow"
        assert kwargs["outcome"] == "proceed"
        assert kwargs["would_block"] is True

    def test_shared_shadow_with_release_gate_strict_refuses(self):
        result, m = _dispatch("shadow", "strict")

        m["dispatch"].assert_not_called()
        assert result["denied"] is True
        assert result["reason"] == "no_release_resolvable"

    def test_strict_refusal_is_recorded_as_refused(self):
        _, m = _dispatch("shadow", "strict")

        kwargs = m["metric"].call_args.kwargs
        assert kwargs["mode"] == "strict"
        assert kwargs["outcome"] == "refused"

    def test_shared_permissive_with_release_gate_strict_refuses(self):
        result, m = _dispatch("permissive", "strict")

        m["dispatch"].assert_not_called()
        assert result["denied"] is True

    def test_shadow_lookup_failure_proceeds_with_would_block(self):
        result, m = _dispatch("strict", "shadow", resolution=LOOKUP_FAILED)

        m["dispatch"].assert_called_once()
        assert m["metric"].call_args.kwargs["would_block"] is True
        assert result == {"dispatched": True}

    def test_strict_lookup_failure_refuses_even_when_shared_is_shadow(self):
        result, m = _dispatch("shadow", "strict", resolution=LOOKUP_FAILED)

        m["dispatch"].assert_not_called()
        assert result["reason"] == "release_lookup_failed"

    def test_resolved_release_proceeds_in_every_release_mode(self):
        for mode in ("permissive", "shadow", "strict"):
            result, m = _dispatch("strict", mode, resolution=RESOLVED)

            m["dispatch"].assert_called_once()
            assert m["metric"].call_args.kwargs["would_block"] is False
            assert result == {"dispatched": True}

    def test_no_organisation_dispatch_in_release_shadow_proceeds(self):
        result, m = _dispatch("strict", "shadow", orch={"orchestrationId": "orch-1"})

        m["dispatch"].assert_called_once()
        assert result == {"dispatched": True}


class TestModeIsReadForTheDispatchingOrganisation:
    def test_the_mode_reader_gets_the_dispatch_org(self):
        _, m = _dispatch("strict", "shadow")

        m["gate_mode"].assert_called_once_with("org-a")

    def test_an_orchestration_without_an_org_asks_for_no_override(self):
        _, m = _dispatch("strict", "shadow", orch={"orchestrationId": "orch-1"})

        m["gate_mode"].assert_called_once_with(None)

    def test_the_gate_is_not_consulted_when_the_feature_switch_is_unset(self, monkeypatch):
        monkeypatch.delenv("RELEASE_DISPATCH_ENVIRONMENT")

        _, m = _dispatch("strict", "strict")

        m["gate_mode"].assert_not_called()
        m["dispatch"].assert_called_once()


class TestOtherGatesKeepTheSharedMode:
    def test_record_approval_is_decided_in_the_shared_mode_not_the_release_mode(self):
        captured = {}

        def _decide(resolution, mode, effective_at):
            captured["mode"] = mode
            return MagicMock(refused=False, would_block=False, reason=None)

        _dispatch(
            "strict", "shadow",
            approval_decide={"side_effect": _decide},
            resolve_record_approval={"return_value": MagicMock()},
            _emit_approval_dispatch_metric={},
        )

        assert captured["mode"] == "strict"

    def test_record_approval_follows_shared_shadow_when_release_gate_is_strict(self):
        captured = {}

        def _decide(resolution, mode, effective_at):
            captured["mode"] = mode
            return MagicMock(refused=False, would_block=False, reason=None)

        _dispatch(
            "shadow", "strict", resolution=RESOLVED,
            approval_decide={"side_effect": _decide},
            resolve_record_approval={"return_value": MagicMock()},
            _emit_approval_dispatch_metric={},
        )

        assert captured["mode"] == "shadow"

    def test_authority_deny_in_shared_strict_still_refuses_with_release_gate_shadow(self):
        result, m = _dispatch(
            "strict", "shadow", decision=ArbitrationDecision.DENY,
        )

        m["dispatch"].assert_not_called()
        assert result.get("denied") is True


class TestWouldBlockMetricReachesCloudWatch:
    """End to end through ``_emit_release_dispatch_metric`` (no patch)."""

    def _metric_names(self, shared, release):
        cw = MagicMock()
        with patch.object(supervisor_mod, "_get_cloudwatch", return_value=cw):
            _dispatch(shared, release, patch_metric=False)
        data = [d for c in cw.put_metric_data.call_args_list
                for d in c.kwargs["MetricData"]]
        return data

    def test_shadow_emits_release_dispatch_would_block(self):
        data = self._metric_names("strict", "shadow")

        assert "ReleaseDispatchWouldBlock" in [d["MetricName"] for d in data]
        assert "ReleaseDispatchRefused" not in [d["MetricName"] for d in data]

    def test_strict_emits_release_dispatch_refused_and_no_would_block(self):
        data = self._metric_names("shadow", "strict")

        names = [d["MetricName"] for d in data]
        assert "ReleaseDispatchRefused" in names
        assert "ReleaseDispatchWouldBlock" not in names

    def test_would_block_is_also_published_per_mode_without_the_workflow_dimension(self):
        data = self._metric_names("strict", "shadow")

        rollups = [
            d for d in data
            if d["MetricName"] == "ReleaseDispatchWouldBlock"
            and [x["Name"] for x in d["Dimensions"]] == ["ReleaseDispatchMode"]
        ]
        assert len(rollups) == 1
        assert rollups[0]["Dimensions"] == [
            {"Name": "ReleaseDispatchMode", "Value": "shadow"}
        ]

    def test_would_block_keeps_its_per_workflow_series(self):
        data = self._metric_names("strict", "shadow")

        per_workflow = [
            d for d in data
            if d["MetricName"] == "ReleaseDispatchWouldBlock"
            and "WorkflowId" in [x["Name"] for x in d["Dimensions"]]
        ]
        assert len(per_workflow) == 1


class TestRealReaderThroughTheLoader:
    """No patch on the mode reader: the loader must expose it and it must read
    ``RELEASE_GATE_MODE_PARAMETER``, not the shared parameter."""

    @pytest.fixture(autouse=True)
    def _reader(self, monkeypatch):
        reader_module = sys.modules[supervisor_mod.resolve_release_gate_mode.__module__]
        getattr(reader_module, '__reset_release_gate_mode_cache_for_test')()
        monkeypatch.setenv("RELEASE_GATE_MODE_PARAMETER",
                           "/citadel/governance/release-gate/dev")
        monkeypatch.delenv("ORGANIZATIONS_TABLE", raising=False)
        yield
        getattr(reader_module, '__reset_release_gate_mode_cache_for_test')()

    def _dispatch_with_ssm(self, value, shared_mode="strict"):
        names = []
        ssm = MagicMock()

        def _get_parameter(Name, **_kw):
            names.append(Name)
            return {"Parameter": {"Value": value}}

        ssm.get_parameter.side_effect = _get_parameter
        reader_module = sys.modules[supervisor_mod.resolve_release_gate_mode.__module__]
        hierarchy_module = sys.modules[reader_module.hierarchy.__name__]
        finding = GovernanceFinding.create(
            workflow_id="wf-1", decision=ArbitrationDecision.PERMIT,
            requesting_agent="supervisor", target_agent="agent-a",
            reason="test", scope_evaluated="u-1",
        )
        with patch.object(hierarchy_module, "_get_ssm_client", return_value=ssm), \
             patch.object(supervisor_mod, "load_governance_state",
                          return_value=_state(shared_mode)), \
             patch.object(supervisor_mod, "GovernanceEngine") as engine, \
             patch.object(supervisor_mod, "write_finding"), \
             patch.object(supervisor_mod, "resolve_release", return_value=NO_POINTER), \
             patch.object(supervisor_mod, "process_agent_call",
                          return_value={"dispatched": True}) as dispatch, \
             patch.object(supervisor_mod, "_emit_release_dispatch_metric"):
            engine.return_value.evaluate.return_value = finding
            result = supervisor_mod.governed_process_agent_call(
                _AGENTS, _ORCH, "agent-a", {"x": 1}, "use-1",
            )
        return result, dispatch, names

    def test_parameter_shadow_dispatches_although_the_shared_mode_is_strict(self):
        result, dispatch, names = self._dispatch_with_ssm("shadow")

        dispatch.assert_called_once()
        assert result == {"dispatched": True}
        assert names == ["/citadel/governance/release-gate/dev"]

    def test_parameter_strict_refuses_although_the_shared_mode_is_shadow(self):
        result, dispatch, _ = self._dispatch_with_ssm("strict", shared_mode="shadow")

        dispatch.assert_not_called()
        assert result["reason"] == "no_release_resolvable"
