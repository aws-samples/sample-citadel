"""CIT-566: the supervisor stamps ``org_id`` on the findings it writes.

``governed_process_agent_call`` already reads ``orchestration['orgId']`` (the
orchestration row's server-derived organisation NAME) to pick the enforcement
mode. Both findings it writes, the authority finding and the record-approval
finding, must carry the same value, so a tenant can list the governance
decisions made about its own agents. An orchestration with no usable ``orgId``
keeps writing org-less rows, which stay admin-only (decisions 7b3f4fe2 and
2dd461f6: never invent or default an org).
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

with patch.multiple(
    "boto3",
    resource=MagicMock(return_value=MagicMock()),
    client=MagicMock(return_value=MagicMock()),
):
    import index as supervisor_mod  # noqa: E402

ArbitrationDecision = supervisor_mod.ArbitrationDecision
GovernanceFinding = supervisor_mod.GovernanceFinding


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for name in (
        "ARBITER_GOVERNANCE_BYPASS",
        "RELEASE_DISPATCH_ENVIRONMENT",
        "RELEASE_DEFAULT_ORG_ID",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(supervisor_mod, "_GOVERNANCE_AVAILABLE", True)


def _finding(decision=ArbitrationDecision.PERMIT):
    return GovernanceFinding.create(
        workflow_id="orch-1",
        decision=decision,
        requesting_agent="supervisor",
        target_agent="agent-a",
        reason="ok",
        scope_evaluated="u-1",
    )


def _state(mode):
    state = MagicMock()
    state.authority_units = []
    state.composition_contracts = []
    state.case_law = []
    state.constitutional_layers = []
    state.enforcement_mode = mode
    state.effective_at = None
    return state


def _agents(registry_status="APPROVED"):
    return {
        "agents": [
            {"name": "agent-a", "domain": "billing", "registryStatus": registry_status}
        ]
    }


def _dispatch(orchestration, mode, finding, registry_status="APPROVED"):
    """Run the governed dispatch; return (result, written findings, load mock)."""
    written = []
    with patch.object(
        supervisor_mod, "load_governance_state", return_value=_state(mode)
    ) as load, patch.object(supervisor_mod, "GovernanceEngine") as engine, patch.object(
        supervisor_mod, "write_finding", side_effect=written.append
    ), patch.object(
        supervisor_mod, "process_agent_call", return_value={"dispatched": True}
    ):
        engine.return_value.evaluate.return_value = finding
        result = supervisor_mod.governed_process_agent_call(
            _agents(registry_status), orchestration, "agent-a", {"x": 1}, "use-1"
        )
    return result, written, load


class TestAuthorityFindingOrgStamp:
    @pytest.mark.parametrize("mode", ["permissive", "shadow", "strict"])
    def test_stamps_the_orchestration_org_name_in_every_mode(self, mode):
        finding = _finding()
        orch = {"orchestrationId": "orch-1", "orgId": "acme-corp"}

        _, written, _ = _dispatch(orch, mode, finding)

        assert written == [finding]
        assert finding.org_id == "acme-corp"

    def test_stamps_the_value_the_enforcement_mode_was_resolved_for(self):
        finding = _finding()
        orch = {"orchestrationId": "orch-1", "orgId": "acme-corp"}

        _, _, load = _dispatch(orch, "shadow", finding)

        assert load.call_args.kwargs["org_id"] == "acme-corp"
        assert finding.org_id == load.call_args.kwargs["org_id"]

    def test_a_denied_finding_is_stamped_too(self):
        finding = _finding(ArbitrationDecision.DENY)
        orch = {"orchestrationId": "orch-1", "orgId": "acme-corp"}

        result, written, _ = _dispatch(orch, "strict", finding)

        assert result["denied"] is True
        assert written[0].org_id == "acme-corp"

    @pytest.mark.parametrize(
        "org", [None, "", 42, ["acme-corp"]], ids=["none", "empty", "int", "list"]
    )
    def test_no_usable_org_leaves_the_finding_org_less(self, org):
        finding = _finding()
        orch = {"orchestrationId": "orch-1", "orgId": org}

        result, written, load = _dispatch(orch, "shadow", finding)

        assert result == {"dispatched": True}
        assert written == [finding]
        assert finding.org_id is None
        assert "org_id" not in load.call_args.kwargs

    def test_absent_org_key_leaves_the_finding_org_less(self):
        finding = _finding()

        _, written, _ = _dispatch({"orchestrationId": "orch-1"}, "strict", finding)

        assert written == [finding]
        assert finding.org_id is None

    @pytest.mark.parametrize("mode", ["permissive", "shadow", "strict"])
    def test_a_failing_stamp_never_denies_dispatch_or_blocks_the_write(self, mode):
        class _Unstampable(GovernanceFinding):
            def __setattr__(self, name, value):
                if name == "org_id":
                    raise RuntimeError("cannot stamp")
                super().__setattr__(name, value)

        finding = _finding()
        finding.__class__ = _Unstampable
        orch = {"orchestrationId": "orch-1", "orgId": "acme-corp"}

        result, written, _ = _dispatch(orch, mode, finding)

        assert result == {"dispatched": True}
        assert written == [finding]
        assert finding.org_id is None


class TestApprovalFindingOrgStamp:
    def test_strict_denial_finding_carries_the_org(self):
        orch = {"orchestrationId": "orch-1", "orgId": "acme-corp"}

        result, written, _ = _dispatch(
            orch, "strict", _finding(), registry_status="PENDING_APPROVAL"
        )

        assert result["denied"] is True
        assert len(written) == 2
        authority, approval = written
        assert authority.org_id == "acme-corp"
        assert approval.reason == "approval_absent:PENDING_APPROVAL"
        assert approval.org_id == "acme-corp"

    def test_shadow_would_block_finding_carries_the_org(self):
        orch = {"orchestrationId": "orch-1", "orgId": "acme-corp"}

        result, written, _ = _dispatch(
            orch, "shadow", _finding(), registry_status="DRAFT"
        )

        assert result == {"dispatched": True}
        assert [f.org_id for f in written] == ["acme-corp", "acme-corp"]

    def test_org_less_orchestration_writes_an_org_less_approval_finding(self):
        _, written, _ = _dispatch(
            {"orchestrationId": "orch-1"},
            "shadow",
            _finding(),
            registry_status="DRAFT",
        )

        assert len(written) == 2
        assert [f.org_id for f in written] == [None, None]

    def test_the_approval_finding_id_does_not_depend_on_the_org(self):
        """A redelivered dispatch must still hit the same write-once row."""
        with_org = _dispatch(
            {"orchestrationId": "orch-1", "orgId": "acme-corp"},
            "shadow",
            _finding(),
            registry_status="DRAFT",
        )[1][-1]
        without_org = _dispatch(
            {"orchestrationId": "orch-1"},
            "shadow",
            _finding(),
            registry_status="DRAFT",
        )[1][-1]

        assert with_org.finding_id == without_org.finding_id
