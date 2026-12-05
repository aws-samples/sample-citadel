"""Supervisor watchdog: give every stuck orchestration a definite, visible end (CIT-563).

A self-contained Lambda handler run on an EventBridge schedule. Two sweeps:

1. **Stalled tracking rows.** ``create_workflow_tracking_record`` (supervisor)
   writes one WORKER_STATE_TABLE row per dispatch round, with one boolean per
   dispatched node. A worker message that dead-lettered, or a ``task.completion``
   event that was lost, leaves a node at ``False`` for ever and the
   orchestration never resumes. New rows carry ``createdAt``, ``ttl`` and
   ``orchestrationId``. A row that still has an open node after
   ``SUPERVISOR_STALL_TIMEOUT_SECONDS`` (default 3600) fails its orchestration.

2. **Parked orchestrations.** Found with a Query on the orchestration table's
   sparse ``status-index`` (CIT-617), not a scan. With ``APPROVAL_GATE_ENABLED=true`` an ESCALATE
   decision parks the orchestration as ``awaiting_approval`` with an approval
   request (scope ``orchestration``, CIT-032) that expires at ``expiresAt``.
   A human decision resumes it through the supervisor
   (``orchestration.resume.requested``); the supervisor, not this Lambda, owns
   resume. This sweep owns the other ending: the watchdog approval-timeout
   fallback applies to a request with no ``expiresAt`` (``requestedAt`` +
   ``APPROVAL_TIMEOUT_SECONDS``, default 86400). A parked orchestration whose
   request is past its expiry and still undecided is failed (fail closed:
   nobody authorised the call). The same conditional write stamps the request
   ``denied`` by ``system:approval_timeout`` and a deny finding per held call
   goes to the governance ledger. Dormant while the gate is off, because no row
   is ever parked.

   Sweep 1 never deletes the tracking row of a parked orchestration: an
   approved call completes into it.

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
    every sweep, 0 included, after the escalation-wait metrics
    (``SupervisorApprovalDecided`` / ``SupervisorApprovalWaitSeconds`` per
    expiry; the ``SupervisorParkedOrchestrations`` and
    ``SupervisorParkedOldestAgeSeconds`` gauges, 0 included).
"""

from __future__ import annotations

import importlib
import importlib.util
import json
import logging
import os
import sys
import time
from datetime import datetime, timedelta, timezone

import boto3
from botocore.exceptions import ClientError

import common.tracing as tracing  # activate tracing before clients
from common.approval_requests import (
    SYSTEM_TIMEOUT_DECIDER,
    escalation_decision_finding_id,
    sanitize_escalation_calls,
)
from common.dynamo_pagination import collect_items
from common.metrics_constants import (
    ARBITER_METRIC_NAMESPACE,
    DIMENSION_DECISION,
    METRIC_SUPERVISOR_APPROVAL_DECIDED,
    METRIC_SUPERVISOR_APPROVAL_WAIT_SECONDS,
    METRIC_SUPERVISOR_PARKED_OLDEST_AGE_SECONDS,
    METRIC_SUPERVISOR_PARKED_ORCHESTRATIONS,
    UNIT_COUNT,
    UNIT_SECONDS,
)
from common.workflow_tracking import RESERVED_WORKFLOW_TRACKING_KEYS

# Importing common.tracing activates X-Ray patching; configure() is idempotent
# and keeps the module in use.
tracing.configure()

DEFAULT_STALL_TIMEOUT_SECONDS = 3600  # 1 hour: past the 900 s worker ceiling + retries
DEFAULT_APPROVAL_TIMEOUT_SECONDS = 86_400  # 24 hours, same as the approval watchdog

METRIC_NAMESPACE = ARBITER_METRIC_NAMESPACE
STALLED_METRIC_NAME = "StalledOrchestrations"
METRIC_COMPONENT = "SupervisorWatchdog"

# Same pinned Source the supervisor's send_response uses for every
# task.response (arbiter/supervisor/index.py SUPERVISOR_RESPONSE_SOURCE).
SUPERVISOR_RESPONSE_SOURCE = "citadel.supervisor"
# The detail-type of the same event. Consumers (the callback owner's rule)
# match on the reserved source, not on this string.
TASK_RESPONSE_DETAIL_TYPE = "task.response"

# Sparse, keys-only GSI on the orchestration table (status, instance); see
# backend/lib/arbiter-stack.ts ORCHESTRATION_STATUS_INDEX.
ORCHESTRATION_STATUS_INDEX = "status-index"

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


def _is_index_unavailable(exc: ClientError) -> bool:
    """True when a Query on ``status-index`` failed because the index is not usable yet.

    ``ResourceNotFoundException`` is what DynamoDB (and moto) answer for an index
    that does not exist; ``ValidationException`` is what a still-backfilling GSI
    answers (``Cannot read from backfilling global secondary index``), and a
    missing index can also surface that way. A ``ValidationException`` counts
    only when its message names the index or the backfill, so a malformed query
    still raises.
    """
    error = exc.response.get("Error", {})
    code = error.get("Code")
    if code == "ResourceNotFoundException":
        return True
    if code == "ValidationException":
        message = str(error.get("Message", "")).lower()
        return (
            "backfilling" in message
            or "index" in message
            or ORCHESTRATION_STATUS_INDEX in message
        )
    return False


def _open_nodes(row: dict) -> list[str]:
    """Node ids still at ``False``. Stamps and reserved keys are never nodes."""
    return sorted(
        key
        for key, value in row.items()
        if key not in RESERVED_WORKFLOW_TRACKING_KEYS and value is False
    )


_GOVERNANCE = None


def _governance():
    """``(write_finding, GovernanceFinding, ArbitrationDecision)``, loaded lazily.

    Deployed, the governance package ships in the shared layer
    (``/opt/python/governance``) and is imported by its own name. In the repo
    layout it sits next to this directory and is loaded under a private name,
    because the flat ``workerWrapper/governance.py`` shares the plain name in
    test runs (the supervisor loads it the same way). Lazy, so a sweep that
    never expires a request never needs it.
    """
    global _GOVERNANCE
    if _GOVERNANCE is None:
        pkg_dir = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "governance"
        )
        init_file = os.path.join(pkg_dir, "__init__.py")
        if os.path.isfile(init_file):
            name = "_citadel_governance_watchdog"
            if name not in sys.modules:
                spec = importlib.util.spec_from_file_location(
                    name, init_file, submodule_search_locations=[pkg_dir]
                )
                package = importlib.util.module_from_spec(spec)
                sys.modules[name] = package
                spec.loader.exec_module(package)
        else:
            name = "governance"
        ledger = importlib.import_module(f"{name}.ledger")
        models = importlib.import_module(f"{name}.models")
        _GOVERNANCE = (
            ledger.write_finding,
            models.GovernanceFinding,
            models.ArbitrationDecision,
        )
    return _GOVERNANCE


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

    if orchestration.get("status") == "awaiting_approval":
        # Parked for a human decision (CIT-032): the tracking row is what an
        # approved call completes into, and the request's own expiry ends the
        # wait. Leave both alone.
        _logger.info(
            "supervisor watchdog: orchestration %s is parked awaiting approval; "
            "keeping tracking row %s",
            orchestration_id,
            request_id,
        )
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
        current = orch_table.get_item(
            Key={"orchestrationId": orchestration_id}, ConsistentRead=True
        ).get("Item")
        if current is not None and current.get("status") == "awaiting_approval":
            # Parked between the read above and the update (see the check there).
            return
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


def _query_parked_orchestrations() -> list[dict] | None:
    """Parked orchestrations, found through the sparse ``status-index`` (CIT-617).

    The index is keys-only and holds only rows that carry a ``status``, so the
    query reads the parked rows and nothing else; a running orchestration has
    no ``status``. Each key is then read with ``get_item`` for the fields the
    sweep needs. A row that is gone or no longer parked by the time it is read
    (decided, failed or deleted since the query) is skipped, as the old scan's
    filter would have dropped it.

    Returns None when the index does not exist yet or is still backfilling (the
    window right after the deploy that adds it): the caller skips the parked
    sweep for this run. Any other error is raised.
    """
    table = _dynamodb.Table(os.environ["WATCHDOG_ORCHESTRATION_TABLE"])
    try:
        keys = collect_items(
            table.query,
            IndexName=ORCHESTRATION_STATUS_INDEX,
            KeyConditionExpression="#status = :awaiting",
            ExpressionAttributeNames={"#status": "status"},
            ExpressionAttributeValues={":awaiting": "awaiting_approval"},
        )
    except ClientError as exc:
        if not _is_index_unavailable(exc):
            raise
        _logger.warning(
            "supervisor watchdog: %s is not queryable yet (missing or backfilling); "
            "skipping the parked sweep for this run: %s",
            ORCHESTRATION_STATUS_INDEX,
            exc,
        )
        return None
    rows: list[dict] = []
    for key in keys:
        orchestration_id = key.get("orchestrationId")
        if not orchestration_id:
            continue
        row = table.get_item(Key={"orchestrationId": orchestration_id}).get("Item")
        if row is None or row.get("status") != "awaiting_approval":
            continue
        rows.append(row)
    return rows


def _parked_request_expired(request: dict, now: datetime, timeout_seconds: int) -> bool:
    if request.get("decision") is not None:
        return False  # decided; the supervisor resumes it (CIT-032)
    expires_at = _parse_iso(request.get("expiresAt"))
    if expires_at is None:
        requested_at = _parse_iso(request.get("requestedAt"))
        if requested_at is None:
            return False  # cannot judge the age: skip conservatively
        expires_at = requested_at + timedelta(seconds=timeout_seconds)
    return now >= expires_at


def _expiry_calls(orchestration: dict, request: dict) -> list[dict]:
    """The held calls of an expired request, as ``{toolUseId, agent, findingId}``.

    A request parked before CIT-032 holds no ``calls``; it carries the one
    escalated call in ``metadata`` (``finding_id``, ``target_agent``).
    """
    metadata = request.get("metadata") or {}
    calls = sanitize_escalation_calls(metadata.get("calls"))
    if calls:
        return calls
    return [
        {
            "toolUseId": "legacy",
            "agent": str(metadata.get("target_agent") or "unknown")[:256],
            "findingId": str(metadata.get("finding_id") or "")[:256],
        }
    ]


def _write_expiry_findings(orchestration: dict, request: dict) -> Exception | None:
    """Write one deny finding per held call. Returns the first real failure.

    Ids are deterministic, so a repeat hits the write-once row and a
    ConditionalCheckFailed means "already recorded". Expiry runs in the deny
    direction (nothing is authorised either way), so a failed finding does not
    hold back the failure report; it is raised once the sweep is done.
    """
    write_finding, finding_cls, decision_cls = _governance()
    orchestration_id = orchestration.get("orchestrationId")
    run_id = orchestration.get("runId")
    failure: Exception | None = None
    for call in _expiry_calls(orchestration, request):
        finding = finding_cls(
            workflow_id=orchestration_id,
            decision=decision_cls.DENY,
            requesting_agent="supervisor",
            target_agent=call["agent"],
            reason=f"escalation_expired:{call.get('findingId', '')}"[:500],
            scope_evaluated="supervisor-escalation-decision",
            finding_id=escalation_decision_finding_id(
                orchestration_id, call["toolUseId"], "expired"
            ),
            org_id=orchestration.get("orgId") or None,
            run_id=run_id if isinstance(run_id, str) and run_id else None,
        )
        try:
            write_finding(finding)
        except Exception as exc:  # noqa: BLE001 — classified below
            cause = exc.__cause__
            code = (
                getattr(cause, "response", {}).get("Error", {}).get("Code")
                if cause is not None
                else None
            )
            if code == "ConditionalCheckFailedException":
                continue
            _logger.exception(
                "supervisor watchdog: expiry finding for %s call %s not written",
                orchestration_id,
                call["toolUseId"],
            )
            failure = failure or exc
    return failure


def _emit_expiry_metrics(waited_seconds: float) -> None:
    """Best-effort ``SupervisorApprovalDecided`` / ``...WaitSeconds`` (expired)."""
    dimensions = [{"Name": DIMENSION_DECISION, "Value": "expired"}]
    try:
        _cloudwatch_client.put_metric_data(
            Namespace=METRIC_NAMESPACE,
            MetricData=[
                {
                    "MetricName": METRIC_SUPERVISOR_APPROVAL_DECIDED,
                    "Dimensions": dimensions,
                    "Value": 1.0,
                    "Unit": UNIT_COUNT,
                },
                {
                    "MetricName": METRIC_SUPERVISOR_APPROVAL_WAIT_SECONDS,
                    "Dimensions": dimensions,
                    "Value": max(0.0, waited_seconds),
                    "Unit": UNIT_SECONDS,
                },
            ],
        )
    except Exception as exc:  # noqa: BLE001 — telemetry must not break the sweep
        _logger.warning("supervisor watchdog: expiry metric emit failed: %s", exc)


def _process_parked(
    orchestration: dict,
    now: datetime,
    now_epoch: int,
    timeout_seconds: int,
    counts: dict,
) -> datetime | None:
    """Expire one parked orchestration if its request is past its expiry.

    Returns the request's ``requestedAt`` when the request is still waiting for
    a decision after this call (for the gauges), else None.
    """
    request = orchestration.get("approvalRequest") or {}
    if not _parked_request_expired(request, now, timeout_seconds):
        if request.get("decision") is None:
            return _parse_iso(request.get("requestedAt"))
        return None

    orchestration_id = orchestration.get("orchestrationId")
    orch_table = _dynamodb.Table(os.environ["WATCHDOG_ORCHESTRATION_TABLE"])
    error = _error(
        APPROVAL_TIMEOUT_ERROR_TYPE,
        "The approval request expired before anyone decided it",
    )
    try:
        # One conditional write fails the orchestration and denies the request.
        # An approve or deny that lands first removes ``status``, so this write
        # then finds nothing to fail: exactly one of them wins.
        orch_table.update_item(
            Key={"orchestrationId": orchestration_id},
            UpdateExpression=(
                "SET #status = :failed, #error = :error, failedAt = :stalledAt, "
                "stalledAt = :stalledAt, #ar.#dec = :denied, #ar.#by = :by, "
                "#ar.#at = :decidedAt"
            ),
            ConditionExpression="#status = :awaiting",
            ExpressionAttributeNames={
                "#status": "status",
                "#error": "error",
                "#ar": "approvalRequest",
                "#dec": "decision",
                "#by": "decidedBy",
                "#at": "decidedAt",
            },
            ExpressionAttributeValues={
                ":failed": "failed",
                ":error": error,
                ":stalledAt": now_epoch,
                ":awaiting": "awaiting_approval",
                ":denied": "denied",
                ":by": SYSTEM_TIMEOUT_DECIDER,
                ":decidedAt": now.isoformat(),
            },
        )
    except ClientError as exc:
        if _is_conditional_failure(exc):
            return None  # decided or failed since the scan
        raise

    counts["parkedExpired"] += 1
    _logger.warning(
        "supervisor watchdog: failed parked orchestration %s (approval request expired)",
        orchestration_id,
    )
    requested_at = _parse_iso(request.get("requestedAt"))
    if requested_at is not None:
        _emit_expiry_metrics((now - requested_at).total_seconds())
    ledger_failure = _write_expiry_findings(orchestration, request)
    _publish_failure(
        orchestration, f"Task failed: {error['type']}: {error['message']}", error
    )
    if ledger_failure is not None:
        raise ledger_failure
    return None


# ---------------------------------------------------------------------------
# Telemetry + entry point
# ---------------------------------------------------------------------------


def _emit_parked_gauges(waiting: int, oldest_age_seconds: int) -> None:
    """Best-effort gauges of the escalation wait, emitted every sweep (0 too)."""
    try:
        _cloudwatch_client.put_metric_data(
            Namespace=METRIC_NAMESPACE,
            MetricData=[
                {
                    "MetricName": METRIC_SUPERVISOR_PARKED_ORCHESTRATIONS,
                    "Value": waiting,
                    "Unit": UNIT_COUNT,
                },
                {
                    "MetricName": METRIC_SUPERVISOR_PARKED_OLDEST_AGE_SECONDS,
                    "Value": oldest_age_seconds,
                    "Unit": UNIT_SECONDS,
                },
            ],
        )
    except Exception as exc:  # noqa: BLE001 — telemetry must not break the sweep
        _logger.warning("supervisor watchdog: gauge emit failed: %s", exc)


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

    parked = _query_parked_orchestrations()
    if parked is None:
        # The status-index is not usable yet. Not an error: no metric, no
        # raise. The tracking sweep above has already run; the next run tries
        # the parked sweep again. The gauges are not emitted, since a 0 would
        # read as "nothing is parked" when the sweep did not look.
        counts["parkedSweepSkipped"] = True
        _emit_metric(counts["stalled"])
    else:
        counts["scannedParked"] = len(parked)
        waiting_since: list[datetime] = []
        for orchestration in parked:
            try:
                requested_at = _process_parked(
                    orchestration, now, now_epoch, approval_seconds, counts
                )
                if requested_at is not None:
                    waiting_since.append(requested_at)
            except Exception:  # noqa: BLE001
                counts["errors"] += 1
                _logger.exception(
                    "supervisor watchdog: parked orchestration %s failed",
                    orchestration.get("orchestrationId"),
                )

        counts["parkedWaiting"] = len(waiting_since)
        counts["parkedOldestAgeSeconds"] = (
            max(0, int((now - min(waiting_since)).total_seconds()))
            if waiting_since
            else 0
        )
        _emit_parked_gauges(counts["parkedWaiting"], counts["parkedOldestAgeSeconds"])
        _emit_metric(counts["stalled"] + counts["parkedExpired"])

    if counts["errors"]:
        # Surface through the Lambda Errors alarm. Safe to retry: every write
        # above is conditional.
        raise RuntimeError(
            f"supervisor watchdog: {counts['errors']} row(s) failed; summary={counts}"
        )
    return counts
