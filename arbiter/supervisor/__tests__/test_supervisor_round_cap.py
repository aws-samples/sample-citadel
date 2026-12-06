"""Round and dispatch caps on the supervisor loop (CIT-632).

Every task.completion re-runs Converse on the growing conversation and
dispatches again while the model emits toolUse, so injected agent output could
keep an orchestration going. Contract under test:

  - ``roundCount`` is kept on the orchestration row and incremented in
    ``_run_orchestration`` before Converse.
  - Round N (N = SUPERVISOR_MAX_ROUNDS) runs; round N+1 fails with reason
    ``round_cap_exceeded`` and makes no Converse call and no dispatch.
  - The counter survives task.completion re-entry and the escalation resume
    path, because it lives on the row.
  - More than SUPERVISOR_MAX_DISPATCHES_PER_ROUND toolUse blocks in one model
    message fail with ``dispatch_cap_exceeded`` and dispatch nothing.
  - Each toolResult fed back is bounded by SUPERVISOR_TOOL_RESULT_MAX_CHARS
    and carries a truncation marker.
  - All three caps are read from the environment at call time.
  - ``SupervisorRounds`` is emitted when an orchestration ends.
  - A cap is a deliberate end: it is reported to the caller and not re-raised.
"""
from __future__ import annotations

import json
import os
import sys
from decimal import Decimal
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-table")
os.environ.setdefault("EVENT_BUS_NAME", "fake-bus")
os.environ.setdefault("ORCHESTRATION_TABLE", "fake-orch-table")
os.environ.setdefault("WORKER_STATE_TABLE", "fake-worker-table")
os.environ.setdefault("APPS_TABLE", "fake-apps-table")

_mock_dynamodb = MagicMock()
_mock_sqs = MagicMock()
_mock_bedrock = MagicMock()
_mock_events = MagicMock()

with patch.multiple(
    "boto3",
    resource=MagicMock(return_value=_mock_dynamodb),
    client=MagicMock(side_effect=lambda svc, **kw: {
        "sqs": _mock_sqs,
        "bedrock-runtime": _mock_bedrock,
        "events": _mock_events,
    }.get(svc, MagicMock())),
):
    import index


ORG = "org-cap-test"
CALLBACK = {"type": "eventbridge"}
CAP_ENV = (
    "SUPERVISOR_MAX_ROUNDS",
    "SUPERVISOR_MAX_DISPATCHES_PER_ROUND",
    "SUPERVISOR_TOOL_RESULT_MAX_CHARS",
)


@pytest.fixture(autouse=True)
def _clean_cap_env(monkeypatch):
    for name in CAP_ENV:
        monkeypatch.delenv(name, raising=False)


def _tool_use(i):
    return {"toolUse": {"toolUseId": f"use-{i}", "name": "worker", "input": {"n": i}}}


def _converse_response(*, tool_uses=1, text=None):
    content = [_tool_use(i) for i in range(tool_uses)]
    if text is not None:
        content = [{"text": text}]
    return {
        "output": {"message": {"role": "assistant", "content": content}},
        "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2},
    }


def _row(rounds=0):
    row = {
        "orchestrationId": "orch-cap-1",
        "instance": 1,
        "orgId": ORG,
        "runId": "run-1",
        "callback": CALLBACK,
        "conversation": [{"role": "user", "content": [{"text": "go"}]}],
    }
    if rounds is not None:
        row["roundCount"] = rounds
    return row


@pytest.fixture
def world():
    """Every collaborator of one supervisor round, mocked."""
    breaker = MagicMock()
    breaker.call.side_effect = lambda fn, **kw: fn(**kw)
    bedrock = MagicMock()
    bedrock.converse.return_value = _converse_response()
    agents = {"agents": [{"name": "worker", "description": "d", "inputSchema": {}}]}
    with patch.object(index, "events_client") as events, \
            patch.object(index, "bedrock", bedrock), \
            patch.object(index, "bedrock_circuit_breaker", breaker), \
            patch.object(index, "save_orchestration") as save, \
            patch.object(index, "load_config_from_dynamodb", return_value=agents), \
            patch.object(index, "create_agent_specs", return_value=[{"toolSpec": {"name": "worker"}}]), \
            patch.object(index, "governed_process_agent_call", return_value={"dispatched": True}) as dispatch, \
            patch.object(index, "create_workflow_tracking_record", return_value="req-1") as tracking, \
            patch.object(index, "_emit_supervisor_approval_metric") as metric:
        yield {
            "events": events,
            "bedrock": bedrock,
            "save": save,
            "dispatch": dispatch,
            "tracking": tracking,
            "metric": metric,
        }


def _responses(events):
    out = []
    for call in events.put_events.call_args_list:
        for entry in call.kwargs["Entries"]:
            if entry["DetailType"] == "task.response":
                out.append(json.loads(entry["Detail"]))
    return out


def _rounds_metric_values(metric):
    return [
        c.args[1] for c in metric.call_args_list if c.args and c.args[0] == "SupervisorRounds"
    ]


class TestRoundCap:
    def test_default_caps_are_25_rounds_and_16_dispatches(self):
        assert index.DEFAULT_SUPERVISOR_MAX_ROUNDS == 25
        assert index.DEFAULT_SUPERVISOR_MAX_DISPATCHES_PER_ROUND == 16
        assert index.DEFAULT_SUPERVISOR_TOOL_RESULT_MAX_CHARS == 16000

    def test_round_count_is_incremented_before_converse_and_persisted(self, world):
        seen = {}

        def converse(**kw):
            seen["count_at_converse"] = row["roundCount"]
            return _converse_response()

        row = _row(rounds=None)
        world["bedrock"].converse.side_effect = converse
        index._run_orchestration(row)
        assert seen["count_at_converse"] == 1
        assert row["roundCount"] == 1
        assert world["save"].call_args.kwargs["orchestration"]["roundCount"] == 1

    def test_n_rounds_run(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "3")
        row = _row(rounds=None)
        for _ in range(3):
            index.orchestrate(orchestration=row)
        assert world["bedrock"].converse.call_count == 3
        assert row["roundCount"] == 3
        assert row.get("status") != "failed"

    def test_round_n_plus_1_fails_without_converse_or_dispatch(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "3")
        row = _row(rounds=3)
        index.orchestrate(orchestration=row)  # a cap is reported, not raised

        world["bedrock"].converse.assert_not_called()
        world["dispatch"].assert_not_called()
        world["tracking"].assert_not_called()
        _mock_sqs.send_message.assert_not_called()
        assert row["status"] == "failed"
        assert row["error"]["reason"] == "round_cap_exceeded"
        assert row["roundCount"] == 3  # a refused round is not counted

    def test_the_failure_is_published_with_the_reason(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "2")
        index.orchestrate(orchestration=_row(rounds=2))
        (detail,) = _responses(world["events"])
        assert detail["status"] == "failed"
        assert detail["error"]["reason"] == "round_cap_exceeded"
        assert detail["error"]["type"] == "SupervisorCapExceeded"
        assert "round_cap_exceeded" in detail["error"]["message"]
        assert detail["orgId"] == ORG
        assert detail["orchestrationId"] == "orch-cap-1"

    def test_the_failed_row_is_persisted(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "2")
        index.orchestrate(orchestration=_row(rounds=2))
        saved = world["save"].call_args.kwargs["orchestration"]
        assert saved["status"] == "failed"
        assert saved["error"]["reason"] == "round_cap_exceeded"

    def test_a_row_from_dynamodb_with_a_decimal_counter_is_enforced(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "4")
        index.orchestrate(orchestration=_row(rounds=Decimal(4)))
        world["bedrock"].converse.assert_not_called()

    def test_a_row_without_a_counter_starts_at_zero(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "1")
        row = _row(rounds=None)
        index.orchestrate(orchestration=row)
        assert world["bedrock"].converse.call_count == 1
        assert row["roundCount"] == 1

    def test_a_cap_does_not_make_the_lambda_fail(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "1")
        index.orchestrate(orchestration=_row(rounds=1))  # does not raise

    def test_other_failures_are_still_raised(self, world):
        world["bedrock"].converse.side_effect = RuntimeError("bedrock down")
        with pytest.raises(RuntimeError, match="bedrock down"):
            index.orchestrate(orchestration=_row(rounds=0))


class TestCounterSurvivesReentry:
    def test_task_completion_reentry_uses_the_counter_on_the_row(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "2")
        persisted = _row(rounds=Decimal(2))
        persisted["request_id"] = "req-1"
        results = {
            "Attributes": {
                "requestId": "req-1",
                "data": {"worker": {"agent_use_id": "use-0", "data": "done"}},
            }
        }
        event = {
            "id": "evt-completion-1",
            "source": "task.completion",
            "detail": {"orchestration_id": "orch-cap-1", "node": "worker"},
        }
        with patch.object(index, "_claim_event_id", return_value=True), \
                patch.object(index, "load_orchestration", return_value=persisted), \
                patch.object(index, "_load_orchestration_consistent", return_value=persisted), \
                patch.object(index, "update_workflow_tracking", return_value=(True, results)):
            index.handler(event, {})

        world["bedrock"].converse.assert_not_called()
        world["dispatch"].assert_not_called()
        (detail,) = _responses(world["events"])
        assert detail["status"] == "failed"
        assert detail["error"]["reason"] == "round_cap_exceeded"

    def test_task_completion_reentry_below_the_cap_runs_and_counts(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "3")
        persisted = _row(rounds=Decimal(1))
        persisted["request_id"] = "req-1"
        results = {
            "Attributes": {
                "requestId": "req-1",
                "data": {"worker": {"agent_use_id": "use-0", "data": "done"}},
            }
        }
        event = {
            "id": "evt-completion-2",
            "source": "task.completion",
            "detail": {"orchestration_id": "orch-cap-1", "node": "worker"},
        }
        with patch.object(index, "_claim_event_id", return_value=True), \
                patch.object(index, "load_orchestration", return_value=persisted), \
                patch.object(index, "_load_orchestration_consistent", return_value=persisted), \
                patch.object(index, "update_workflow_tracking", return_value=(True, results)):
            index.handler(event, {})

        assert world["bedrock"].converse.call_count == 1
        assert world["save"].call_args.kwargs["orchestration"]["roundCount"] == 2

    def test_escalation_resume_after_a_denial_uses_the_counter_on_the_row(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "2")
        row = _row(rounds=Decimal(2))
        row["request_id"] = "req-1"
        table = MagicMock()
        table.update_item.return_value = {
            "Attributes": {
                "requestId": "req-1",
                "data": {"worker": {"agent_use_id": "use-0", "data": "done"}},
            }
        }
        with patch.object(index.dynamodb, "Table", return_value=table), \
                patch.object(index, "WORKER_STATE_TABLE", "fake-worker-table"):
            index._apply_denial(row, [{"agent": "other"}])

        world["bedrock"].converse.assert_not_called()
        world["dispatch"].assert_not_called()
        (detail,) = _responses(world["events"])
        assert detail["error"]["reason"] == "round_cap_exceeded"


class TestDispatchCap:
    def test_more_toolUse_blocks_than_the_cap_fail_and_dispatch_nothing(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_DISPATCHES_PER_ROUND", "2")
        world["bedrock"].converse.return_value = _converse_response(tool_uses=3)
        row = _row(rounds=0)
        index.orchestrate(orchestration=row)

        world["dispatch"].assert_not_called()
        world["tracking"].assert_not_called()
        _mock_sqs.send_message.assert_not_called()
        assert row["status"] == "failed"
        assert row["error"]["reason"] == "dispatch_cap_exceeded"
        (detail,) = _responses(world["events"])
        assert detail["error"]["reason"] == "dispatch_cap_exceeded"

    def test_exactly_the_cap_dispatches(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_DISPATCHES_PER_ROUND", "2")
        world["bedrock"].converse.return_value = _converse_response(tool_uses=2)
        row = _row(rounds=0)
        index.orchestrate(orchestration=row)

        assert world["dispatch"].call_count == 2
        assert row.get("status") != "failed"

    def test_the_default_allows_sixteen_and_refuses_seventeen(self, world):
        world["bedrock"].converse.return_value = _converse_response(tool_uses=16)
        index.orchestrate(orchestration=_row(rounds=0))
        assert world["dispatch"].call_count == 16

        world["dispatch"].reset_mock()
        world["bedrock"].converse.return_value = _converse_response(tool_uses=17)
        row = _row(rounds=0)
        index.orchestrate(orchestration=row)
        world["dispatch"].assert_not_called()
        assert row["error"]["reason"] == "dispatch_cap_exceeded"

    def test_text_blocks_do_not_count_as_dispatches(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_DISPATCHES_PER_ROUND", "1")
        response = _converse_response(tool_uses=1)
        response["output"]["message"]["content"].insert(0, {"text": "thinking"})
        world["bedrock"].converse.return_value = response
        index.orchestrate(orchestration=_row(rounds=0))
        assert world["dispatch"].call_count == 1


class TestEnvIsReadAtCallTime:
    def test_the_round_cap_follows_the_environment_between_calls(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "1")
        row = _row(rounds=1)
        index.orchestrate(orchestration=row)
        assert row["status"] == "failed"

        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "5")
        row = _row(rounds=1)
        index.orchestrate(orchestration=row)
        assert row.get("status") != "failed"

    @pytest.mark.parametrize("bad", ["", "  ", "abc", "0", "-3", "1.5"])
    def test_an_unusable_value_falls_back_to_the_default(self, bad, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", bad)
        assert index._env_positive_int("SUPERVISOR_MAX_ROUNDS", 25) == 25

    def test_a_valid_value_is_used(self, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", " 7 ")
        assert index._env_positive_int("SUPERVISOR_MAX_ROUNDS", 25) == 7


class TestToolResultTruncation:
    def _results(self, data):
        return {
            "Attributes": {
                "requestId": "req-1",
                "data": {"worker": {"agent_use_id": "use-0", "data": data}},
            }
        }

    def _fed_back(self, data):
        orchestration = _row(rounds=1)
        index.update_orchestration_with_results(self._results(data), orchestration)
        message = orchestration["conversation"][-1]
        return message["content"][0]["toolResult"]["content"][0]["json"]["data"]

    def test_a_result_under_the_limit_is_unchanged(self):
        assert self._fed_back("short") == "short"

    def test_a_result_at_the_limit_is_unchanged(self, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_TOOL_RESULT_MAX_CHARS", "10")
        assert self._fed_back("x" * 10) == "x" * 10

    def test_a_long_string_is_cut_and_marked(self, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_TOOL_RESULT_MAX_CHARS", "10")
        fed = self._fed_back("a" * 25)
        assert fed.startswith("a" * 10)
        assert "[truncated: 15 of 25 characters omitted]" in fed
        assert "a" * 11 not in fed

    def test_the_default_limit_is_16000_characters(self):
        fed = self._fed_back("b" * 20000)
        assert fed.startswith("b" * 16000)
        assert "b" * 16001 not in fed
        assert "[truncated: 4000 of 20000 characters omitted]" in fed

    def test_a_large_structured_result_becomes_bounded_text(self, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_TOOL_RESULT_MAX_CHARS", "50")
        fed = self._fed_back({"rows": list(range(500))})
        assert isinstance(fed, str)
        assert "[truncated:" in fed
        assert len(fed) < 150

    def test_a_small_structured_result_keeps_its_shape(self):
        assert self._fed_back({"ok": True}) == {"ok": True}

    def test_the_limit_is_read_at_call_time(self, monkeypatch):
        assert self._fed_back("c" * 30) == "c" * 30
        monkeypatch.setenv("SUPERVISOR_TOOL_RESULT_MAX_CHARS", "5")
        assert "[truncated:" in self._fed_back("c" * 30)


class TestSupervisorRoundsMetric:
    def test_completion_emits_the_rounds_used(self, world):
        world["bedrock"].converse.return_value = _converse_response(text="all done")
        row = _row(rounds=Decimal(4))
        index.orchestrate(orchestration=row)
        assert _rounds_metric_values(world["metric"]) == [5.0]

    def test_a_cap_failure_emits_the_rounds_used(self, world, monkeypatch):
        monkeypatch.setenv("SUPERVISOR_MAX_ROUNDS", "3")
        index.orchestrate(orchestration=_row(rounds=3))
        assert _rounds_metric_values(world["metric"]) == [3.0]

    def test_a_round_that_dispatches_is_not_the_end(self, world):
        index.orchestrate(orchestration=_row(rounds=0))
        assert _rounds_metric_values(world["metric"]) == []

    def test_the_metric_name_is_pinned(self):
        assert index.METRIC_SUPERVISOR_ROUNDS == "SupervisorRounds"
