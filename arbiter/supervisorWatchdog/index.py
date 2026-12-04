"""Supervisor watchdog: give every stuck orchestration a definite, visible end (CIT-563).

A self-contained Lambda handler run on an EventBridge schedule. Two sweeps:

1. **Stalled tracking rows.** ``create_workflow_tracking_record`` (supervisor)
   writes one WORKER_STATE_TABLE row per dispatch round, with one boolean per
   dispatched node. A worker message that dead-lettered, or a ``task.completion``
   event that was lost, leaves a node at ``False`` for ever and the
   orchestration never resumes. New rows carry ``createdAt``, ``ttl`` and
   ``orchestrationId``. A row that still has an open node after
   ``SUPERVISOR_STALL_TIMEOUT_SECONDS`` (default 3600) fails its orchestration.

2. **Parked orchestrations.** With ``APPROVAL_GATE_ENABLED=true`` an ESCALATE
   decision parks the orchestration as ``awaiting_approval`` with an approval
   request that has no ``expiresAt``. The approval-timeout watchdog only scans
   the executions table, so nothing expires these rows. A parked orchestration
   whose request is past ``expiresAt`` (or ``requestedAt`` +
   ``APPROVAL_TIMEOUT_SECONDS``, default 86400) is failed. Resuming a parked
   orchestration stays CIT-032; this only ends the wait. Dormant while the gate
   is off, because no row is ever parked.

"Failed" means the same as the supervisor's own failure report
(``_report_orchestration_failure``): the orchestration row gets
``status='failed'`` and an ``error``, and the caller receives a
``task.response`` with ``status: failed``. The row also gets ``stalledAt`` so
the supervisor drops a ``task.completion`` that turns up later instead of
resuming a task the caller was told had failed.

Design contract:
  * Idempotent. The orchestration update is conditional (no ``status`` yet and
    still pointing at this tracking row, or still ``awaiting_approval``), so a
    repeated sweep, a concurrent sweep or a race with the supervisor changes
    nothing and notifies nobody twice.
  * Tenancy. A ``task.response`` is published only with the orchestration row's
    ``orgId`` (same rule as ``send_response``). A row without one is still
    failed and counted, but nothing is published.
  * One bad row never stops the sweep. Per-row errors are logged, counted, and
    raised once at the end so the Lambda Errors alarm sees them.
  * Metric ``Citadel/Arbiter`` ``StalledOrchestrations`` (Count) is emitted on
    every sweep, 0 included.
"""

from __future__ import annotations

import json
import logging
import os
import time
from datetime import datetime, timedelta, timezone

import boto3
from botocore.exceptions import ClientError

import common.tracing as tracing  # activate tracing before clients
from common.dynamo_pagination import collect_items
from common.workflow_tracking import RESERVED_WORKFLOW_TRACKING_KEYS

# Importing common.tracing activates X-Ray patching; configure() is idempotent
# and keeps the module in use.
tracing.configure()

DEFAULT_STALL_TIMEOUT_SECONDS = 3600  # 1 hour: past the 900 s worker ceiling + retries
DEFAULT_APPROVAL_TIMEOUT_SECONDS = 86_400  # 24 hours, same as the approval watchdog

METRIC_NAMESPACE = "Citadel/Arbiter"
STALLED_METRIC_NAME = "StalledOrchestrations"
METRIC_COMPONENT = "SupervisorWatchdog"

# Same pinned Source the supervisor's send_response uses for every
# task.response (arbiter/supervisor/index.py SUPERVISOR_RESPONSE_SOURCE).
SUPERVISOR_RESPONSE_SOURCE = "citadel.supervisor"
# The detail-type of the same event. Consumers (the callback owner's rule)
# match on the reserved source, not on this string.
TASK_RESPONSE_DETAIL_TYPE = "task.response"

STALLED_ERROR_TYPE = "OrchestrationStalled"
APPROVAL_TIMEOUT_ERROR_TYPE = "ApprovalTimeout"
FAILURE_MESSAGE_MAX_CHARS = 500

_dynamodb = boto3.resource("dynamodb")
_events_client = boto3.client("events")
_cloudwatch_client = boto3.client("cloudwatch")

_logger = logging.getLogger(__name__)
_logger.setLevel(logging.INFO)


# ---------------------------------------------------------------------------
# Config / helpers
# ---------------------------------------------------------------------------


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _positive_int_env(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, ""))
    except ValueError:
        return default
    return value if value > 0 else default


def _stall_timeout_seconds() -> int:
    return _positive_int_env(
        "SUPERVISOR_STALL_TIMEOUT_SECONDS", DEFAULT_STALL_TIMEOUT_SECONDS
    )


def _approval_timeout_seconds() -> int:
    return _positive_int_env(
        "APPROVAL_TIMEOUT_SECONDS", DEFAULT_APPROVAL_TIMEOUT_SECONDS
    )


def _parse_iso(ts) -> datetime | None:
    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _is_conditional_failure(exc: ClientError) -> bool:
    return (
        exc.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException"
    )


def _open_nodes(row: dict) -> list[str]:
    """Node ids still at ``False``. Stamps and reserved keys are never nodes."""
    return sorted(
        key
        for key, value in row.items()
        if key not in RESERVED_WORKFLOW_TRACKING_KEYS and value is False
    )


# ---------------------------------------------------------------------------
# Failure report (mirrors supervisor send_response / _report_orchestration_failure)
# ---------------------------------------------------------------------------


def _publish_failure(orchestration: dict, message: str, error: dict) -> bool:
    """Publish the ``task.response`` failure. Returns False when it was not sent.

    Mirrors ``send_response``: no ``orgId`` means no event; no callback goes to
    the default bus; only an ``eventbridge`` callback is honoured and echoed.
    Raises on a bus error (the caller counts it).
    """
    org_id = orchestration.get("orgId")
    if not isinstance(org_id, str) or not org_id:
        _logger.error(
            "supervisor watchdog: orchestration %r has no orgId; failure "
            "response not published (no tenancy).",
            orchestration.get("orchestrationId"),
        )
        return False

    event_bus = os.environ.get("EVENT_BUS_NAME")
    if not event_bus:
        _logger.error(
            "supervisor watchdog: EVENT_BUS_NAME not configured; response not published"
        )
        return False

    callback = orchestration.get("callback")
    detail = {
        "message": message,
        "timestamp": time.time(),
        "orgId": org_id,
        "status": "failed",
        "error": error,
        "orchestrationId": orchestration.get("orchestrationId"),
    }
    if orchestration.get("runId"):
        detail["runId"] = orchestration["runId"]

    if callback:
        if callback.get("type") != "eventbridge":
            _logger.warning(
                "supervisor watchdog: unsupported callback type %r on %r; "
                "failure response not published",
                callback.get("type"),
                orchestration.get("orchestrationId"),
            )
            return False
        detail["callback"] = callback

    _events_client.put_events(
        Entries=[
            {
                "Source": SUPERVISOR_RESPONSE_SOURCE,
                "DetailType": TASK_RESPONSE_DETAIL_TYPE,
                "Detail": json.dumps(detail, default=str),
                "EventBusName": event_bus,
            }
        ]
    )
    return True


def _error(error_type: str, message: str) -> dict:
    return {"type": error_type, "message": message[:FAILURE_MESSAGE_MAX_CHARS]}


# ---------------------------------------------------------------------------
# Sweep 1: stalled tracking rows
# ---------------------------------------------------------------------------


def _scan_stalled_tracking_rows(cutoff_epoch: int) -> list[dict]:
    table = _dynamodb.Table(os.environ["WATCHDOG_TRACKING_TABLE"])
    return collect_items(
        table.scan,
        FilterExpression="attribute_exists(orchestrationId) AND createdAt <= :cutoff",
        ExpressionAttributeValues={":cutoff": cutoff_epoch},
    )


def _process_tracking_row(
    row: dict, now_epoch: int, cutoff_epoch: int, stall_seconds: int, counts: dict
) -> None:
    """Fail the orchestration behind one stale tracking row. Raises on errors."""
    try:
        created_at = int(row["createdAt"])
    except (KeyError, TypeError, ValueError):
        return  # cannot be aged
    if created_at > cutoff_epoch:
        return
    orchestration_id = row.get("orchestrationId")
    request_id = row.get("requestId")
    open_nodes = _open_nodes(row)
    if not orchestration_id or not request_id or not open_nodes:
        return  # complete (the supervisor resumed it) or unattributable

    tracking_table = _dynamodb.Table(os.environ["WATCHDOG_TRACKING_TABLE"])
    orch_table = _dynamodb.Table(os.environ["WATCHDOG_ORCHESTRATION_TABLE"])

    orchestration = orch_table.get_item(Key={"orchestrationId": orchestration_id}).get(
        "Item"
    )
    if orchestration is None:
        _logger.warning(
            "supervisor watchdog: tracking row %s points at missing orchestration %s; dropping the orphan",
            request_id,
            orchestration_id,
        )
        counts["orphaned"] += 1
        tracking_table.delete_item(Key={"requestId": request_id})
        return

    message = (
        f"Worker result for node(s) {', '.join(open_nodes)} did not arrive "
        f"within {stall_seconds} seconds"
    )
    error = _error(STALLED_ERROR_TYPE, message)
    try:
        orch_table.update_item(
            Key={"orchestrationId": orchestration_id},
            UpdateExpression=(
                "SET #status = :failed, #error = :error, failedAt = :stalledAt, "
                "stalledAt = :stalledAt, stalledNodes = :nodes"
            ),
            ConditionExpression="attribute_not_exists(#status) AND request_id = :rid",
            ExpressionAttributeNames={"#status": "status", "#error": "error"},
            ExpressionAttributeValues={
                ":failed": "failed",
                ":error": error,
                ":stalledAt": now_epoch,
                ":nodes": open_nodes,
                ":rid": request_id,
            },
        )
    except ClientError as exc:
        if not _is_conditional_failure(exc):
            raise
        # Already failed, or moved on to another dispatch round: nothing will
        # ever complete this row, so it is garbage.
        tracking_table.delete_item(Key={"requestId": request_id})
        return

    counts["stalled"] += 1
    _logger.warning(
        "supervisor watchdog: failed stalled orchestration %s (request %s, open nodes %s)",
        orchestration_id,
        request_id,
        open_nodes,
    )
    tracking_table.delete_item(Key={"requestId": request_id})
    _publish_failure(
        orchestration, f"Task failed: {error['type']}: {error['message']}", error
    )


# ---------------------------------------------------------------------------
# Sweep 2: parked (awaiting_approval) orchestrations
# ---------------------------------------------------------------------------


def _scan_parked_orchestrations() -> list[dict]:
    table = _dynamodb.Table(os.environ["WATCHDOG_ORCHESTRATION_TABLE"])
    return collect_items(
        table.scan,
        FilterExpression="#status = :awaiting",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={":awaiting": "awaiting_approval"},
    )


def _parked_request_expired(request: dict, now: datetime, timeout_seconds: int) -> bool:
    if request.get("decision") is not None:
        return False  # decided; resume is CIT-032's concern
    expires_at = _parse_iso(request.get("expiresAt"))
    if expires_at is None:
        requested_at = _parse_iso(request.get("requestedAt"))
        if requested_at is None:
            return False  # cannot judge the age: skip conservatively
        expires_at = requested_at + timedelta(seconds=timeout_seconds)
    return now >= expires_at


def _process_parked(
    orchestration: dict,
    now: datetime,
    now_epoch: int,
    timeout_seconds: int,
    counts: dict,
) -> None:
    request = orchestration.get("approvalRequest") or {}
    if not _parked_request_expired(request, now, timeout_seconds):
        return

    orchestration_id = orchestration.get("orchestrationId")
    orch_table = _dynamodb.Table(os.environ["WATCHDOG_ORCHESTRATION_TABLE"])
    error = _error(
        APPROVAL_TIMEOUT_ERROR_TYPE,
        "The approval request expired before anyone decided it",
    )
    try:
        orch_table.update_item(
            Key={"orchestrationId": orchestration_id},
            UpdateExpression=(
                "SET #status = :failed, #error = :error, failedAt = :stalledAt, "
                "stalledAt = :stalledAt"
            ),
            ConditionExpression="#status = :awaiting",
            ExpressionAttributeNames={"#status": "status", "#error": "error"},
            ExpressionAttributeValues={
                ":failed": "failed",
                ":error": error,
                ":stalledAt": now_epoch,
                ":awaiting": "awaiting_approval",
            },
        )
    except ClientError as exc:
        if _is_conditional_failure(exc):
            return  # decided or failed since the scan
        raise

    counts["parkedExpired"] += 1
    _logger.warning(
        "supervisor watchdog: failed parked orchestration %s (approval request expired)",
        orchestration_id,
    )
    _publish_failure(
        orchestration, f"Task failed: {error['type']}: {error['message']}", error
    )


# ---------------------------------------------------------------------------
# Telemetry + entry point
# ---------------------------------------------------------------------------


def _emit_metric(count: int) -> None:
    """Best-effort ``StalledOrchestrations``; never raises."""
    try:
        _cloudwatch_client.put_metric_data(
            Namespace=METRIC_NAMESPACE,
            MetricData=[
                {
                    "MetricName": STALLED_METRIC_NAME,
                    "Dimensions": [{"Name": "Component", "Value": METRIC_COMPONENT}],
                    "Value": count,
                    "Unit": "Count",
                }
            ],
        )
    except Exception as exc:  # noqa: BLE001 — telemetry must not break the sweep
        _logger.warning("supervisor watchdog: metric emit failed: %s", exc)


def handler(event, context):
    """Scheduled entry point. Returns a summary dict for observability."""
    now = _now()
    now_epoch = int(now.timestamp())
    stall_seconds = _stall_timeout_seconds()
    cutoff_epoch = now_epoch - stall_seconds
    approval_seconds = _approval_timeout_seconds()

    counts = {
        "scannedTracking": 0,
        "scannedParked": 0,
        "stalled": 0,
        "parkedExpired": 0,
        "orphaned": 0,
        "errors": 0,
    }

    rows = _scan_stalled_tracking_rows(cutoff_epoch)
    counts["scannedTracking"] = len(rows)
    for row in rows:
        try:
            _process_tracking_row(row, now_epoch, cutoff_epoch, stall_seconds, counts)
        except Exception:  # noqa: BLE001 — one bad row must not stop the sweep
            counts["errors"] += 1
            _logger.exception(
                "supervisor watchdog: tracking row %s failed", row.get("requestId")
            )

    parked = _scan_parked_orchestrations()
    counts["scannedParked"] = len(parked)
    for orchestration in parked:
        try:
            _process_parked(orchestration, now, now_epoch, approval_seconds, counts)
        except Exception:  # noqa: BLE001
            counts["errors"] += 1
            _logger.exception(
                "supervisor watchdog: parked orchestration %s failed",
                orchestration.get("orchestrationId"),
            )

    _emit_metric(counts["stalled"] + counts["parkedExpired"])

    if counts["errors"]:
        # Surface through the Lambda Errors alarm. Safe to retry: every write
        # above is conditional.
        raise RuntimeError(
            f"supervisor watchdog: {counts['errors']} row(s) failed; summary={counts}"
        )
    return counts
