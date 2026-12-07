"""CIT-569: scheduled export of the governance ledger to an Object Lock bucket.

The ledger table expires rows through its ``ttl`` attribute (365 days, see
``arbiter/governance/retention.py``). A regulated tenant needs the audit trail
beyond that, so a scheduled Lambda copies every inserted row to a KMS-encrypted,
versioned, Object Lock S3 bucket first, using DynamoDB's own point-in-time
export (no table read capacity is used).

Contract under test:
  * first run (no state) starts a FULL export and records it as pending;
  * a completed pending export advances the watermark to its export time;
  * the next run starts an INCREMENTAL export from the watermark, capturing
    inserts (and the later TTL deletes, which the archive does not need);
  * a pending export still running means no new export (no overlap);
  * a failed pending export leaves the watermark where it was, so the next
    run re-covers the same window (no gap) and the failure is counted;
  * a watermark older than the PITR window forces a FULL export again;
  * a window shorter than 15 minutes is skipped;
  * ``LedgerExportLagSeconds`` is emitted on every run (CIT-638): with a
    watermark it is now minus the watermark; without one it is now minus the
    time of the exporter's first run, which the first run stores once in the
    state (``firstRunAt``, never overwritten), so the first run emits 0 and a
    FULL export that never completes makes the value grow;
  * state lives in one SSM parameter; a missing parameter means first run.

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

_spec = importlib.util.spec_from_file_location("ledger_export", _PKG_DIR / "index.py")
le = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(le)

NOW = datetime(2026, 12, 4, 12, 0, 0, tzinfo=timezone.utc)
TABLE_ARN = (
    "arn:aws:dynamodb:us-east-1:123456789012:table/citadel-governance-ledger-dev"
)
ENV = {
    "LEDGER_TABLE_ARN": TABLE_ARN,
    "LEDGER_EXPORT_BUCKET": "citadel-ledger-export-dev",
    "LEDGER_EXPORT_PREFIX": "ledger/dev/",
    "LEDGER_EXPORT_KMS_KEY_ARN": "arn:aws:kms:us-east-1:123456789012:key/abc",
    "LEDGER_EXPORT_STATE_PARAM": "/citadel/dev/ledger-export/state",
}


class Harness:
    def __init__(self, state=None, describe=None):
        self.ddb = MagicMock(name="dynamodb")
        self.ssm = MagicMock(name="ssm")
        self.cw = MagicMock(name="cloudwatch")
        self.saved: list[dict] = []
        self.puts: list[dict] = []

        if state is None:
            self.ssm.get_parameter.side_effect = ClientError(
                {"Error": {"Code": "ParameterNotFound"}}, "GetParameter"
            )
        else:
            self.ssm.get_parameter.return_value = {
                "Parameter": {"Value": json.dumps(state)}
            }
        self.ssm.put_parameter.side_effect = self._put
        self.ddb.describe_export.return_value = describe or {}
        self.ddb.export_table_to_point_in_time.return_value = {
            "ExportDescription": {"ExportArn": TABLE_ARN + "/export/01"}
        }

    def _put(self, **kw):
        self.puts.append(kw)
        self.saved.append(json.loads(kw["Value"]))

    def __enter__(self):
        self._patches = [
            patch.dict(os.environ, ENV),
            patch.object(le, "_dynamodb", self.ddb),
            patch.object(le, "_ssm", self.ssm),
            patch.object(le, "_cloudwatch", self.cw),
            patch.object(le, "_now", return_value=NOW),
        ]
        for p in self._patches:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in reversed(self._patches):
            p.stop()

    def started(self) -> dict:
        return self.ddb.export_table_to_point_in_time.call_args.kwargs

    def lag(self):
        for call in self.cw.put_metric_data.call_args_list:
            for datum in call.kwargs["MetricData"]:
                if datum["MetricName"] == "LedgerExportLagSeconds":
                    return datum["Value"]
        return None

    def metric(self, name):
        for call in self.cw.put_metric_data.call_args_list:
            for datum in call.kwargs["MetricData"]:
                if datum["MetricName"] == name:
                    return datum["Value"]
        return None


def _epoch(dt: datetime) -> int:
    return int(dt.timestamp())


def _completed(to_time: datetime, kind="FULL_EXPORT") -> dict:
    d = {
        "ExportDescription": {
            "ExportStatus": "COMPLETED",
            "ExportType": kind,
            "ExportTime": to_time,
        }
    }
    if kind == "INCREMENTAL_EXPORT":
        d["ExportDescription"]["IncrementalExportSpecification"] = {
            "ExportToTime": to_time
        }
    return d


class TestFirstRun:
    def test_starts_a_full_export_into_the_kms_bucket(self):
        with Harness() as h:
            result = le.handler({}, None)

        args = h.started()
        assert args["TableArn"] == TABLE_ARN
        assert args["ExportType"] == "FULL_EXPORT"
        assert args["S3Bucket"] == "citadel-ledger-export-dev"
        assert args["S3Prefix"].startswith("ledger/dev/")
        assert args["S3SseAlgorithm"] == "KMS"
        assert args["S3SseKmsKeyId"] == ENV["LEDGER_EXPORT_KMS_KEY_ARN"]
        assert args["ExportFormat"] == "DYNAMODB_JSON"
        assert result["started"] == "FULL_EXPORT"

    def test_records_the_export_as_pending_without_a_watermark(self):
        with Harness() as h:
            le.handler({}, None)

        state = h.saved[-1]
        assert state["watermark"] is None
        assert state["pending"]["arn"] == TABLE_ARN + "/export/01"
        assert state["pending"]["type"] == "FULL_EXPORT"
        assert state["pending"]["toTime"] == _epoch(NOW)

    def test_first_run_emits_a_lag_of_zero(self):
        with Harness() as h:
            le.handler({}, None)

        assert h.lag() == 0

    def test_first_run_stores_its_time_in_the_state(self):
        with Harness() as h:
            le.handler({}, None)

        assert h.saved[-1]["firstRunAt"] == _epoch(NOW)

    def test_first_run_state_is_written_with_overwrite_false(self):
        with Harness() as h:
            le.handler({}, None)

        assert [p["Overwrite"] for p in h.puts] == [False]

    def test_a_run_that_lost_the_create_race_keeps_the_stored_state(self):
        # Another first run created the parameter between our read and write.
        stored = {
            "watermark": None,
            "pending": None,
            "firstRunAt": _epoch(NOW - timedelta(hours=3)),
        }
        with Harness() as h:
            h.ssm.get_parameter.side_effect = [
                ClientError({"Error": {"Code": "ParameterNotFound"}}, "GetParameter"),
                {"Parameter": {"Value": json.dumps(stored)}},
            ]
            h.ssm.put_parameter.side_effect = ClientError(
                {"Error": {"Code": "ParameterAlreadyExists"}}, "PutParameter"
            )
            result = le.handler({}, None)

        assert h.ssm.put_parameter.call_count == 1
        assert h.ssm.put_parameter.call_args.kwargs["Overwrite"] is False
        assert result["started"] == "FULL_EXPORT"
        assert h.lag() == 3 * 3600

    def test_another_put_error_is_not_swallowed(self):
        with Harness() as h:
            h.ssm.put_parameter.side_effect = ClientError(
                {"Error": {"Code": "AccessDeniedException"}}, "PutParameter"
            )
            with pytest.raises(ClientError):
                le.handler({}, None)


class TestPendingExport:
    def _state(self, **over):
        state = {
            "watermark": None,
            "pending": {
                "arn": TABLE_ARN + "/export/01",
                "type": "FULL_EXPORT",
                "toTime": _epoch(NOW - timedelta(hours=7)),
            },
        }
        state.update(over)
        return state

    def test_in_progress_export_blocks_a_new_one(self):
        with Harness(
            self._state(), {"ExportDescription": {"ExportStatus": "IN_PROGRESS"}}
        ) as h:
            result = le.handler({}, None)

        h.ddb.export_table_to_point_in_time.assert_not_called()
        assert result["started"] is None
        assert result["pending"] == "IN_PROGRESS"

    def test_completed_export_advances_the_watermark_then_starts_the_next(self):
        done = NOW - timedelta(hours=7)
        with Harness(self._state(), _completed(done)) as h:
            result = le.handler({}, None)

        assert result["watermark"] == _epoch(done)
        args = h.started()
        assert args["ExportType"] == "INCREMENTAL_EXPORT"
        spec = args["IncrementalExportSpecification"]
        assert spec["ExportFromTime"] == done
        assert spec["ExportToTime"] == NOW
        assert spec["ExportViewType"] == "NEW_AND_OLD_IMAGES"

    def test_failed_export_keeps_the_watermark_and_is_counted(self):
        state = self._state(watermark=_epoch(NOW - timedelta(hours=30)))
        with Harness(
            state, {"ExportDescription": {"ExportStatus": "FAILED", "FailureCode": "X"}}
        ) as h:
            result = le.handler({}, None)

        assert result["failed"] == 1
        assert result["watermark"] == _epoch(NOW - timedelta(hours=30))
        # The retry re-covers the window from the OLD watermark: no gap.
        spec = h.started()["IncrementalExportSpecification"]
        assert spec["ExportFromTime"] == NOW - timedelta(hours=30)
        assert h.metric("LedgerExportFailures") == 1


class TestLagWithoutWatermark:
    """CIT-638: no watermark yet, the lag is measured from the first run."""

    FIRST = NOW - timedelta(hours=40)

    def _state(self, **over):
        state = {
            "watermark": None,
            "firstRunAt": _epoch(self.FIRST),
            "pending": {
                "arn": TABLE_ARN + "/export/01",
                "type": "FULL_EXPORT",
                "toTime": _epoch(self.FIRST),
            },
        }
        state.update(over)
        return state

    def test_a_later_run_emits_now_minus_the_first_run(self):
        with Harness(
            self._state(), {"ExportDescription": {"ExportStatus": "IN_PROGRESS"}}
        ) as h:
            le.handler({}, None)

        assert h.lag() == 40 * 3600

    def test_the_first_run_time_is_not_overwritten(self):
        # A failed FULL export is restarted with a later export time; the lag
        # still counts from the first run.
        with Harness(
            self._state(),
            {"ExportDescription": {"ExportStatus": "FAILED", "FailureCode": "X"}},
        ) as h:
            le.handler({}, None)

        assert h.started()["ExportType"] == "FULL_EXPORT"
        assert h.saved[-1]["firstRunAt"] == _epoch(self.FIRST)
        assert h.lag() == 40 * 3600

    def test_the_pending_full_export_start_is_used_when_no_first_run_is_stored(self):
        state = self._state()
        del state["firstRunAt"]
        with Harness(
            state, {"ExportDescription": {"ExportStatus": "IN_PROGRESS"}}
        ) as h:
            le.handler({}, None)

        assert h.lag() == 40 * 3600
        assert h.saved[-1]["firstRunAt"] == _epoch(self.FIRST)

    def test_a_failed_pending_full_export_start_is_used_when_no_first_run_is_stored(
        self,
    ):
        # A state written before CIT-638: its FULL export started 40 h ago and
        # has now ended FAILED. The lag counts from that start, not from now.
        state = self._state()
        del state["firstRunAt"]
        with Harness(
            state,
            {"ExportDescription": {"ExportStatus": "FAILED", "FailureCode": "X"}},
        ) as h:
            le.handler({}, None)

        assert h.started()["ExportType"] == "FULL_EXPORT"
        assert h.saved[-1]["firstRunAt"] == _epoch(self.FIRST)
        assert h.lag() == 40 * 3600

    def test_a_later_save_overwrites_and_carries_the_stored_first_run_time(self):
        with Harness(
            self._state(),
            {"ExportDescription": {"ExportStatus": "FAILED", "FailureCode": "X"}},
        ) as h:
            le.handler({}, None)

        assert [p["Overwrite"] for p in h.puts] == [True]
        assert h.saved[-1]["firstRunAt"] == _epoch(self.FIRST)

    def test_a_watermark_is_unchanged_by_the_first_run_time(self):
        state = self._state(watermark=_epoch(NOW - timedelta(hours=24)), pending=None)
        with Harness(state) as h:
            le.handler({}, None)

        assert h.lag() == 24 * 3600

    def test_a_metric_error_does_not_fail_the_first_run(self):
        with Harness() as h:
            h.cw.put_metric_data.side_effect = RuntimeError("cw down")
            assert le.handler({}, None)["started"] == "FULL_EXPORT"


class TestSteadyState:
    def _state(self, hours_ago=24):
        return {"watermark": _epoch(NOW - timedelta(hours=hours_ago)), "pending": None}

    def test_incremental_from_the_watermark_to_now(self):
        with Harness(self._state()) as h:
            result = le.handler({}, None)

        spec = h.started()["IncrementalExportSpecification"]
        assert spec["ExportFromTime"] == NOW - timedelta(hours=24)
        assert spec["ExportToTime"] == NOW
        assert result["started"] == "INCREMENTAL_EXPORT"

    def test_lag_is_reported_every_run(self):
        with Harness(self._state(hours_ago=24)) as h:
            le.handler({}, None)

        assert h.lag() == 24 * 3600

    def test_a_window_under_fifteen_minutes_is_skipped(self):
        with Harness(
            {"watermark": _epoch(NOW - timedelta(minutes=10)), "pending": None}
        ) as h:
            result = le.handler({}, None)

        h.ddb.export_table_to_point_in_time.assert_not_called()
        assert result["started"] is None

    def test_a_watermark_older_than_the_pitr_window_forces_a_full_export(self):
        with Harness(self._state(hours_ago=24 * 36)) as h:
            result = le.handler({}, None)

        assert h.started()["ExportType"] == "FULL_EXPORT"
        assert result["started"] == "FULL_EXPORT"
        # The lag is still reported honestly, so the alarm sees the gap.
        assert h.lag() == 24 * 36 * 3600

    def test_the_client_token_makes_a_repeated_start_idempotent(self):
        with Harness(self._state()) as h1:
            le.handler({}, None)
            first = h1.started()["ClientToken"]
        with Harness(self._state()) as h2:
            le.handler({}, None)
            second = h2.started()["ClientToken"]

        assert first == second
        assert len(first) <= 36

    def test_state_is_saved_after_starting(self):
        with Harness(self._state()) as h:
            le.handler({}, None)

        state = h.saved[-1]
        assert state["watermark"] == _epoch(NOW - timedelta(hours=24))
        assert state["pending"]["type"] == "INCREMENTAL_EXPORT"
        assert state["pending"]["toTime"] == _epoch(NOW)

    def test_the_state_parameter_is_the_configured_one(self):
        with Harness(self._state()) as h:
            le.handler({}, None)

        assert (
            h.ssm.get_parameter.call_args.kwargs["Name"]
            == ENV["LEDGER_EXPORT_STATE_PARAM"]
        )
        put = h.ssm.put_parameter.call_args.kwargs
        assert put["Name"] == ENV["LEDGER_EXPORT_STATE_PARAM"]
        assert put["Overwrite"] is True
        assert put["Type"] == "String"


class TestErrors:
    def test_a_failed_start_is_raised_so_the_error_alarm_fires(self):
        with Harness() as h:
            h.ddb.export_table_to_point_in_time.side_effect = ClientError(
                {"Error": {"Code": "PointInTimeRecoveryUnavailableException"}},
                "ExportTableToPointInTime",
            )
            with pytest.raises(ClientError):
                le.handler({}, None)

        h.ssm.put_parameter.assert_not_called()

    def test_a_metric_failure_never_breaks_the_run(self):
        with Harness(
            {"watermark": _epoch(NOW - timedelta(hours=24)), "pending": None}
        ) as h:
            h.cw.put_metric_data.side_effect = RuntimeError("cw down")
            assert le.handler({}, None)["started"] == "INCREMENTAL_EXPORT"

    @pytest.mark.parametrize(
        "missing",
        ["LEDGER_TABLE_ARN", "LEDGER_EXPORT_BUCKET", "LEDGER_EXPORT_STATE_PARAM"],
    )
    def test_missing_configuration_fails_loudly(self, missing):
        with Harness() as h:
            with patch.dict(os.environ, {missing: ""}):
                with pytest.raises(KeyError):
                    le.handler({}, None)
