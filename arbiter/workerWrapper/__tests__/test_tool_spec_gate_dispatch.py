"""CIT-578 (finding ef2332be): the dispatch-time ExecutionSpecification gate
must actually run, and must fail closed when it cannot.

The earlier tests in ``test_spec_gate_hardened.py`` replay the gate's logic in
a helper; none drove ``process_event``. Three defects hid behind that:

1. ``TOOLS_CONFIG_TABLE`` was never set on the worker, so ``if tool_ids and
   TOOLS_CONFIG_TABLE`` skipped the whole gate in production.
2. The workflow-node path (``_process_workflow_node``) had no gate at all.
3. ``load_tool_configs`` swallowed every DynamoDB error and returned a short
   list, so a failed read looked like "no tool needs a spec".

These tests drive both REAL dispatch paths through ``process_event`` and
assert the externally visible outcome: the agent subprocess is never started,
a clear reason reaches the log and the governance ledger, and a
``ToolSpecGateRefused`` metric is emitted.
"""

import json
import os
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

_ENV = {
    "AGENT_CONFIG_TABLE": "test-table",
    "AGENT_BUCKET_NAME": "test-bucket",
    "COMPLETION_BUS_NAME": "citadel-agents-test",
    "CREDENTIAL_VENDER_FUNCTION": "test-vender",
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

CODE_TOOL = {
    "toolId": "gen_tool",
    "name": "gen_tool",
    "outputs": ["code"],
    "specId": "spec-1",
}
CODE_TOOL_NO_SPEC = {"toolId": "gen_tool", "name": "gen_tool", "outputs": ["code"]}
PLAIN_TOOL = {"toolId": "plain_tool", "name": "plain_tool", "outputs": []}

REASON_TABLE_UNSET = "tool_spec_gate_table_unset"
REASON_LOAD_ERROR = "tool_spec_gate_load_error"


def _fresh_index():
    sys.modules.pop("index", None)
    import index

    return index


class Outcome:
    def __init__(self):
        self.error_class = None
        self.error_text = ""
        self.ran = False
        self.ledger_reasons = []
        self.metric_reasons = []
        self.out = ""


def _metric_reasons(out):
    reasons = []
    for line in out.splitlines():
        if '"_aws"' not in line:
            continue
        doc = json.loads(line)
        if "ToolSpecGateRefused" in doc:
            reasons.append(doc.get("GateReason"))
    return reasons


def _dispatch(
    path,
    capsys,
    *,
    tools=("gen_tool",),
    rows=None,
    tools_table="tools-table",
    specs_table="specs-table",
    load_error=None,
    spec_error=None,
):
    """Run one dispatch through ``process_event`` and report what happened."""
    outcome = Outcome()
    config = {"filename": "agent.py", "credentialMode": "none", "tools": list(tools)}
    if not tools:
        config.pop("tools")
    mock_events = MagicMock()
    mock_events.put_events.return_value = {"FailedEntryCount": 0}
    with patch.dict("os.environ", _ENV), patch("boto3.resource"), patch(
        "boto3.client", return_value=mock_events
    ):
        index = _fresh_index()
        load = (
            MagicMock(side_effect=index.ToolConfigLoadError(load_error))
            if load_error is not None
            else MagicMock(return_value=list(rows or []))
        )
        approve = MagicMock(side_effect=spec_error) if spec_error else MagicMock()
        with patch.object(index, "TOOLS_CONFIG_TABLE", tools_table), patch.object(
            index, "EXECUTION_SPECS_TABLE", specs_table
        ), patch.object(
            index,
            "load_config_from_dynamodb",
            return_value={"config": config, "agentId": "agent-A", "orgId": "org-1"},
        ), patch.object(
            index, "load_tool_configs", load
        ), patch.object(
            index, "assert_spec_approved", approve
        ), patch.object(
            index, "load_file_from_s3_into_tmp"
        ), patch.object(
            index, "_write_credential_refusal_finding"
        ) as ledger, patch.object(
            index, "run_agent_in_subprocess", return_value="ok"
        ) as run, patch.object(
            index, "post_task_complete"
        ), patch.object(
            index, "_persist_node_completion"
        ), patch.object(
            index, "_check_approval_gate"
        ):
            message = dict(NODE_MESSAGE if path == "node" else SUPERVISOR_MESSAGE)
            try:
                index.process_event(message, {})
            except Exception as exc:  # noqa: BLE001 — the supervisor path propagates
                outcome.error_class = (
                    getattr(exc, "error_class", None) or type(exc).__name__
                )
                outcome.error_text = str(exc)
        outcome.ran = run.called
        outcome.ledger_reasons = [
            c.kwargs.get("reason", "") for c in ledger.call_args_list
        ]
        outcome.load_mock = load
        outcome.approve_mock = approve
    if path == "node":
        for call in mock_events.put_events.call_args_list:
            for entry in call.kwargs["Entries"]:
                if entry.get("DetailType") == "workflow.node.failed":
                    detail = json.loads(entry["Detail"])
                    outcome.error_class = detail.get("error")
    outcome.out = capsys.readouterr().out
    outcome.metric_reasons = _metric_reasons(outcome.out)
    return outcome


paths = pytest.mark.parametrize("path", ["supervisor", "node"])


@paths
class TestTableUnset:
    """Failure mode 1: the gate cannot run because the tools table is not wired."""

    def test_agent_with_tools_is_refused_and_never_spawned(self, path, capsys):
        outcome = _dispatch(path, capsys, rows=[PLAIN_TOOL], tools_table=None)

        assert outcome.ran is False
        assert outcome.error_class == "CredentialRefusal"

    def test_refusal_names_the_unset_table_in_log_ledger_and_metric(self, path, capsys):
        outcome = _dispatch(path, capsys, rows=[PLAIN_TOOL], tools_table=None)

        assert any(r.startswith(REASON_TABLE_UNSET) for r in outcome.ledger_reasons)
        assert "TOOLS_CONFIG_TABLE" in " ".join(outcome.ledger_reasons)
        assert outcome.metric_reasons == ["table_unset"]

    def test_agent_without_tools_still_dispatches(self, path, capsys):
        outcome = _dispatch(path, capsys, tools=(), tools_table=None)

        assert outcome.ran is True
        assert outcome.error_class is None
        assert outcome.metric_reasons == []


@paths
class TestConfigLoadErrors:
    """Failure mode 3: a failed read must not look like 'no tool needs a spec'."""

    def test_load_error_is_refused_and_never_spawned(self, path, capsys):
        outcome = _dispatch(
            path, capsys, load_error="ProvisionedThroughputExceededException"
        )

        assert outcome.ran is False
        assert outcome.error_class == "ToolConfigLoadError"

    def test_load_error_reason_and_metric(self, path, capsys):
        outcome = _dispatch(
            path, capsys, load_error="ProvisionedThroughputExceededException"
        )

        assert outcome.metric_reasons == ["load_error"]
        assert REASON_LOAD_ERROR in outcome.out
        assert "ProvisionedThroughputExceededException" in outcome.out
        if path == "supervisor":
            assert outcome.error_text.startswith(REASON_LOAD_ERROR)

    def test_row_missing_for_a_declared_tool_is_skipped_not_refused(self, path, capsys):
        """A built-in tool has no row; only a failed READ is fatal."""
        outcome = _dispatch(path, capsys, tools=("calculator",), rows=[])

        assert outcome.ran is True
        assert outcome.error_class is None
        assert '"toolId": "calculator"' in outcome.out


@paths
class TestSpecBinding:
    """The binding rule, now exercised on the real dispatch paths."""

    def test_code_generating_tool_without_spec_is_refused(self, path, capsys):
        outcome = _dispatch(path, capsys, rows=[CODE_TOOL_NO_SPEC])

        assert outcome.ran is False
        assert outcome.error_class == "SpecificationNotBoundError"

    def test_unapproved_spec_is_refused(self, path, capsys):
        outcome = _dispatch(
            path, capsys, rows=[CODE_TOOL], spec_error=ValueError("not APPROVED")
        )

        assert outcome.ran is False
        assert outcome.error_class == "SpecificationNotBoundError"

    def test_approved_spec_dispatches_and_is_checked_with_org_and_tool(
        self, path, capsys
    ):
        outcome = _dispatch(path, capsys, rows=[CODE_TOOL])

        assert outcome.ran is True
        assert outcome.error_class is None
        outcome.approve_mock.assert_called_once()
        args, kwargs = outcome.approve_mock.call_args
        assert args == ("spec-1",)
        assert kwargs["table_name"] == "specs-table"
        assert kwargs["tool_id"] == "gen_tool"
        assert "org_id" in kwargs

    def test_code_generating_tool_with_spec_but_no_specs_table_is_refused(
        self, path, capsys
    ):
        outcome = _dispatch(path, capsys, rows=[CODE_TOOL], specs_table=None)

        assert outcome.ran is False
        assert outcome.error_class == "CredentialRefusal"
        assert outcome.metric_reasons == ["spec_table_unset"]

    def test_plain_tool_dispatches_without_a_spec_lookup(self, path, capsys):
        outcome = _dispatch(path, capsys, tools=("plain_tool",), rows=[PLAIN_TOOL])

        assert outcome.ran is True
        outcome.approve_mock.assert_not_called()

    def test_every_declared_tool_is_looked_up_in_one_strict_read(self, path, capsys):
        outcome = _dispatch(path, capsys, tools=("a", "b"), rows=[])

        outcome.load_mock.assert_called_once()
        args, kwargs = outcome.load_mock.call_args
        assert list(args[0]) == ["a", "b"] and args[1] == "tools-table"
        assert kwargs.get("strict") is True


# ---------------------------------------------------------------------------
# load_tool_configs: strict mode raises, default mode keeps the old contract
# ---------------------------------------------------------------------------


def _ddb_item(tool_id):
    return {"toolId": {"S": tool_id}, "name": {"S": tool_id}}


class TestLoadToolConfigsStrict:
    def _index_with_client(self, client):
        with patch.dict("os.environ", _ENV), patch("boto3.resource"), patch(
            "boto3.client", return_value=client
        ):
            return _fresh_index(), client

    def test_strict_raises_when_the_batch_read_fails(self):
        client = MagicMock()
        client.batch_get_item.side_effect = RuntimeError("boom")
        index, _ = self._index_with_client(client)
        with patch("boto3.client", return_value=client):
            with pytest.raises(index.ToolConfigLoadError, match="boom"):
                index.load_tool_configs(["t1"], "tbl", strict=True)

    def test_default_mode_still_returns_empty_on_error(self):
        client = MagicMock()
        client.batch_get_item.side_effect = RuntimeError("boom")
        index, _ = self._index_with_client(client)
        with patch("boto3.client", return_value=client):
            assert index.load_tool_configs(["t1"], "tbl") == []

    def test_strict_retries_unprocessed_keys_then_succeeds(self):
        client = MagicMock()
        client.batch_get_item.side_effect = [
            {
                "Responses": {"tbl": [_ddb_item("t1")]},
                "UnprocessedKeys": {"tbl": {"Keys": [{"toolId": {"S": "t2"}}]}},
            },
            {"Responses": {"tbl": [_ddb_item("t2")]}, "UnprocessedKeys": {}},
        ]
        index, _ = self._index_with_client(client)
        with patch("boto3.client", return_value=client), patch("time.sleep"):
            rows = index.load_tool_configs(["t1", "t2"], "tbl", strict=True)
        assert sorted(r["toolId"] for r in rows) == ["t1", "t2"]
        assert client.batch_get_item.call_count == 2

    def test_strict_raises_when_keys_stay_unprocessed(self):
        client = MagicMock()
        client.batch_get_item.return_value = {
            "Responses": {"tbl": []},
            "UnprocessedKeys": {"tbl": {"Keys": [{"toolId": {"S": "t1"}}]}},
        }
        index, _ = self._index_with_client(client)
        with patch("boto3.client", return_value=client), patch("time.sleep"):
            with pytest.raises(index.ToolConfigLoadError, match="unprocessed"):
                index.load_tool_configs(["t1"], "tbl", strict=True)
        assert client.batch_get_item.call_count == index.TOOL_CONFIG_LOAD_ATTEMPTS

    def test_default_mode_logs_and_skips_unprocessed_keys(self):
        client = MagicMock()
        client.batch_get_item.return_value = {
            "Responses": {"tbl": [_ddb_item("t1")]},
            "UnprocessedKeys": {"tbl": {"Keys": [{"toolId": {"S": "t2"}}]}},
        }
        index, _ = self._index_with_client(client)
        with patch("boto3.client", return_value=client):
            rows = index.load_tool_configs(["t1", "t2"], "tbl")
        assert [r["toolId"] for r in rows] == ["t1"]
        assert client.batch_get_item.call_count == 1


# ---------------------------------------------------------------------------
# Shared predicates: resolvable in the deployed worker bundle (no fabricator/)
# ---------------------------------------------------------------------------


class TestSharedSpecBinding:
    def test_worker_uses_the_shared_module_not_a_fabricator_copy(self):
        from common import spec_binding

        with patch.dict("os.environ", _ENV), patch("boto3.resource"), patch(
            "boto3.client"
        ):
            index = _fresh_index()
        assert index.is_code_generating is spec_binding.is_code_generating
        assert index.assert_spec_approved is spec_binding.assert_spec_approved

    def test_fabricator_tools_config_reexports_the_same_objects(self):
        from common import spec_binding
        import tools_config

        assert tools_config.is_code_generating is spec_binding.is_code_generating
        assert tools_config.FabricationError is spec_binding.FabricationError

    def test_worker_dispatch_works_with_the_fabricator_directory_off_the_path(self):
        """The deployed worker bundle ships only ``workerWrapper/`` plus the
        layer. ``assert_tool_spec_binding`` must not need ``tools_config``."""
        fabricator = os.path.abspath(
            os.path.join(os.path.dirname(__file__), "..", "..", "fabricator")
        )
        hidden = [p for p in sys.path if os.path.abspath(p) == fabricator]
        saved_tools_config = sys.modules.pop("tools_config", None)
        try:
            for p in hidden:
                sys.path.remove(p)
            with patch.dict("os.environ", _ENV), patch("boto3.resource"), patch(
                "boto3.client"
            ):
                index = _fresh_index()
                with pytest.raises(index.SpecificationNotBoundError):
                    index.assert_tool_spec_binding(CODE_TOOL_NO_SPEC, None)
                index.assert_tool_spec_binding(PLAIN_TOOL, None)
                index.assert_tool_spec_binding(CODE_TOOL, "spec-1")
        finally:
            for p in hidden:
                sys.path.insert(0, p)
            if saved_tools_config is not None:
                sys.modules["tools_config"] = saved_tools_config


# ---------------------------------------------------------------------------
# EMF emitter: optional low-cardinality dimensions, shared metric contract
# ---------------------------------------------------------------------------


class TestEmfDimensions:
    def test_dimensionless_emit_is_unchanged(self):
        import emf_metrics

        lines = []
        emf_metrics.emit_count("X", 2, print_fn=lines.append)
        doc = json.loads(lines[0])
        assert doc["_aws"]["CloudWatchMetrics"][0]["Dimensions"] == [[]]
        assert doc["X"] == 2

    def test_dimensions_are_declared_and_carried_on_the_line(self):
        import emf_metrics

        lines = []
        emf_metrics.emit_count(
            "X", 1, dimensions={"GateReason": "table_unset"}, print_fn=lines.append
        )
        doc = json.loads(lines[0])
        assert doc["_aws"]["CloudWatchMetrics"][0]["Dimensions"] == [["GateReason"]]
        assert doc["GateReason"] == "table_unset"

    def test_metric_name_matches_the_shared_contract(self):
        from common import metrics_constants as mc
        import emf_metrics

        assert (
            emf_metrics.METRIC_TOOL_SPEC_GATE_REFUSED
            == mc.METRIC_TOOL_SPEC_GATE_REFUSED
        )
        assert emf_metrics.DIMENSION_GATE_REASON == mc.DIMENSION_GATE_REASON
