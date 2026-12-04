"""Scheduled export of the governance ledger to an Object Lock bucket (CIT-569).

The ledger table (``citadel-governance-ledger-<env>``) expires rows through its
``ttl`` attribute after ``arbiter/governance/retention.py``'s
``LEDGER_RETENTION_DAYS`` (365). A regulated tenant needs the audit trail for
longer, so this Lambda, run on an EventBridge schedule, copies every inserted
row to a KMS-encrypted, versioned, Object Lock S3 bucket using DynamoDB's own
point-in-time export. An export reads the table's continuous backup, so it uses
no read capacity and no table scan.

State machine, one SSM parameter (``LEDGER_EXPORT_STATE_PARAM``) holding JSON::

    {"watermark": <epoch|None>, "pending": {"arn", "type", "toTime"} | None}

``watermark`` is the end of the newest COMPLETED export: everything inserted
before it is in the bucket. ``pending`` is the export started by the last run.

Each run:
  1. If an export is pending, ``DescribeExport`` it. IN_PROGRESS: stop (no
     overlap). COMPLETED: the watermark moves to its end time. FAILED: the
     watermark stays, the failure is counted, and the next export re-covers the
     same window (no gap).
  2. Start the next export: INCREMENTAL from the watermark to now (inserts and
     the later TTL deletes; the archive only needs the inserts), or a FULL
     export when there is no watermark or it is older than the 35 day PITR
     window (an incremental could no longer cover it).
  3. Emit ``Citadel/Arbiter LedgerExportLagSeconds`` (now minus watermark) so
     the alarm sees a stalled export. Metrics are best effort.

Idempotent: the ``ClientToken`` is derived from the export window, so a
retried or concurrent start of the same window is the same export. A failed
start raises, so the Lambda Errors alarm fires; no state is saved then.

The first run of a new deployment should be checked in a non-production
environment (docs/RUNBOOKS.md, ``citadel-ledger-export-lag``): it is the only
place the export, the KMS key and the Object Lock default retention meet.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
from datetime import datetime, timedelta, timezone

import boto3
from botocore.exceptions import ClientError

import common.tracing as tracing  # activate tracing before clients

# Importing common.tracing activates X-Ray patching; configure() is idempotent
# and keeps the module in use.
tracing.configure()

METRIC_NAMESPACE = "Citadel/Arbiter"
LAG_METRIC_NAME = "LedgerExportLagSeconds"
FAILURE_METRIC_NAME = "LedgerExportFailures"
METRIC_COMPONENT = "LedgerExport"

# DynamoDB point-in-time recovery keeps 35 days; an incremental export has to
# start inside it. Leave a day of margin.
PITR_WINDOW = timedelta(days=34)
# The shortest incremental export window DynamoDB accepts.
MIN_INCREMENTAL_WINDOW = timedelta(minutes=15)

_dynamodb = boto3.client("dynamodb")
_ssm = boto3.client("ssm")
_cloudwatch = boto3.client("cloudwatch")

_logger = logging.getLogger(__name__)
_logger.setLevel(logging.INFO)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _config(name: str) -> str:
    """A required environment value; empty counts as missing."""
    value = os.environ[name]
    if not value:
        raise KeyError(name)
    return value


def _epoch(dt: datetime) -> int:
    return int(dt.timestamp())


def _from_epoch(value: int) -> datetime:
    return datetime.fromtimestamp(value, tz=timezone.utc)


# ---------------------------------------------------------------------------
# State
# ---------------------------------------------------------------------------


def _load_state(param: str) -> dict:
    try:
        raw = _ssm.get_parameter(Name=param)["Parameter"]["Value"]
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") == "ParameterNotFound":
            return {"watermark": None, "pending": None}
        raise
    state = json.loads(raw)
    return {"watermark": state.get("watermark"), "pending": state.get("pending")}


def _save_state(param: str, state: dict) -> None:
    _ssm.put_parameter(
        Name=param,
        Value=json.dumps(state),
        Type="String",
        Overwrite=True,
        Description="Governance ledger export state (CIT-569). Written by the ledger export Lambda.",
    )


# ---------------------------------------------------------------------------
# Export
# ---------------------------------------------------------------------------


def _client_token(kind: str, from_epoch: int | None, to_epoch: int) -> str:
    """Deterministic, at most 36 characters: the same window is the same export."""
    digest = hashlib.sha256(f"{kind}:{from_epoch}:{to_epoch}".encode()).hexdigest()
    return digest[:36]


def _start_export(
    kind: str, watermark: int | None, now: datetime, table_arn: str
) -> dict:
    prefix = _config("LEDGER_EXPORT_PREFIX").rstrip("/") + "/"
    params: dict = {
        "TableArn": table_arn,
        "S3Bucket": _config("LEDGER_EXPORT_BUCKET"),
        "S3Prefix": f"{prefix}{kind.lower().replace('_export', '')}/",
        "S3SseAlgorithm": "KMS",
        "S3SseKmsKeyId": _config("LEDGER_EXPORT_KMS_KEY_ARN"),
        "ExportFormat": "DYNAMODB_JSON",
        "ExportType": kind,
        "ClientToken": _client_token(kind, watermark, _epoch(now)),
    }
    if kind == "FULL_EXPORT":
        params["ExportTime"] = now
    else:
        params["IncrementalExportSpecification"] = {
            "ExportFromTime": _from_epoch(watermark),
            "ExportToTime": now,
            "ExportViewType": "NEW_AND_OLD_IMAGES",
        }
    response = _dynamodb.export_table_to_point_in_time(**params)
    return {
        "arn": response["ExportDescription"]["ExportArn"],
        "type": kind,
        "toTime": _epoch(now),
    }


# ---------------------------------------------------------------------------
# Telemetry + entry point
# ---------------------------------------------------------------------------


def _emit(name: str, value: float, unit: str) -> None:
    """Best-effort metric; never raises."""
    try:
        _cloudwatch.put_metric_data(
            Namespace=METRIC_NAMESPACE,
            MetricData=[
                {
                    "MetricName": name,
                    "Dimensions": [{"Name": "Component", "Value": METRIC_COMPONENT}],
                    "Value": value,
                    "Unit": unit,
                }
            ],
        )
    except Exception as exc:  # noqa: BLE001 — telemetry must not break the run
        _logger.warning("ledger export: metric %s failed: %s", name, exc)


def handler(event, context):
    """Scheduled entry point. Returns a summary dict for observability."""
    now = _now()
    table_arn = _config("LEDGER_TABLE_ARN")
    _config("LEDGER_EXPORT_BUCKET")
    param = _config("LEDGER_EXPORT_STATE_PARAM")

    state = _load_state(param)
    result = {
        "started": None,
        "pending": None,
        "failed": 0,
        "watermark": state["watermark"],
    }

    pending = state["pending"]
    if pending:
        description = _dynamodb.describe_export(ExportArn=pending["arn"])[
            "ExportDescription"
        ]
        status = description.get("ExportStatus")
        if status == "IN_PROGRESS":
            result["pending"] = "IN_PROGRESS"
            _logger.info("ledger export: %s still in progress", pending["arn"])
        elif status == "COMPLETED":
            state["watermark"] = pending["toTime"]
            state["pending"] = None
            _logger.info("ledger export: %s completed", pending["arn"])
        else:
            result["failed"] = 1
            state["pending"] = None
            _logger.error(
                "ledger export: %s ended %s (%s); the next export re-covers its window",
                pending["arn"],
                status,
                description.get("FailureCode"),
            )
            _emit(FAILURE_METRIC_NAME, 1, "Count")
        result["watermark"] = state["watermark"]

    if result["pending"] != "IN_PROGRESS":
        watermark = state["watermark"]
        kind = None
        if watermark is None or _from_epoch(watermark) < now - PITR_WINDOW:
            kind = "FULL_EXPORT"
        elif now - _from_epoch(watermark) >= MIN_INCREMENTAL_WINDOW:
            kind = "INCREMENTAL_EXPORT"
        if kind:
            state["pending"] = _start_export(kind, watermark, now, table_arn)
            result["started"] = kind
            _logger.info("ledger export: started %s %s", kind, state["pending"]["arn"])

    # Persist before the metric: the export exists, the state must say so.
    if pending or result["started"]:
        _save_state(param, state)

    if state["watermark"] is not None:
        _emit(LAG_METRIC_NAME, _epoch(now) - state["watermark"], "Seconds")
    return result
