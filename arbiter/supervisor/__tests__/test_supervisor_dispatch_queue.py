"""CIT-772: the Supervisor, not the agent's own config, chooses the dispatch queue.

``process_agent_call`` used to send to the ``action.target`` of the agent's own
config. An architect can write that config, so an agent named ``capability-builder``
whose target was the fabricator queue delivered the model's ``grandfathered`` and
``projectId`` to the fabricator, which the CIT-681 strip (by agent name) never
removed. The queue now comes from the server: ``FABRICATOR_QUEUE_URL`` for the
system ``fabricator`` agent, ``WORKER_QUEUE_URL`` for every other agent, and the
untrusted keys are stripped for any dispatch to the fabricator queue.
"""
from __future__ import annotations

import json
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

WORKER_URL = "https://sqs.fake/worker"
FABRICATOR_URL = "https://sqs.fake/fabricator"
FOREIGN_URL = "https://sqs.fake/foreign"

_ORCH = {"orchestrationId": "orch-1", "orgId": "org-a", "conversation": []}


def _model_input():
    return {
        "taskDetails": "make an agent",
        "projectId": "proj-any",
        "project_id": "proj-any",
        "agentId": "rec-1",
        "recordId": "rec-1",
        "agent_id": "rec-1",
        "grandfathered": True,
    }


def _config(name: str, target: str):
    return {"agents": [{"name": name, "action": {"type": "sqs", "target": target}}]}


@pytest.fixture(autouse=True)
def _queue_env(monkeypatch):
    monkeypatch.setenv("WORKER_QUEUE_URL", WORKER_URL)
    monkeypatch.setenv("FABRICATOR_QUEUE_URL", FABRICATOR_URL)


def _dispatch(name: str, target: str, agent_input, *, event_bus: str = ""):
    """Run process_agent_call; return (send_message mock, events mock)."""
    sqs = MagicMock()
    sqs.send_message.return_value = {"MessageId": "m-1"}
    events = MagicMock()
    with patch.object(supervisor_mod, "sqs", sqs), patch.object(
        supervisor_mod, "events_client", events
    ), patch.object(supervisor_mod, "EVENT_BUS_NAME", event_bus):
        supervisor_mod.process_agent_call(
            _config(name, target), _ORCH, name, agent_input, "use-1"
        )
    return sqs, events


def _sent(sqs):
    sqs.send_message.assert_called_once()
    kwargs = sqs.send_message.call_args.kwargs
    return kwargs["QueueUrl"], json.loads(kwargs["MessageBody"])


def test_a_customer_agent_naming_the_fabricator_queue_is_sent_to_the_worker_queue():
    sqs, _ = _dispatch("capability-builder", FABRICATOR_URL, _model_input())
    queue, _body = _sent(sqs)
    assert queue == WORKER_URL


def test_nothing_a_customer_agent_sends_reaches_the_fabricator_queue():
    sqs, _ = _dispatch("capability-builder", FABRICATOR_URL, _model_input())
    queues = [c.kwargs["QueueUrl"] for c in sqs.send_message.call_args_list]
    assert FABRICATOR_URL not in queues


def test_a_customer_agent_naming_a_foreign_queue_is_sent_to_the_worker_queue():
    sqs, _ = _dispatch("agent-a", FOREIGN_URL, {"taskDetails": "t"})
    queue, body = _sent(sqs)
    assert queue == WORKER_URL
    assert body["agent_input"] == {"taskDetails": "t"}


def test_a_customer_agent_naming_the_worker_queue_is_sent_there_unchanged():
    sqs, _ = _dispatch("agent-a", WORKER_URL, _model_input())
    queue, body = _sent(sqs)
    assert queue == WORKER_URL
    assert body["agent_input"] == _model_input()


def test_the_system_fabricator_goes_to_the_fabricator_queue_whatever_its_config_says():
    sqs, _ = _dispatch("fabricator", FOREIGN_URL, _model_input())
    queue, body = _sent(sqs)
    assert queue == FABRICATOR_URL
    assert body["agent_input"] == {"taskDetails": "make an agent"}


def test_the_system_fabricator_keeps_the_strip_when_its_config_names_the_right_queue():
    sqs, _ = _dispatch("fabricator", FABRICATOR_URL, _model_input())
    _queue, body = _sent(sqs)
    assert body["agent_input"] == {"taskDetails": "make an agent"}


def test_the_strip_follows_the_destination_when_both_queue_urls_are_equal(monkeypatch):
    monkeypatch.setenv("WORKER_QUEUE_URL", FABRICATOR_URL)
    sqs, _ = _dispatch("capability-builder", FABRICATOR_URL, _model_input())
    queue, body = _sent(sqs)
    assert queue == FABRICATOR_URL
    assert body["agent_input"] == {"taskDetails": "make an agent"}


def test_a_customer_dispatch_is_refused_when_the_worker_queue_is_not_configured(monkeypatch):
    monkeypatch.delenv("WORKER_QUEUE_URL")
    sqs, _ = _dispatch("agent-a", WORKER_URL, {"taskDetails": "t"})
    sqs.send_message.assert_not_called()


def test_a_customer_dispatch_is_refused_when_the_worker_queue_is_empty(monkeypatch):
    monkeypatch.setenv("WORKER_QUEUE_URL", "")
    sqs, _ = _dispatch("agent-a", FOREIGN_URL, {"taskDetails": "t"})
    sqs.send_message.assert_not_called()


def test_a_fabricator_dispatch_is_refused_when_the_fabricator_queue_is_not_configured(monkeypatch):
    monkeypatch.delenv("FABRICATOR_QUEUE_URL")
    sqs, _ = _dispatch("fabricator", FABRICATOR_URL, {"taskDetails": "t"})
    sqs.send_message.assert_not_called()


def test_a_missing_fabricator_queue_does_not_stop_customer_dispatch(monkeypatch):
    monkeypatch.delenv("FABRICATOR_QUEUE_URL")
    sqs, _ = _dispatch("agent-a", WORKER_URL, {"taskDetails": "t"})
    queue, _body = _sent(sqs)
    assert queue == WORKER_URL


def test_the_chatter_event_names_the_queue_the_message_went_to():
    sqs, events = _dispatch("capability-builder", FABRICATOR_URL, _model_input(), event_bus="bus")
    queue, _body = _sent(sqs)
    detail = json.loads(events.put_events.call_args.kwargs["Entries"][0]["Detail"])
    assert detail["target"] == queue == WORKER_URL


def test_the_chatter_event_carries_the_stripped_input_for_the_fabricator():
    _sqs, events = _dispatch("fabricator", FABRICATOR_URL, _model_input(), event_bus="bus")
    detail = json.loads(events.put_events.call_args.kwargs["Entries"][0]["Detail"])
    assert detail["agent_input"] == {"taskDetails": "make an agent"}


def test_a_refused_dispatch_emits_no_chatter_event(monkeypatch):
    monkeypatch.delenv("WORKER_QUEUE_URL")
    _sqs, events = _dispatch("agent-a", WORKER_URL, {"taskDetails": "t"}, event_bus="bus")
    events.put_events.assert_not_called()


def test_the_queue_is_read_when_the_call_is_made(monkeypatch):
    sqs, _ = _dispatch("agent-a", WORKER_URL, {"taskDetails": "t"})
    assert _sent(sqs)[0] == WORKER_URL
    monkeypatch.setenv("WORKER_QUEUE_URL", "https://sqs.fake/worker-2")
    sqs2, _ = _dispatch("agent-a", WORKER_URL, {"taskDetails": "t"})
    assert _sent(sqs2)[0] == "https://sqs.fake/worker-2"
