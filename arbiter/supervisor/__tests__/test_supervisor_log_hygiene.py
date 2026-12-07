"""The supervisor's log carries metadata, never the orchestration conversation (CIT-717).

The supervisor used to print the whole conversation before every Converse call,
and the model reply, each toolUse, the tool input and the text answer after it.
That put user text, tool output and model output in the CloudWatch log group of
the supervisor Lambda. Contract under test:

  - A run whose user message, tool result and model reply hold a marker string
    writes the marker to neither stdout nor ``logging``.
  - The same holds for the dispatch payload, the task.request event, the text
    published back to the caller and a refused response.
  - A metadata line is written for each Converse call: orchestration id,
    round, message count, total characters, roles and tool names.
  - A guard fails when a ``print`` or ``logger`` call in ``arbiter/supervisor``
    passes conversation content again.
"""
from __future__ import annotations

import ast
import json
import logging
import os
import sys
import traceback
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


ORG = "org-hygiene-test"
ORCH_ID = "orch-hygiene-1"
MARKER = "SECRET-MARKER"
USER_MARKER = f"{MARKER}-user-message"
TOOL_RESULT_MARKER = f"{MARKER}-tool-result"
REPLY_MARKER = f"{MARKER}-model-reply"
TOOL_INPUT_MARKER = f"{MARKER}-tool-input"
TASK_MARKER = f"{MARKER}-task"

SUPERVISOR_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))


def _row():
    return {
        "orchestrationId": ORCH_ID,
        "instance": 1,
        "orgId": ORG,
        "runId": "run-1",
        "callback": {"type": "eventbridge"},
        "conversation": [
            {"role": "user", "content": [{"text": USER_MARKER}]},
            {
                "role": "assistant",
                "content": [
                    {"toolUse": {"toolUseId": "use-0", "name": "worker", "input": {"q": "x"}}}
                ],
            },
            {
                "role": "user",
                "content": [
                    {
                        "toolResult": {
                            "toolUseId": "use-0",
                            "content": [{"json": {"data": TOOL_RESULT_MARKER}}],
                        }
                    }
                ],
            },
        ],
    }


def _text_reply():
    return {
        "output": {"message": {"role": "assistant", "content": [{"text": REPLY_MARKER}]}},
        "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2},
        "ResponseMetadata": {"RequestId": "req-abc"},
    }


def _tool_reply():
    return {
        "output": {
            "message": {
                "role": "assistant",
                "content": [
                    {"text": REPLY_MARKER},
                    {
                        "toolUse": {
                            "toolUseId": "use-9",
                            "name": "worker",
                            "input": {"q": TOOL_INPUT_MARKER},
                        }
                    },
                ],
            }
        },
        "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2},
    }


@pytest.fixture
def world():
    breaker = MagicMock()
    breaker.call.side_effect = lambda fn, **kw: fn(**kw)
    bedrock = MagicMock()
    agents = {
        "agents": [
            {
                "name": "worker",
                "description": "d",
                "inputSchema": {},
                "action": {"type": "sqs", "target": "https://sqs.example/queue"},
            }
        ]
    }
    sqs = MagicMock()
    sqs.send_message.return_value = {"MessageId": "msg-1"}
    with patch.object(index, "events_client") as events, \
            patch.object(index, "bedrock", bedrock), \
            patch.object(index, "sqs", sqs), \
            patch.object(index, "bedrock_circuit_breaker", breaker), \
            patch.object(index, "save_orchestration"), \
            patch.object(index, "load_config_from_dynamodb", return_value=agents), \
            patch.object(index, "create_agent_specs", return_value=[{"toolSpec": {"name": "worker"}}]), \
            patch.object(index, "governed_process_agent_call",
                         side_effect=lambda cfg, orch, name, inp, use_id, **kw:
                         index.process_agent_call(cfg, orch, name, inp, use_id)), \
            patch.object(index, "create_workflow_tracking_record", return_value="req-1"), \
            patch.object(index, "_emit_supervisor_approval_metric"), \
            patch.object(index, "EVENT_BUS_NAME", "fake-bus"):
        yield {"bedrock": bedrock, "events": events, "sqs": sqs}


def _everything_logged(capsys, caplog):
    captured = capsys.readouterr()
    return captured.out + captured.err + caplog.text


def _json_lines(text):
    out = []
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("{"):
            try:
                out.append(json.loads(line))
            except ValueError:
                continue
    return out


class TestNoConversationInTheLog:
    def test_text_answer_run_logs_no_marker(self, world, capsys, caplog):
        caplog.set_level(logging.DEBUG)
        world["bedrock"].converse.return_value = _text_reply()
        index.orchestrate(orchestration=_row())
        logged = _everything_logged(capsys, caplog)
        assert MARKER not in logged

    def test_tool_dispatch_run_logs_no_marker(self, world, capsys, caplog):
        caplog.set_level(logging.DEBUG)
        world["bedrock"].converse.return_value = _tool_reply()
        index.orchestrate(orchestration=_row())
        # the tool input really was dispatched, so the sites that handle it ran
        world["sqs"].send_message.assert_called_once()
        assert TOOL_INPUT_MARKER in world["sqs"].send_message.call_args.kwargs["MessageBody"]
        logged = _everything_logged(capsys, caplog)
        assert MARKER not in logged

    def test_text_answer_is_still_published_to_the_caller(self, world):
        world["bedrock"].converse.return_value = _text_reply()
        index.orchestrate(orchestration=_row())
        details = [
            json.loads(e["Detail"])
            for call in world["events"].put_events.call_args_list
            for e in call.kwargs["Entries"]
            if e["DetailType"] == "task.response"
        ]
        assert [d["message"] for d in details] == [REPLY_MARKER]

    def test_task_request_event_is_not_logged(self, capsys, caplog):
        caplog.set_level(logging.DEBUG)
        event = {"source": "task.request", "detail": {"task": TASK_MARKER, "orgId": ORG}}
        with patch.object(index, "orchestrate"):
            index.handler(event, {})
        assert MARKER not in _everything_logged(capsys, caplog)

    def test_refused_task_request_does_not_log_the_task(self, capsys, caplog):
        caplog.set_level(logging.DEBUG)
        event = {"source": "task.request", "detail": {"task": TASK_MARKER}}
        with patch.object(index, "orchestrate") as orch:
            index.handler(event, {})
        orch.assert_not_called()
        assert MARKER not in _everything_logged(capsys, caplog)

    def test_refused_response_does_not_log_the_message(self, capsys, caplog):
        caplog.set_level(logging.DEBUG)
        index.send_response(REPLY_MARKER, callback={"type": "eventbridge"}, org_id="")
        assert MARKER not in _everything_logged(capsys, caplog)

    def test_response_without_callback_does_not_log_the_message(self, world, capsys, caplog):
        caplog.set_level(logging.DEBUG)
        index.send_response(REPLY_MARKER, callback=None, org_id=ORG)
        assert MARKER not in _everything_logged(capsys, caplog)

    def test_eventbridge_callback_does_not_log_the_message(self, world, capsys, caplog):
        caplog.set_level(logging.DEBUG)
        index.send_response(REPLY_MARKER, callback={"type": "eventbridge"}, org_id=ORG)
        assert MARKER not in _everything_logged(capsys, caplog)

    def test_failure_log_keeps_error_class_and_message(self, world, capsys, caplog):
        caplog.set_level(logging.DEBUG)
        world["bedrock"].converse.side_effect = RuntimeError("bedrock down")
        with pytest.raises(RuntimeError):
            index.orchestrate(orchestration=_row())
        # the failure path (used for cap failures) keeps the operator fields
        index._report_orchestration_failure(_row(), ValueError("round limit hit"))
        logged = _everything_logged(capsys, caplog)
        assert "ValueError" in logged and "round limit hit" in logged
        assert ORCH_ID in logged


class TestReraisedErrorIsBounded:
    """The Lambda runtime logs an unhandled exception in full, so the
    exception that leaves orchestrate() must not carry more than the cut text."""

    def test_long_error_tail_is_in_neither_logs_nor_raised_exception(self, world, capsys, caplog):
        caplog.set_level(logging.DEBUG)
        world["bedrock"].converse.side_effect = ValueError(
            "x" * (index.FAILURE_MESSAGE_MAX_CHARS + 100) + USER_MARKER
        )
        with pytest.raises(Exception) as raised:
            index.orchestrate(orchestration=_row())
        assert MARKER not in _everything_logged(capsys, caplog)
        assert MARKER not in str(raised.value)
        assert MARKER not in "".join(traceback.format_exception(raised.value))

    def test_raised_exception_names_the_original_class_and_orchestration_is_logged(
        self, world, capsys, caplog
    ):
        caplog.set_level(logging.DEBUG)
        world["bedrock"].converse.side_effect = ValueError("bedrock refused the request")
        with pytest.raises(Exception) as raised:
            index.orchestrate(orchestration=_row())
        assert "ValueError" in str(raised.value)
        assert "bedrock refused the request" in str(raised.value)
        assert ORCH_ID in _everything_logged(capsys, caplog)

    def test_raised_error_text_is_cut_to_the_failure_limit(self, world):
        world["bedrock"].converse.side_effect = ValueError("y" * 5000)
        with pytest.raises(Exception) as raised:
            index.orchestrate(orchestration=_row())
        assert len(str(raised.value)) < index.FAILURE_MESSAGE_MAX_CHARS + 100


class TestMetadataLine:
    def _line(self, capsys):
        lines = [
            j for j in _json_lines(capsys.readouterr().out)
            if j.get("action") == "bedrock_call"
        ]
        assert len(lines) == 1
        return lines[0]

    def test_a_metadata_line_is_written_before_the_converse_call(self, world, capsys):
        world["bedrock"].converse.return_value = _text_reply()
        index.orchestrate(orchestration=_row())
        line = self._line(capsys)
        assert line["orchestrationId"] == ORCH_ID
        assert line["round"] == 1
        assert line["messageCount"] == 3
        assert line["roles"] == {"user": 2, "assistant": 1}
        assert line["toolNames"] == ["worker"]
        assert isinstance(line["totalChars"], int) and line["totalChars"] > 0

    def test_the_metadata_line_holds_only_expected_keys(self, world, capsys):
        world["bedrock"].converse.return_value = _text_reply()
        index.orchestrate(orchestration=_row())
        line = self._line(capsys)
        assert set(line) == {
            "level", "component", "action", "orchestrationId", "round",
            "messageCount", "totalChars", "roles", "toolNames",
        }

    def test_the_reply_is_logged_as_counts_and_a_latency(self, world, capsys):
        world["bedrock"].converse.return_value = _tool_reply()
        index.orchestrate(orchestration=_row())
        lines = [
            j for j in _json_lines(capsys.readouterr().out)
            if j.get("action") == "bedrock_response"
        ]
        assert len(lines) == 1
        line = lines[0]
        assert line["orchestrationId"] == ORCH_ID
        assert line["round"] == 1
        assert line["toolNames"] == ["worker"]
        assert line["textBlocks"] == 1
        assert line["textChars"] == len(REPLY_MARKER)
        assert isinstance(line["latencyMs"], int)
        assert "stopReason" in line


# ---------------------------------------------------------------------------
# Guard: no print/logger call in arbiter/supervisor passes conversation content.
# ---------------------------------------------------------------------------

# Names that hold conversation, model output, tool input/output, or the task.
_CONTENT_NAMES = frozenset({
    "conversation", "messages", "message", "output_message", "response",
    "content", "tool_use", "result", "results", "text_response", "payload",
    "agent_input", "event", "orchestration", "agent_configs", "agent_specs",
    "task_details", "callback", "initial_message", "row", "detail",
    "tool_result", "agent_config", "agents_config",
})
# Constant keys that may be read off those names: ids and state, no content.
_SAFE_KEYS = frozenset({
    "orchestrationId", "orchestration_id", "orgId", "runId", "source", "id",
    "detail-type", "type", "MessageId", "stalledAt", "node", "roundCount",
    "appId", "name", "requestId", "request_id", "toolUseId", "stopReason", "modelOverride",
})
# Helpers that reduce their argument to counts, names and ids.
_REDUCERS = frozenset({"len", "isinstance", "_conversation_stats", "_message_stats"})
_LOG_METHODS = frozenset({"debug", "info", "warning", "error", "exception", "critical", "log"})


def _is_log_call(node: ast.Call) -> bool:
    func = node.func
    if isinstance(func, ast.Name) and func.id == "print":
        return True
    return (
        isinstance(func, ast.Attribute)
        and isinstance(func.value, ast.Name)
        and func.value.id in {"logger", "logging", "log"}
        and func.attr in _LOG_METHODS
    )


def _safe_uses(arg: ast.AST) -> set[int]:
    """ids of Name nodes that are used in a way that cannot carry content."""
    safe: set[int] = set()
    for node in ast.walk(arg):
        # len(x) and the metadata helpers
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in _REDUCERS:
            for a in node.args:
                for n in ast.walk(a):
                    if isinstance(n, ast.Name):
                        safe.add(id(n))
        # x.get('safe-key') / x['safe-key']
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "get"
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and node.args[0].value in _SAFE_KEYS
        ):
            safe.update(id(n) for n in ast.walk(node.func.value) if isinstance(n, ast.Name))
        if (
            isinstance(node, ast.Subscript)
            and isinstance(node.slice, ast.Constant)
            and node.slice.value in _SAFE_KEYS
        ):
            safe.update(id(n) for n in ast.walk(node.value) if isinstance(n, ast.Name))
    return safe


def find_content_log_calls(source: str) -> list[tuple[int, str]]:
    """Return (line, name) for each log call that passes a content-bearing name."""
    found = []
    for node in ast.walk(ast.parse(source)):
        if not (isinstance(node, ast.Call) and _is_log_call(node)):
            continue
        args = list(node.args) + [k.value for k in node.keywords]
        for arg in args:
            safe = _safe_uses(arg)
            for n in ast.walk(arg):
                if isinstance(n, ast.Name) and n.id in _CONTENT_NAMES and id(n) not in safe:
                    found.append((node.lineno, n.id))
    return sorted(set(found))


def _supervisor_sources():
    for name in sorted(os.listdir(SUPERVISOR_DIR)):
        if name.endswith(".py"):
            yield name, os.path.join(SUPERVISOR_DIR, name)


class TestLogCallGuard:
    def test_detector_flags_the_original_conversation_print(self):
        src = (
            "import json\n"
            "def f(orchestration):\n"
            "    print(f\"Calling Bedrock with conversation: {json.dumps(orchestration['conversation'], default=str)}\")\n"
        )
        assert find_content_log_calls(src) == [(3, "orchestration")]

    def test_detector_flags_a_logger_call_with_model_output(self):
        src = "def f(response):\n    logger.info('r=%s', response)\n"
        assert find_content_log_calls(src) == [(2, "response")]

    def test_detector_flags_a_print_of_the_tool_input(self):
        src = "def f(payload):\n    print(f'Payload: {payload}')\n"
        assert find_content_log_calls(src) == [(2, "payload")]

    def test_detector_allows_ids_and_lengths(self):
        src = (
            "def f(orchestration, message, event):\n"
            "    logger.error('x %s %d %s', orchestration.get('orchestrationId'), len(message), event.get('source'))\n"
            "    print(orchestration['orgId'])\n"
        )
        assert find_content_log_calls(src) == []

    def test_detector_ignores_calls_that_are_not_logging(self):
        src = "def f(response):\n    return json.dumps(response)\n"
        assert find_content_log_calls(src) == []

    @pytest.mark.parametrize("name,path", list(_supervisor_sources()))
    def test_no_log_call_passes_conversation_content(self, name, path):
        with open(path, encoding="utf-8") as fh:
            offenders = find_content_log_calls(fh.read())
        assert offenders == [], f"{name}: log call passes content at (line, name) {offenders}"
