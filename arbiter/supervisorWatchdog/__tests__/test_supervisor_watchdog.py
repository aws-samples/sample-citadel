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


class _FakeFinding:
    """Stands in for governance.models.GovernanceFinding (keyword-only data)."""

    def __init__(self, **fields):
        self.__dict__.update(fields)


class _FakeDecision:
    DENY = "deny"


class Harness:
    """Patches every collaborator; tables and bus are MagicMocks."""

    def __init__(self, tracking=None, orchestrations=None, parked=None):
        self.findings = []
        self.finding_error = None
        self.tracking_table = MagicMock(name="tracking")
        self.orch_table = MagicMock(name="orch")
        self.events = MagicMock(name="events")
        self.cw = MagicMock(name="cloudwatch")
        self._orchestrations = orchestrations or {}
        self._parked = {row["orchestrationId"]: row for row in (parked or [])}
        self.tracking_table.scan.return_value = {"Items": tracking or []}
        self.orch_table.query.side_effect = self._query
        self.orch_table.get_item.side_effect = self._get_item

    def _query(self, **kwargs):
        """Fake of the sparse keys-only ``status-index`` (CIT-617).

        Honours ``IndexName`` and the ``status`` equality in the key condition,
        and returns keys only (``orchestrationId``, ``status``, ``instance``),
        as KEYS_ONLY does. Anything else fails the test.
        """
        assert kwargs.get("IndexName") == "status-index"
        assert kwargs.get("KeyConditionExpression") == "#status = :awaiting"
        assert kwargs["ExpressionAttributeNames"] == {"#status": "status"}
        wanted = kwargs["ExpressionAttributeValues"][":awaiting"]
        return {
            "Items": [
                {
                    "orchestrationId": row["orchestrationId"],
                    "status": row["status"],
                    "instance": row.get("instance", 0),
                }
                for row in self._parked.values()
                if row.get("status") == wanted
            ]
        }

    def _get_item(self, Key, **kwargs):
        item = self._orchestrations.get(Key["orchestrationId"])
        if item is None:
            item = self._parked.get(Key["orchestrationId"])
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
            patch.object(
                wd,
                "_governance",
                return_value=(self._write_finding, _FakeFinding, _FakeDecision),
            ),
        ]
        for p in self._patches:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in reversed(self._patches):
            p.stop()

    def _write_finding(self, finding):
        if self.finding_error is not None:
            raise self.finding_error
        self.findings.append(finding)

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


class TestParkedSweepUsesTheStatusIndex:
    """CIT-617: the parked sweep queries ``status-index``; it never scans."""

    def test_parked_orchestrations_are_queried_not_scanned(self):
        with Harness(parked=[_waiting()]) as h:
            wd.handler({}, None)

        h.orch_table.query.assert_called_once()
        h.orch_table.scan.assert_not_called()

    def test_a_row_decided_since_the_query_is_skipped(self):
        # The index still lists the key, but the row was un-parked before the
        # get_item: it has no status now, so it is neither counted nor failed.
        parked = _waiting()
        with Harness(parked=[parked]) as h:
            h._orchestrations["orch-1"] = {
                k: v for k, v in parked.items() if k != "status"
            }
            result = wd.handler({}, None)

        assert result["scannedParked"] == 0
        assert result["parkedExpired"] == 0
        h.orch_table.update_item.assert_not_called()

    def test_a_key_whose_row_is_gone_is_skipped(self):
        with Harness(parked=[_waiting()]) as h:
            h.orch_table.get_item.side_effect = lambda **kw: {}
            result = wd.handler({}, None)

        assert result["scannedParked"] == 0
        h.orch_table.update_item.assert_not_called()

    def test_each_parked_key_is_read_with_get_item_for_its_fields(self):
        with Harness(parked=[_waiting()]) as h:
            wd.handler({}, None)

        keys = [c.kwargs["Key"] for c in h.orch_table.get_item.call_args_list]
        assert {"orchestrationId": "orch-1"} in keys

    def test_a_running_orchestration_is_never_listed(self):
        # Sparse index: no status, not indexed, so not read.
        running = _orchestration(orchestrationId="orch-7")
        with Harness(orchestrations={"orch-7": running}) as h:
            result = wd.handler({}, None)

        assert result["scannedParked"] == 0
        h.orch_table.get_item.assert_not_called()


class TestParkedSweepWhileTheIndexIsNotReady:
    """The status-index is missing or backfilling right after the deploy that adds it."""

    @staticmethod
    def _client_error(code, message):
        return ClientError({"Error": {"Code": code, "Message": message}}, "Query")

    @pytest.mark.parametrize(
        "code,message",
        [
            ("ResourceNotFoundException", "Requested resource not found"),
            (
                "ValidationException",
                "Cannot read from backfilling global secondary index: status-index",
            ),
            ("ValidationException", "The table does not have the specified index: status-index"),
        ],
    )
    def test_the_parked_sweep_is_skipped_with_a_warning_and_no_error(
        self, code, message, caplog
    ):
        stalled = _stale_row()
        with Harness(tracking=[stalled], orchestrations={"orch-1": _orchestration()}) as h:
            h.orch_table.query.side_effect = self._client_error(code, message)
            with caplog.at_level("WARNING", logger=wd._logger.name):
                result = wd.handler({}, None)  # must not raise

        assert result["errors"] == 0
        assert result["parkedSweepSkipped"] is True
        assert result["scannedParked"] == 0
        assert any(
            "skipping the parked sweep" in r.getMessage() and r.levelname == "WARNING"
            for r in caplog.records
        )

    def test_the_tracking_sweep_still_runs_and_only_the_stalled_metric_is_emitted(self):
        with Harness(
            tracking=[_stale_row()], orchestrations={"orch-1": _orchestration()}
        ) as h:
            h.orch_table.query.side_effect = self._client_error(
                "ResourceNotFoundException", "Invalid index: status-index"
            )
            result = wd.handler({}, None)

        assert result["stalled"] == 1
        h.orch_table.update_item.assert_called_once()
        names = [
            m["MetricName"]
            for call in h.cw.put_metric_data.call_args_list
            for m in call.kwargs["MetricData"]
        ]
        assert names == [wd.STALLED_METRIC_NAME]  # no gauges: nothing was observed

    def test_an_unrelated_validation_error_still_raises(self):
        with Harness() as h:
            h.orch_table.query.side_effect = self._client_error(
                "ValidationException", "Invalid KeyConditionExpression: Syntax error"
            )
            with pytest.raises(ClientError):
                wd.handler({}, None)

    def test_a_throttling_error_still_raises(self):
        with Harness() as h:
            h.orch_table.query.side_effect = self._client_error(
                "ProvisionedThroughputExceededException", "slow down"
            )
            with pytest.raises(ClientError):
                wd.handler({}, None)


# ---------------------------------------------------------------------------
# CIT-032: the watchdog owns expiry of a supervisor escalation wait
# ---------------------------------------------------------------------------

K1 = "a" * 64


def _call(tool_use_id="tu-1", agent="agent-a", finding_id="f-1"):
    return {
        "toolUseId": tool_use_id,
        "agent": agent,
        "inputHash": K1,
        "findingId": finding_id,
        "reason": "scripted",
    }


def _waiting(calls=None, **req):
    """A parked orchestration with a CIT-032 wait record, past its expiry."""
    request = {
        "requestType": "escalation",
        "scope": "orchestration",
        "requestedAt": (NOW - timedelta(hours=3)).isoformat(),
        "expiresAt": (NOW - timedelta(minutes=1)).isoformat(),
        "decision": None,
        "decidedBy": None,
        "metadata": {"calls": calls if calls is not None else [_call()]},
    }
    request.update(req)
    return _orchestration(
        status="awaiting_approval", approvalRequest=request, request_id="req-9"
    )


class TestParkedRowKeepsItsTrackingRow:
    """Sweep 1 must not delete the tracking row of a parked orchestration: the
    resume writes the approved call's completion into it."""

    def _old_tracking(self):
        return _stale_row(request_id="req-9", orch_id="orch-1")

    def test_stale_tracking_row_of_a_parked_orchestration_is_left_alone(self):
        orch = _waiting(expiresAt=(NOW + timedelta(hours=1)).isoformat())
        with Harness(
            tracking=[self._old_tracking()], orchestrations={"orch-1": orch}
        ) as h:
            result = wd.handler({}, None)

        assert result["stalled"] == 0
        h.orch_table.update_item.assert_not_called()
        h.tracking_table.delete_item.assert_not_called()
        assert h.published() == []

    def test_a_park_that_lands_between_the_read_and_the_update_is_still_kept(self):
        # The first read shows an unparked row; by the conditional update the
        # row is parked, so the update fails and the re-read shows why.
        unparked = _orchestration(request_id="req-9")
        parked = _waiting(expiresAt=(NOW + timedelta(hours=1)).isoformat())
        with Harness(
            tracking=[self._old_tracking()], orchestrations={"orch-1": unparked}
        ) as h:
            h.orch_table.update_item.side_effect = _cond_failed()
            reads = iter([{"Item": unparked}, {"Item": parked}])
            h.orch_table.get_item.side_effect = lambda **kw: next(reads)
            wd.handler({}, None)

        h.tracking_table.delete_item.assert_not_called()

    def test_a_tracking_row_whose_orchestration_is_not_parked_is_still_dropped(self):
        orch = _orchestration(request_id="req-OTHER")
        with Harness(
            tracking=[self._old_tracking()], orchestrations={"orch-1": orch}
        ) as h:
            h.orch_table.update_item.side_effect = _cond_failed()
            wd.handler({}, None)

        h.tracking_table.delete_item.assert_called_once_with(Key={"requestId": "req-9"})


class TestEscalationExpiry:
    def test_expiry_stamps_the_decision_in_the_same_conditional_update(self):
        with Harness(parked=[_waiting()]) as h:
            wd.handler({}, None)

        update = h.orch_table.update_item.call_args.kwargs
        assert "#status = :awaiting" in update["ConditionExpression"]
        values = update["ExpressionAttributeValues"]
        assert values[":denied"] == "denied"
        assert values[":by"] == "system:approval_timeout"
        assert values[":decidedAt"] == NOW.isoformat()
        assert values[":error"]["type"] == "ApprovalTimeout"
        expression = update["UpdateExpression"]
        assert "#ar.#dec = :denied" in expression
        assert "#ar.#by = :by" in expression
        assert "#ar.#at = :decidedAt" in expression

    def test_one_deny_finding_per_held_call_with_a_deterministic_id(self):
        calls = [_call("tu-1", "agent-a", "f-1"), _call("tu-2", "agent-b", "f-2")]
        with Harness(parked=[_waiting(calls=calls)]) as h:
            wd.handler({}, None)

        assert [f.target_agent for f in h.findings] == ["agent-a", "agent-b"]
        first = h.findings[0]
        assert first.decision == "deny"
        assert first.reason == "escalation_expired:f-1"
        assert first.scope_evaluated == "supervisor-escalation-decision"
        assert first.workflow_id == "orch-1"
        assert first.org_id == ORG
        assert first.run_id == "run-1"
        from common.approval_requests import escalation_decision_finding_id

        assert first.finding_id == escalation_decision_finding_id(
            "orch-1", "tu-1", "expired"
        )
        assert len({f.finding_id for f in h.findings}) == 2

    def test_a_request_parked_before_this_change_still_gets_one_finding(self):
        legacy = _waiting(
            expiresAt=None,
            requestedAt=(NOW - timedelta(hours=25)).isoformat(),
            metadata={"finding_id": "f-old", "target_agent": "agent-x"},
        )
        with Harness(parked=[legacy]) as h:
            wd.handler({}, None)

        (finding,) = h.findings
        assert finding.target_agent == "agent-x"
        assert finding.reason == "escalation_expired:f-old"

    def test_a_finding_already_in_the_ledger_counts_as_recorded(self):
        conditional = RuntimeError("DDB put_item failed")
        conditional.__cause__ = _cond_failed()
        with Harness(parked=[_waiting()]) as h:
            h.finding_error = conditional
            result = wd.handler({}, None)

        assert result["parkedExpired"] == 1
        assert len(h.published()) == 1

    def test_a_ledger_failure_still_tells_the_caller_and_is_raised_at_the_end(self):
        with Harness(parked=[_waiting()]) as h:
            h.finding_error = RuntimeError("ledger down")
            with pytest.raises(RuntimeError, match="1 row"):
                wd.handler({}, None)

        # The orchestration is failed and the caller notified before the raise.
        ((_, detail),) = h.published()
        assert detail["error"]["type"] == "ApprovalTimeout"
        assert h.metric_value() == 1

    def test_a_decision_that_landed_first_wins_and_nothing_is_written(self):
        with Harness(parked=[_waiting()]) as h:
            h.orch_table.update_item.side_effect = _cond_failed()
            result = wd.handler({}, None)

        assert result["parkedExpired"] == 0
        assert h.findings == []
        assert h.published() == []

    def test_decided_request_writes_no_finding(self):
        with Harness(parked=[_waiting(decision="approved")]) as h:
            wd.handler({}, None)

        assert h.findings == []

    def _metrics(self, h, name):
        out = []
        for call in h.cw.put_metric_data.call_args_list:
            for datum in call.kwargs["MetricData"]:
                if datum["MetricName"] == name:
                    dims = {d["Name"]: d["Value"] for d in datum.get("Dimensions", [])}
                    out.append(
                        (datum["Value"], datum["Unit"], dims, call.kwargs["Namespace"])
                    )
        return out

    def test_expiry_emits_decided_and_wait_metrics(self):
        with Harness(parked=[_waiting()]) as h:
            wd.handler({}, None)

        assert self._metrics(h, "SupervisorApprovalDecided") == [
            (1.0, "Count", {"Decision": "expired"}, "Citadel/Arbiter")
        ]
        ((wait, unit, dims, ns),) = self._metrics(h, "SupervisorApprovalWaitSeconds")
        assert (unit, dims, ns) == (
            "Seconds",
            {"Decision": "expired"},
            "Citadel/Arbiter",
        )
        assert wait == pytest.approx(3 * 3600)

    def test_the_stalled_metric_stays_the_last_emission(self):
        with Harness(parked=[_waiting()]) as h:
            wd.handler({}, None)

        datum = h.cw.put_metric_data.call_args.kwargs["MetricData"][0]
        assert datum["MetricName"] == "StalledOrchestrations"
        assert datum["Value"] == 1


class TestParkedGauges:
    def _gauge(self, h, name):
        for call in h.cw.put_metric_data.call_args_list:
            for datum in call.kwargs["MetricData"]:
                if datum["MetricName"] == name:
                    return datum["Value"], datum["Unit"]
        return None

    def test_quiet_sweep_emits_zero_gauges(self):
        with Harness() as h:
            wd.handler({}, None)

        assert self._gauge(h, "SupervisorParkedOrchestrations") == (0, "Count")
        assert self._gauge(h, "SupervisorParkedOldestAgeSeconds") == (0, "Seconds")

    def test_gauges_count_requests_still_waiting_and_report_the_oldest(self):
        young = _waiting(
            requestedAt=(NOW - timedelta(minutes=10)).isoformat(),
            expiresAt=(NOW + timedelta(hours=1)).isoformat(),
        )
        older = _waiting(
            requestedAt=(NOW - timedelta(hours=2)).isoformat(),
            expiresAt=(NOW + timedelta(hours=1)).isoformat(),
        )
        older["orchestrationId"] = "orch-2"
        with Harness(parked=[young, older]) as h:
            wd.handler({}, None)

        assert self._gauge(h, "SupervisorParkedOrchestrations") == (2, "Count")
        assert self._gauge(h, "SupervisorParkedOldestAgeSeconds") == (7200, "Seconds")

    def test_an_expired_request_is_no_longer_counted_as_waiting(self):
        with Harness(parked=[_waiting()]) as h:
            wd.handler({}, None)

        assert self._gauge(h, "SupervisorParkedOrchestrations") == (0, "Count")
