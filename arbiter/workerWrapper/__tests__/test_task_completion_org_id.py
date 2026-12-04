"""
CIT-580 - the worker's ``task.completion`` usage event carries ``orgId``.

The cost-ledger writer keys every row on ``ORG#<orgId>``. Before this change
the standalone-task Detail carried no org, so the spend of every standalone
worker task landed under ``ORG#UNKNOWN``. The worker now stamps the org it
already holds: the dispatch payload's server-derived ``orgId``, else the org of
the agent row it loaded. A platform sentinel org is never stamped, because a
ledger row filed under a shared sentinel would belong to no tenant.
"""

import json
import os
import sys
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-table")
os.environ.setdefault("AGENT_BUCKET_NAME", "fake-bucket")
os.environ.setdefault("COMPLETION_BUS_NAME", "fake-bus")
os.environ.setdefault("CREDENTIAL_VENDER_FUNCTION", "")

import index


def _agent_row(org_id=None):
    row = {
        "agentId": "agent1",
        "config": json.dumps(
            {
                "tools": ["safe_tool"],
                "filename": "agent.zip",
                "description": "test agent",
                "credentialMode": "none",
            }
        ),
    }
    if org_id is not None:
        row["orgId"] = org_id
    return row


def _event(**extra):
    event = {
        "orchestration_id": "orch-1",
        "agent_use_id": "use-1",
        "agent_input": {"x": 1},
        "node": "agent1",
    }
    event.update(extra)
    return event


def _run_process_event(event, agent_row):
    with patch.object(
        index, "load_config_from_dynamodb", return_value=agent_row
    ), patch.object(index, "get_scoped_credentials", return_value={}), patch.object(
        index, "load_file_from_s3_into_tmp"
    ), patch.object(
        index, "run_agent_in_subprocess", return_value="ok"
    ), patch.object(
        index, "post_task_complete"
    ) as mock_post, patch.object(
        # CIT-578: the dispatch gate refuses an agent that declares tools when
        # TOOLS_CONFIG_TABLE is unset; this test is about org stamping, so give
        # the gate a table and an empty, successful strict read.
        index, "TOOLS_CONFIG_TABLE", "fake-tools-table"
    ), patch.object(index, "load_tool_configs", return_value=[]):
        index.process_event(event, {})
    return mock_post


def _published_detail(**kwargs):
    events = MagicMock()
    events.put_events.return_value = {"FailedEntryCount": 0}
    with patch.dict("os.environ", {"COMPLETION_BUS_NAME": "bus"}), patch(
        "boto3.client", return_value=events
    ):
        index.post_task_complete("resp", "use-1", "agent1", "orch-1", **kwargs)
    entry = events.put_events.call_args.kwargs["Entries"][0]
    return json.loads(entry["Detail"])


class TestPostTaskCompleteOrgId:
    def test_detail_carries_org_id_when_given(self):
        detail = _published_detail(usage=[], org_id="org-1")
        assert detail["orgId"] == "org-1"

    def test_detail_omits_org_id_when_not_given(self):
        detail = _published_detail(usage=[])
        assert "orgId" not in detail

    def test_detail_omits_org_id_when_empty(self):
        detail = _published_detail(usage=[], org_id="")
        assert "orgId" not in detail

    def test_existing_detail_keys_are_unchanged(self):
        detail = _published_detail(usage=[], org_id="org-1")
        assert detail["orchestration_id"] == "orch-1"
        assert detail["agent_use_id"] == "use-1"
        assert detail["node"] == "agent1"
        assert detail["usage"] == []


class TestProcessEventStampsOrg:
    def test_dispatch_payload_org_is_stamped(self):
        mock_post = _run_process_event(_event(orgId="org-1"), _agent_row("org-1"))
        assert mock_post.call_args.kwargs["org_id"] == "org-1"

    def test_agent_row_org_is_stamped_when_dispatch_carries_none(self):
        mock_post = _run_process_event(_event(), _agent_row("org-from-agent"))
        assert mock_post.call_args.kwargs["org_id"] == "org-from-agent"

    def test_dispatch_org_wins_over_agent_row_org(self):
        mock_post = _run_process_event(
            _event(orgId="org-dispatch"), _agent_row("org-dispatch")
        )
        assert mock_post.call_args.kwargs["org_id"] == "org-dispatch"

    def test_platform_sentinel_agent_org_is_not_stamped(self):
        mock_post = _run_process_event(_event(), _agent_row("All Organizations"))
        assert not mock_post.call_args.kwargs.get("org_id")

    def test_no_org_anywhere_stamps_nothing(self):
        mock_post = _run_process_event(_event(), _agent_row())
        assert not mock_post.call_args.kwargs.get("org_id")
