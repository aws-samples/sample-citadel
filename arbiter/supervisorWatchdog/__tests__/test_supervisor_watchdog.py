"""CIT-563: supervisor watchdog — fail orchestrations that can no longer finish.

Two ways an orchestration stops making progress with nobody told:

  * a worker message dead-lettered, or its ``task.completion`` event was lost,
    so the WORKER_STATE_TABLE tracking row keeps a node at ``False`` forever;
  * (dormant while APPROVAL_GATE_ENABLED is off) an orchestration parked
    ``awaiting_approval`` whose approval request has no expiry.

The scheduled sweep gives each one a definite end: the orchestration row is
set to ``failed`` (conditionally, once), the caller gets a ``task.response``
with ``status: failed``, and the sweep emits ``StalledOrchestrations``.
Resume of a parked orchestration stays CIT-032; this only ends the wait.

All AWS is mocked; no network or credentials are touched.
"""

from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import sys
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

import pytest
from botocore.exceptions import ClientError

_PKG_DIR = pathlib.Path(__file__).resolve().parent.parent
if str(_PKG_DIR) not in sys.path:
    sys.path.insert(0, str(_PKG_DIR))

_spec = importlib.util.spec_from_file_location(
    "supervisor_watchdog", _PKG_DIR / "index.py"
)
wd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(wd)

NOW = datetime(2026, 12, 4, 12, 0, 0, tzinfo=timezone.utc)
NOW_EPOCH = int(NOW.timestamp())
STALL = 3600
ORG = "org-1"


def _cond_failed():
    return ClientError(
        {"Error": {"Code": "ConditionalCheckFailedException", "Message": "x"}},
        "UpdateItem",
    )


class Harness:
    """Patches every collaborator; tables and bus are MagicMocks."""

    def __init__(self, tracking=None, orchestrations=None, parked=None):
        self.tracking_table = MagicMock(name="tracking")
        self.orch_table = MagicMock(name="orch")
        self.events = MagicMock(name="events")
        self.cw = MagicMock(name="cloudwatch")
        self._orchestrations = orchestrations or {}
        self.tracking_table.scan.return_value = {"Items": tracking or []}

        def orch_scan(**kwargs):
            return {"Items": parked or []}

        self.orch_table.scan.side_effect = orch_scan
        self.orch_table.get_item.side_effect = self._get_item

    def _get_item(self, Key):
        item = self._orchestrations.get(Key["orchestrationId"])
        return {"Item": item} if item is not None else {}

    def __enter__(self):
        tables = {"worker-state": self.tracking_table, "orch": self.orch_table}
        ddb = MagicMock()
        ddb.Table.side_effect = lambda name: tables[name]
        self._patches = [
            patch.dict(
                os.environ,
                {
                    "WATCHDOG_TRACKING_TABLE": "worker-state",
                    "WATCHDOG_ORCHESTRATION_TABLE": "orch",
                    "EVENT_BUS_NAME": "bus",
                    "SUPERVISOR_STALL_TIMEOUT_SECONDS": str(STALL),
                },
            ),
            patch.object(wd, "_dynamodb", ddb),
            patch.object(wd, "_events_client", self.events),
            patch.object(wd, "_cloudwatch_client", self.cw),
            patch.object(wd, "_now", return_value=NOW),
        ]
        for p in self._patches:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in reversed(self._patches):
            p.stop()

    def published(self):
        out = []
        for call in self.events.put_events.call_args_list:
            for entry in call.kwargs["Entries"]:
                out.append((entry, json.loads(entry["Detail"])))
        return out

    def metric_value(self):
        call = self.cw.put_metric_data.call_args
        return call.kwargs["MetricData"][0]["Value"]


def _stale_row(request_id="req-1", orch_id="orch-1", **flags):
    row = {
        "requestId": request_id,
        "orchestrationId": orch_id,
        "createdAt": NOW_EPOCH - STALL - 60,
        "ttl": NOW_EPOCH + 1000,
        "data": {},
    }
    row.update(flags or {"agent-a": True, "agent-b": False})
    return row


def _orchestration(**over):
    item = {
        "orchestrationId": "orch-1",
        "orgId": ORG,
        "request_id": "req-1",
        "runId": "run-1",
        "callback": {"type": "eventbridge"},
    }
    item.update(over)
    return item


class TestStalledTrackingRows:
    def test_open_row_past_the_window_fails_the_orchestration(self):
        with Harness(
            tracking=[_stale_row()], orchestrations={"orch-1": _orchestration()}
        ) as h:
            result = wd.handler({}, None)

        assert result["stalled"] == 1
        update = h.orch_table.update_item.call_args.kwargs
        assert update["Key"] == {"orchestrationId": "orch-1"}
        values = update["ExpressionAttributeValues"]
        assert values[":failed"] == "failed"
        assert values[":rid"] == "req-1"
        assert values[":error"]["type"] == "OrchestrationStalled"
        assert "agent-b" in values[":error"]["message"]
        assert "agent-a" not in values[":error"]["message"]
        assert values[":nodes"] == ["agent-b"]
        assert values[":stalledAt"] == NOW_EPOCH

    def test_update_is_conditional_on_no_status_and_same_tracking_row(self):
        with Harness(
            tracking=[_stale_row()], orchestrations={"orch-1": _orchestration()}
        ) as h:
            wd.handler({}, None)

        cond = h.orch_table.update_item.call_args.kwargs["ConditionExpression"]
        assert "attribute_not_exists(#status)" in cond
        assert "request_id = :rid" in cond

    def test_caller_gets_a_failed_task_response_with_tenancy(self):
        with Harness(
            tracking=[_stale_row()], orchestrations={"orch-1": _orchestration()}
        ) as h:
            wd.handler({}, None)

        ((entry, detail),) = h.published()
        assert entry["Source"] == "citadel.supervisor"
        assert entry["DetailType"] == "task.response"
        assert entry["EventBusName"] == "bus"
        assert detail["status"] == "failed"
        assert detail["error"]["type"] == "OrchestrationStalled"
        assert detail["orgId"] == ORG
        assert detail["orchestrationId"] == "orch-1"
        assert detail["runId"] == "run-1"
        assert detail["callback"] == {"type": "eventbridge"}

    def test_no_callback_publishes_to_the_default_bus_without_callback_key(self):
        orch = _orchestration()
        del orch["callback"]
        with Harness(tracking=[_stale_row()], orchestrations={"orch-1": orch}) as h:
            wd.handler({}, None)

        ((_, detail),) = h.published()
        assert "callback" not in detail
        assert detail["status"] == "failed"

    def test_unsupported_callback_type_is_not_published(self):
        orch = _orchestration(callback={"type": "sqs", "queueUrl": "https://x"})
        with Harness(tracking=[_stale_row()], orchestrations={"orch-1": orch}) as h:
            result = wd.handler({}, None)

        assert h.published() == []
        assert result["stalled"] == 1  # still failed on the row and counted

    def test_orchestration_without_org_is_failed_but_never_published(self):
        orch = _orchestration()
        del orch["orgId"]
        with Harness(tracking=[_stale_row()], orchestrations={"orch-1": orch}) as h:
            result = wd.handler({}, None)

        assert result["stalled"] == 1
        h.orch_table.update_item.assert_called_once()
        assert h.published() == []

    def test_tracking_row_is_deleted_once_the_orchestration_is_failed(self):
        with Harness(
            tracking=[_stale_row()], orchestrations={"orch-1": _orchestration()}
        ) as h:
            wd.handler({}, None)

        h.tracking_table.delete_item.assert_called_once_with(Key={"requestId": "req-1"})

    def test_row_younger_than_the_window_is_left_alone(self):
        row = _stale_row()
        row["createdAt"] = NOW_EPOCH - 60
        with Harness(tracking=[row], orchestrations={"orch-1": _orchestration()}) as h:
            result = wd.handler({}, None)

        assert result["stalled"] == 0
        h.orch_table.update_item.assert_not_called()
        h.tracking_table.delete_item.assert_not_called()

    def test_complete_row_is_left_alone(self):
        row = _stale_row(**{"agent-a": True, "agent-b": True})
        with Harness(tracking=[row], orchestrations={"orch-1": _orchestration()}) as h:
            result = wd.handler({}, None)

        assert result["stalled"] == 0
        h.orch_table.update_item.assert_not_called()

    def test_legacy_row_without_created_at_cannot_be_aged_and_is_skipped(self):
        row = _stale_row()
        del row["createdAt"]
        with Harness(tracking=[row], orchestrations={"orch-1": _orchestration()}) as h:
            result = wd.handler({}, None)

        assert result["stalled"] == 0
        h.orch_table.update_item.assert_not_called()

    def test_row_without_orchestration_id_is_skipped(self):
        row = _stale_row()
        del row["orchestrationId"]
        with Harness(tracking=[row]) as h:
            result = wd.handler({}, None)

        assert result["stalled"] == 0

    def test_missing_orchestration_row_is_not_counted_and_the_orphan_is_dropped(self):
        with Harness(tracking=[_stale_row()], orchestrations={}) as h:
            result = wd.handler({}, None)

        assert result["stalled"] == 0
        assert result["orphaned"] == 1
        h.orch_table.update_item.assert_not_called()
        h.tracking_table.delete_item.assert_called_once()

    def test_already_handled_orchestration_is_a_noop(self):
        with Harness(
            tracking=[_stale_row()], orchestrations={"orch-1": _orchestration()}
        ) as h:
            h.orch_table.update_item.side_effect = _cond_failed()
            result = wd.handler({}, None)

        assert result["stalled"] == 0
        assert h.published() == []

    def test_a_dynamodb_error_does_not_stop_the_sweep_and_is_raised_at_the_end(self):
        rows = [
            _stale_row("req-1", "orch-1"),
            _stale_row("req-2", "orch-2"),
        ]
        orchs = {
            "orch-1": _orchestration(),
            "orch-2": _orchestration(orchestrationId="orch-2", request_id="req-2"),
        }
        with Harness(tracking=rows, orchestrations=orchs) as h:
            h.orch_table.update_item.side_effect = [
                ClientError({"Error": {"Code": "Throttling"}}, "UpdateItem"),
                {},
            ]
            with pytest.raises(RuntimeError, match="1 row"):
                wd.handler({}, None)

        assert h.orch_table.update_item.call_count == 2
        assert len(h.published()) == 1
        assert h.metric_value() == 1  # telemetry still emitted before the raise

    def test_publish_failure_is_raised_but_the_row_stays_failed(self):
        with Harness(
            tracking=[_stale_row()], orchestrations={"orch-1": _orchestration()}
        ) as h:
            h.events.put_events.side_effect = RuntimeError("bus down")
            with pytest.raises(RuntimeError, match="1 row"):
                wd.handler({}, None)

        h.orch_table.update_item.assert_called_once()
        assert h.metric_value() == 1


class TestParkedOrchestrations:
    def _parked(self, **req):
        request = {
            "requestedAt": (NOW - timedelta(hours=25)).isoformat(),
            "expiresAt": None,
            "decision": None,
        }
        request.update(req)
        return _orchestration(
            status="awaiting_approval", approvalRequest=request, request_id="req-9"
        )

    def test_expired_request_fails_the_orchestration_visibly(self):
        with Harness(parked=[self._parked()]) as h:
            result = wd.handler({}, None)

        assert result["parkedExpired"] == 1
        values = h.orch_table.update_item.call_args.kwargs["ExpressionAttributeValues"]
        assert values[":error"]["type"] == "ApprovalTimeout"
        ((_, detail),) = h.published()
        assert detail["status"] == "failed"
        assert detail["error"]["type"] == "ApprovalTimeout"

    def test_update_is_conditional_on_still_awaiting_approval(self):
        with Harness(parked=[self._parked()]) as h:
            wd.handler({}, None)

        cond = h.orch_table.update_item.call_args.kwargs["ConditionExpression"]
        assert "#status = :awaiting" in cond

    def test_explicit_expires_at_in_the_past_expires_it(self):
        parked = self._parked(
            requestedAt=(NOW - timedelta(minutes=5)).isoformat(),
            expiresAt=(NOW - timedelta(minutes=1)).isoformat(),
        )
        with Harness(parked=[parked]) as h:
            assert wd.handler({}, None)["parkedExpired"] == 1

    def test_request_inside_the_window_is_left_alone(self):
        parked = self._parked(requestedAt=(NOW - timedelta(hours=1)).isoformat())
        with Harness(parked=[parked]) as h:
            result = wd.handler({}, None)

        assert result["parkedExpired"] == 0
        h.orch_table.update_item.assert_not_called()

    def test_decided_request_is_left_alone(self):
        with Harness(parked=[self._parked(decision="approved")]) as h:
            assert wd.handler({}, None)["parkedExpired"] == 0

    def test_request_with_no_usable_timestamp_is_skipped(self):
        with Harness(parked=[self._parked(requestedAt=None)]) as h:
            assert wd.handler({}, None)["parkedExpired"] == 0

    def test_approval_timeout_env_sets_the_fallback_window(self):
        parked = self._parked(requestedAt=(NOW - timedelta(hours=2)).isoformat())
        with Harness(parked=[parked]) as h:
            with patch.dict(os.environ, {"APPROVAL_TIMEOUT_SECONDS": "3600"}):
                assert wd.handler({}, None)["parkedExpired"] == 1


class TestMetricAndConfig:
    def test_metric_is_emitted_with_the_stalled_count(self):
        with Harness(
            tracking=[_stale_row()], orchestrations={"orch-1": _orchestration()}
        ) as h:
            wd.handler({}, None)

        call = h.cw.put_metric_data.call_args.kwargs
        assert call["Namespace"] == "Citadel/Arbiter"
        datum = call["MetricData"][0]
        assert datum["MetricName"] == "StalledOrchestrations"
        assert datum["Value"] == 1
        assert datum["Unit"] == "Count"
        assert datum["Dimensions"] == [
            {"Name": "Component", "Value": "SupervisorWatchdog"}
        ]

    def test_metric_is_emitted_as_zero_on_a_quiet_sweep(self):
        with Harness() as h:
            wd.handler({}, None)

        assert h.metric_value() == 0

    def test_parked_and_stalled_both_count(self):
        parked = _orchestration(
            orchestrationId="orch-9",
            status="awaiting_approval",
            approvalRequest={
                "requestedAt": (NOW - timedelta(hours=30)).isoformat(),
                "decision": None,
            },
        )
        with Harness(
            tracking=[_stale_row()],
            orchestrations={"orch-1": _orchestration()},
            parked=[parked],
        ) as h:
            wd.handler({}, None)

        assert h.metric_value() == 2

    def test_metric_failure_never_breaks_the_sweep(self):
        with Harness() as h:
            h.cw.put_metric_data.side_effect = RuntimeError("cw down")
            assert wd.handler({}, None)["stalled"] == 0

    def test_default_stall_window_is_one_hour(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("SUPERVISOR_STALL_TIMEOUT_SECONDS", None)
            assert wd._stall_timeout_seconds() == 3600

    @pytest.mark.parametrize("raw", ["", "abc", "0", "-5"])
    def test_invalid_window_falls_back_to_the_default(self, raw):
        with patch.dict(os.environ, {"SUPERVISOR_STALL_TIMEOUT_SECONDS": raw}):
            assert wd._stall_timeout_seconds() == 3600

    def test_valid_window_is_honoured(self):
        with patch.dict(os.environ, {"SUPERVISOR_STALL_TIMEOUT_SECONDS": "120"}):
            assert wd._stall_timeout_seconds() == 120

    def test_scan_filters_server_side_on_age_and_stamp(self):
        with Harness() as h:
            wd.handler({}, None)

        kwargs = h.tracking_table.scan.call_args.kwargs
        assert "attribute_exists(orchestrationId)" in kwargs["FilterExpression"]
        assert "createdAt" in kwargs["FilterExpression"]
        assert kwargs["ExpressionAttributeValues"][":cutoff"] == NOW_EPOCH - STALL
