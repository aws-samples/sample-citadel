"""CIT-868: the Supervisor dispatch names the agent record it gated.

The Supervisor gates one agent record (the release gate keys on the record's
``agentId``, the approval gate reads the same item) but the dispatch payload
carried only ``node: <agent name>``. The worker loads by that name, so two
records whose names collide (a config ``name`` is the agent author's own text)
let the worker run a record the Supervisor never gated. The payload now also
carries ``agentRecordId``: the ``agentId`` of the entry the gates used.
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

_ORCH = {"orchestrationId": "orch-1", "orgId": "org-a", "conversation": []}


@pytest.fixture(autouse=True)
def _queue_env(monkeypatch):
    monkeypatch.setenv("WORKER_QUEUE_URL", WORKER_URL)
    monkeypatch.setenv("FABRICATOR_QUEUE_URL", FABRICATOR_URL)


def _agent(name, agent_id, **extra):
    entry = {"name": name, "action": {"type": "sqs", "target": WORKER_URL}}
    if agent_id is not None:
        entry["agentId"] = agent_id
    entry.update(extra)
    return entry


def _dispatch(agents, name):
    sqs = MagicMock()
    sqs.send_message.return_value = {"MessageId": "m-1"}
    with patch.object(supervisor_mod, "sqs", sqs), patch.object(
        supervisor_mod, "events_client", MagicMock()
    ), patch.object(supervisor_mod, "EVENT_BUS_NAME", ""):
        supervisor_mod.process_agent_call(
            {"agents": agents}, _ORCH, name, {"taskDetails": "t"}, "use-1"
        )
    sqs.send_message.assert_called_once()
    return json.loads(sqs.send_message.call_args.kwargs["MessageBody"])


def test_the_payload_carries_the_agent_id_of_the_gated_record():
    body = _dispatch([_agent("agent-a", "rec-a")], "agent-a")

    assert body["agentRecordId"] == "rec-a"
    assert body["node"] == "agent-a"


def test_a_name_that_equals_another_records_id_still_carries_the_gated_records_id():
    # Record A names itself like record B's id. The gates evaluate the entry
    # that matches the name (A); the payload must say A, not B.
    agents = [_agent("rec-b", "rec-a"), _agent("agent-b", "rec-b")]

    body = _dispatch(agents, "rec-b")

    assert body["node"] == "rec-b"
    assert body["agentRecordId"] == "rec-a"


def test_the_id_is_the_one_of_the_first_entry_with_the_name_like_the_gates_use():
    agents = [_agent("dup", "rec-first"), _agent("dup", "rec-second")]

    body = _dispatch(agents, "dup")

    assert body["agentRecordId"] == "rec-first"


@pytest.mark.parametrize("missing", [None, "", 7])
def test_a_row_without_a_usable_agent_id_sends_no_key(missing):
    agents = [_agent("agent-a", None)]
    if missing is not None:
        agents[0]["agentId"] = missing

    body = _dispatch(agents, "agent-a")

    assert "agentRecordId" not in body


def test_the_fabricator_dispatch_carries_the_id_too():
    agents = [
        {
            "name": "fabricator",
            "agentId": "rec-fab",
            "action": {"type": "sqs", "target": FABRICATOR_URL},
        }
    ]

    body = _dispatch(agents, "fabricator")

    assert body["agentRecordId"] == "rec-fab"


def test_the_rest_of_the_payload_is_unchanged():
    body = _dispatch([_agent("agent-a", "rec-a")], "agent-a")

    assert set(body) == {
        "agent_input",
        "orchestration_id",
        "agent_use_id",
        "node",
        "orgId",
        "agentRecordId",
    }
