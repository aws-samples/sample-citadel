"""The intake fabrication request carries its Project id (CIT-681, CIT-714).

The intake session id is the Project id (agent-message-handler.ts uses the
projectId as the AgentCore session id). The fabricator's design-assessment
gate reads ``agent_input.projectId``, so every request the intake path sends,
first send and retry alike, must carry the session id there.

Run with:
    .venv-arbiter-test/bin/python -m pytest \
        service/agent_intake_single/tests/test_fabricate_project_id.py -q
from the repo root.
"""
import json
import os
import sys
from unittest import mock

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("FABRICATOR_QUEUE_URL", "https://sqs.fake/queue")

import tools.fabricate as fab


@pytest.fixture
def fab_env(monkeypatch):
    monkeypatch.setattr(fab, "sqs", mock.MagicMock())
    monkeypatch.setattr(fab, "FABRICATOR_QUEUE_URL", "https://sqs.fake/queue")
    monkeypatch.setattr(fab, "FABRICATION_JOBS_TABLE", None)
    monkeypatch.setattr(fab, "_write_pending_fabrication_status", lambda *a, **k: None)
    monkeypatch.setattr(fab, "_resolve_session_organization", lambda session_id: "org-1")
    return fab


def _sent_bodies():
    return [
        json.loads(c.kwargs["MessageBody"])
        for c in fab.sqs.send_message.call_args_list
    ]


def test_first_send_carries_session_id_as_project_id(fab_env):
    fab._send_to_fabricator("sess-1", {"name": "AgentA", "spec": "spec-a"})

    body = _sent_bodies()[0]
    assert body["agent_input"]["projectId"] == "sess-1"


def test_project_id_is_the_session_id_not_the_agent_name(fab_env):
    fab._send_to_fabricator("sess-2", {"name": "AgentB", "spec": "spec-b"})

    body = _sent_bodies()[0]
    assert body["agent_input"]["projectId"] == "sess-2"
    assert body["agent_input"]["projectId"] != body["agent_use_id"]


def test_task_details_and_orchestration_id_are_unchanged(fab_env):
    fab._send_to_fabricator("sess-3", {"name": "AgentC", "spec": "spec-c"})

    body = _sent_bodies()[0]
    assert body["orchestration_id"] == "sess-3"
    assert body["agent_input"]["taskDetails"] == (
        "Create an agent with the following specification:\n\nspec-c"
    )


def test_retry_send_carries_session_id_as_project_id(fab_env, monkeypatch):
    table = mock.MagicMock()
    ddb = mock.MagicMock()
    ddb.Table.return_value = table
    monkeypatch.setattr(fab, "dynamodb", ddb)
    monkeypatch.setattr(fab, "FABRICATION_JOBS_TABLE", "jobs-test")
    monkeypatch.setattr(
        fab,
        "s3_get",
        lambda key: "# Fabrication Plan\n\n## Agents to Build\n\n### AgentD\nspec: agent-d\n",
    )
    table.query.return_value = {
        "Items": [
            {
                "orchestrationId": "sess-4",
                "agentUseId": "AgentD",
                "agentName": "AgentD",
                "status": "FAILED",
                "updatedAt": "2026-07-19T04:31:03.885692Z",
            },
        ],
    }
    monkeypatch.setattr(fab.request_context, "current_session_id", lambda: "sess-4")

    result = json.loads(fab.retry_failed_fabrication())

    assert result["ok"] is True
    body = _sent_bodies()[0]
    assert body["agent_input"]["projectId"] == "sess-4"
