"""Watchdog module — scheduled sweep that reconciles lost node-completed events.

A self-contained Lambda handler, run on an EventBridge schedule, that scans the
executions table for executions still in the ``running`` state whose
``startedAt`` is older than a configurable timeout (env
``WORKFLOW_TIMEOUT_SECONDS``, default 1 hour). Each stuck execution is
reconciled: the watchdog shares the executor's schedule_frontier as the single
dispatch serialization point, re-evaluates frontier readiness (schedule-triggered
read-mostly operation), and dispatches ready nodes atomically. Nodes that have
been completed but whose event was lost recover via their durable checkpoint
(``EXECUTIONS_TABLE.nodeResults[nodeId]`` persisted by the Worker before event
emission). If reconciliation finds no recoverable nodes, the execution is marked
``failed`` — idempotently, via a conditional update guarding
``status == 'running'`` — and a ``workflow.failed`` event is emitted through the
shared events module so the rest of the system (fan-out, UI, metrics) reacts to
the timeout exactly as it would to any other terminal failure.

Design contract (Decision O4):
  * Shared executor internals: imports and reuses schedule_frontier as the single
    dispatch serialization point. Reconcile-or-fail semantics ensure a lost
    node-completed event is recovered within one watchdog cycle without doubling
    dispatch.
  * Scoped read-mostly grants: once schedule_frontier is evaluated, the
    watchdog operates schedule-triggered (read-only probe of frontier state;
    write only on final failure). No mutual-exclusion coupling — executor may
    advance concurrently; frontier evaluation is atomic per execution.
  * Idempotent: the conditional update (status == 'running' guard) means a
    concurrent sweep, a redelivered schedule tick, or a race with the executor
    advancing the execution all resolve to a no-op (no duplicate workflow.failed).
  * Best-effort telemetry: a CloudWatch metric of the number of reconciled
    executions is emitted per sweep but never allowed to break the sweep.

Timeout semantics (CIT-582 / CIT-594):
  * The execution timeout is checked BEFORE the watchdog re-drives a node. A run
    past its timeout is failed, not reconciled or re-dispatched, so a failing
    node cannot keep a run alive past its limit sweep after sweep. A run whose
    nodes are all terminal is still finalized: that records what the nodes
    already did and re-drives nothing.
  * The workflow's own ``timeout`` field (seconds, on the workflows table item)
    overrides the deployment default ``WORKFLOW_TIMEOUT_SECONDS``. It is clamped
    to ``MAX_WORKFLOW_TIMEOUT_SECONDS`` (24 h); a missing or unusable value
    falls back to the default. The step runner pins the resolved value on the
    execution row at start (``workflowTimeoutSnapshot``, CIT-601), so editing
    the workflow later does not move the deadline of a run in flight. Only an
    execution without the attribute (started before pinning) reads the live
    workflow row; that logs one line and emits ``TimeoutSourceFallback``.
    Enforcement granularity is the sweep interval (5 minutes).
  * ``retryPolicy.maxRetries`` is capped at ``retry.MAX_RETRIES_PLATFORM_CAP``
    when a stalled node is re-dispatched.

All timestamps are ISO 8601 UTC, matching the executor's ``startedAt`` writes.
"""

import boto3
import json
import logging
import os
from datetime import datetime, timezone, timedelta

from botocore.exceptions import ClientError

# Tracing foundation (architect task 5459301e-1e7b-4bfd-bccb-b106aba2748c):
# this module is its own Lambda entry point (workflowTimeoutWatchdogFunction),
# not reached via executor.py's import chain — import BEFORE the boto3
# client(s) below and before `import events` (which constructs its own
# EventBridge client at module scope) so patch_all() instruments botocore
# ahead of any client creation.
import common.tracing as tracing  # import activates tracing as a side effect
from common.dynamo_pagination import collect_items

import events

# Decision O4: the watchdog is no longer "executions-table + events only".
# It now READS the workflows table and SHARES the executor's re-entry
# primitive (schedule_frontier) + failure path, so reconcile/re-dispatch use
# exactly one implementation of ready-set + conditional-dispatch logic
# (build-once, never a parallel reconcile impl). This is a deliberate revision
# of the old "no executor coupling" constraint, justified by the acceptance
# target "a lost node-completed event reconciles within one watchdog cycle".
import executor
from dag import find_ready_nodes
from retry import effective_max_retries

# DynamoDB table name from environment (same convention as executor.py).
EXECUTIONS_TABLE = os.environ.get('EXECUTIONS_TABLE', 'citadel-executions-dev')
WORKFLOWS_TABLE = os.environ.get('WORKFLOWS_TABLE', 'citadel-workflows-dev')

# Shared workflow metric namespace — kept in sync with the fan-out Lambda and
# the arbiter node-metric emitters so all workflow telemetry lands in one place.
METRIC_NAMESPACE = 'Citadel/Workflows'
TIMEOUT_METRIC_NAME = 'WorkflowTimedOut'

# Sensible default timeout: 1 hour. A workflow still running after an hour is
# almost certainly stuck (a lost node-completed event, a crashed worker, etc.).
DEFAULT_TIMEOUT_SECONDS = 3600

# The workflow ``timeout`` contract (clamp, pinned attribute) lives in
# common.workflow_timeout so the executor, which pins the value at start, and
# this watchdog share one definition. Re-exported: tests and callers use these
# names on this module. MAX_WORKFLOW_TIMEOUT_SECONDS is 86400 (24 hours).
from common import workflow_timeout

MAX_WORKFLOW_TIMEOUT_SECONDS = workflow_timeout.MAX_WORKFLOW_TIMEOUT_SECONDS
PINNED_TIMEOUT_ATTR = workflow_timeout.PINNED_TIMEOUT_ATTR
resolve_workflow_timeout = workflow_timeout.resolve_workflow_timeout

# Per-node stall detection (decisions O6). A node still 'running' with no
# persisted completion after NODE_STALL_TIMEOUT_SECONDS * NODE_STALL_FACTOR is
# treated as stalled (worker crashed / dispatch lost). Default 900s (the
# worker Lambda's 15-min ceiling) * 2. Clamped per-node overrides are DEFERRED
# (decision O6) — a workflow definition cannot set a per-node timeout yet.
DEFAULT_NODE_STALL_TIMEOUT_SECONDS = 900
DEFAULT_NODE_STALL_FACTOR = 2

# DynamoDB resource (constructed at import; neutralised by boto3 stubs in tests).
_dynamodb = boto3.resource('dynamodb')
_executions_table = _dynamodb.Table(EXECUTIONS_TABLE)
_workflows_table = _dynamodb.Table(WORKFLOWS_TABLE)

# Lazy CloudWatch client — constructed on first use so module import never
# resolves credentials (same lazy pattern the executor uses for SQS).
_cw_client = None

_logger = logging.getLogger(__name__)


def _get_cw_client():
    """Lazily construct the boto3 CloudWatch client. Cached per process."""
    global _cw_client
    if _cw_client is None:
        _cw_client = boto3.client('cloudwatch')
    return _cw_client


def _now() -> datetime:
    """Return current UTC time (aware)."""
    return datetime.now(timezone.utc)


def _timeout_seconds() -> int:
    """Resolve the timeout window from the environment.

    Falls back to DEFAULT_TIMEOUT_SECONDS if the env var is unset, non-numeric,
    or non-positive — a misconfigured timeout must never make the watchdog fail
    live executions aggressively (or scan with a nonsensical window).
    """
    raw = os.environ.get('WORKFLOW_TIMEOUT_SECONDS')
    if raw is None:
        return DEFAULT_TIMEOUT_SECONDS
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_TIMEOUT_SECONDS
    return value if value > 0 else DEFAULT_TIMEOUT_SECONDS


def _parse_iso(ts: str):
    """Parse an ISO 8601 timestamp into an aware UTC datetime, or None."""
    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(str(ts).replace('Z', '+00:00'))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _scan_running() -> list:
    """Scan the executions table for items with status == 'running'.

    The table is keyed only by executionId (no status index), so a filtered
    Scan is the correct access pattern for this low-frequency sweep. Terminal
    executions (completed/failed/cancelled) are excluded at the source by the
    filter, so they are never even considered for timeout.

    Pagination uses the shared ``common.dynamo_pagination.collect_items``
    helper (finding: PR213 CI hang) instead of a bare loop that never
    terminates against a MagicMock table stub. Behaviour unchanged.
    """
    scan_kwargs = {
        'FilterExpression': '#s = :running',
        'ExpressionAttributeNames': {'#s': 'status'},
        'ExpressionAttributeValues': {':running': 'running'},
    }
    return collect_items(_executions_table.scan, **scan_kwargs)


def _fail_stuck(execution: dict, now: datetime, timeout: int) -> bool:
    """Idempotently mark a single stuck execution as failed and emit an event.

    Returns True if THIS invocation performed the transition (and emitted the
    event), False if the execution was already terminal (conditional check
    failed) — the caller uses this to count and to avoid double-emitting.
    """
    execution_id = execution.get('executionId')
    workflow_id = execution.get('workflowId', '')
    failed_at = now.isoformat()
    error = f'Workflow execution timed out after exceeding {timeout}s while running'

    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression='SET #status = :failed, #error = :error, #failedAt = :failedAt',
            # Guard: only transition while still running. This is the
            # idempotency lock — a racing sweep or the executor beating us to
            # a terminal state makes this a no-op.
            ConditionExpression='#status = :running',
            ExpressionAttributeNames={
                '#status': 'status',
                '#error': 'error',
                '#failedAt': 'failedAt',
            },
            ExpressionAttributeValues={
                ':failed': 'failed',
                ':running': 'running',
                ':error': error,
                ':failedAt': failed_at,
            },
        )
    except ClientError as exc:
        code = exc.response.get('Error', {}).get('Code')
        if code == 'ConditionalCheckFailedException':
            _logger.info(
                'watchdog: execution executionId=%s no longer running; skipping',
                execution_id,
            )
            return False
        # Any other DynamoDB error is unexpected — log with context and re-raise
        # so the sweep surfaces the failure (never swallow DB write errors).
        _logger.error(
            'watchdog: update_item failed for executionId=%s: %s',
            execution_id, exc,
        )
        raise

    _logger.warning(
        'watchdog: failing stuck execution executionId=%s workflowId=%s startedAt=%s',
        execution_id, workflow_id, execution.get('startedAt', ''),
    )

    # Emit the terminal workflow.failed via the shared events module. Timeout is
    # execution-level, so there is no single failing node (failed_node_id='').
    events.publish_workflow_failed(
        execution_id=execution_id,
        workflow_id=workflow_id,
        failed_node_id='',
        error=error,
        failed_at=failed_at,
    )
    return True


def _emit_metric(timed_out_count: int) -> None:
    """Best-effort CloudWatch metric of timed-out executions for this sweep."""
    try:
        _get_cw_client().put_metric_data(
            Namespace=METRIC_NAMESPACE,
            MetricData=[{
                'MetricName': TIMEOUT_METRIC_NAME,
                'Value': timed_out_count,
                'Unit': 'Count',
                'Timestamp': _now(),
            }],
        )
    except Exception as exc:  # noqa: BLE001 — telemetry must not raise
        _logger.warning('watchdog: metric emit failed: %s', exc)


def _emit_watchdog_execution_error_metric(error_count: int) -> None:
    """Best-effort CloudWatch metric for per-execution errors in a sweep."""
    try:
        _get_cw_client().put_metric_data(
            Namespace='Citadel/StepRunner',
            MetricData=[{
                'MetricName': 'WatchdogExecutionError',
                'Value': error_count,
                'Unit': 'Count',
                'Timestamp': _now(),
            }],
        )
    except Exception as exc:  # noqa: BLE001 — telemetry must not raise
        _logger.warning('watchdog: error metric emit failed: %s', exc)


def _node_stall_seconds() -> int:
    """Resolve the per-node stall threshold: NODE_STALL_TIMEOUT_SECONDS *
    NODE_STALL_FACTOR, each falling back to its default on unset/invalid/non-
    positive values (a misconfigured value must never make the watchdog
    re-dispatch or fail nodes aggressively)."""
    def _pos(name: str, default: int) -> int:
        raw = os.environ.get(name)
        if raw is None:
            return default
        try:
            value = int(raw)
        except (TypeError, ValueError):
            return default
        return value if value > 0 else default

    return _pos('NODE_STALL_TIMEOUT_SECONDS', DEFAULT_NODE_STALL_TIMEOUT_SECONDS) * \
        _pos('NODE_STALL_FACTOR', DEFAULT_NODE_STALL_FACTOR)


def _load_workflow(workflow_id: str) -> dict:
    """Load a workflow row (read-only GetItem). Returns {} when absent."""
    if not workflow_id:
        return {}
    resp = _workflows_table.get_item(Key={'workflowId': workflow_id})
    return resp.get('Item') or {}


def _load_workflow_for_execution(execution: dict) -> dict:
    """Load the workflow definition pinned to this execution (CIT-259 H5).

    Uses the inline snapshot when present; falls back to the LIVE row for
    pre-CIT-259 executions and emits a CloudWatch metric so the fallback
    rate is observable.
    """
    snapshot_def = execution.get('workflowDefinitionSnapshot')
    snapshot_cfg = execution.get('workflowConfigurationSnapshot')
    if snapshot_def is not None:
        return {
            'workflowId': execution.get('workflowId', ''),
            'definition': snapshot_def,
            'configuration': snapshot_cfg or '{}',
        }
    # Fallback for pre-CIT-259 executions
    try:
        _get_cw_client().put_metric_data(
            Namespace='Citadel/StepRunner',
            MetricData=[{
                'MetricName': 'WorkflowPinFallback',
                'Value': 1,
                'Unit': 'Count',
                'Timestamp': _now(),
            }],
        )
    except Exception:  # noqa: BLE001 — telemetry must not raise
        pass
    return _load_workflow(execution.get('workflowId', ''))


def _definition_nodes_edges(workflow: dict) -> tuple[list, list]:
    definition = workflow.get('definition', '{}')
    if isinstance(definition, str):
        try:
            definition = json.loads(definition)
        except ValueError:
            definition = {}
    return definition.get('nodes', []) or [], definition.get('edges', []) or []


def _has_ready_node(execution: dict, nodes: list, edges: list, now: datetime | None = None) -> bool:
    """True when a pending node has all predecessors terminal (its dispatch
    signal was lost) and is not waiting out a retry backoff. Re-driving it
    dispatches a node, so the caller checks the execution timeout first."""
    node_results = execution.get('nodeResults', {})
    status_map = {n['id']: node_results.get(n['id'], {}).get('status', 'pending') for n in nodes}
    return any(
        not executor.retry_backoff_pending(node_results.get(nid), now)
        for nid in find_ready_nodes(nodes, edges, status_map)
    )


def _is_lost_finalize(execution: dict, nodes: list) -> bool:
    """True when every node is terminal but the execution is still 'running'
    (a lost finalize). Re-driving it dispatches nothing: it only records the
    outcome the nodes already reached."""
    node_results = execution.get('nodeResults', {})
    return bool(nodes) and all(
        node_results.get(n['id'], {}).get('status', 'pending') in ('completed', 'skipped', 'failed', 'unreachable')
        for n in nodes
    ) and execution.get('status') == 'running'


def _has_reconcilable_frontier(execution: dict, nodes: list, edges: list) -> bool:
    """True when persisted state shows a lost-event frontier to re-drive: a
    ready pending node (see ``_has_ready_node``), OR all nodes terminal while
    the execution is still 'running' (a lost finalize)."""
    return _has_ready_node(execution, nodes, edges) or _is_lost_finalize(execution, nodes)


def _find_stalled_node(execution: dict, now: datetime, node_stall: int):
    """Return the id of a node 'running' past the node-stall threshold with no
    persisted completion, else None. Absence of a parseable startedAt means the
    node's age can't be judged — skip it conservatively (never re-dispatch/fail
    on unknown age)."""
    cutoff = now - timedelta(seconds=node_stall)
    for nid, nr in (execution.get('nodeResults') or {}).items():
        if nr.get('status') != 'running':
            continue
        started = _parse_iso(nr.get('startedAt', ''))
        if started is not None and started <= cutoff:
            return nid
    return None


def _reconcile_or_fail_node(execution: dict, workflow: dict, node_id: str) -> str:
    """A stalled node: re-dispatch if retries remain (a stall is a transient
    infra/timeout condition), else drive it (and the execution) to terminal
    failure via the executor's own failure path.

    Re-dispatch flips the node running->pending under a conditional guard
    (status = running) so if the original worker completed in the meantime the
    flip is a no-op; the executor's shared schedule_frontier then re-dispatches
    it via the conditional pending->running guard. First-write-wins on the
    completion means a late original completion + the re-dispatch converge to a
    single recorded completion (recorded-state exactly-once; agent body may run
    twice — decision O7)."""
    execution_id = execution['executionId']
    nodes, _edges = _definition_nodes_edges(workflow)
    node_def = next((n for n in nodes if n['id'] == node_id), None)
    retry_policy = (node_def or {}).get('data', {}).get('retryPolicy', {}) if node_def else {}
    # Author-controlled: capped at the platform maximum (CIT-582).
    max_retries = effective_max_retries(
        retry_policy.get('maxRetries', 0) if isinstance(retry_policy, dict) else 0
    )
    retry_count = execution.get('nodeResults', {}).get(node_id, {}).get('retryCount', 0)

    if retry_count < max_retries:
        try:
            _executions_table.update_item(
                Key={'executionId': execution_id},
                UpdateExpression='SET nodeResults.#nid.#status = :pending, nodeResults.#nid.#rc = :rc',
                ConditionExpression='nodeResults.#nid.#status = :running',
                ExpressionAttributeNames={'#nid': node_id, '#status': 'status', '#rc': 'retryCount'},
                ExpressionAttributeValues={
                    ':pending': 'pending', ':running': 'running', ':rc': retry_count + 1,
                },
            )
        except ClientError as exc:
            if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
                # The node left 'running' meanwhile (worker completed / another
                # sweep acted) — benign, nothing to re-dispatch.
                return 'node_progressed'
            _logger.error('watchdog: stall re-dispatch flip failed for %s/%s: %s',
                          execution_id, node_id, exc)
            raise
        fresh = executor._load_execution(execution_id) or execution
        executor.schedule_frontier(fresh, workflow)
        _logger.warning('watchdog: re-dispatched stalled node executionId=%s nodeId=%s (retry %d/%d)',
                        execution_id, node_id, retry_count + 1, max_retries)
        return 're_dispatched'

    # Retries exhausted (or none configured) -> terminal via the executor's
    # failure path (marks node + execution failed, emits workflow.failed).
    executor.handle_node_failure(
        execution_id, node_id,
        'Node execution stalled and exceeded the node stall timeout',
    )
    _logger.warning('watchdog: failed stalled node (retries exhausted) executionId=%s nodeId=%s',
                    execution_id, node_id)
    return 'node_failed'


def _reconcile(execution: dict, workflow: dict) -> str:
    """Re-drive a lost-event frontier: repair any false-branch skip lost to a
    crash, then re-derive + dispatch/finalize via the shared schedule_frontier.
    Idempotent (conditional dispatch/finalize guards)."""
    execution_id = execution['executionId']
    executor._reconcile_completed_edges(execution, workflow)
    fresh = executor._load_execution(execution_id) or execution
    executor.schedule_frontier(fresh, workflow)
    _logger.info('watchdog: reconciled lost-event frontier executionId=%s', execution_id)
    return 'reconciled'


def _effective_age_seconds(execution: dict, started: datetime, now: datetime) -> float:
    """Compute the effective running time of an execution in seconds,
    excluding time spent parked (paused).

    ``pausedSeconds`` (numeric, default 0) is the total paused time already
    accumulated by the step runner.  If the execution is *currently* paused
    (``pausedAt`` is set), the ongoing pause duration ``now - pausedAt`` is
    also subtracted so the watchdog does not kill an execution the moment it
    resumes from a long park.
    """
    wall_clock = (now - started).total_seconds()

    # Total previously-accumulated paused time.
    try:
        paused_seconds = float(execution.get('pausedSeconds') or 0)
    except (TypeError, ValueError):
        paused_seconds = 0.0

    # Ongoing pause (execution is currently parked).
    paused_at = _parse_iso(execution.get('pausedAt'))
    ongoing_pause = (now - paused_at).total_seconds() if paused_at else 0.0

    effective = wall_clock - paused_seconds - ongoing_pause
    return max(effective, 0.0)


TIMEOUT_SOURCE_FALLBACK_METRIC = 'TimeoutSourceFallback'


def _emit_timeout_source_fallback_metric() -> None:
    """Count one execution whose timeout had to be read from the live workflow
    row. Same namespace as ``WorkflowPinFallback``; telemetry never raises."""
    try:
        _get_cw_client().put_metric_data(
            Namespace='Citadel/StepRunner',
            MetricData=[{
                'MetricName': TIMEOUT_SOURCE_FALLBACK_METRIC,
                'Value': 1,
                'Unit': 'Count',
                'Timestamp': _now(),
            }],
        )
    except Exception:  # noqa: BLE001 — telemetry must not raise
        _logger.warning('watchdog: %s metric emit failed', TIMEOUT_SOURCE_FALLBACK_METRIC)


def _execution_timeout_seconds(execution: dict, default: int, cache: dict | None = None) -> int:
    """The timeout that applies to this execution (CIT-601).

    The step runner pins the resolved workflow timeout on the execution row at
    start (``workflowTimeoutSnapshot``), so a blueprint edited mid-run does not
    move the deadline. A pinned ``0`` means the workflow had no usable timeout:
    ``default`` (the deployment-wide ``WORKFLOW_TIMEOUT_SECONDS``) applies.

    Only an execution that lacks the attribute (started before this deploy)
    reads the LIVE workflow row, once per workflow per sweep when ``cache`` is
    passed. That path logs one line and emits ``TimeoutSourceFallback``. A
    failed read falls back to ``default`` and is logged; it never stops the
    sweep.

    SUNSET: remove the live-row fallback (and the metric) once the longest
    allowed execution timeout (``MAX_WORKFLOW_TIMEOUT_SECONDS``, 24 h) has
    passed since the deploy that started pinning; every run still in flight
    then carries the attribute.
    """
    pinned = execution.get(PINNED_TIMEOUT_ATTR)
    if pinned is not None:
        return resolve_workflow_timeout(pinned, default)
    workflow_id = execution.get('workflowId', '')
    if not workflow_id:
        return default
    _logger.warning(
        'watchdog: execution %s has no pinned timeout; reading the live workflow '
        'row for workflowId=%s (pre-pinning execution)',
        execution.get('executionId', ''), workflow_id,
    )
    _emit_timeout_source_fallback_metric()
    if cache is not None and workflow_id in cache:
        raw = cache[workflow_id]
    else:
        try:
            raw = _load_workflow(workflow_id).get('timeout')
        except ClientError as exc:
            _logger.error(
                'watchdog: workflow timeout lookup failed for workflowId=%s: %s; using default',
                workflow_id, exc,
            )
            raw = None
        if cache is not None:
            cache[workflow_id] = raw
    return resolve_workflow_timeout(raw, default)


def _process_execution(execution: dict, now: datetime, exec_timeout: int, node_stall: int,
                       timeout_cache: dict | None = None) -> str:
    """Give one running execution a DEFINITE disposition (never silence a stuck
    run). Ordered: the execution timeout first, so a run past its timeout is
    never re-driven; then reconcile a lost-event frontier, then stalled-node
    reconcile-or-fail.

    ``exec_timeout`` is the deployment default; the workflow's own ``timeout``
    field overrides it (see ``_execution_timeout_seconds``).

    Returns one of: reconciled, re_dispatched, node_progressed, node_failed,
    execution_failed, healthy, skipped, race_noop."""
    node_results = execution.get('nodeResults') or {}
    exec_timeout = _execution_timeout_seconds(execution, exec_timeout, timeout_cache)

    # Effective age excludes time spent parked (pausedSeconds accumulated by
    # the step runner, plus any ongoing pause measured from pausedAt).
    started = _parse_iso(execution.get('startedAt', ''))
    timed_out = started is not None and _effective_age_seconds(execution, started, now) > exec_timeout

    # Per-node reconcile/stall only when we have per-node state AND a workflow
    # to read the graph from. (Executions without nodeResults fall straight to
    # the execution-level backstop.)
    if node_results:
        workflow = _load_workflow_for_execution(execution)
        if workflow:
            nodes, edges = _definition_nodes_edges(workflow)
            # A lost finalize re-drives no node: it records the outcome the
            # nodes already reached, so it is allowed even past the timeout.
            if _is_lost_finalize(execution, nodes):
                return _reconcile(execution, workflow)
            # Every path below re-dispatches a node. Past the timeout none of
            # them runs (CIT-594): the run is failed by the backstop instead,
            # so a failing node cannot keep it alive sweep after sweep.
            if not timed_out:
                if _has_ready_node(execution, nodes, edges, now):
                    return _reconcile(execution, workflow)
                stalled = _find_stalled_node(execution, now, node_stall)
                if stalled is not None:
                    return _reconcile_or_fail_node(execution, workflow, stalled)

    # Execution-level backstop: fail an execution whose *effective* running
    # time exceeds its timeout.
    if started is None:
        _logger.info(
            'watchdog: execution executionId=%s has no parseable startedAt; skipping',
            execution.get('executionId'),
        )
        return 'skipped'
    if timed_out:
        return 'execution_failed' if _fail_stuck(execution, now, exec_timeout) else 'race_noop'
    return 'healthy'


def handler(event, context):
    """Scheduled entry point: reconcile or fail every stuck running execution.

    Ordered per execution (never silence a stuck run): reconcile a lost-event
    frontier, else reconcile-or-fail a stalled node, else fail the execution at
    the execution-level backstop. Returns a small summary dict for
    observability.

    CIT-123 slice 3 (scope item f): this sweep is DELIBERATELY scoped to
    ``status=='running'`` executions ONLY, matching ``_scan_running``'s
    filter and the design's explicit downstream-consumer-safety requirement
    that the watchdog's primary scan never picks up a 'failed' execution with
    an in-flight unwind. A stalled unwind lives on an ALREADY-'failed'
    execution (D7) and is therefore handled by the separate
    ``reconcile_stalled_compensations`` sweep below, never folded into this
    loop.
    """
    now = _now()
    timeout = _timeout_seconds()
    node_stall = _node_stall_seconds()

    scanned = 0
    timed_out = 0
    reconciled = 0
    re_dispatched = 0
    node_failed = 0
    errors: list[str] = []
    timeout_cache: dict = {}  # workflowId -> raw ``timeout`` field, one read per sweep
    for execution in _scan_running():
        scanned += 1
        try:
            disposition = _process_execution(execution, now, timeout, node_stall, timeout_cache)
            if disposition == 'execution_failed':
                timed_out += 1
            elif disposition == 'reconciled':
                reconciled += 1
            elif disposition == 're_dispatched':
                re_dispatched += 1
            elif disposition == 'node_failed':
                node_failed += 1
        except Exception:
            execution_id = execution.get('executionId', 'UNKNOWN')
            _logger.exception(
                'Watchdog sweep failed for execution',
                extra={
                    'component': 'TimeoutWatchdog',
                    'executionId': execution_id,
                    'action': 'process_execution_error',
                },
            )
            errors.append(execution_id)

    _emit_metric(timed_out)

    summary = {
        'scanned': scanned,
        'timedOut': timed_out,
        'reconciled': reconciled,
        'reDispatched': re_dispatched,
        'nodeFailed': node_failed,
        'errors': len(errors),
        'errorExecutionIds': errors[:20],
    }
    _logger.info(
        'Watchdog sweep complete',
        extra={'component': 'TimeoutWatchdog', 'summary': summary},
    )
    if errors:
        _emit_watchdog_execution_error_metric(len(errors))

    return summary


# ---------------------------------------------------------------------------
# CIT-123 slice 3 — stalled compensation-unwind detection (scope item f).
#
# A running unwind lives on an execution whose top-level ``status`` is
# ALREADY 'failed' (design D7 — compensation never introduces a new
# top-level status), with ``compensationStatus == 'running'``. That
# execution is therefore INVISIBLE to ``_scan_running``/``handler`` above by
# design (both filter on status=='running', per the downstream-consumer-
# safety requirement). Without a dedicated sweep, a compensation dispatched
# to the not-yet-built worker seam (slice 4) that never replies would stall
# SILENTLY forever — this sweep is that missing detection, satisfying "a
# stalled unwind must be detected, not silent" without changing what the
# primary running-execution scan considers terminal.
#
# Scan strategy note: DynamoDB has no GSI on ``compensationStatus`` today (no
# schema/CDK change in this slice's scope), so this reuses the same
# unindexed Scan + FilterExpression pattern ``_scan_running`` already uses
# for ``status`` — acceptable for the same reason that one is: a low-
# frequency scheduled sweep, not a hot path.
# ---------------------------------------------------------------------------


def _scan_compensating() -> list:
    """Scan the executions table for items with compensationStatus == 'running'.

    Mirrors ``_scan_running``'s pagination pattern exactly — both now share
    ``common.dynamo_pagination.collect_items`` (finding: PR213 CI hang).
    """
    scan_kwargs = {
        'FilterExpression': '#cs = :running',
        'ExpressionAttributeNames': {'#cs': 'compensationStatus'},
        'ExpressionAttributeValues': {':running': 'running'},
    }
    return collect_items(_executions_table.scan, **scan_kwargs)


def _find_stalled_compensation(execution: dict, now: datetime, node_stall: int):
    """Return the id of a #comp pseudo-node stuck 'compensating' past the
    node-stall threshold, else None. Reuses the SAME stall window as forward
    node stall detection (``NODE_STALL_TIMEOUT_SECONDS`` *
    ``NODE_STALL_FACTOR``) — a compensation is a single deterministic
    governed tool call (design D2), materially cheaper than an agent turn,
    so the forward-node threshold is a conservative (generous) upper bound,
    not an undersized one. Absence of a parseable ``dispatchedAt`` is judged
    conservatively (never fails on unknown age), matching
    ``_find_stalled_node``'s convention exactly."""
    cutoff = now - timedelta(seconds=node_stall)
    for key, nr in (execution.get('nodeResults') or {}).items():
        if not key.endswith('#comp') or nr.get('status') != 'compensating':
            continue
        dispatched = _parse_iso(nr.get('dispatchedAt', ''))
        if dispatched is not None and dispatched <= cutoff:
            return key
    return None


def _fail_stalled_compensation(execution: dict, comp_key: str) -> bool:
    """Idempotently mark one stalled #comp pseudo-node
    'compensation_failed' and STOP the unwind (onFailure='stop', decision
    dfe2d9a1 — the only mode this slice implements), recording the stop
    point on ``compensationSummary`` exactly like a worker-reported failure
    would (design D6/D7). The conditional guard (#status = 'compensating')
    makes this a no-op if another sweep or a late worker reply already
    advanced the node — returns False in that case, True if THIS call
    performed the transition."""
    execution_id = execution['executionId']
    original_node_id = comp_key[: -len('#comp')]
    summary = execution.get('compensationSummary', {'completed': [], 'failed': []})
    new_summary = {
        **summary,
        'failed': summary.get('failed', []) + [original_node_id],
        'stoppedAt': original_node_id,
        'reason': 'compensation_stalled',
    }
    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=(
                'SET nodeResults.#cid.#status = :failed, '
                'nodeResults.#cid.#error = :error, '
                '#compStatus = :partial, #compSummary = :summary'
            ),
            ConditionExpression='nodeResults.#cid.#status = :compensating',
            ExpressionAttributeNames={
                '#cid': comp_key,
                '#status': 'status',
                '#error': 'error',
                '#compStatus': 'compensationStatus',
                '#compSummary': 'compensationSummary',
            },
            ExpressionAttributeValues={
                ':failed': 'compensation_failed',
                ':error': 'compensation stalled: exceeded the node stall timeout with no worker reply',
                ':partial': 'partial',
                ':summary': new_summary,
                ':compensating': 'compensating',
            },
        )
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            return False
        _logger.error(
            'watchdog: stalled-compensation fail write failed for executionId=%s node=%s: %s',
            execution_id, comp_key, exc,
        )
        raise

    _logger.warning(
        'watchdog: failed stalled compensation executionId=%s node=%s',
        execution_id, comp_key,
    )
    return True


def reconcile_stalled_compensations() -> dict:
    """Dedicated sweep for stalled compensation unwinds (scope item f).

    Scans every execution with ``compensationStatus == 'running'``
    (necessarily already ``status == 'failed'`` — D7), and for each one
    whose currently-dispatched #comp pseudo-node has exceeded the node-stall
    threshold with no reply, marks it 'compensation_failed' and stops the
    unwind (decision dfe2d9a1's onFailure='stop'). A healthy in-flight
    compensation (dispatched within the stall window) is left untouched.

    Never touches ``status`` — only ``nodeResults.<key>.status``,
    ``compensationStatus``, and ``compensationSummary``, preserving the
    downstream-consumer-safety invariant that this slice adds no new
    top-level execution status.

    Returns a small summary dict for observability, mirroring ``handler``'s
    shape.
    """
    now = _now()
    node_stall = _node_stall_seconds()

    scanned = 0
    failed = 0
    for execution in _scan_compensating():
        scanned += 1
        comp_key = _find_stalled_compensation(execution, now, node_stall)
        if comp_key is not None:
            if _fail_stalled_compensation(execution, comp_key):
                failed += 1

    return {'scanned': scanned, 'compensationFailed': failed}
