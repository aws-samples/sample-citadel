"""A fabrication request needs a Project id under strict (CIT-681, CIT-714).

The design-assessment gate used to do nothing when a request carried no
Project id. Now, when the id is absent and the request is not grandfathered:

* strict      refuse with a clear reason and write a ledger finding;
* shadow      write a would-block ledger finding and proceed;
* permissive  behave as before (no finding, proceed).

An unreadable mode counts as strict. When the request carries a Project id the
gate evaluates the design assessment exactly as before and never reads the
mode. A ledger write that fails refuses the request (Article 3, fail closed),
in shadow as well as in strict.

The gate takes the mode from ``_resolve_enforcement_mode(org_id)`` and writes
through ``_write_ledger_finding``; both are patched here.
"""

from __future__ import annotations

import inspect
import os
import sys
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("TOOL_CONFIG_TABLE", "fake-tool-table")
os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-agent-table")
os.environ.setdefault("AGENT_BUCKET_NAME", "fake-bucket")
os.environ.setdefault("COMPLETION_BUS_NAME", "fake-bus")
os.environ.setdefault("WORKER_QUEUE_URL", "https://sqs.fake/queue")

import design_assessment_gate  # noqa: E402
import index  # noqa: E402

# Several arbiter directories ship an ``index.py`` (see arbiter/conftest.py). This
# file calls ``process_event(..., request_type=...)``, which only the fabricator's
# takes (workerWrapper's third parameter is ``message_attributes``). Fail at
# collection, with a clear message, if ``index`` is not the fabricator's module.
assert "request_type" in inspect.signature(index.process_event).parameters, (
    "`index` is not arbiter/fabricator/index.py"
)

REASON_STRICT = "fabrication_project_id_missing"
REASON_SHADOW = "would_deny:fabrication_project_id_missing"


class FakeTable:
    def __init__(self, item: dict[str, Any] | None = None) -> None:
        self._item = item
        self.calls: list[dict[str, Any]] = []

    def get_item(self, **kwargs: Any) -> dict[str, Any]:
        self.calls.append(kwargs)
        return {"Item": dict(self._item)} if self._item else {}


class Harness:
    """Patches the gate's two seams and records what the gate did with them."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.mode: Any = "strict"
        self.mode_error: Exception | None = None
        self.mode_calls: list[Any] = []
        self.findings: list[Any] = []
        self.write_error: Exception | None = None
        monkeypatch.setattr(
            design_assessment_gate, "_resolve_enforcement_mode", self._mode, raising=False
        )
        monkeypatch.setattr(
            design_assessment_gate, "_write_ledger_finding", self._write, raising=False
        )

    def _mode(self, org_id: Any) -> Any:
        self.mode_calls.append(org_id)
        if self.mode_error is not None:
            raise self.mode_error
        return self.mode

    def _write(self, finding: Any) -> None:
        if self.write_error is not None:
            raise self.write_error
        self.findings.append(finding)


@pytest.fixture
def h(monkeypatch: pytest.MonkeyPatch) -> Harness:
    design_assessment_gate.__reset_clients_for_test()
    monkeypatch.setenv("AGENT_DESIGN_ASSESSMENTS_TABLE", "citadel-agent-design-assessments-test")
    return Harness(monkeypatch)


def _call(project_id: Any = None, **kw: Any) -> None:
    kw.setdefault("org_id", "org-a")
    kw.setdefault("workflow_id", "orch-1")
    kw.setdefault("agent_name", "AgentX")
    design_assessment_gate.check_design_assessment(project_id, **kw)


def _error_class() -> type:
    return design_assessment_gate.ProjectIdRequiredError  # type: ignore[attr-defined]


# ---------------------------------------------------------------------------
# strict
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("missing", [None, ""])
def test_strict_refuses_a_request_without_a_project_id(h: Harness, missing: Any) -> None:
    h.mode = "strict"
    with pytest.raises(design_assessment_gate.DesignAssessmentMissingError) as excinfo:
        _call(missing)
    assert isinstance(excinfo.value, _error_class())
    message = str(excinfo.value)
    assert "Project id" in message
    assert "strict" in message


def test_strict_refusal_writes_one_deny_finding(h: Harness) -> None:
    h.mode = "strict"
    with pytest.raises(design_assessment_gate.DesignAssessmentMissingError):
        _call(None)
    assert len(h.findings) == 1
    finding = h.findings[0]
    assert finding.decision.value == "deny"
    assert finding.reason == REASON_STRICT
    assert finding.workflow_id == "orch-1"
    assert finding.target_agent == "AgentX"
    assert finding.org_id == "org-a"


def test_strict_refusal_does_not_read_the_design_assessments_table(h: Harness) -> None:
    table = FakeTable()
    with patch.object(design_assessment_gate, "_get_table", return_value=table):
        with pytest.raises(design_assessment_gate.DesignAssessmentMissingError):
            _call(None)
    assert table.calls == []


def test_the_mode_is_read_for_the_requests_organisation(h: Harness) -> None:
    with pytest.raises(design_assessment_gate.DesignAssessmentMissingError):
        _call(None, org_id="org-zeta")
    assert h.mode_calls == ["org-zeta"]


# ---------------------------------------------------------------------------
# shadow
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("missing", [None, ""])
def test_shadow_records_would_block_and_proceeds(h: Harness, missing: Any) -> None:
    h.mode = "shadow"
    assert _call(missing) is None
    assert len(h.findings) == 1
    finding = h.findings[0]
    assert finding.reason == REASON_SHADOW
    assert finding.workflow_id == "orch-1"
    assert finding.target_agent == "AgentX"
    assert finding.org_id == "org-a"


# ---------------------------------------------------------------------------
# permissive: unchanged
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("missing", [None, ""])
def test_permissive_proceeds_without_a_finding(h: Harness, missing: Any) -> None:
    h.mode = "permissive"
    assert _call(missing) is None
    assert h.findings == []


# ---------------------------------------------------------------------------
# an unreadable mode counts as strict
# ---------------------------------------------------------------------------


def test_a_mode_read_that_raises_counts_as_strict(h: Harness) -> None:
    h.mode_error = RuntimeError("ssm down")
    with pytest.raises(design_assessment_gate.DesignAssessmentMissingError):
        _call(None)
    assert len(h.findings) == 1
    assert h.findings[0].reason == REASON_STRICT


@pytest.mark.parametrize("junk", [None, "", "banana", "STRICT", 3, {"mode": "shadow"}])
def test_a_mode_outside_the_known_set_counts_as_strict(h: Harness, junk: Any) -> None:
    h.mode = junk
    with pytest.raises(design_assessment_gate.DesignAssessmentMissingError):
        _call(None)


# ---------------------------------------------------------------------------
# grandfathered cannot stand in for a Project id
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("missing", [None, ""])
def test_grandfathered_is_ignored_when_the_project_id_is_missing_under_strict(
    h: Harness, missing: Any
) -> None:
    h.mode = "strict"
    with pytest.raises(design_assessment_gate.DesignAssessmentMissingError) as excinfo:
        _call(missing, grandfathered=True)
    assert isinstance(excinfo.value, _error_class())
    assert [f.reason for f in h.findings] == [REASON_STRICT]


def test_grandfathered_is_ignored_when_the_project_id_is_missing_under_shadow(
    h: Harness,
) -> None:
    h.mode = "shadow"
    assert _call(None, grandfathered=True) is None
    assert [f.reason for f in h.findings] == [REASON_SHADOW]


def test_grandfathered_without_a_project_id_under_permissive_proceeds_with_no_finding(
    h: Harness,
) -> None:
    h.mode = "permissive"
    assert _call(None, grandfathered=True) is None
    assert h.findings == []


def test_grandfathered_request_with_a_project_id_still_skips_the_gate(h: Harness) -> None:
    h.mode = "strict"
    table = FakeTable()
    with patch.object(design_assessment_gate, "_get_table", return_value=table):
        assert _call("proj-1", grandfathered=True) is None
    assert table.calls == []
    assert h.mode_calls == []
    assert h.findings == []


# ---------------------------------------------------------------------------
# with a Project id the result equals today's
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("mode", ["strict", "shadow", "permissive"])
def test_with_a_project_id_the_mode_is_never_read_and_no_finding_is_written(
    h: Harness, mode: str
) -> None:
    h.mode = mode
    table = FakeTable(item={"projectId": "proj-1", "completedAt": "2026-04-01T00:00:00Z"})
    with patch.object(design_assessment_gate, "_get_table", return_value=table):
        assert _call("proj-1") is None
    assert len(table.calls) == 1
    assert h.mode_calls == []
    assert h.findings == []


@pytest.mark.parametrize("mode", ["strict", "shadow", "permissive"])
def test_with_a_project_id_and_no_assessment_the_failure_is_todays_failure(
    h: Harness, mode: str
) -> None:
    h.mode = mode
    with patch.object(design_assessment_gate, "_get_table", return_value=FakeTable()):
        with pytest.raises(design_assessment_gate.DesignAssessmentMissingError) as excinfo:
            _call("proj-missing")
    assert not isinstance(excinfo.value, _error_class())
    assert "No AgentDesignAssessment row found" in str(excinfo.value)
    assert h.findings == []


def test_with_a_project_id_and_no_table_the_gate_is_todays_no_op(h: Harness, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AGENT_DESIGN_ASSESSMENTS_TABLE", raising=False)
    assert _call("proj-1") is None
    assert h.mode_calls == []


# ---------------------------------------------------------------------------
# a ledger write that fails refuses the request
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("mode", ["strict", "shadow"])
def test_a_failed_ledger_write_refuses_the_request(h: Harness, mode: str) -> None:
    from governance.ledger import LedgerWriteError

    h.mode = mode
    h.write_error = LedgerWriteError("table not configured")
    with pytest.raises(design_assessment_gate.DesignAssessmentMissingError) as excinfo:
        _call(None)
    assert isinstance(excinfo.value, _error_class())
    assert "ledger" in str(excinfo.value).lower()


def test_permissive_never_writes_so_a_broken_ledger_cannot_refuse(h: Harness) -> None:
    from governance.ledger import LedgerWriteError

    h.mode = "permissive"
    h.write_error = LedgerWriteError("table not configured")
    assert _call(None) is None


# ---------------------------------------------------------------------------
# the real mode reader
# ---------------------------------------------------------------------------


def test_the_real_mode_reader_asks_the_governance_package_for_the_org_mode() -> None:
    import governance.hierarchy as hierarchy

    with patch.object(
        hierarchy, "resolve_enforcement_mode_for_org", return_value="shadow"
    ) as read:
        assert design_assessment_gate._resolve_enforcement_mode("org-a") == "shadow"
    read.assert_called_once_with("org-a")


def test_a_real_mode_read_that_raises_refuses_through_the_gate(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import governance.hierarchy as hierarchy

    written: list[Any] = []
    monkeypatch.setattr(design_assessment_gate, "_write_ledger_finding", written.append)
    with patch.object(
        hierarchy, "resolve_enforcement_mode_for_org", side_effect=RuntimeError("boom")
    ):
        with pytest.raises(design_assessment_gate.DesignAssessmentMissingError):
            _call(None)
    assert [f.reason for f in written] == [REASON_STRICT]


# ---------------------------------------------------------------------------
# process_event
# ---------------------------------------------------------------------------


def _event(project_id: str | None = None) -> dict[str, Any]:
    agent_input: dict[str, Any] = {"taskDetails": "Create an agent that does things"}
    if project_id is not None:
        agent_input["projectId"] = project_id
    return {
        "orchestration_id": "orch-1",
        "agent_use_id": "MyAgent",
        "node": "fabricator",
        "agent_input": agent_input,
        "agent_index": 0,
        "total_agents": 1,
        "org_id": "org-real",
    }


@pytest.fixture
def fab(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("FABRICATION_JOBS_TABLE", "citadel-fabrication-jobs-test")
    monkeypatch.delenv("REGISTRY_ID", raising=False)
    with patch.object(index, "create_agent_fabricator") as mk_agent, patch.object(
        index, "_write_fabrication_status"
    ) as status, patch.object(index, "publish_intake_progress"):
        mk_agent.return_value = MagicMock()
        yield MagicMock(create=mk_agent, status=status)


def test_process_event_passes_org_workflow_and_agent_to_the_gate() -> None:
    with patch.object(index, "check_design_assessment") as gate, patch.object(
        index, "create_agent_fabricator"
    ) as mk, patch.object(index, "_write_fabrication_status"), patch.object(
        index, "publish_intake_progress"
    ):
        mk.return_value = MagicMock()
        index.process_event(_event(), {}, request_type="agent-creation")
    gate.assert_called_once()
    assert gate.call_args.kwargs["org_id"] == "org-real"
    assert gate.call_args.kwargs["workflow_id"] == "orch-1"
    assert gate.call_args.kwargs["agent_name"] == "MyAgent"


def test_process_event_strict_without_a_project_id_refuses_and_builds_nothing(
    h: Harness, fab: MagicMock
) -> None:
    h.mode = "strict"
    with pytest.raises(design_assessment_gate.DesignAssessmentMissingError):
        index.process_event(_event(), {}, request_type="agent-creation")
    fab.create.assert_not_called()
    statuses = [c.args[2] for c in fab.status.call_args_list]
    assert "PROCESSING" not in statuses
    assert statuses == ["FAILED"]
    failed = fab.status.call_args_list[0]
    assert "Project id" in failed.kwargs["error_message"]
    assert failed.kwargs["org_id"] == "org-real"
    assert [f.reason for f in h.findings] == [REASON_STRICT]


def test_process_event_strict_ignores_grandfathered_when_there_is_no_project_id(
    h: Harness, fab: MagicMock
) -> None:
    h.mode = "strict"
    event = _event()
    event["agent_input"]["grandfathered"] = True
    with pytest.raises(design_assessment_gate.DesignAssessmentMissingError):
        index.process_event(event, {}, request_type=None)
    fab.create.assert_not_called()
    assert [f.reason for f in h.findings] == [REASON_STRICT]


def test_process_event_shadow_without_a_project_id_records_and_builds(
    h: Harness, fab: MagicMock
) -> None:
    h.mode = "shadow"
    index.process_event(_event(), {}, request_type="agent-creation")
    fab.create.assert_called_once()
    assert [f.reason for f in h.findings] == [REASON_SHADOW]
    statuses = [c.args[2] for c in fab.status.call_args_list]
    assert "FAILED" not in statuses


def test_process_event_permissive_without_a_project_id_builds_as_before(
    h: Harness, fab: MagicMock
) -> None:
    h.mode = "permissive"
    index.process_event(_event(), {}, request_type="agent-creation")
    fab.create.assert_called_once()
    assert h.findings == []


def test_process_event_strict_with_a_project_id_and_a_completed_assessment_builds(
    h: Harness, fab: MagicMock
) -> None:
    h.mode = "strict"
    table = FakeTable(item={"projectId": "proj-1", "completedAt": "2026-04-01T00:00:00Z"})
    with patch.object(design_assessment_gate, "_get_table", return_value=table):
        index.process_event(_event("proj-1"), {}, request_type="agent-creation")
    fab.create.assert_called_once()
    assert h.mode_calls == []
    assert h.findings == []


def test_process_event_with_a_project_id_and_no_assessment_fails_as_before(
    h: Harness, fab: MagicMock
) -> None:
    h.mode = "permissive"
    with patch.object(design_assessment_gate, "_get_table", return_value=FakeTable()):
        with pytest.raises(design_assessment_gate.DesignAssessmentMissingError):
            index.process_event(_event("proj-1"), {}, request_type="agent-creation")
    fab.create.assert_not_called()
    assert fab.status.call_args_list == []


def test_process_event_strict_refuses_a_tool_creation_without_a_project_id_too(
    h: Harness,
) -> None:
    h.mode = "strict"
    with patch.object(index, "create_tool_fabricator") as mk, patch.object(
        index, "_write_fabrication_status"
    ):
        with pytest.raises(design_assessment_gate.DesignAssessmentMissingError):
            index.process_event(_event(), {}, request_type="tool-creation")
    mk.assert_not_called()
