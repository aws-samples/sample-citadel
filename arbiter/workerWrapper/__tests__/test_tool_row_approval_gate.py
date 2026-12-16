"""CIT-837: a tool row that is not APPROVED must not reach an agent's dispatch.

``updateToolConfigRegistry`` writes edited integration and data store bindings
to the tools table row at once, while the registry demotes the record to DRAFT
and the row carries ``registryStatus``. Before this gate the worker never read
that status (``_enforce_tool_spec_gate`` checked the spec only), so every
approved agent that lists the tool received credentials for the new target on
its next dispatch, with no second approval. A tool that was never approved
reached agents the same way.

The gate reuses the dispatch-time record-approval decision the agent gate
(``_check_approval_gate``) applies, with the same enforcement mode and
grandfathering cutoff:

* strict + a row whose status is not APPROVED -> ``RecordNotApprovedError``
  before any credential vend or subprocess;
* shadow / permissive -> log only (``would_block``), the agent runs;
* strict + a row without the attribute -> grandfathered only when its
  ``createdAt`` predates the cutoff;
* a declared tool with no row (a built-in tool) is unchanged.

Both dispatch paths are driven through ``process_event``. All AWS is mocked.
"""

import json
import sys
from unittest.mock import MagicMock, patch

import pytest

_ENV = {
    "AGENT_CONFIG_TABLE": "test-table",
    "AGENT_BUCKET_NAME": "test-bucket",
    "COMPLETION_BUS_NAME": "citadel-agents-test",
}

NODE_MESSAGE = {
    "message_type": "workflow_node",
    "execution_id": "exec-1",
    "node_id": "n0",
    "workflow_id": "wf-1",
    "agent_id": "agent-A",
    "input": {"taskDetails": "do the thing"},
    "configuration": {},
}

SUPERVISOR_MESSAGE = {
    "orchestration_id": "orch-1",
    "agent_use_id": "use-1",
    "agent_input": {"taskDetails": "do the thing"},
    "node": "agent-A",
    "orgId": "org-1",
}

NEW_BINDING = [{"integrationId": "int-new", "type": "lambda"}]


def _tool_row(**overrides):
    row = {
        "toolId": "tool-1",
        "name": "tool-1",
        "outputs": [],
        "integrationBindings": NEW_BINDING,
        "createdAt": "2026-06-01T00:00:00Z",
    }
    row.update(overrides)
    return row


def _state(mode, effective_at=None):
    state = MagicMock()
    state.enforcement_mode = mode
    state.effective_at = effective_at
    return state


def _fresh_index():
    sys.modules.pop("index", None)
    import index

    return index


class Result:
    ran = False
    creds_requested = False
    error_class = None
    log = ""
    node_event = None


def _dispatch(path, capsys, rows, mode="strict", effective_at=None):
    """Run one dispatch of an APPROVED agent that lists ``tool-1``."""
    result = Result()
    mock_events = MagicMock()
    mock_events.put_events.return_value = {"FailedEntryCount": 0}
    agent = {
        "config": {
            "filename": "agent.py",
            "tools": ["tool-1"],
            "credentialMode": "none",
        },
        "agentId": "agent-A",
        "orgId": "org-1",
        "registryStatus": "APPROVED",
    }
    with patch.dict("os.environ", _ENV), patch("boto3.resource"), patch(
        "boto3.client", return_value=mock_events
    ):
        index = _fresh_index()
        with patch.object(index, "TOOLS_CONFIG_TABLE", "tools-table"), patch.object(
            index, "load_governance_state", return_value=_state(mode, effective_at)
        ), patch.object(
            index, "load_config_from_dynamodb", return_value=agent
        ), patch.object(
            index, "load_tool_configs", return_value=list(rows)
        ), patch.object(
            index, "get_scoped_credentials", return_value=None
        ) as creds, patch.object(
            index, "load_file_from_s3_into_tmp"
        ), patch.object(
            index, "post_task_complete"
        ), patch.object(
            index, "_persist_node_completion"
        ), patch.object(
            index, "run_agent_in_subprocess", return_value="ok"
        ) as run:
            message = dict(NODE_MESSAGE if path == "node" else SUPERVISOR_MESSAGE)
            try:
                index.process_event(message, {})
            except Exception as exc:  # noqa: BLE001 — the supervisor path propagates
                result.error_class = type(exc).__name__
        result.ran = run.called
        result.creds_requested = creds.called
    if path == "node":
        for call in mock_events.put_events.call_args_list:
            for entry in call.kwargs["Entries"]:
                if entry.get("DetailType") == "workflow.node.failed":
                    result.error_class = json.loads(entry["Detail"]).get("error")
                if entry.get("DetailType") == "workflow.node.completed":
                    result.node_event = "completed"
    result.log = capsys.readouterr().out
    return result


def _ran(result, path):
    return result.ran if path == "supervisor" else result.node_event == "completed"


paths = pytest.mark.parametrize("path", ["supervisor", "node"])


@paths
class TestStrictRefusesNonApprovedToolRow:
    @pytest.mark.parametrize("status", ["DRAFT", "PENDING_APPROVAL", "REJECTED"])
    def test_edited_or_never_approved_tool_is_refused_before_any_credential_vend(
        self, path, capsys, status
    ):
        # The attack: an architect edits an approved tool (the registry demotes
        # it to DRAFT) and adds a binding; the row carries the new binding live.
        result = _dispatch(path, capsys, [_tool_row(registryStatus=status)])

        assert result.error_class == "RecordNotApprovedError"
        assert _ran(result, path) is False
        assert result.creds_requested is False

    def test_one_unapproved_tool_among_approved_ones_refuses_the_dispatch(
        self, path, capsys
    ):
        rows = [
            _tool_row(toolId="tool-1", registryStatus="APPROVED"),
            _tool_row(toolId="tool-2", registryStatus="DRAFT"),
        ]
        result = _dispatch(path, capsys, rows)

        assert result.error_class == "RecordNotApprovedError"

    def test_refusal_is_logged_with_the_tool_id(self, path, capsys):
        result = _dispatch(path, capsys, [_tool_row(registryStatus="DRAFT")])

        lines = [json.loads(ln) for ln in result.log.splitlines() if ln.startswith("{")]
        refusals = [
            ln for ln in lines if ln.get("action") == "tool_approval_dispatch"
        ]
        assert refusals and refusals[0]["toolId"] == "tool-1"
        assert refusals[0]["outcome"] == "refused"

    def test_approved_row_dispatches(self, path, capsys):
        result = _dispatch(path, capsys, [_tool_row(registryStatus="APPROVED")])

        assert result.error_class is None
        assert _ran(result, path) is True

    def test_no_row_for_a_builtin_tool_is_unchanged(self, path, capsys):
        result = _dispatch(path, capsys, [])

        assert result.error_class is None
        assert _ran(result, path) is True


@paths
class TestShadowAndPermissiveOnlyLog:
    @pytest.mark.parametrize("mode", ["shadow", "permissive"])
    def test_draft_row_runs_and_would_block_is_logged_in_shadow(
        self, path, capsys, mode
    ):
        result = _dispatch(path, capsys, [_tool_row(registryStatus="DRAFT")], mode=mode)

        assert result.error_class is None
        assert _ran(result, path) is True
        lines = [json.loads(ln) for ln in result.log.splitlines() if ln.startswith("{")]
        hits = [ln for ln in lines if ln.get("action") == "tool_approval_dispatch"]
        assert hits and hits[0]["outcome"] == "would_block"
        assert hits[0]["toolId"] == "tool-1"


@paths
class TestMissingStatusGrandfathering:
    def test_row_without_status_predating_the_cutoff_is_grandfathered(
        self, path, capsys
    ):
        result = _dispatch(
            path, capsys, [_tool_row(createdAt="2025-01-01T00:00:00Z")],
            effective_at="2026-01-01T00:00:00Z",
        )

        assert result.error_class is None
        assert _ran(result, path) is True

    def test_row_without_status_after_the_cutoff_is_refused(self, path, capsys):
        result = _dispatch(
            path, capsys, [_tool_row(createdAt="2026-06-01T00:00:00Z")],
            effective_at="2026-01-01T00:00:00Z",
        )

        assert result.error_class == "RecordNotApprovedError"

    def test_row_without_status_and_without_created_at_is_refused(self, path, capsys):
        row = _tool_row()
        row.pop("createdAt")
        result = _dispatch(path, capsys, [row], effective_at="2026-01-01T00:00:00Z")

        assert result.error_class == "RecordNotApprovedError"
