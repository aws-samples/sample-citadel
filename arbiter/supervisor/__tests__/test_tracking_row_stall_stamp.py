"""CIT-563: tracking rows carry what the supervisor watchdog needs.

The WORKER_STATE_TABLE tracking row (one per dispatch round) used to hold only
``requestId``, one boolean per node and the ``data`` map. A worker message that
dead-lettered, or a ``task.completion`` that never arrived, left that row open
forever and nothing could age it or find the orchestration it belongs to.

Contract under test:
  - a new row is stamped with ``createdAt`` (epoch seconds), ``ttl``
    (``createdAt`` + the tracking TTL) and, when the caller knows it,
    ``orchestrationId``;
  - those three attribute names are reserved, so an agent can never shadow them
    (a node flag overwritten by a number would read as "complete");
  - the completeness check in ``update_workflow_tracking`` ignores the stamps;
  - ``invoke_agents_from_conversation`` passes the orchestration id through;
  - a ``task.completion`` for an orchestration the watchdog already failed does
    not resume it (no second, contradictory response).
"""

from __future__ import annotations

import os
import sys
import time
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-table")
os.environ.setdefault("EVENT_BUS_NAME", "fake-bus")
os.environ.setdefault("ORCHESTRATION_TABLE", "fake-orch-table")
os.environ.setdefault("WORKER_STATE_TABLE", "fake-worker-table")

_mock_dynamodb = MagicMock()

with patch.multiple(
    "boto3",
    resource=MagicMock(return_value=_mock_dynamodb),
    client=MagicMock(return_value=MagicMock()),
):
    import index


def _put_item_of(table: MagicMock) -> dict:
    call = table.put_item.call_args
    return call.kwargs["Item"] if call.kwargs else call.args[0]


class TestTrackingRowStamp:
    def test_row_carries_created_at_ttl_and_orchestration_id(self):
        table = MagicMock()
        before = int(time.time())
        with patch.object(index, "dynamodb") as ddb:
            ddb.Table.return_value = table
            request_id = index.create_workflow_tracking_record(
                ["agent-a", "agent-b"], orchestration_id="orch-1"
            )
        after = int(time.time())

        item = _put_item_of(table)
        assert item["requestId"] == request_id
        assert item["orchestrationId"] == "orch-1"
        assert before <= item["createdAt"] <= after
        assert item["ttl"] == item["createdAt"] + index.TRACKING_ROW_TTL_SECONDS
        assert item["agent-a"] is False and item["agent-b"] is False

    def test_orchestration_id_is_omitted_when_not_given(self):
        table = MagicMock()
        with patch.object(index, "dynamodb") as ddb:
            ddb.Table.return_value = table
            index.create_workflow_tracking_record(["agent-a"])

        item = _put_item_of(table)
        assert "orchestrationId" not in item
        assert "createdAt" in item and "ttl" in item

    def test_default_ttl_is_seven_days_and_outlives_the_stall_window(self):
        assert index.TRACKING_ROW_TTL_SECONDS == 7 * 24 * 60 * 60

    @pytest.mark.parametrize("name", ["createdAt", "ttl", "orchestrationId"])
    def test_stamp_attribute_names_are_reserved_node_ids(self, name):
        assert name in index.RESERVED_WORKFLOW_TRACKING_KEYS
        with pytest.raises(ValueError, match="collide with reserved"):
            index.create_workflow_tracking_record([name], orchestration_id="o")

    def test_original_reserved_keys_still_reserved(self):
        assert {"requestId", "data"} <= index.RESERVED_WORKFLOW_TRACKING_KEYS


class TestCompletenessIgnoresStamps:
    def _row(self, **flags):
        row = {
            "requestId": "r1",
            "orchestrationId": "orch-1",
            "createdAt": 1_700_000_000,
            "ttl": 1_700_600_000,
            "data": {},
        }
        row.update(flags)
        return row

    def test_all_nodes_true_is_complete_despite_numeric_stamps(self):
        table = MagicMock()
        table.update_item.return_value = {
            "Attributes": self._row(**{"agent-a": True, "agent-b": True})
        }
        with patch.object(index, "dynamodb") as ddb:
            ddb.Table.return_value = table
            done, _ = index.update_workflow_tracking("agent-b", "r1", {"x": 1})
        assert done is True

    def test_open_node_keeps_the_row_incomplete(self):
        table = MagicMock()
        table.update_item.return_value = {
            "Attributes": self._row(**{"agent-a": True, "agent-b": False})
        }
        with patch.object(index, "dynamodb") as ddb:
            ddb.Table.return_value = table
            done, _ = index.update_workflow_tracking("agent-a", "r1", {"x": 1})
        assert done is False


class TestDispatchPassesOrchestrationId:
    def test_tracking_record_is_created_with_the_orchestration_id(self):
        orchestration = {
            "orchestrationId": "orch-77",
            "orgId": "org-1",
            "conversation": [
                {
                    "role": "assistant",
                    "content": [
                        {
                            "toolUse": {
                                "name": "agent-a",
                                "input": {},
                                "toolUseId": "tu-1",
                            }
                        }
                    ],
                }
            ],
        }
        with patch.object(
            index, "governed_process_agent_call", return_value={"ok": True}
        ), patch.object(
            index, "resolve_agent_name", return_value="agent-a"
        ), patch.object(
            index, "create_workflow_tracking_record", return_value="req-9"
        ) as create:
            index.invoke_agents_from_conversation(orchestration, {"agents": []})

        create.assert_called_once()
        assert create.call_args.args[0] == ["agent-a"]
        assert create.call_args.kwargs["orchestration_id"] == "orch-77"
        assert orchestration["request_id"] == "req-9"


class TestStalledOrchestrationIsNotResumed:
    def _completion(self):
        return {
            "id": "evt-late",
            "source": "task.completion",
            "detail": {"orchestration_id": "orch-1", "node": "agent-a"},
        }

    def test_late_completion_for_a_stalled_orchestration_is_dropped(self):
        stalled = {
            "orchestrationId": "orch-1",
            "orgId": "org-1",
            "request_id": "r1",
            "status": "failed",
            "stalledAt": 1_700_000_000,
        }
        with patch.object(index, "_claim_event_id", return_value=True), patch.object(
            index, "load_orchestration", return_value=stalled
        ), patch.object(index, "update_workflow_tracking") as track, patch.object(
            index, "orchestrate"
        ) as orchestrate:
            index.handler(self._completion(), {})

        track.assert_not_called()
        orchestrate.assert_not_called()

    def test_completion_for_a_live_orchestration_still_resumes(self):
        live = {
            "orchestrationId": "orch-1",
            "orgId": "org-1",
            "request_id": "r1",
            "conversation": [],
        }
        results = {"Attributes": {"data": {}}}
        with patch.object(index, "_claim_event_id", return_value=True), patch.object(
            index, "load_orchestration", return_value=live
        ), patch.object(
            index, "update_workflow_tracking", return_value=(True, results)
        ) as track, patch.object(
            index, "update_orchestration_with_results"
        ), patch.object(
            index, "orchestrate"
        ) as orchestrate:
            index.handler(self._completion(), {})

        track.assert_called_once()
        orchestrate.assert_called_once()
