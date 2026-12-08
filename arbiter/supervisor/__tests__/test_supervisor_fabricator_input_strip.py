"""CIT-681: the Supervisor's model cannot supply a Project to the fabricator.

The fabricator reads ``projectId``, ``project_id``, ``agentId``, ``recordId``,
``agent_id`` and ``grandfathered`` from ``agent_input``. The Supervisor
forwards the model's tool input as ``agent_input``, so the model could supply a
Project id (or ``grandfathered``) the orchestration never had. For the
fabricator ``process_agent_call`` drops those keys before it builds the
dispatch payload.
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

STRIPPED = ("projectId", "project_id", "agentId", "recordId", "agent_id", "grandfathered")

_AGENTS_CONFIG = {
    "agents": [
        {"name": "fabricator", "action": {"type": "sqs", "target": "https://sqs.fake/fab"}},
        {"name": "agent-a", "action": {"type": "sqs", "target": "https://sqs.fake/a"}},
    ]
}
_ORCH = {"orchestrationId": "orch-1", "orgId": "org-a", "conversation": []}


def _dispatch(agent_name: str, agent_input):
    sqs = MagicMock()
    sqs.send_message.return_value = {"MessageId": "m-1"}
    with patch.object(supervisor_mod, "sqs", sqs), patch.object(
        supervisor_mod, "EVENT_BUS_NAME", ""
    ):
        supervisor_mod.process_agent_call(
            _AGENTS_CONFIG, _ORCH, agent_name, agent_input, "use-1"
        )
    sqs.send_message.assert_called_once()
    return json.loads(sqs.send_message.call_args.kwargs["MessageBody"])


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


def test_fabricator_dispatch_drops_project_and_grandfathered_keys() -> None:
    payload = _dispatch("fabricator", _model_input())
    assert payload["agent_input"] == {"taskDetails": "make an agent"}


@pytest.mark.parametrize("key", STRIPPED)
def test_fabricator_dispatch_drops_each_key(key: str) -> None:
    payload = _dispatch("fabricator", {"taskDetails": "t", key: "x"})
    assert key not in payload["agent_input"]
    assert payload["agent_input"]["taskDetails"] == "t"


def test_the_callers_input_dict_is_not_mutated() -> None:
    model_input = _model_input()
    _dispatch("fabricator", model_input)
    assert model_input == _model_input()


def test_other_agents_keep_their_input_unchanged() -> None:
    payload = _dispatch("agent-a", _model_input())
    assert payload["agent_input"] == _model_input()


def test_a_non_dict_fabricator_input_is_forwarded_unchanged() -> None:
    payload = _dispatch("fabricator", "free text")
    assert payload["agent_input"] == "free text"
