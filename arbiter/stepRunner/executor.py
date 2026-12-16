"""Executor module — orchestration logic for workflow step execution.

Coordinates workflow execution by loading state from DynamoDB, advancing
through the DAG, evaluating conditional edges, handling convergence barriers,
retrying failed nodes, and publishing lifecycle events via EventBridge.

All operations are idempotent — re-processing the same event checks
DynamoDB state first to avoid duplicate work.
"""

import boto3
import json
import logging
import os
import sys
from datetime import datetime, timedelta, timezone
from numbers import Number

from decimal import Decimal

from botocore.exceptions import ClientError

# Tracing foundation (architect task 5459301e-1e7b-4bfd-bccb-b106aba2748c):
# import BEFORE any boto3 client this module (or its `events` sibling)
# constructs, so patch_all() instruments botocore ahead of client creation.
# Hard import — arbiter/common/ is already a required dependency of this
# module (see the `from common import workflow_contract` hard import below),
# so no deferred-bundling fallback is needed here.
import common.tracing as tracing  # import activates tracing as a side effect

import events
from dag import (
    find_root_nodes,
    find_ready_nodes,
    find_convergence_nodes,
    merge_node_configuration,
    topological_sort,
    propagate_skips,
)
from common.approval_requests import (
    AWAITING_APPROVAL,
    EXECUTION_SENTINEL,
    EXECUTION_TOOL_APPROVALS_ATTR,
    TOOL_APPROVALS_ATTR,
    build_approval_request,
    earliest_timeout_seconds,
    sanitize_pending_calls,
    strictest_approver_role,
    tool_scope_key,
)
from condition import evaluate_condition, resolve_field_path, diagnose_resolution_failure
from retry import (
    DEFAULT_BACKOFF_BASE_SECONDS,
    DEFAULT_BACKOFF_MAX_SECONDS,
    backoff_delay_seconds,
    calculate_backoff,
    effective_backoff_seconds,
    effective_max_retries,
    should_retry,
)
from common import workflow_contract
from common import workflow_timeout
from common import failure_taxonomy
from common.usage import aggregate_usage, parse_usage_array
from common.metrics_constants import (
    METRIC_NAMESPACE,
    METRIC_NODE_DURATION_MS,
    METRIC_NODE_FAILURE,
    METRIC_NODE_QUEUE_WAIT_MS,
    METRIC_RETRY_GOVERNANCE_SMELL,
    METRIC_UNSTAMPED_DISPATCH,
    METRIC_RELEASE_DISPATCH_EVALUATED,
    METRIC_RELEASE_DISPATCH_WOULD_BLOCK,
    METRIC_RELEASE_DISPATCH_REFUSED,
    METRIC_APPROVAL_DISPATCH_EVALUATED,
    METRIC_APPROVAL_DISPATCH_WOULD_BLOCK,
    METRIC_APPROVAL_DISPATCH_REFUSED,
    METRIC_APPROVAL_PARK_FAILED,
    METRIC_AUTHORITY_DISPATCH_EVALUATED,
    METRIC_AUTHORITY_DISPATCH_WOULD_BLOCK,
    METRIC_AUTHORITY_DISPATCH_REFUSED,
    UNIT_MILLISECONDS,
    UNIT_COUNT,
    DIMENSION_WORKFLOW_ID,
    DIMENSION_RELEASE_MODE,
    DIMENSION_RELEASE_OUTCOME,
    METRIC_CANARY_ASSIGNMENT,
    DIMENSION_RELEASE_ARM,
)

# ---------------------------------------------------------------------------
# Governance package import (release gate, approval gate, authority gate).
#
# Mirrors supervisor/index.py's ``_load_governance_package`` exactly (same
# private-namespace loading technique, same fail-closed contract). It loads the
# submodules the three dispatch gates of this choke point need: ``hierarchy``
# (mode + effective_at resolution), ``release_resolution`` (pointer/release
# lookup), ``grandfathering`` (the ported pure rule), ``record_approval`` and
# ``release_gate_mode``, and, since CIT-817, the authority-graph machinery:
# ``models``, ``engine``, ``ledger`` and ``dispatch_authority_mode``. Until
# CIT-817 the engine, ledger and models were deliberately NOT loaded here, so
# the supervisor's DENY/ESCALATE authority machinery never saw a workflow node.
#
# Deployment note: the Step Runner Lambda's asset is
# `code.fromAsset(ARBITER_ROOT/stepRunner)` only (backend/lib/
# arbiter-stack.ts's StepRunnerFunction) — unlike the Supervisor, which
# widens its own `entry` to the arbiter/ root. governance/ is instead
# staged into the shared `catalogLayer` (see arbiter-stack.ts's
# ArbiterCatalogLayer bundling command, which copies the whole directory) at
# /opt/python/governance/, so it is loaded from the layer path rather than a
# sibling directory.
_stepRunner_dir = os.path.dirname(os.path.abspath(__file__))
_arbiter_dir = os.path.dirname(_stepRunner_dir)


def _load_release_governance_modules():
    """Load hierarchy/release_resolution/grandfathering from either the
    sibling arbiter/governance/ directory (pytest / local dev, where
    conftest.py puts arbiter/ on sys.path the same way it does for
    supervisor) or the Lambda layer path /opt/python/governance/
    (deployed Step Runner Lambda). Returns None if neither is available.
    """
    import importlib.util as _ilu

    candidates = [
        os.path.join(_arbiter_dir, 'governance'),
        '/opt/python/governance',
    ]
    pkg_dir = next((c for c in candidates if os.path.isfile(os.path.join(c, '__init__.py'))), None)
    if pkg_dir is None:
        return None

    pkg_name = '_citadel_governance_stepRunner'
    if pkg_name in sys.modules:
        return sys.modules[pkg_name]

    spec = _ilu.spec_from_file_location(
        pkg_name, os.path.join(pkg_dir, '__init__.py'),
        submodule_search_locations=[pkg_dir],
    )
    pkg = _ilu.module_from_spec(spec)
    sys.modules[pkg_name] = pkg
    spec.loader.exec_module(pkg)

    # ``models`` first, as the supervisor loads it: hierarchy, engine and ledger
    # import it relatively, and all of them must see this one module object.
    for submod in (
        'models', 'hierarchy', 'engine', 'ledger', 'release_resolution',
        'grandfathering', 'record_approval', 'release_gate_mode',
        'dispatch_authority_mode',
    ):
        sub_file = os.path.join(pkg_dir, f'{submod}.py')
        if not os.path.isfile(sub_file):
            continue
        sub_spec = _ilu.spec_from_file_location(f'{pkg_name}.{submod}', sub_file)
        sub_mod = _ilu.module_from_spec(sub_spec)
        sys.modules[f'{pkg_name}.{submod}'] = sub_mod
        sub_spec.loader.exec_module(sub_mod)
        setattr(pkg, submod, sub_mod)

    return pkg


try:
    _gov_pkg = _load_release_governance_modules()
    if _gov_pkg is None:
        raise ImportError("governance package files not found for stepRunner")
    load_governance_state = _gov_pkg.hierarchy.load_governance_state
    resolve_release = _gov_pkg.release_resolution.resolve_release
    ReleaseResolutionStatus = _gov_pkg.release_resolution.ReleaseResolutionStatus
    is_grandfathered_pure = _gov_pkg.grandfathering.is_grandfathered_pure
    decide_grandfathered = _gov_pkg.grandfathering.decide_grandfathered
    decide_release_grandfathered = _gov_pkg.grandfathering.decide_release_grandfathered
    # The release gate's own staged mode (CIT-734): the stricter of
    # /citadel/governance/release-gate/{env} and the dispatching
    # organisation's override. Same single-try/except load as the symbols
    # above, so a packaging regression that drops release_gate_mode.py is the
    # same fail-closed refusal, never a silent release-gate bypass.
    resolve_release_gate_mode = _gov_pkg.release_gate_mode.resolve_release_gate_mode
    # Record-approval dispatch gate (this story). Same single-try/except
    # load as every other governance symbol above — a packaging
    # regression that drops record_approval.py surfaces as the SAME
    # fail-closed refusal the release gate already has, never a silent
    # approval-gate bypass.
    resolve_record_approval = _gov_pkg.record_approval.resolve_record_approval
    approval_decide = _gov_pkg.record_approval.decide
    ApprovalStatus = _gov_pkg.record_approval.ApprovalStatus
    ApprovalStatusReadError = _gov_pkg.record_approval.ApprovalStatusReadError
    # Authority-graph dispatch gate (CIT-817). Same single-try/except load as
    # every other governance symbol above: a packaging regression that drops
    # engine.py, ledger.py, models.py or dispatch_authority_mode.py is the same
    # fail-closed refusal, never a silent authority-gate bypass.
    GovernanceEngine = _gov_pkg.engine.GovernanceEngine
    write_finding = _gov_pkg.ledger.write_finding
    DispatchRequest = _gov_pkg.models.DispatchRequest
    ArbitrationDecision = _gov_pkg.models.ArbitrationDecision
    resolve_dispatch_authority_mode = (
        _gov_pkg.dispatch_authority_mode.resolve_dispatch_authority_mode
    )
    _RELEASE_GOVERNANCE_AVAILABLE = True
    _RELEASE_GOVERNANCE_IMPORT_ERROR: str | None = None
except (ImportError, AttributeError) as e:
    # AttributeError: ``_load_release_governance_modules`` skips a submodule
    # whose file is missing, so a dropped file surfaces here as a missing
    # attribute of the package, not as an ImportError.
    # Fail-closed (same doctrine as supervisor/index.py's
    # _GOVERNANCE_AVAILABLE gate): if the release-governance modules are
    # not present in the deployed asset/layer, the release gate refuses
    # every dispatch WHEN ACTIVE (RELEASE_DISPATCH_ENVIRONMENT set) rather
    # than silently skipping the check — see invoke_node below. When
    # RELEASE_DISPATCH_ENVIRONMENT is unset, this deployment hasn't opted
    # into the gate at all, so the missing-package state is irrelevant and
    # invoke_node's own feature-switch check short-circuits before ever
    # consulting this flag.
    _RELEASE_GOVERNANCE_AVAILABLE = False
    _RELEASE_GOVERNANCE_IMPORT_ERROR = str(e)
    _logger_bootstrap = logging.getLogger(__name__)
    _logger_bootstrap.warning(
        "release-governance package unavailable (%s); release-aware "
        "dispatch will refuse if RELEASE_DISPATCH_ENVIRONMENT is set. "
        "This is not a bypass.", e,
    )

# DynamoDB table names from environment
WORKFLOWS_TABLE = os.environ.get('WORKFLOWS_TABLE', 'citadel-workflows-dev')
EXECUTIONS_TABLE = os.environ.get('EXECUTIONS_TABLE', 'citadel-executions-dev')
# Agent config/registry table — same env var name the supervisor
# (agent_config.py) and worker (workerWrapper/index.py) read for their
# agent-record lookups. The approval gate below (this story) is the first
# stepRunner reader of this table.
AGENT_CONFIG_TABLE = os.environ.get('AGENT_CONFIG_TABLE')

# CIT-030: Feature flag for execution pause/resume engine.  Default off —
# behaviour byte-identical to pre-feature when unset or not 'true'.
APPROVAL_GATE_ENABLED = os.environ.get('APPROVAL_GATE_ENABLED', '') == 'true'

# DynamoDB resource
_dynamodb = boto3.resource('dynamodb')
_workflows_table = _dynamodb.Table(WORKFLOWS_TABLE)
_executions_table = _dynamodb.Table(EXECUTIONS_TABLE)

_logger = logging.getLogger(__name__)

# METRIC_NAMESPACE is imported from common.metrics_constants (the shared
# contract module) rather than defined locally — see that module's docstring
# for the namespace-reuse rationale.

# Lazy SQS client for dispatching workflow nodes to the worker. Constructed on
# first use (not at import) so module import never resolves credentials — the
# same pattern the worker uses for its boto3 clients.
_sqs_client = None

# Lazy CloudWatch client for best-effort node telemetry. Same lazy pattern as
# the SQS client: never resolve credentials at import time.
_cloudwatch_client = None


def _get_sqs_client():
    """Lazily construct the boto3 SQS client. Cached per process."""
    global _sqs_client
    if _sqs_client is None:
        _sqs_client = boto3.client('sqs')
    return _sqs_client


def _get_cloudwatch_client():
    """Lazily construct the boto3 CloudWatch client. Cached per process."""
    global _cloudwatch_client
    if _cloudwatch_client is None:
        _cloudwatch_client = boto3.client('cloudwatch')
    return _cloudwatch_client


def _now_iso() -> str:
    """Return current UTC time as ISO 8601 string."""
    return datetime.now(timezone.utc).isoformat()


def _approval_not_expired_condition(expires_at_path: str, now_iso: str):
    """Condition term and values that refuse an approve after ``expiresAt``.

    ``expires_at_path`` is the DynamoDB path of the request's expiry, written
    with the aliases the caller declares for it (``#expiresAt``). ``now_iso``
    must come from ``_now_iso()``: the request's ``expiresAt`` is written as
    ``datetime.now(timezone.utc)...isoformat()``, the same format, and ISO
    strings of that format compare in time order (a missing fraction sorts
    before a present one, as the earlier time does).

    A request with no expiry passes: ``build_approval_request`` stores
    ``expiresAt=None``, which DynamoDB keeps as the NULL type, so the term
    accepts a NULL value as well as an absent attribute. Denial never uses
    this term; the timeout watchdog denies expired requests itself.

    Returns ``(clause, values)``; the caller adds ``'#expiresAt': 'expiresAt'``
    to its attribute names.
    """
    clause = (
        f'(attribute_not_exists({expires_at_path}) '
        f'OR attribute_type({expires_at_path}, :expiryNullType) '
        f'OR {expires_at_path} > :expiryNow)'
    )
    return clause, {':expiryNullType': 'NULL', ':expiryNow': now_iso}


def retry_backoff_pending(node_result, now: datetime | None = None) -> bool:
    """True while a retried node is still inside its backoff window.

    ``handle_node_failure`` stamps ``nodeResults.<node>.retryNotBefore`` (ISO
    8601) when it schedules a retry. A pending node whose stamp is in the
    future must not be dispatched by ``schedule_frontier`` or re-driven by the
    watchdog yet: the delayed SQS message that ``handle_node_failure`` already
    sent is its dispatch. A missing, unreadable or past stamp means the node
    may run (an unreadable stamp never holds a node back).
    """
    if not isinstance(node_result, dict):
        return False
    raw = node_result.get('retryNotBefore')
    if not isinstance(raw, str) or not raw:
        return False
    try:
        not_before = datetime.fromisoformat(raw)
    except ValueError:
        return False
    if not_before.tzinfo is None:
        not_before = not_before.replace(tzinfo=timezone.utc)
    return not_before > (now or datetime.now(timezone.utc))


def _extract_dispatch_generation(update_response, node_id: str):
    """Read the post-increment ``dispatchGeneration`` from an UPDATED_NEW
    update_item response, or None when unavailable/unparseable.

    Defensive by contract: a MagicMock (unit tests that don't model the
    response), a pre-fence row, or a non-numeric value all degrade to None, in
    which case the dispatch message carries no generation and the worker's
    reserve stays unfenced (back-compat). DynamoDB returns numbers as Decimal;
    both Decimal and int are coerced to int."""
    try:
        node = ((update_response.get('Attributes') or {}).get('nodeResults') or {}).get(node_id) or {}
        gen = node.get('dispatchGeneration')
    except Exception:  # noqa: BLE001 — a mock/None response must never break dispatch
        return None
    if isinstance(gen, bool) or not isinstance(gen, Number):
        return None
    return int(gen)


def _log_event(action: str, **fields) -> None:
    """Emit a structured JSON log line for cross-system correlation.

    Every line carries an ``executionId`` (and, where relevant, ``nodeId`` /
    ``workflowId``) so a log search can stitch one execution together across
    the step runner and the worker. Emitted via stdout (Lambda ships stdout to
    CloudWatch Logs), matching the worker's structured-logging convention.
    None-valued fields are dropped to keep lines terse.

    Additive, no-op-safe ``trace_id`` injection (design §"Structured-log
    trace-id inclusion at the cited logger seams both languages"): read via
    ``common.tracing.active_trace_context()``, omitted entirely with no
    active X-Ray segment (the default under pytest / local dev) so the line
    is byte-identical to the pre-feature shape.
    """
    payload = {'component': 'StepRunner', 'action': action}
    payload.update({k: v for k, v in fields.items() if v is not None})
    trace_context = tracing.active_trace_context()
    if trace_context and trace_context.get('traceId'):
        payload['trace_id'] = trace_context['traceId']
    try:
        line = json.dumps(payload)
    except RecursionError:
        # A logged value taken from node output (``actual`` in
        # condition_evaluated) can be a list nested deeper than the encoder's
        # stack allows, although json.loads accepted it. Log its type instead
        # so the log line cannot fail the caller.
        line = json.dumps({
            k: v if isinstance(v, (str, int, float, bool)) else '<%s>' % type(v).__name__
            for k, v in payload.items()
        })
    print(line)


def _duration_ms(started_at, completed_at) -> float | None:
    """Return elapsed milliseconds between two ISO 8601 timestamps.

    Returns None when either bound is missing or unparseable — the duration
    metric is best-effort and must never be fabricated.
    """
    if not started_at or not completed_at:
        return None
    try:
        start = datetime.fromisoformat(started_at)
        end = datetime.fromisoformat(completed_at)
    except (TypeError, ValueError):
        return None
    return max(0.0, (end - start).total_seconds() * 1000.0)


def _emit_metric(metric_name: str, value: float, unit: str, *, workflow_id: str = '') -> None:
    """Emit a single CloudWatch custom metric, best-effort.

    Wrapped so a telemetry backend failure (throttling, missing
    cloudwatch:PutMetricData permission, network) can NEVER break workflow
    execution. A WorkflowId dimension is attached when available to keep
    cardinality bounded while still allowing per-workflow drill-down.
    """
    try:
        datum = {'MetricName': metric_name, 'Value': float(value), 'Unit': unit}
        if workflow_id:
            datum['Dimensions'] = [{'Name': DIMENSION_WORKFLOW_ID, 'Value': workflow_id}]
        _get_cloudwatch_client().put_metric_data(
            Namespace=METRIC_NAMESPACE,
            MetricData=[datum],
        )
    except Exception as exc:  # noqa: BLE001 — telemetry must never raise
        _logger.warning('cloudwatch metric emit failed metric=%s: %s', metric_name, exc)


# ---------------------------------------------------------------------------
# Release-aware dispatch (this story)
# ---------------------------------------------------------------------------


def _is_usable_created_at(value) -> bool:
    return isinstance(value, str) and value != ''


def _read_agent_row(agent_id: str) -> dict | None:
    """GetItem on the agents table by ``agentId``. None when the row is absent;
    raises on a failed read (the caller decides what that means)."""
    table = _dynamodb.Table(AGENT_CONFIG_TABLE)
    return table.get_item(Key={'agentId': agent_id}).get('Item')


def _resolve_agent_created_at(agent_id: str) -> str | None:
    """Creation time of the agent for the grandfathering check, from the
    agent's own stored row.

    The row is keyed by ``agentId``, the same key the record-approval gate
    reads. A canonical row carries ``createdAt`` itself. A thin name-keyed
    pointer row (the seeded agents, for example) carries only
    ``_canonicalRecordId``, so its creation time is read from the canonical row
    under that record id.

    Returns None when no row, no non-empty string ``createdAt`` or a failed
    read is all there is. The caller must not read None as "old": under strict,
    ``decide_release_grandfathered`` refuses to grandfather it.

    Before CIT-713 this asked the AgentCore Registry for a record whose id was
    the node's agentId, and only when REGISTRY_ENABLED was set, so it returned
    None and every agent was grandfathered.
    """
    if not agent_id:
        return None
    try:
        row = _read_agent_row(agent_id)
        if row is not None and not _is_usable_created_at(row.get('createdAt')):
            canonical_id = row.get('_canonicalRecordId')
            if isinstance(canonical_id, str) and canonical_id and canonical_id != agent_id:
                row = _read_agent_row(canonical_id)
    except Exception as exc:  # noqa: BLE001 — an unreadable row is "unknown", never "old"
        _logger.warning(
            'agent createdAt read failed for target_agent=%s: %s', agent_id, type(exc).__name__,
        )
        return None
    created_at = (row or {}).get('createdAt')
    return created_at if _is_usable_created_at(created_at) else None


def _resolve_agent_org_id(agent_id: str) -> str | None:
    """``orgId`` of the agent's canonical row, for the seed-scope fallback of
    ``resolve_release``.

    A thin name-keyed pointer row (the seeded agents, for example) carries only
    ``_canonicalRecordId``, so the canonical row under that record id is read
    and its ``orgId`` is the answer, never the pointer row's own. Returns None
    when no row, no non-empty string ``orgId`` or a failed read is all there
    is; the caller then reads only the dispatching organisation's pointer, so
    an unreadable row can never widen the lookup.
    """
    if not agent_id:
        return None
    try:
        row = _read_agent_row(agent_id)
        if row is not None:
            canonical_id = row.get('_canonicalRecordId')
            if isinstance(canonical_id, str) and canonical_id and canonical_id != agent_id:
                row = _read_agent_row(canonical_id)
    except Exception as exc:  # noqa: BLE001 — an unreadable row never widens the lookup
        _logger.warning(
            'agent orgId read failed for target_agent=%s: %s', agent_id, type(exc).__name__,
        )
        return None
    org_id = (row or {}).get('orgId')
    return org_id if isinstance(org_id, str) and org_id else None


def _emit_release_dispatch_metric(
    *, mode: str, outcome: str, would_block: bool, workflow_id: str = '',
) -> None:
    """Best-effort CloudWatch telemetry for the release-aware dispatch
    gate. Mirrors supervisor/index.py's identical helper exactly (same
    metric names/dimensions, same never-raises discipline) so a downstream
    dashboard can aggregate across both dispatch choke points without a
    branch per producer.
    """
    try:
        cw = _get_cloudwatch_client()
        dimensions = [{'Name': DIMENSION_RELEASE_MODE, 'Value': mode}]
        if workflow_id:
            dimensions.append({'Name': DIMENSION_WORKFLOW_ID, 'Value': workflow_id})
        outcome_dimensions = dimensions + [
            {'Name': DIMENSION_RELEASE_OUTCOME, 'Value': outcome},
        ]
        metric_data = [{
            'MetricName': METRIC_RELEASE_DISPATCH_EVALUATED,
            'Value': 1.0,
            'Unit': UNIT_COUNT,
            'Dimensions': outcome_dimensions,
        }]
        if would_block:
            metric_data.append({
                'MetricName': METRIC_RELEASE_DISPATCH_WOULD_BLOCK,
                'Value': 1.0,
                'Unit': UNIT_COUNT,
                'Dimensions': dimensions,
            })
            if workflow_id:
                # CIT-734: a CloudWatch alarm cannot SEARCH, and a metric only
                # matches on its exact dimension set, so the per-workflow
                # series above cannot be alarmed on as a whole. One more
                # datapoint per would-block carries the mode alone; the
                # ReleaseDispatchWouldBlock alarm (telemetry-stack.ts) sums it.
                metric_data.append({
                    'MetricName': METRIC_RELEASE_DISPATCH_WOULD_BLOCK,
                    'Value': 1.0,
                    'Unit': UNIT_COUNT,
                    'Dimensions': [{'Name': DIMENSION_RELEASE_MODE, 'Value': mode}],
                })
        if outcome == 'refused':
            metric_data.append({
                'MetricName': METRIC_RELEASE_DISPATCH_REFUSED,
                'Value': 1.0,
                'Unit': UNIT_COUNT,
                'Dimensions': dimensions,
            })
        cw.put_metric_data(Namespace=METRIC_NAMESPACE, MetricData=metric_data)
    except Exception as exc:  # noqa: BLE001 — telemetry must never raise
        _logger.warning('release-dispatch metric emit failed: %s', exc)


def _emit_canary_assignment_metric(arm: str, workflow_id: str = '') -> None:
    """Best-effort counter of which canary arm a node dispatch resolved to
    (decision D2, attribution-only). Low-cardinality dimensions ONLY —
    WorkflowId x ReleaseArm; releaseId is never a dimension. Never raises.
    """
    if arm not in ('stable', 'candidate'):
        return
    try:
        cw = _get_cloudwatch_client()
        dimensions = [{'Name': DIMENSION_RELEASE_ARM, 'Value': arm}]
        if workflow_id:
            dimensions.append({'Name': DIMENSION_WORKFLOW_ID, 'Value': workflow_id})
        cw.put_metric_data(
            Namespace=METRIC_NAMESPACE,
            MetricData=[{
                'MetricName': METRIC_CANARY_ASSIGNMENT,
                'Value': 1.0,
                'Unit': UNIT_COUNT,
                'Dimensions': dimensions,
            }],
        )
    except Exception as exc:  # noqa: BLE001 — telemetry must never raise
        _logger.warning('canary-assignment metric emit failed: %s', exc)


def _check_release_gate(
    agent_id: str, workflow_id: str, execution_id: str = '',
    org_id: str | None = None,
) -> tuple[bool, str | None]:
    """Evaluates the release-aware dispatch gate for one node dispatch.

    ``org_id`` is the execution's organisation NAME. It decides only which
    enforcement mode and grandfathering cutoff apply (the stricter of the
    deployment values and that organisation's override, CIT-217 slice 2); an
    unresolved org uses the deployment values. It is also the organisation whose
    release pointers are read: pointers are keyed (orgId, agentTargetId,
    environment), so a pointer written for one organisation never resolves for
    another. An execution with no organisation does no lookup at all: strict
    refuses it (``release_org_unconfigured``) and shadow records a would-block.
    ``RELEASE_DEFAULT_ORG_ID`` is not read here and is never substituted for it.

    Returns ``(refused, refusal_reason)``. ``refused`` is always False
    when ``RELEASE_DISPATCH_ENVIRONMENT`` is unset (the gate's own feature
    switch — backward-compat no-op, see module docstring above) or when
    the release-governance modules failed to load AND the switch is unset
    (irrelevant in that case). When the switch IS set but the modules
    failed to load, this refuses unconditionally — the same fail-closed
    contract as supervisor/index.py's package-unavailable gate: a missing
    package means there is nothing to evaluate against, so dispatch must
    be refused, never silently ungoverned.

    Telemetry is emitted for every mode via
    ``_emit_release_dispatch_metric`` before returning, so the rollout can
    be measured before strict is flipped, in every branch including the
    package-unavailable one.
    """
    release_dispatch_environment = os.environ.get('RELEASE_DISPATCH_ENVIRONMENT')
    if not release_dispatch_environment:
        return False, None

    if not _RELEASE_GOVERNANCE_AVAILABLE:
        _logger.error(
            "release dispatch refused: release-governance package "
            "unavailable (%s); workflow_id=%s target_agent=%s",
            _RELEASE_GOVERNANCE_IMPORT_ERROR, workflow_id, agent_id,
        )
        return True, 'release_governance_package_unavailable'

    state = load_governance_state(org_id=org_id) if org_id else load_governance_state()
    # CIT-734: the release gate runs in its own staged mode, not the shared
    # enforcement mode (every other gate keeps ``enforcement_mode``). The
    # stricter of the release-gate parameter and the organisation's
    # override; an unreadable parameter reads strict.
    release_gate_mode = resolve_release_gate_mode(org_id or None)

    release_org_id = org_id or ''
    if not release_org_id:
        # The execution carries no organisation — refuse in strict,
        # would_block in shadow, without calling DynamoDB (pointers are keyed
        # by organisation, so no meaningful lookup can happen with an empty
        # partition key, and the deployment default is not a stand-in).
        outcome = 'refused' if release_gate_mode == 'strict' else 'proceed'
        would_block = release_gate_mode != 'strict'
        _emit_release_dispatch_metric(
            mode=release_gate_mode, outcome=outcome, would_block=would_block,
            workflow_id=workflow_id,
        )
        if release_gate_mode == 'strict':
            _logger.error(
                "release dispatch refused: the execution carries no "
                "organisation, so no release pointer can be read; "
                "workflow_id=%s target_agent=%s",
                workflow_id, agent_id,
            )
            return True, 'release_org_unconfigured'
        _logger.warning(
            "release dispatch would_block: the execution carries no "
            "organisation, so no release pointer can be read; "
            "workflow_id=%s target_agent=%s",
            workflow_id, agent_id,
        )
        return False, None

    grandfather_reason = None
    release_result = resolve_release(
        org_id=release_org_id,
        agent_target_id=agent_id,
        environment=release_dispatch_environment,
        # D1: server-minted stickiness key = executionId (the stepRunner's
        # equivalent of the supervisor's orchestrationId; server-minted,
        # never client-supplied). Interim key — no conversationId threading.
        stickiness_key=execution_id or '',
        # The orgId of the agent's own canonical row. The resolver falls back
        # to the all-organisations pointer only when it is the sentinel (the
        # seeded system agents) and the organisation has no pointer.
        agent_org_id=_resolve_agent_org_id(agent_id),
    )

    if release_result.status == ReleaseResolutionStatus.RESOLVED:
        outcome, would_block = 'proceed', False
        # Attribution-only canary metric (decision D2).
        _emit_canary_assignment_metric(arm=release_result.arm, workflow_id=workflow_id)
    elif release_result.status == ReleaseResolutionStatus.LOOKUP_FAILED:
        # Assert-or-refuse doctrine — see release_resolution.py's module
        # docstring and supervisor/index.py's identical branch. Never
        # excused by grandfathering.
        outcome = 'refused' if release_gate_mode == 'strict' else 'proceed'
        would_block = release_gate_mode != 'strict'
    else:
        # NO_POINTER — clean backward-compat state. Strict refuses unless
        # grandfathered via the ported pure rule.
        # The creation time comes from the agent's own stored row. A row that
        # carries none is NOT read as "old": under strict it grandfathers
        # nobody (reason created_at_unresolved).
        created_at = _resolve_agent_created_at(agent_id)
        # Mode-aware: under shadow/strict a missing cutoff grandfathers
        # nobody (reason cutoff_missing); permissive is unchanged.
        grandfather = decide_release_grandfathered(
            created_at, getattr(state, 'effective_at', None), release_gate_mode,
        )
        grandfathered = grandfather.grandfathered
        grandfather_reason = grandfather.reason
        outcome = 'refused' if (release_gate_mode == 'strict' and not grandfathered) else 'proceed'
        would_block = release_gate_mode != 'strict'

    _emit_release_dispatch_metric(
        mode=release_gate_mode, outcome=outcome, would_block=would_block,
        workflow_id=workflow_id,
    )

    if outcome == 'refused':
        refusal_reason = (
            'release_lookup_failed'
            if release_result.status == ReleaseResolutionStatus.LOOKUP_FAILED
            else 'no_release_resolvable'
        )
        _logger.error(
            "release dispatch refused: %s; workflow_id=%s target_agent=%s "
            "environment=%s detail=%s grandfather_reason=%s",
            refusal_reason, workflow_id, agent_id, release_dispatch_environment,
            release_result.error, grandfather_reason,
        )
        return True, refusal_reason

    return False, None


def _emit_approval_dispatch_metric(
    *, mode: str, outcome: str, would_block: bool, workflow_id: str = '',
) -> None:
    """Best-effort CloudWatch telemetry for the record-approval dispatch
    gate. Mirrors ``_emit_release_dispatch_metric`` exactly (same
    never-raises discipline, same dimension shape) using the
    ApprovalDispatch* metric names so the two gates' rollout can be
    measured independently, same as supervisor/index.py's identical
    helper.
    """
    try:
        cw = _get_cloudwatch_client()
        dimensions = [{'Name': DIMENSION_RELEASE_MODE, 'Value': mode}]
        if workflow_id:
            dimensions.append({'Name': DIMENSION_WORKFLOW_ID, 'Value': workflow_id})
        outcome_dimensions = dimensions + [
            {'Name': DIMENSION_RELEASE_OUTCOME, 'Value': outcome},
        ]
        metric_data = [{
            'MetricName': METRIC_APPROVAL_DISPATCH_EVALUATED,
            'Value': 1.0,
            'Unit': UNIT_COUNT,
            'Dimensions': outcome_dimensions,
        }]
        if would_block:
            metric_data.append({
                'MetricName': METRIC_APPROVAL_DISPATCH_WOULD_BLOCK,
                'Value': 1.0,
                'Unit': UNIT_COUNT,
                'Dimensions': dimensions,
            })
        if outcome == 'refused':
            metric_data.append({
                'MetricName': METRIC_APPROVAL_DISPATCH_REFUSED,
                'Value': 1.0,
                'Unit': UNIT_COUNT,
                'Dimensions': dimensions,
            })
        cw.put_metric_data(Namespace=METRIC_NAMESPACE, MetricData=metric_data)
    except Exception as exc:  # noqa: BLE001 — telemetry must never raise
        _logger.warning('approval-dispatch metric emit failed: %s', exc)


def _load_approval_governance_state(org_id: str | None = None):
    """Patchable wrapper around ``load_governance_state()`` for the
    approval gate.

    Extracted (finding: PR213 CI hang) so ``_check_approval_gate`` never
    calls ``load_governance_state()`` directly: a broken governance read
    (real DDB error, or — in tests — a leaked env var driving a scan
    against an unconfigured MagicMock table) is caught here and turned
    into a state whose ``enforcement_mode``/``effective_at`` drive a
    LOOKUP_FAILED-equivalent refusal via the caller's fail-closed except
    branch, rather than ever propagating an unbounded hang or crash into
    dispatch. Also the single seam ``arbiter/stepRunner/conftest.py``
    patches by default so ordinary stepRunner tests never touch real
    governance state at all.
    """
    return load_governance_state(org_id=org_id) if org_id else load_governance_state()


def _check_approval_gate(
    agent_id: str, workflow_id: str, execution_id: str = '',
    org_id: str | None = None,
) -> tuple[bool, str | None]:
    """Evaluates the record-approval dispatch gate for one node dispatch.

    Sibling of ``_check_release_gate``, called right after it at the same
    call site. Read-only GetItem on the agents table
    (``AGENT_CONFIG_TABLE`` — the same env var name the supervisor's
    ``agent_config.py`` and the worker's ``workerWrapper/index.py`` read
    for their own agent-record lookups), keyed by ``agentId``. A raised
    GetItem is captured here and turned into an
    ``ApprovalResolution(LOOKUP_FAILED)`` (mirrors how ``resolve_release``
    keeps its own exception-to-status boundary — ``resolve_record_approval``
    itself never raises and never produces LOOKUP_FAILED; that status is
    always constructed by the calling adapter).

    Resolves and decides using the SAME ``load_governance_state()``
    snapshot (mode/effective_at, tightened by the execution's ``org_id``
    when one is given, CIT-217 slice 2) the release gate uses, read through the
    patchable ``_load_approval_governance_state()`` wrapper above. That
    read is itself wrapped in try/except (finding: PR213 CI hang) — a
    governance-state read failure (real DDB error, or a misconfigured
    test double) now degrades to the same ``LOOKUP_FAILED``/refuse-in-
    strict, would-block-in-shadow semantics as an agent-record GetItem
    failure, rather than propagating an exception or hang into dispatch.
    A broken governance read must never let a dispatch through unchecked.

    Returns ``(refused, refusal_reason)``. Fail-closed the same way as
    the release gate: if the release-governance package failed to load,
    this refuses unconditionally rather than silently skipping the check.
    """
    if not _RELEASE_GOVERNANCE_AVAILABLE:
        _logger.error(
            "approval dispatch refused: release-governance package "
            "unavailable (%s); workflow_id=%s target_agent=%s",
            _RELEASE_GOVERNANCE_IMPORT_ERROR, workflow_id, agent_id,
        )
        return True, 'approval_governance_package_unavailable'

    try:
        state = _load_approval_governance_state(org_id)
        enforcement_mode = getattr(state, 'enforcement_mode', 'strict')
        effective_at = getattr(state, 'effective_at', None)
    except Exception as exc:  # noqa: BLE001 — a broken governance read must
        # never dispatch unchecked; degrade to the same LOOKUP_FAILED
        # semantics an agent-record GetItem failure already produces.
        _logger.error(
            "approval dispatch: governance state read failed (%s: %s); "
            "treating as lookup-failed; workflow_id=%s target_agent=%s",
            type(exc).__name__, exc, workflow_id, agent_id,
        )
        approval_resolution = _gov_pkg.record_approval.ApprovalResolution(
            status=_gov_pkg.record_approval.ApprovalStatus.LOOKUP_FAILED,
            detail=f"governance state read failed: {type(exc).__name__}: {exc}",
        )
        enforcement_mode = 'strict'
        effective_at = None
        approval_decision = approval_decide(approval_resolution, enforcement_mode, effective_at)
        _emit_approval_dispatch_metric(
            mode=enforcement_mode,
            outcome='refused' if approval_decision.refused else 'proceed',
            would_block=approval_decision.would_block,
            workflow_id=workflow_id,
        )
        return True, approval_decision.reason

    try:
        table = _dynamodb.Table(AGENT_CONFIG_TABLE)
        response = table.get_item(Key={'agentId': agent_id})
    except Exception as exc:  # noqa: BLE001 — any lookup failure is LOOKUP_FAILED
        approval_resolution = _gov_pkg.record_approval.ApprovalResolution(
            status=_gov_pkg.record_approval.ApprovalStatus.LOOKUP_FAILED,
            detail=f"GetItem failed: {type(exc).__name__}: {exc}",
        )
    else:
        cache_item = response.get('Item')
        approval_resolution = resolve_record_approval(cache_item)

    approval_decision = approval_decide(
        approval_resolution, enforcement_mode, effective_at,
    )

    _emit_approval_dispatch_metric(
        mode=enforcement_mode,
        outcome='refused' if approval_decision.refused else 'proceed',
        would_block=approval_decision.would_block,
        workflow_id=workflow_id,
    )

    if approval_decision.refused:
        _logger.error(
            "approval dispatch refused: %s; workflow_id=%s target_agent=%s "
            "resolution_status=%s registry_status=%s",
            approval_decision.reason, workflow_id, agent_id,
            approval_resolution.status.value,
            approval_resolution.registry_status,
        )
    elif approval_decision.would_block:
        # Shadow / permissive: the decision reason is None (decide() only
        # populates it for strict refusals), so synthesise a descriptive
        # token from the resolution status + raw registry value.
        reason_token = (
            f"approval_absent:{approval_resolution.registry_status}"
            if approval_resolution.registry_status is not None
            else f"approval_{approval_resolution.status.value}"
        )
        _logger.warning(
            "approval dispatch would_block: %s; workflow_id=%s target_agent=%s "
            "resolution_status=%s registry_status=%s",
            reason_token, workflow_id, agent_id,
            approval_resolution.status.value,
            approval_resolution.registry_status,
        )

    if approval_decision.refused:
        return True, approval_decision.reason

    return False, None


# The requester the step runner names when it asks the engine about a node
# dispatch. It is the supervisor's own default (``requesting_agent_id`` in
# ``governed_process_agent_call``): the authority units that cover a dispatch are
# the ones bound to the requester plus the platform-wide ones, so a workflow
# node is judged by the units that already judge the supervisor's dispatch of
# the same agent, and an agent the supervisor may invoke is one a workflow may
# invoke.
AUTHORITY_REQUESTING_AGENT_ID = 'supervisor'

# Execution or node statuses that mean the execution waits for a human decision.
_UNCONFIRMED_EXECUTION_STATUSES = frozenset({'awaiting_approval'})


def _emit_authority_dispatch_metric(
    *, mode: str, outcome: str, would_block: bool, workflow_id: str = '',
) -> None:
    """Best-effort CloudWatch telemetry for the authority-graph dispatch gate.

    Mirrors ``_emit_approval_dispatch_metric`` (same never-raises discipline,
    same dimension shape) with the ``AuthorityDispatch*`` names, so the gate's
    soak in shadow can be read apart from the release and approval gates. The
    mode dimension is the gate's own staged mode.
    """
    try:
        cw = _get_cloudwatch_client()
        dimensions = [{'Name': DIMENSION_RELEASE_MODE, 'Value': mode}]
        if workflow_id:
            dimensions.append({'Name': DIMENSION_WORKFLOW_ID, 'Value': workflow_id})
        outcome_dimensions = dimensions + [
            {'Name': DIMENSION_RELEASE_OUTCOME, 'Value': outcome},
        ]
        metric_data = [{
            'MetricName': METRIC_AUTHORITY_DISPATCH_EVALUATED,
            'Value': 1.0,
            'Unit': UNIT_COUNT,
            'Dimensions': outcome_dimensions,
        }]
        if would_block:
            metric_data.append({
                'MetricName': METRIC_AUTHORITY_DISPATCH_WOULD_BLOCK,
                'Value': 1.0,
                'Unit': UNIT_COUNT,
                'Dimensions': dimensions,
            })
        if outcome == 'refused':
            metric_data.append({
                'MetricName': METRIC_AUTHORITY_DISPATCH_REFUSED,
                'Value': 1.0,
                'Unit': UNIT_COUNT,
                'Dimensions': dimensions,
            })
        cw.put_metric_data(Namespace=METRIC_NAMESPACE, MetricData=metric_data)
    except Exception as exc:  # noqa: BLE001 — telemetry must never raise
        _logger.warning('authority-dispatch metric emit failed: %s', exc)


def _resolve_agent_authority_identity(agent_id: str) -> tuple[str, str]:
    """The ``(name, domain)`` the engine knows the node's agent by.

    The supervisor builds its request from the agent's config
    (``supervisor/agent_config.py``): ``config['name']`` is the target agent id,
    falling back to the row's identifiers, and ``config['domain']`` the domain,
    ``'default'`` when it declares none. This reads the same two fields from the
    agent's own row, keyed by ``agentId``; a thin name-keyed pointer row (the
    seeded agents) carries no config and points at the canonical row under
    ``_canonicalRecordId``. No row, or one that names nothing, is evaluated under
    ``agent_id`` itself, as the supervisor falls back to an identifier. A failed
    read raises: the caller treats that as a failed evaluation.
    """
    row = _read_agent_row(agent_id) if agent_id else None
    if row is not None and row.get('config') is None:
        canonical_id = row.get('_canonicalRecordId')
        if isinstance(canonical_id, str) and canonical_id and canonical_id != agent_id:
            row = _read_agent_row(canonical_id) or row
    config = (row or {}).get('config')
    if isinstance(config, str):
        try:
            config = json.loads(config)
        except (json.JSONDecodeError, TypeError):
            config = None
    if not isinstance(config, dict):
        config = {}

    name = config.get('name')
    if not (isinstance(name, str) and name.strip()):
        name = next(
            (
                candidate for candidate in (
                    (row or {}).get('agentId'),
                    (row or {}).get('registryRecordId'),
                    (row or {}).get('_canonicalRecordId'),
                )
                if isinstance(candidate, str) and candidate.strip()
            ),
            agent_id,
        )
    domain = config.get('domain')
    if not (isinstance(domain, str) and domain):
        domain = 'default'
    return name, domain


def _execution_unconfirmed(item: dict | None, node_id: str = '') -> bool:
    """True when the execution (or the dispatched node) waits for a human decision.

    Mirrors ``workerWrapper/constitution_gate._execution_unconfirmed``, so the
    step runner and the worker read one execution row the same way. An unreadable
    status is not confirmed.
    """
    if item is None:
        return False
    try:
        if item.get('status') in _UNCONFIRMED_EXECUTION_STATUSES:
            return True
        node = (item.get('nodeResults') or {}).get(node_id) or {}
        return node.get('status') in _UNCONFIRMED_EXECUTION_STATUSES
    except Exception:  # noqa: BLE001 — an unreadable status is not confirmed
        return True


def _evaluate_authority(
    agent_id: str, workflow_id: str, execution_id: str,
    org_id: str | None, run_id: str | None,
):
    """Run the engine on the request the supervisor would build for this node's
    agent and return the finding (not yet written). Raises on any read or engine
    failure.

    Evidence comes from server-side facts only, as in the supervisor and the
    worker: ``audit.record_produced`` is True only when the execution row
    exists (one consistent GetItem), and ``scope.expansion_under_unconfirmed_state``
    is True only when the execution waits for a human decision. The node's agent
    is named by the workflow the execution was started from, so it is never a
    dispatch outside the loaded set.
    """
    item = _executions_table.get_item(
        Key={'executionId': execution_id}, ConsistentRead=True,
    ).get('Item')
    app_id = (item or {}).get('appId') or None
    if org_id:
        state = load_governance_state(registry_id=app_id, org_id=org_id)
    else:
        state = load_governance_state(registry_id=app_id)

    name, domain = _resolve_agent_authority_identity(agent_id)

    context = {
        'audit.record_produced': item is not None,
        'scope.expansion_under_unconfirmed_state': _execution_unconfirmed(item),
    }
    if item is not None:
        context['audit_record_type'] = 'execution'
        context['audit_record_id'] = execution_id
    if run_id:
        context['run_id'] = run_id
    trace_id = None
    try:
        trace_context = tracing.active_trace_context()
        if trace_context and trace_context.get('traceId'):
            trace_id = trace_context['traceId']
            context['trace_id'] = trace_id
    except Exception:  # noqa: BLE001 — a missing trace never gates dispatch
        _logger.debug('trace-id lookup for authority dispatch failed', exc_info=True)

    request = DispatchRequest(
        requesting_agent_id=AUTHORITY_REQUESTING_AGENT_ID,
        target_agent_id=name,
        action_type='invoke_agent',
        domain=domain,
        workflow_id=workflow_id,
        agent_use_id=execution_id,
        context=context,
        agent_input={},
    )
    engine = GovernanceEngine(
        authority_units=state.authority_units,
        composition_contracts=state.composition_contracts,
        case_law=state.case_law,
        constitutional_layers=state.constitutional_layers,
    )
    finding = engine.evaluate(request)
    if not finding.scope_evaluated:
        finding.scope_evaluated = 'step-runner-dispatch'

    # Correlation stamps: best-effort, never part of the decision.
    if trace_id:
        finding.trace_id = trace_id
    if run_id:
        finding.run_id = run_id
    eval_run_id = (item or {}).get('evalRunId')
    if isinstance(eval_run_id, str) and eval_run_id:
        finding.eval_run_id = eval_run_id
    if org_id:
        finding.org_id = org_id
    return finding


def _check_authority_gate(
    agent_id: str, workflow_id: str, execution_id: str = '',
    org_id: str | None = None, run_id: str | None = None,
) -> tuple[bool, str | None]:
    """Evaluates the authority graph for one node dispatch (CIT-817).

    The step runner dispatched a workflow node's agent after the release and
    record-approval gates only, so the supervisor's authority engine (case law,
    authority units, composition contracts, constitutional layers) never saw a
    workflow node and a strict-mode DENY or ESCALATE never applied to it. This
    runs the same engine on the same request the supervisor builds for the same
    agent (``_evaluate_authority``) and writes the finding to the governance
    ledger, as ``governed_process_agent_call`` does.

    Mode: the gate's own staged parameter, ``resolve_dispatch_authority_mode``
    (``DISPATCH_AUTHORITY_MODE_PARAMETER``, tightened by the execution's
    organisation override), not the shared governance mode. In ``strict`` a
    non-PERMIT decision, a failed evaluation (state, execution row, agent row or
    engine) or a failed finding write refuses the node: the reason is
    ``authority_denied:<finding reason>``,
    ``authority_escalation_required:<finding reason>``,
    ``authority_evaluation_failed`` or ``authority_finding_write_failed``. In
    ``shadow`` and ``permissive`` the same cases dispatch and are counted as
    ``AuthorityDispatchWouldBlock``. An escalation refuses the node in strict
    rather than parking it: a workflow node has no escalation request to park.

    A governance package that failed to load refuses in every mode, as the
    approval gate does: there is nothing to evaluate against.

    Returns ``(refused, refusal_reason)``.
    """
    if not _RELEASE_GOVERNANCE_AVAILABLE:
        _logger.error(
            "authority dispatch refused: governance package unavailable "
            "(%s); workflow_id=%s target_agent=%s",
            _RELEASE_GOVERNANCE_IMPORT_ERROR, workflow_id, agent_id,
        )
        return True, 'authority_governance_package_unavailable'

    mode = resolve_dispatch_authority_mode(org_id or None)

    finding = None
    would_refuse_reason: str | None = None
    try:
        finding = _evaluate_authority(agent_id, workflow_id, execution_id, org_id, run_id)
    except Exception as exc:  # noqa: BLE001 — an evaluation that cannot run never dispatches unchecked in strict
        _logger.error(
            "authority dispatch: evaluation failed (%s: %s); workflow_id=%s "
            "target_agent=%s mode=%s",
            type(exc).__name__, exc, workflow_id, agent_id, mode,
        )
        would_refuse_reason = 'authority_evaluation_failed'

    if finding is not None:
        try:
            write_finding(finding)
        except Exception as exc:  # noqa: BLE001 — fail closed in strict (D9)
            _logger.error(
                "authority dispatch: finding write failed (%s: %s); "
                "workflow_id=%s target_agent=%s mode=%s",
                type(exc).__name__, exc, workflow_id, agent_id, mode,
            )
            would_refuse_reason = 'authority_finding_write_failed'
        else:
            if finding.decision == ArbitrationDecision.DENY:
                would_refuse_reason = f'authority_denied:{finding.reason}'
            elif finding.decision != ArbitrationDecision.PERMIT:
                would_refuse_reason = f'authority_escalation_required:{finding.reason}'

    refused = would_refuse_reason is not None and mode == 'strict'
    would_block = would_refuse_reason is not None and mode != 'strict'
    _emit_authority_dispatch_metric(
        mode=mode, outcome='refused' if refused else 'proceed',
        would_block=would_block, workflow_id=workflow_id,
    )

    if refused:
        _logger.error(
            "authority dispatch refused: %s; workflow_id=%s target_agent=%s",
            would_refuse_reason, workflow_id, agent_id,
        )
        return True, would_refuse_reason
    if would_block:
        _logger.warning(
            "authority dispatch would_block: %s; workflow_id=%s target_agent=%s "
            "mode=%s",
            would_refuse_reason, workflow_id, agent_id, mode,
        )
    return False, None


def _load_workflow(workflow_id: str) -> dict:
    """Load workflow item from DynamoDB."""
    resp = _workflows_table.get_item(Key={'workflowId': workflow_id})
    return resp.get('Item', {})


def _load_workflow_for_execution(execution: dict) -> dict:
    """Load the workflow definition as it existed when the execution started.

    Priority:
      1. ``workflowDefinitionSnapshot`` on the execution row (CIT-259).
      2. Fallback: LIVE workflow row (pre-CIT-259 executions).
         Emits a CloudWatch metric on fallback for migration tracking.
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
    _emit_metric('WorkflowPinFallback', 1, 'Count')
    return _load_workflow(execution.get('workflowId', ''))


def _load_execution(execution_id: str) -> dict:
    """Load execution item from DynamoDB."""
    resp = _executions_table.get_item(Key={'executionId': execution_id})
    return resp.get('Item', {})


# Terminal execution statuses are ABSORBING: once an execution is completed,
# failed or cancelled it never changes status again. A late node completion, a
# duplicate delivery, or a handler acting on a stale read must not turn it back
# into running (Continuum 01a22962c92271). Every execution-level status write
# below carries a ConditionExpression built from ``_status_guard`` so the table
# enforces this, not only the earlier read.
TERMINAL_EXECUTION_STATUSES = ('completed', 'failed', 'cancelled')


def _status_guard(
    blocked: tuple[str, ...] = TERMINAL_EXECUTION_STATUSES,
) -> tuple[str, dict]:
    """Return ``(condition, values)`` refusing a write while the execution's
    ``status`` is any of ``blocked``.

    The condition is a flat ``AND`` chain, so it composes with another clause
    by ``AND`` alone; wrap it in parentheses before combining it with ``OR``.
    It references the ``#status`` alias, which the caller must map
    to ``'status'`` in its ``ExpressionAttributeNames`` (DynamoDB rejects an
    unused alias, so only call this where ``#status`` is declared and used).
    Value placeholders are ``:blocked0``, ``:blocked1``, ... and are merged into
    the caller's ``ExpressionAttributeValues``.
    """
    values = {f':blocked{i}': status for i, status in enumerate(blocked)}
    condition = ' AND '.join(f'#status <> {key}' for key in values)
    return condition, values


def _is_conditional_check_failed(exc: ClientError) -> bool:
    """True when ``exc`` is DynamoDB refusing a conditional write."""
    return exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException'


def _parse_definition(workflow: dict) -> dict:
    """Parse the workflow definition JSON string."""
    defn = workflow.get('definition', '{}')
    if isinstance(defn, str):
        return json.loads(defn)
    return defn


def start_execution(execution_id: str, workflow_id: str) -> None:
    """Start a workflow execution.

    1. Load workflow + execution from DynamoDB
    2. Idempotency: skip if execution is already 'running'
    3. Update execution status → running
    4. Publish workflow.started event
    5. Find root nodes → invoke them
    """
    workflow = _load_workflow(workflow_id)
    if not workflow:
        raise ValueError(f"Workflow {workflow_id} not found")

    execution = _load_execution(execution_id)
    if not execution:
        raise ValueError(f"Execution {execution_id} not found")

    # Idempotency check: skip if already running or completed
    if execution.get('status') in ('running', 'completed', 'failed', 'cancelled'):
        return

    # CIT-840: the nodes, edges and configuration come from the snapshot the
    # execution row carries (live row only for a pre-snapshot execution), so
    # an edit between the row write and this start does not change what runs
    # first. The timeout pin below stays on the live row: the snapshot does
    # not hold it.
    if execution.get('workflowDefinitionSnapshot') is not None:
        pinned_workflow = _load_workflow_for_execution(execution)
    else:
        # Pre-snapshot execution: reuse the live row read above.
        _emit_metric('WorkflowPinFallback', 1, 'Count')
        pinned_workflow = workflow
    definition = _parse_definition(pinned_workflow)
    nodes = definition.get('nodes', [])
    edges = definition.get('edges', [])

    # Update execution status to running
    now = _now_iso()
    _not_terminal, _not_terminal_values = _status_guard()
    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            # CIT-601: pin the workflow timeout (clamped to the contract's
            # maximum; 0 = none set) in the same write that starts the run, so
            # the watchdog's deadline does not follow later blueprint edits.
            UpdateExpression=(
                'SET #status = :status, #startedAt = :startedAt, #timeoutPin = :timeoutPin'
            ),
            ConditionExpression=_not_terminal,
            ExpressionAttributeNames={
                '#status': 'status', '#startedAt': 'startedAt',
                '#timeoutPin': workflow_timeout.PINNED_TIMEOUT_ATTR,
            },
            ExpressionAttributeValues={
                ':status': 'running', ':startedAt': now,
                ':timeoutPin': workflow_timeout.pinned_timeout_seconds(workflow.get('timeout')),
                **_not_terminal_values,
            },
        )
    except ClientError as exc:
        if _is_conditional_check_failed(exc):
            # The execution reached a terminal state after the read above
            # (e.g. cancelled before it started): do not revive it.
            _log_event(
                'execution_start_refused',
                executionId=execution_id, workflowId=workflow_id,
                reason='terminal_execution',
            )
            return
        _logger.error(
            'start_execution: running write failed for execution=%s: %s',
            execution_id, exc,
        )
        raise

    # Publish workflow.started event. run_id kwarg is omitted entirely
    # (not passed as None) when the execution row carries no runId, so a
    # pre-runId execution produces a byte-identical call signature to the
    # pre-feature code path (mirrors the omit-when-absent Detail contract).
    _run_id = execution.get('runId')
    _run_id_kwargs = {'run_id': _run_id} if _run_id else {}
    events.publish_workflow_started(
        execution_id=execution_id,
        workflow_id=workflow_id,
        app_id=execution.get('appId', ''),
        started_at=now,
        org_id=execution.get('orgId') or None,
        **_run_id_kwargs,
    )
    _log_event('execution_start', executionId=execution_id, workflowId=workflow_id)

    # Find and invoke root nodes
    root_ids = find_root_nodes(nodes, edges)
    configuration = pinned_workflow.get('configuration', '{}')
    if isinstance(configuration, str):
        configuration = json.loads(configuration)

    # Parse execution-level input (AWSJSON string written by startExecution
    # resolver). Absent or empty → {}; invalid JSON → fail the execution
    # with a clear error rather than silently discarding the caller's input.
    raw_input = execution.get('input')
    if raw_input:
        try:
            execution_input = json.loads(raw_input) if isinstance(raw_input, str) else raw_input
        except (json.JSONDecodeError, TypeError) as exc:
            try:
                _executions_table.update_item(
                    Key={'executionId': execution_id},
                    UpdateExpression='SET #status = :status, #error = :error, #completedAt = :completedAt',
                    ConditionExpression=_not_terminal,
                    ExpressionAttributeNames={
                        '#status': 'status',
                        '#error': 'error',
                        '#completedAt': 'completedAt',
                    },
                    ExpressionAttributeValues={
                        ':status': 'failed',
                        ':error': f'Invalid execution input JSON: {exc}',
                        ':completedAt': _now_iso(),
                        **_not_terminal_values,
                    },
                )
            except ClientError as write_exc:
                if not _is_conditional_check_failed(write_exc):
                    _logger.error(
                        'start_execution: invalid-input failure write failed for '
                        'execution=%s: %s', execution_id, write_exc,
                    )
                    raise
                _log_event(
                    'execution_start_refused',
                    executionId=execution_id, workflowId=workflow_id,
                    reason='terminal_execution',
                )
                return
            _log_event(
                'execution_input_invalid',
                executionId=execution_id,
                workflowId=workflow_id,
                error=str(exc),
            )
            return
        if not isinstance(execution_input, dict):
            execution_input = {}
    else:
        execution_input = {}

    for node_id in root_ids:
        node = next((n for n in nodes if n['id'] == node_id), None)
        if node:
            # Per-node configuration overrides workflow-level per-key
            # (decision 59376546). No node configuration → workflow config
            # unchanged, byte-identical to the pre-feature dispatch.
            invoke_node(execution_id, workflow_id, node, execution_input,
                        merge_node_configuration(configuration, node),
                        run_id=_run_id, org_id=execution.get('orgId') or None)


def _park_node_awaiting_approval(
    execution_id: str, workflow_id: str, node_id: str, agent_id: str,
    *, run_id: str | None = None,
    request_type: str = 'approval_required',
    reason: str = 'Execution pause requested',
    requested_by: str = 'system',
) -> bool:
    """Conditionally write pending → awaiting_approval for one node, persist
    the approval-request record, and emit events.  No SQS dispatch.

    Returns ``True`` when the park write committed (or was a no-op because
    the node was already past ``pending``), ``False`` when the write failed
    for an unexpected reason (caller must NOT dispatch the node).

    The write is split into two UpdateItem calls:
      1. **Ensure parents**: initialise ``approvalRequests`` (top-level map)
         and ``nodeResults.<node>`` (per-node stub) when absent, using
         ``if_not_exists`` so existing data is never overwritten.
      2. **Conditional park**: the ``pending → awaiting_approval`` flip +
         approval-request record write, conditioned on the node still being
         ``pending`` (or absent, treated as pending).

    Idempotent: the conditional write on ``status = pending`` means a second
    call (race or retry) is a no-op.
    """
    now = _now_iso()
    approval_record = build_approval_request(
        request_type=request_type,
        reason=reason,
        requested_by=requested_by,
        expires_at=None,
        metadata={},
    )

    try:
        # Step 1: ensure parent maps exist.  ``if_not_exists`` is a no-op
        # when the attribute already exists, so this is safe to run every
        # time regardless of item shape.
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=(
                'SET approvalRequests = if_not_exists(approvalRequests, :emptyMap), '
                'nodeResults.#nid = if_not_exists(nodeResults.#nid, :stub)'
            ),
            ExpressionAttributeNames={
                '#nid': node_id,
            },
            ExpressionAttributeValues={
                ':emptyMap': {},
                ':stub': {'nodeId': node_id, 'status': 'pending', 'retryCount': 0},
            },
        )

        # Step 2: conditional park — node must still be pending.
        # Bug-fix: consume pauseRequested (one-shot manual pause) and seed
        # pausedAt for paused-time accounting (execution-level watchdog data).
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=(
                'SET nodeResults.#nid.#status = :awaiting, '
                'nodeResults.#nid.#parkedAt = :parkedAt, '
                'approvalRequests.#nid = :record, '
                '#pausedAt = if_not_exists(#pausedAt, :parkedAt), '
                '#pendingApproval = :Y '
                'REMOVE #pauseRequested'
            ),
            ConditionExpression=(
                'nodeResults.#nid.#status = :pending'
            ),
            ExpressionAttributeNames={
                '#nid': node_id,
                '#status': 'status',
                '#parkedAt': 'parkedAt',
                '#pauseRequested': 'pauseRequested',
                '#pausedAt': 'pausedAt',
                '#pendingApproval': 'pendingApproval',
            },
            ExpressionAttributeValues={
                ':awaiting': AWAITING_APPROVAL,
                ':parkedAt': now,
                ':pending': 'pending',
                ':record': approval_record,
                ':Y': 'Y',
            },
        )
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            _log_event(
                'park_node_skipped_not_pending',
                executionId=execution_id, workflowId=workflow_id, nodeId=node_id,
            )
            return True
        _logger.error(
            '_park_node_awaiting_approval: write failed for '
            'execution=%s node=%s: %s', execution_id, node_id, exc,
        )
        _emit_metric(METRIC_APPROVAL_PARK_FAILED, 1, UNIT_COUNT, workflow_id=workflow_id)
        return False

    _log_event(
        'node_parked_awaiting_approval',
        executionId=execution_id, workflowId=workflow_id, nodeId=node_id,
    )

    _run_id_kwargs = {'run_id': run_id} if run_id else {}
    events.publish_event('execution.node.awaiting_approval', {
        'executionId': execution_id,
        'workflowId': workflow_id,
        'nodeId': node_id,
        'agentId': agent_id,
        'parkedAt': now,
        'correlationId': execution_id,
    }, **_run_id_kwargs)

    return True


def handle_node_awaiting_approval(
    *,
    execution_id: str,
    node_id: str,
    request_type: str = 'tool_approval',
    tool_name: str = '',
    reason: str = '',
    idempotency_key: str = '',
    calls: list | None = None,
) -> None:
    """Handle a ``workflow.node.awaiting_approval`` event from the worker.

    The worker emits this event when the governance engine returned
    REQUIRE_APPROVAL for a tool call and APPROVAL_GATE_ENABLED is active.
    This handler parks the node via :func:`_park_node_awaiting_approval`
    (the PR1 park function) using ``approval_requests.build_approval_request``
    to build the approval-request record.

    The node transition is ``running → awaiting_approval`` (validated by
    ``approval_requests.validate_transition``). The park write uses a
    conditional expression on ``status = running`` (the worker dispatched
    from running), so a duplicate event or a node already parked by a
    concurrent path is a no-op.

    ``calls`` (CIT-031) lists EVERY tool call the worker held in this run, so
    one request carries all pending calls of the node: ``metadata.calls`` holds
    the sanitised list and one approval decides them together. The first call
    still fills the legacy ``metadata.toolName`` / ``idempotencyKey`` fields the
    resolver and UI read. Approving the request stores each call under
    ``nodeResults.<node>.toolApprovals`` (see :func:`approve_execution`); that
    map, not this single ``approvalRequests[node]`` slot, is what remembers an
    earlier round's approvals when a later round parks on another call.
    """
    execution = _load_execution(execution_id)
    if not execution:
        return
    workflow_id = execution.get('workflowId', '')

    node_results = execution.get('nodeResults', {})
    node_data = node_results.get(node_id, {})
    current_status = node_data.get('status', '')

    # Only park from 'running' — the worker was dispatched from running.
    if current_status != 'running':
        _log_event(
            'awaiting_approval_skipped_not_running',
            executionId=execution_id, workflowId=workflow_id, nodeId=node_id,
            currentStatus=current_status,
        )
        return

    now = _now_iso()
    held_calls = sanitize_pending_calls(calls)
    # Approval policy data (CIT-031 commit 2): the request expires after the
    # shortest ``timeoutSeconds`` of the held calls (the timeout watchdog
    # already denies on ``expiresAt``) and carries the policy id, risk class
    # and the strictest ``approverRole`` for the inbox and the approve path.
    timeout_seconds = earliest_timeout_seconds(held_calls)
    expires_at = (
        (datetime.now(timezone.utc) + timedelta(seconds=timeout_seconds)).isoformat()
        if timeout_seconds else None
    )
    request_metadata = {
        'toolName': tool_name,
        'idempotencyKey': idempotency_key,
        'calls': held_calls,
        'approverRole': strictest_approver_role(held_calls),
    }
    for _field in ('policyId', 'riskClass'):
        if held_calls and held_calls[0].get(_field):
            request_metadata[_field] = held_calls[0][_field]
    approval_record = build_approval_request(
        request_type=request_type,
        reason=reason or f'Tool {tool_name} requires approval',
        requested_by='worker',
        expires_at=expires_at,
        metadata=request_metadata,
    )

    def _park_write() -> None:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=(
                'SET nodeResults.#nid.#status = :awaiting, '
                'nodeResults.#nid.#parkedAt = :parkedAt, '
                'approvalRequests.#nid = :record, '
                '#pendingApproval = :Y'
            ),
            ConditionExpression='nodeResults.#nid.#status = :running',
            ExpressionAttributeNames={
                '#nid': node_id,
                '#status': 'status',
                '#parkedAt': 'parkedAt',
                '#pendingApproval': 'pendingApproval',
            },
            ExpressionAttributeValues={
                ':awaiting': AWAITING_APPROVAL,
                ':parkedAt': now,
                ':running': 'running',
                ':record': approval_record,
                ':Y': 'Y',
            },
        )

    try:
        try:
            _park_write()
        except ClientError as exc:
            # Nothing creates the top-level ``approvalRequests`` map at
            # execution start, so the first tool-approval park of an execution
            # finds no parent for ``approvalRequests.<node>`` and DynamoDB
            # rejects the path (ValidationException). Create the empty map
            # (``if_not_exists`` never clobbers existing requests) and retry
            # once; the common case with the map present stays one write.
            if exc.response.get('Error', {}).get('Code') != 'ValidationException':
                raise
            _executions_table.update_item(
                Key={'executionId': execution_id},
                UpdateExpression=(
                    'SET approvalRequests = if_not_exists(approvalRequests, :emptyMap)'
                ),
                ExpressionAttributeValues={':emptyMap': {}},
            )
            _park_write()
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            _log_event(
                'awaiting_approval_conditional_write_skipped',
                executionId=execution_id, workflowId=workflow_id, nodeId=node_id,
            )
            return
        _logger.error(
            'handle_node_awaiting_approval: conditional write failed for '
            'execution=%s node=%s: %s', execution_id, node_id, exc,
        )
        raise

    _log_event(
        'node_parked_awaiting_tool_approval',
        executionId=execution_id, workflowId=workflow_id, nodeId=node_id,
        toolName=tool_name,
    )


def invoke_node(
    execution_id: str, workflow_id: str, node: dict, input_data: dict, configuration: dict,
    *, run_id: str | None = None, pause_requested: bool = False,
    org_id: str | None = None, retry_delay_seconds: int | None = None,
) -> None:
    """Invoke a single workflow node.

    1. Emit supervisor.chatter event for cross-system correlation (US-ARB-016)
    2. Update node status → running in DynamoDB
    3. Publish workflow.node.started event
    4. Dispatch the node to the worker by sending a discriminated message to
       the worker SQS queue (WORKER_QUEUE_URL)

    ``run_id`` is additive, optional, and nullable (Pass 1, decision
    f1cbd5ef): the server-minted correlation id read off the execution row
    by callers, threaded through to the outbound chatter/node-started
    events and the SQS dispatch message. Never fabricated — a caller that
    passes ``None`` (a pre-runId execution row) produces byte-identical
    events/messages to the pre-runId code path.

    ``retry_delay_seconds`` is set only when ``handle_node_failure`` re-dispatches
    a failed node (CIT-594): the retry backoff, in whole seconds, becomes the
    SQS ``DelaySeconds`` of the worker message (no sleep in a Lambda), and the
    message's ``dispatchedAt`` moves to the end of the delay so the queue-wait
    metric does not count the deliberate wait. ``None`` or ``0`` sends the
    message immediately, byte-identical to a first dispatch.

    ``org_id`` mirrors ``run_id``'s threading contract (chatter-producer
    orgId stamping fix): the caller's own execution row's ``orgId``,
    forwarded to the outbound supervisor.chatter / workflow.node.started
    events so chatter-publisher.ts (which refuses any event lacking
    ``detail.orgId``) stops dropping them. Omitted/None is forwarded
    verbatim — never fabricated.
    """
    # US-ARB-016: fire-and-forget chatter event for cross-system correlation.
    # The returned correlationId is currently a local only; it becomes the
    # hook for US-ARB-008's governed dispatch to link findings back to the
    # stepRunner node that triggered them.
    #
    # run_id kwarg is omitted entirely (not passed as None) at each of the
    # three call sites below when absent, so a pre-runId caller's call
    # signature stays byte-identical to the pre-feature code path.
    _run_id_kwargs = {'run_id': run_id} if run_id else {}
    # org_id mirrors the same omit-when-absent contract (chatter-producer
    # orgId stamping fix) — callers that pass no org_id (pre-tenancy
    # execution rows, or code paths that haven't been updated) produce a
    # byte-identical call signature to the pre-feature code path.
    _org_id_kwargs = {'org_id': org_id} if org_id else {}

    # Runtime backstop (Pass 1, decision f1cbd5ef, silent-regression guard
    # layer 3): a node dispatched with no run_id emits a WARN-level
    # CloudWatch count metric using the pinned metrics_constants module —
    # never a hand-typed string literal. Best-effort and observability
    # only: a CloudWatch failure here can never gate or delay dispatch
    # (see _emit_metric's own try/except).
    if not run_id:
        _logger.warning(
            'unstamped dispatch: node %s of execution %s dispatched with no runId',
            node.get('id', 'unknown'), execution_id,
        )
        _emit_metric(METRIC_UNSTAMPED_DISPATCH, 1, UNIT_COUNT, workflow_id=workflow_id)

    correlation_id = events.publish_supervisor_chatter(  # noqa: F841
        execution_id=execution_id,
        workflow_id=workflow_id,
        node_id=node.get('id', 'unknown'),
        **_run_id_kwargs,
        **_org_id_kwargs,
    )

    node_id = node['id']
    # Canonical persisted shape: top-level node.agentId.
    # The frontend's ReactFlow runtime puts agentId under node.data.agentId,
    # but workflowService.ts converts this to top-level on serialization
    # (see WorkflowNodeDefinition in frontend/src/types/workflow.ts).
    # All backend writers (seed-blueprints, importBlueprint) and the TS
    # validator (workflow-resolver.validateDefinition) use the top-level
    # shape, so executor must read top-level too.
    agent_id = node.get('agentId', '')

    # Authority-graph gate (CIT-817), first, in the order of the supervisor's
    # governed_process_agent_call (authority, then release, then approval). A
    # refusal writes a terminal node failure the same way the two gates below
    # do.
    _authority_refused, _authority_refusal_reason = _check_authority_gate(
        agent_id, workflow_id, execution_id, org_id=org_id, run_id=run_id
    )
    if _authority_refused:
        handle_node_failure(execution_id, node_id, _authority_refusal_reason)
        return

    # Release-aware dispatch gate. Evaluated before any state mutation
    # (node status update, node.started event, SQS send). A strict-mode
    # refusal now writes a terminal node failure (reusing the same
    # handle_node_failure path the worker-reported node-failed event
    # drives) so the execution fails/advances cleanly rather than leaving
    # the node stranded in pending.
    _release_refused, _release_refusal_reason = _check_release_gate(
        agent_id, workflow_id, execution_id, org_id=org_id
    )
    if _release_refused:
        handle_node_failure(execution_id, node_id, _release_refusal_reason)
        return

    # Record-approval dispatch gate. Sibling of the release gate
    # immediately above, evaluated at the same point (before any state
    # mutation). Strict refusals write a terminal node failure the same
    # way.
    _approval_refused, _approval_refusal_reason = _check_approval_gate(
        agent_id, workflow_id, execution_id, org_id=org_id
    )
    if _approval_refused:
        handle_node_failure(execution_id, node_id, _approval_refusal_reason)
        return

    # CIT-030: Execution pause/resume engine — park the node BEFORE any
    # state mutation or SQS dispatch when the feature flag is active and a
    # pause is requested (execution-level pauseRequested attribute or
    # node-level data.requiresApproval flag).
    if APPROVAL_GATE_ENABLED:
        _pause_requested = (
            pause_requested
            or node.get('data', {}).get('requiresApproval', False)
        )
        if _pause_requested:
            parked = _park_node_awaiting_approval(
                execution_id, workflow_id, node_id, agent_id,
                run_id=run_id,
            )
            if not parked:
                # Fail-closed (decision f9489ed0): a park was requested but
                # the write failed — leave the node pending for a future
                # retry rather than dispatching it ungoverned.
                _log_event(
                    'node_dispatch_held_park_failed',
                    executionId=execution_id,
                    workflowId=workflow_id,
                    nodeId=node_id,
                )
            return

    now = _now_iso()

    # Correlation log: one line per node dispatch, tagged with the ids a log
    # search needs to stitch this node to its worker-side execution.
    _log_event(
        'node_dispatch',
        executionId=execution_id,
        workflowId=workflow_id,
        nodeId=node_id,
        agentId=agent_id or None,
    )

    # Exactly-once dispatch guard (conditional pending->running write). The
    # transition only commits while the node is still 'pending', so when two
    # concurrent predecessor-completions both compute a convergence node
    # "ready" (or a resume/watchdog re-drive races a live advance) exactly one
    # writer wins the pending->running flip and sends the SQS message; every
    # other dispatcher's conditional write raises ConditionalCheckFailedException
    # and is a no-op here. This is THE single serialization point that makes
    # node dispatch exactly-once regardless of which path (root dispatch,
    # completion-advance, resume, or watchdog reconcile) drives it — replacing
    # the previous unconditional SET, which let both racing dispatchers send
    # (latent double-dispatch of convergence nodes).
    #
    # The same write also refuses to dispatch into a terminal execution: a
    # caller holding a stale row (a late completion racing a failure or a
    # cancel) must not start another agent in an execution that has ended.
    _not_terminal, _not_terminal_values = _status_guard()
    try:
        _dispatch_write = _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=(
                'SET nodeResults.#nid.#status = :status, '
                'nodeResults.#nid.#startedAt = :startedAt '
                'ADD nodeResults.#nid.#gen :one'
            ),
            ConditionExpression=f'nodeResults.#nid.#status = :pending AND {_not_terminal}',
            ExpressionAttributeNames={
                '#nid': node_id,
                '#status': 'status',
                '#startedAt': 'startedAt',
                # PR2 dispatch-generation fence: a per-node monotonic counter
                # incremented on EVERY conditional pending->running transition
                # (first dispatch: 0->1; each watchdog re-dispatch: +1). The
                # worker carries the resulting value; its tool-call reserve is
                # fenced against it (same-transaction ConditionCheck), so a
                # stale re-dispatched-away worker is refused before any side
                # effect. Incremented INSIDE this exactly-once dispatch guard
                # so the counter advances once per real dispatch, never on a
                # lost race.
                '#gen': 'dispatchGeneration',
            },
            ExpressionAttributeValues={
                ':status': 'running',
                ':startedAt': now,
                ':pending': 'pending',
                ':one': 1,
                **_not_terminal_values,
            },
            ReturnValues='UPDATED_NEW',
        )
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            # Another dispatcher already moved this node out of 'pending', or
            # the execution is terminal — dispatch is exactly-once, so skip the
            # node.started event and the SQS send entirely. Not an error: this
            # is the guard doing its job.
            _log_event(
                'node_dispatch_skipped_not_pending',
                executionId=execution_id,
                workflowId=workflow_id,
                nodeId=node_id,
            )
            return
        # Any other DynamoDB error is unexpected — never swallow a DB write
        # error; surface it so the dispatch failure is observable.
        _logger.error(
            'invoke_node: conditional dispatch write failed for execution=%s node=%s: %s',
            execution_id, node_id, exc,
        )
        raise

    # Publish node.started event
    events.publish_node_started(
        execution_id=execution_id,
        workflow_id=workflow_id,
        node_id=node_id,
        agent_id=agent_id,
        started_at=now,
        **_run_id_kwargs,
        **_org_id_kwargs,
    )

    # Dispatch the node to the worker over the shared SQS queue. The message
    # carries the workflow-node discriminator so the worker can tell it apart
    # from a supervisor task message on the same queue. The worker runs the
    # agent and emits the node-completed / node-failed event that this step
    # runner consumes (via its EventBridge rules) to advance the DAG.
    queue_url = os.environ.get('WORKER_QUEUE_URL')
    if not queue_url:
        _logger.warning(
            'WORKER_QUEUE_URL is not set; cannot dispatch node %s of execution %s',
            node_id, execution_id,
        )
        return

    # Retry backoff (CIT-594): the SQS delay, and the instant the worker can
    # first see the message (what the queue-wait metric measures from).
    _delay_seconds = max(0, int(retry_delay_seconds or 0))
    _dispatched_at = (
        (datetime.fromisoformat(now) + timedelta(seconds=_delay_seconds)).isoformat()
        if _delay_seconds else now
    )

    message = workflow_contract.build_node_dispatch_message(
        execution_id=execution_id,
        node_id=node_id,
        workflow_id=workflow_id,
        agent_id=agent_id,
        input=input_data,
        configuration=configuration,
        trace_context=tracing.active_trace_context(),
        # Queue-wait metric: reuse the timestamp already computed above for
        # the node.started event/state update rather than taking a second
        # "now" reading — dispatch and node.started are the same instant for
        # this purpose.
        dispatched_at=_dispatched_at,
        # PR2 dispatch-generation fence: carry the generation this dispatch
        # just wrote so the worker's tool-call reserve can be fenced against
        # the execution row's current generation. None (omitted) when the
        # response did not surface a parseable generation, keeping the message
        # byte-identical to a pre-fence dispatch.
        dispatch_generation=_extract_dispatch_generation(_dispatch_write, node_id),
        # correlation_id: same fallback the step runner's own event-handler
        # span already applies (index.py:
        # ``detail.get('correlationId') or detail.get('executionId')``) —
        # run_id is the server-minted correlation id when present, else
        # execution_id, so the worker's execution_trace_scope span is never
        # left with an empty correlation_id. execution_id is always a
        # non-empty string here (validated at execution start), so this
        # never degrades to None.
        correlation_id=run_id or execution_id,
        **_run_id_kwargs,
        # orgId (chatter-producer stamping fix): forwarded onto the SQS
        # dispatch message body so the worker can carry it through to
        # workflow.node.completed/failed (build_node_result_detail) —
        # previously only the chatter/node-started events carried org_id;
        # the dispatch message itself never did, so the worker had no
        # orgId to forward.
        **_org_id_kwargs,
    )

    # H3 trace-context propagation (architect task f4f4bab3-7a07-4acf-ba43-
    # ba43bb488444): add the standard AWSTraceHeader MessageAttribute (the
    # exact attribute name X-Ray/Lambda natively recognize for SQS linking)
    # ONLY when an active X-Ray segment exists. The body traceContext above
    # is already additive via the contract builder's kwarg. With no active
    # segment (the default in tests / local dev), neither is added — the
    # dispatch stays byte-identical to the pre-feature message
    # (property-tested).
    send_kwargs = {'QueueUrl': queue_url, 'MessageBody': json.dumps(message)}
    if _delay_seconds:
        send_kwargs['DelaySeconds'] = _delay_seconds
    trace_context = message.get('traceContext')
    if trace_context and trace_context.get('xrayTraceHeader'):
        send_kwargs['MessageAttributes'] = {
            'AWSTraceHeader': {
                'DataType': 'String',
                'StringValue': trace_context['xrayTraceHeader'],
            },
        }
    _get_sqs_client().send_message(**send_kwargs)


def handle_node_completion(
    execution_id: str, node_id: str, output: dict, usage: list | None = None,
    *, dispatched_at: str | None = None, worker_started_at: str | None = None,
) -> None:
    """Handle a completed node and advance the workflow.

    1. Update node status → completed in DynamoDB (same call also persists
       the sanitized usage array + per-node usage totals — usage rollup hop)
    2. Publish workflow.node.completed event
    3. Evaluate conditional edges on outgoing edges
    4. For conditional edges that evaluate to false → mark downstream as skipped
    5. For convergence nodes → check if all predecessors complete
    6. Invoke ready nodes
    7. If all nodes complete → mark execution completed

    ``usage`` is additive and optional: a list of worker usage records for
    this node (the caller — ``index.handler`` — extracts it from the
    event's top-level ``usage`` key, falling back to ``output['usage']``).
    When omitted, this function itself falls back to ``output.get('usage',
    [])`` so a direct caller need not duplicate that fallback. Sanitized via
    ``parse_usage_array``/``aggregate_usage`` — malformed usage degrades to
    empty totals rather than raising. Persisted as a per-node SET (never an
    ADD) in the SAME update_item call that marks the node completed, so a
    duplicate delivery guarded by the status check below writes it at most
    once, and even an unguarded re-write is byte-identical (last-write-wins).

    ``dispatched_at`` / ``worker_started_at`` are additive and optional
    (queue-wait metric): the step runner's dispatch timestamp and the
    worker's invocation-start timestamp, both echoed back on the node-result
    event (see ``workflow_contract.NodeResultDetail``). When both are
    present and parseable, a ``NodeQueueWaitMs`` metric is emitted — the
    delta between dispatch and worker start. Missing/unparseable values
    simply skip the metric (best-effort, never fabricated), matching the
    existing ``NodeDurationMs`` convention.
    """
    execution = _load_execution(execution_id)
    if not execution:
        return

    # Terminal states are absorbing. A completion that arrives after the
    # execution has completed, failed or been cancelled (a slow worker, or a
    # duplicate delivery) is dropped: advancing would run schedule_frontier,
    # which would dispatch more agents into an ended execution. One structured
    # line records the drop; nothing is written.
    if execution.get('status') in TERMINAL_EXECUTION_STATUSES:
        _log_event(
            'node_completion_dropped_terminal_execution',
            executionId=execution_id,
            workflowId=execution.get('workflowId', ''),
            nodeId=node_id,
            status=execution.get('status'),
        )
        return

    workflow = _load_workflow_for_execution(execution)
    if not workflow:
        return

    definition = _parse_definition(workflow)
    nodes = definition.get('nodes', [])
    edges = definition.get('edges', [])
    node_results = execution.get('nodeResults', {})

    # Completed node's prior recorded data. Under write-then-signal (decision
    # O2) this is already 'completed' — the worker persisted it BEFORE emitting
    # the event this handler consumes.
    node_data = node_results.get(node_id, {})

    now = _now_iso()

    # Usage rollup: sanitize the caller-supplied usage array (falling back to
    # output['usage'] when the caller omitted it) and compute this node's
    # totals. Both are defensive — malformed input degrades to [] / all-zero
    # totals rather than raising, so usage processing can never fail the
    # workflow.
    sanitized_usage = parse_usage_array(usage if usage is not None else output.get('usage', []))
    node_usage_totals = aggregate_usage(sanitized_usage)

    # First-write-wins completion (decision O3, conditional write #2). Under
    # write-then-signal (decision O2) the WORKER persists status=completed +
    # output to nodeResults[nodeId] BEFORE emitting workflow.node.completed, so
    # in production this conditional write is a NO-OP — its ConditionExpression
    # (status <> completed) fails against the worker's already-committed
    # completion — and the event serves purely as a DAG-advance signal.
    #
    # It is KEPT (not removed) as a first-write-wins backstop so a direct
    # invocation, an in-flight pre-feature event whose producer did not write,
    # or a lost worker write still records the completion here; whoever writes
    # first wins and a duplicate is a no-op. The old status-read early-return
    # (``if node_data.status == 'completed': return``) is DELETED: under
    # write-then-signal the node is already 'completed' when this handler runs,
    # so an early-return would swallow every advance. Idempotency now rests on
    # the conditional dispatch/finalize guards below, which absorb repeated
    # advancement (design decision O3).
    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=(
                'SET nodeResults.#nid.#status = :status, '
                'nodeResults.#nid.#completedAt = :completedAt, '
                'nodeResults.#nid.#output = :output, '
                'nodeResults.#nid.#usage = :usage, '
                'nodeResults.#nid.#usageTotals = :usageTotals'
            ),
            ConditionExpression='nodeResults.#nid.#status <> :completed',
            ExpressionAttributeNames={
                '#nid': node_id,
                '#status': 'status',
                '#completedAt': 'completedAt',
                '#output': 'output',
                '#usage': 'usage',
                '#usageTotals': 'usageTotals',
            },
            ExpressionAttributeValues={
                ':status': 'completed',
                ':completedAt': now,
                ':output': output,
                ':usage': sanitized_usage,
                ':usageTotals': node_usage_totals,
                ':completed': 'completed',
            },
        )
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') != 'ConditionalCheckFailedException':
            _logger.error(
                'handle_node_completion: completion write failed for execution=%s node=%s: %s',
                execution_id, node_id, exc,
            )
            raise
        # Already completed (the worker's write-then-signal write, or a
        # duplicate delivery) — benign; fall through to idempotent advancement.

    # Best-effort telemetry (WF-053). A metric or log failure must never break
    # DAG advancement, so both are wrapped / fire-and-forget.
    workflow_id = execution.get('workflowId', '')
    _log_event(
        'node_completed',
        executionId=execution_id,
        workflowId=workflow_id,
        nodeId=node_id,
        agentId=node_data.get('agentId') or None,
    )
    duration = _duration_ms(node_data.get('startedAt'), now)
    if duration is not None:
        _emit_metric(METRIC_NODE_DURATION_MS, duration, UNIT_MILLISECONDS, workflow_id=workflow_id)

    # Queue-wait metric (dispatch -> worker-start delta). Both timestamps are
    # additive and best-effort: absent on any pre-feature dispatch/worker, or
    # if either is unparseable, the metric is simply skipped — never
    # fabricated. Reuses the same _duration_ms helper as NodeDurationMs.
    queue_wait = _duration_ms(dispatched_at, worker_started_at)
    if queue_wait is not None:
        _emit_metric(METRIC_NODE_QUEUE_WAIT_MS, queue_wait, UNIT_MILLISECONDS, workflow_id=workflow_id)

    # NOTE: workflow.node.completed is NOT re-emitted here. This handler is
    # triggered BY that event (the worker is its sole producer), and the step
    # runner's own EventBridge rule consumes workflow.node.completed — so
    # re-emitting it would self-trigger an infinite loop. We only advance the
    # DAG below and emit the terminal workflow.completed when all nodes finish.

    # Reflect this completion in the local view for edge-eval + frontier.
    node_results[node_id] = {**node_data, 'status': 'completed', 'output': output}

    # Evaluate this node's outgoing conditional edges (mark + persist skips of
    # false-branch targets), then advance via the shared re-entry primitive.
    _evaluate_and_persist_skips(execution_id, node_id, output, edges, node_results, nodes)

    # Advance-only via schedule_frontier: dispatch pending-ready nodes
    # (conditional) and finalize when all nodes are terminal (conditional). The
    # SAME primitive is reused verbatim by resume_execution and the watchdog
    # reconciler (build-once re-entry, design §1).
    execution_view = {**execution, 'nodeResults': node_results}
    schedule_frontier(execution_view, workflow, default_input=output)


def _persist_skip_status(execution_id: str, node_id: str, status: str) -> bool:
    """Write a 'skipped' or 'unreachable' node status, guarded (CIT-701).

    The write carries two conditions, so the table enforces what the earlier
    read only suggested:

    * the execution is not terminal (``_status_guard``), so a skip evaluated
      after a cancel, a failure or a finalize cannot touch the row; and
    * the node's own status is absent, ``pending``, or already ``status`` (the
      last keeps a re-run of edge evaluation idempotent), so a skip cannot
      overwrite a node another path already dispatched, completed or failed.

    Returns True when the row holds ``status`` for the node afterwards. A
    refused write is a logged no-op (``skip_write_dropped``) and returns False;
    any other error propagates, as before.
    """
    _not_terminal, _not_terminal_values = _status_guard()
    node_status = 'nodeResults.#nid.#status'
    # ``_not_terminal`` is a flat AND chain; the OR group needs its parentheses.
    condition = (
        f'{_not_terminal} AND '
        f'(attribute_not_exists({node_status}) OR {node_status} = :pending OR {node_status} = :status)'
    )
    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=f'SET {node_status} = :status',
            ConditionExpression=condition,
            ExpressionAttributeNames={'#nid': node_id, '#status': 'status'},
            ExpressionAttributeValues={
                ':status': status,
                ':pending': 'pending',
                **_not_terminal_values,
            },
        )
    except ClientError as exc:
        if _is_conditional_check_failed(exc):
            _log_event(
                'skip_write_dropped',
                executionId=execution_id,
                nodeId=node_id,
                status=status,
                reason='execution_terminal_or_node_not_pending',
            )
            return False
        raise
    return True


def _evaluate_and_persist_skips(execution_id, node_id, output, edges, node_results, nodes=None):
    """Evaluate a completed node's outgoing conditional edges and mark every
    false-branch target 'skipped' (both in the passed local ``node_results``
    view and persisted to DynamoDB).  Then propagate skips transitively:
    downstream nodes whose ALL incoming paths are skipped/unreachable are
    marked 'unreachable' (CIT-259 H4).

    Extracted from handle_node_completion so the resume/reconcile paths can
    re-run edge evaluation for a completed node whose conditional successors
    are still 'pending' — the §6 edge-case where a lost signal stranded a
    false branch. Idempotent: re-marking a 'skipped'/'unreachable' node writes
    the identical value (both are terminal, never re-dispatched).

    Every status write goes through ``_persist_skip_status`` (CIT-701): it is
    refused on a terminal execution and on a node that is no longer pending, and
    a refused write changes neither the table nor the local ``node_results``.
    """
    direct_skips: set[str] = set()
    for edge in [e for e in edges if e.get('source') == node_id]:
        condition = edge.get('condition')
        if condition:
            matched = evaluate_condition(condition, output)
            actual = resolve_field_path(output, condition.get('field', ''))
            # Diagnostics: when actual is None, surface the reason so
            # operators can distinguish "field missing" from "output not
            # JSON-parseable" in the condition_evaluated log event.
            reason = None
            if actual is None:
                reason = diagnose_resolution_failure(output, condition.get('field', ''))
            _log_event(
                'condition_evaluated',
                executionId=execution_id,
                edge=edge.get('id'),
                field=condition.get('field'),
                operator=condition.get('operator'),
                expected=condition.get('value'),
                actual=actual,
                matched=matched,
                reason=reason,
            )
            if not matched:
                target_id = edge['target']
                if not _persist_skip_status(execution_id, target_id, 'skipped'):
                    # Refused (terminal execution, or the target already moved
                    # on): leave the local view as it was and do not propagate
                    # from a skip that did not happen.
                    continue
                node_results[target_id] = {**node_results.get(target_id, {}), 'status': 'skipped'}
                direct_skips.add(target_id)

    # CIT-259 H4: propagate to transitively unreachable nodes.
    if direct_skips and nodes is not None:
        all_dead = set()
        for nid_iter, nr_iter in node_results.items():
            st = nr_iter.get('status') if isinstance(nr_iter, dict) else nr_iter
            if st in ('skipped', 'unreachable'):
                all_dead.add(nid_iter)
        all_dead |= direct_skips
        newly_unreachable = propagate_skips(all_dead, nodes, edges)
        for nid_u in newly_unreachable:
            if not _persist_skip_status(execution_id, nid_u, 'unreachable'):
                continue
            node_results[nid_u] = {**node_results.get(nid_u, {}), 'status': 'unreachable'}
        _log_event(
            'skip_propagated',
            executionId=execution_id,
            skipped=sorted(direct_skips),
            unreachable=sorted(newly_unreachable),
        )
    elif direct_skips:
        _log_event(
            'skip_propagated',
            executionId=execution_id,
            skipped=sorted(direct_skips),
            unreachable=[],
        )


def _finalize_execution(execution, output) -> bool:
    """Conditionally finalize an execution (running->completed) and emit the
    terminal workflow.completed event (decision O3, conditional write #3).

    The ConditionExpression (status = running) ensures exactly one advancement
    finalizes even under concurrent tail completions or a resume/reconcile
    racing a live advance. Returns True if THIS call finalized, False if the
    execution had already left 'running'. Never emits a duplicate event.
    """
    execution_id = execution['executionId']
    now = _now_iso()
    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression='SET #status = :status, #completedAt = :completedAt',
            ConditionExpression='#status = :running',
            ExpressionAttributeNames={'#status': 'status', '#completedAt': 'completedAt'},
            ExpressionAttributeValues={
                ':status': 'completed',
                ':completedAt': now,
                ':running': 'running',
            },
        )
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            return False
        _logger.error(
            '_finalize_execution: conditional finalize failed for execution=%s: %s',
            execution_id, exc,
        )
        raise
    events.publish_workflow_completed(
        execution_id=execution_id,
        workflow_id=execution.get('workflowId', ''),
        completed_at=now,
        output=output or {},
        eval_run_id=execution.get('evalRunId'),
        org_id=execution.get('orgId') or None,
    )
    return True


def _plain_json(value):
    """DynamoDB hands numbers back as ``Decimal``; the dispatch message is
    ``json.dumps``-ed, so convert them (whole numbers to ``int``, others to
    ``float``) before a stored value is re-dispatched."""
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, dict):
        return {k: _plain_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain_json(v) for v in value]
    return value


def _rebuild_node_input(execution: dict, nodes: list, edges: list, node_id: str) -> dict:
    """Re-derive the input ``node_id`` was dispatched with the first time (CIT-601).

    The dispatch input is not stored on the node, so it is rebuilt from the
    execution row with the rule the first dispatch used:

    * a root node (no incoming edge) gets the execution input;
    * any other node gets the output of the predecessor whose completion
      released it. With several completed predecessors that is the one that
      completed last (greatest ``completedAt``, node id as the tie-break).

    Anything missing or not a JSON object yields ``{}``, the value a retry
    used before this fix.
    """
    incoming = {e.get('source') for e in edges if e.get('target') == node_id}
    if not incoming:
        raw_input = execution.get('input')
        if isinstance(raw_input, str) and raw_input:
            try:
                raw_input = json.loads(raw_input)
            except ValueError:
                return {}
        return _plain_json(raw_input) if isinstance(raw_input, dict) else {}

    node_results = execution.get('nodeResults') or {}
    released_by = [
        (str(node_results[src].get('completedAt') or ''), src)
        for src in incoming
        if isinstance(node_results.get(src), dict)
        and node_results[src].get('status') == 'completed'
        and isinstance(node_results[src].get('output'), dict)
    ]
    if not released_by:
        return {}
    _, source_id = max(released_by)
    return _plain_json(node_results[source_id]['output'])


def schedule_frontier(execution, workflow, *, default_input=None, retry_delays=None,
                      retry_inputs=None) -> list:
    """Shared, idempotent DAG re-entry primitive (design §1).

    Re-derives the ready frontier purely from the persisted node statuses on
    the passed execution row, conditionally dispatches every ready node, and
    finalizes the execution when all nodes are terminal. It reads status ONLY
    from the row (never a caller-supplied node list), so completion-advance,
    resume, and the watchdog reconciler all reuse it verbatim.

    Idempotent by construction: the conditional pending->running dispatch guard
    in ``invoke_node`` absorbs repeated/racing dispatch of the same node, and
    ``_finalize_execution``'s conditional running->completed guard makes
    finalize exactly-once. A lost signal (0 runs) and a duplicate/replayed
    signal (N runs) therefore both converge to one dispatch per node and one
    finalize per execution.

    ``default_input`` is the input handed to each freshly dispatched ready node
    — the completing node's output for completion-advance; ``{}`` for resume /
    reconcile (matching a fresh root dispatch, where no single triggering
    output exists). Returns the list of node_ids dispatched this pass.

    ``retry_delays`` maps a node id to the retry backoff in whole seconds and is
    passed only by ``handle_node_failure`` (CIT-594): that node is dispatched
    with the delay applied to its queue message. Any other pending node that
    is still inside its retry backoff (``retryNotBefore`` in the future) is
    left pending, so a racing frontier evaluation cannot skip the wait.

    ``retry_inputs`` maps a node id to the input that node is dispatched with,
    overriding ``default_input`` for that node only (CIT-601). It is passed only
    by ``handle_node_failure`` so a retry carries the input of the first
    dispatch; every other ready node keeps ``default_input``.
    """
    execution_id = execution['executionId']
    workflow_id = execution.get('workflowId', '')

    # Terminal states are absorbing: never dispatch into, or write the status
    # of, an execution that has ended. This guards the row the caller passed;
    # the conditioned writes below guard against it going stale mid-call.
    if execution.get('status') in TERMINAL_EXECUTION_STATUSES:
        _log_event(
            'schedule_frontier_skipped_terminal_execution',
            executionId=execution_id,
            workflowId=workflow_id,
            status=execution.get('status'),
        )
        return []

    definition = _parse_definition(workflow)
    nodes = definition.get('nodes', [])
    edges = definition.get('edges', [])
    node_results = execution.get('nodeResults', {})

    status_map = {
        n['id']: node_results.get(n['id'], {}).get('status', 'pending') for n in nodes
    }

    ready_ids = find_ready_nodes(nodes, edges, status_map)
    retry_delays = retry_delays or {}
    retry_inputs = retry_inputs or {}
    _now_dt = datetime.now(timezone.utc)
    ready_ids = [
        rid for rid in ready_ids
        if rid in retry_delays or not retry_backoff_pending(node_results.get(rid), _now_dt)
    ]

    configuration = workflow.get('configuration', '{}')
    if isinstance(configuration, str):
        configuration = json.loads(configuration)

    input_data = default_input if default_input is not None else {}
    dispatched = []
    _pause_requested = bool(
        APPROVAL_GATE_ENABLED and execution.get('pauseRequested')
    )
    for ready_id in ready_ids:
        node = next((n for n in nodes if n['id'] == ready_id), None)
        if node:
            # Per-node configuration overrides workflow-level per-key
            # (decision 59376546) — same merge as the root-dispatch site.
            invoke_node(execution_id, workflow_id, node,
                        retry_inputs[ready_id] if ready_id in retry_inputs else input_data,
                        merge_node_configuration(configuration, node),
                        run_id=execution.get('runId'),
                        pause_requested=_pause_requested,
                        org_id=execution.get('orgId') or None,
                        **({'retry_delay_seconds': retry_delays[ready_id]}
                           if ready_id in retry_delays else {}))
            # Track the effective status after invoke_node for the
            # execution-level transition check below.
            if _pause_requested or (
                APPROVAL_GATE_ENABLED
                and node.get('data', {}).get('requiresApproval', False)
            ):
                status_map[ready_id] = AWAITING_APPROVAL
            else:
                status_map[ready_id] = 'running'
            dispatched.append(ready_id)

    all_terminal = bool(nodes) and all(
        status_map.get(n['id'], 'pending') in ('completed', 'skipped', 'failed', 'unreachable')
        for n in nodes
    )
    if all_terminal:
        _finalize_execution(execution, input_data)

    # Execution-level status derivation.  Rule: once an execution has
    # started it never returns to pending.  Terminal states win;
    # awaiting_approval iff no node dispatched/running AND >=1 node
    # awaiting_approval; otherwise running.
    if not all_terminal:
        _any_running_or_dispatched = any(
            status_map.get(n['id'], 'pending') in ('running', 'dispatched')
            for n in nodes
        )
        _any_awaiting = any(
            status_map.get(n['id']) == AWAITING_APPROVAL for n in nodes
        )
        _settled_or_parked = ('completed', 'skipped', 'failed', 'unreachable', AWAITING_APPROVAL)
        _all_settled = bool(nodes) and all(
            status_map.get(n['id'], 'pending') in _settled_or_parked
            for n in nodes
        )

        if _all_settled and _any_awaiting and not _any_running_or_dispatched:
            # CIT-030: execution-level running → awaiting_approval transition.
            if APPROVAL_GATE_ENABLED:
                try:
                    _executions_table.update_item(
                        Key={'executionId': execution_id},
                        UpdateExpression='SET #status = :awaiting',
                        ConditionExpression='#status = :running',
                        ExpressionAttributeNames={'#status': 'status'},
                        ExpressionAttributeValues={
                            ':awaiting': AWAITING_APPROVAL,
                            ':running': 'running',
                        },
                    )
                except ClientError as exc:
                    if exc.response.get('Error', {}).get('Code') != 'ConditionalCheckFailedException':
                        _logger.error(
                            'schedule_frontier: exec awaiting_approval write failed '
                            'for execution=%s: %s', execution_id, exc,
                        )
                        raise

                _run_id_kwargs = {'run_id': execution.get('runId')} if execution.get('runId') else {}
                events.publish_event('execution.paused', {
                    'executionId': execution_id,
                    'workflowId': workflow_id,
                    'correlationId': execution_id,
                }, **_run_id_kwargs)
        else:
            # Ensure the execution stays running — never regresses to
            # pending between node dispatches.  The conditional write
            # is a no-op when the status is already 'running', and is refused
            # when the execution is terminal (a late completion must not turn
            # a failed or cancelled execution back into running).
            _not_terminal, _not_terminal_values = _status_guard()
            try:
                _executions_table.update_item(
                    Key={'executionId': execution_id},
                    UpdateExpression='SET #status = :running',
                    ConditionExpression=f'#status <> :running AND {_not_terminal}',
                    ExpressionAttributeNames={'#status': 'status'},
                    ExpressionAttributeValues={':running': 'running', **_not_terminal_values},
                )
            except ClientError as exc:
                if exc.response.get('Error', {}).get('Code') != 'ConditionalCheckFailedException':
                    _logger.error(
                        'schedule_frontier: exec running write failed '
                        'for execution=%s: %s', execution_id, exc,
                    )
                    raise

    return dispatched


def _reconcile_completed_edges(execution, workflow) -> None:
    """Re-evaluate outgoing conditional edges of every already-'completed'
    node whose targets may still be un-pruned (design §6 edge-case).

    On resume/reconcile a completion whose stepRunner crashed before persisting
    a false-branch skip would otherwise strand that target 'pending' forever.
    Re-running edge evaluation for completed nodes (using each node's persisted
    output) is idempotent and repairs that gap before the frontier is scheduled.
    """
    definition = _parse_definition(workflow)
    edges = definition.get('edges', [])
    nodes = definition.get('nodes', [])
    node_results = execution.get('nodeResults', {})
    execution_id = execution['executionId']
    for nid, nr in list(node_results.items()):
        if nr.get('status') == 'completed':
            _evaluate_and_persist_skips(
                execution_id, nid, nr.get('output', {}) or {}, edges, node_results, nodes,
            )


def approve_execution(
    execution_id: str,
    node_id: str,
    resume_token: str,
    decided_by: str,
    org_id: str,
) -> bool:
    """Approve a parked node (or all parked nodes under an execution-scoped
    request) and resume the execution.

    When ``node_id == EXECUTION_SENTINEL`` (``'__execution__'``), reads
    ``approvalRequests['__execution__']``, verifies ``resumeToken``, then
    flips ALL ``nodeIds`` from ``awaiting_approval`` → ``pending`` in a
    single ``UpdateItem``. Stamps the decision on the ``__execution__``
    request. Sets execution status to ``running``. Clears ``pausedAt``,
    accumulates ``pausedSeconds`` (int). Removes ``pendingApproval`` if no
    other undecided approval request remains.

    When ``node_id`` is a real node id: existing per-node behavior unchanged.

    Fenced conditional write: the node must be ``awaiting_approval`` AND the
    approval-request's ``resumeToken`` must match AND the execution's
    top-level ``orgId`` must match AND the decision must be either
    absent/null (undecided) OR already stamped ``approved``.

    Idempotent: a second call is a no-op.

    Returns ``True`` if this call performed the approval, ``False`` on no-op.
    """
    if node_id == EXECUTION_SENTINEL:
        return _approve_execution_scoped(execution_id, resume_token, decided_by, org_id)

    now = _now_iso()
    # Compute accumulated paused time before the conditional write (which
    # REMOVEs pausedAt).  Best-effort: if pausedAt is absent or unparseable,
    # the delta is 0.
    _pre = _load_execution(execution_id) or {}
    _paused_at_raw = _pre.get('pausedAt')
    _prior_paused_seconds = 0
    _raw_ps = _pre.get('pausedSeconds')
    if isinstance(_raw_ps, (int, float, Decimal)):
        _prior_paused_seconds = int(_raw_ps)
    _delta_seconds = 0
    if _paused_at_raw:
        try:
            _paused_at_dt = datetime.fromisoformat(_paused_at_raw)
            _now_dt = datetime.fromisoformat(now)
            _delta_seconds = max(0, int(round((_now_dt - _paused_at_dt).total_seconds())))
        except (TypeError, ValueError):
            pass
    _new_paused_seconds = _prior_paused_seconds + _delta_seconds

    # Check whether removing pendingApproval is warranted:
    # After approving this node, are there any OTHER undecided requests?
    _approval_requests = _pre.get('approvalRequests') or {}
    _has_other_undecided = any(
        v.get('decision') is None
        for k, v in _approval_requests.items()
        if k != node_id and isinstance(v, dict)
    )

    _names = {
        '#nid': node_id,
        '#status': 'status',
        '#decidedBy': 'decidedBy',
        '#decidedAt': 'decidedAt',
        '#decision': 'decision',
        '#resumeToken': 'resumeToken',
        '#orgId': 'orgId',
        '#pauseRequested': 'pauseRequested',
        '#pausedAt': 'pausedAt',
        '#pausedSeconds': 'pausedSeconds',
        '#expiresAt': 'expiresAt',
    }
    _remove_clause = '#pauseRequested, #pausedAt'
    if not _has_other_undecided:
        # DynamoDB rejects an alias that no expression references, so declare
        # this one only on the branch whose REMOVE clause uses it.
        _remove_clause += ', #pendingApproval'
        _names['#pendingApproval'] = 'pendingApproval'

    # Tool-call approvals (CIT-031): a parked tool_approval request lists the
    # calls it holds. Approving it remembers each one on the node so the
    # re-dispatch passes them instead of parking on them again. The map is
    # written in THIS fenced write (resumeToken + status) together with the
    # pending flip: a crash between two writes would resume with no approval
    # (and park again) or record an approval for a node still parked. Earlier
    # rounds' entries are merged in, never replaced, and keep their original
    # decision metadata.
    _tool_approvals_clause = ''
    _tool_approvals_value = None
    _rearmed_calls: list = []
    _record = _approval_requests.get(node_id)
    _pending_calls = sanitize_pending_calls(
        ((_record or {}).get('metadata') or {}).get('calls')
        if isinstance(_record, dict) else None
    )
    if _pending_calls:
        _existing = ((_pre.get('nodeResults') or {}).get(node_id) or {}).get(TOOL_APPROVALS_ATTR)
        _tool_approvals_value = dict(_existing) if isinstance(_existing, dict) else {}
        for _call in _pending_calls:
            _fresh_entry = {
                'decidedBy': decided_by,
                'decidedAt': now,
                'toolName': _call['toolName'],
                'argsHash': _call['argsHash'],
            }
            _prior_entry = _tool_approvals_value.get(_call['callKey'])
            if isinstance(_prior_entry, dict) and _prior_entry.get('consumedAt'):
                # CIT-606: an approved call is single-use. This call parked
                # again after its grant was consumed, and this decision
                # re-approves it, so replace the entry (dropping consumedAt):
                # it may run exactly once more.
                _tool_approvals_value[_call['callKey']] = _fresh_entry
            else:
                _tool_approvals_value.setdefault(_call['callKey'], _fresh_entry)
        # CIT-606: the node's unfinished turn is replayed from its start, so a
        # sibling grant consumed earlier in this turn must be armed again, or
        # a node with two gated calls parks on them in turn forever. The
        # dispatch-time conditional consume spends them again, and the tool
        # idempotency ledger keeps an already-run call from running twice.
        # CIT-808: the sibling keeps the decision of the approver who made it;
        # this approver only re-armed it (rearmedBy / rearmedAt), and the
        # request lists the re-armed calls so they are visible.
        _pending_keys = {_c['callKey'] for _c in _pending_calls}
        for _key, _sibling in list(_tool_approvals_value.items()):
            if _key in _pending_keys or not isinstance(_sibling, dict) or not _sibling.get('consumedAt'):
                continue
            _rearmed_entry = {
                'decidedBy': _sibling.get('decidedBy', ''),
                'decidedAt': _sibling.get('decidedAt', ''),
                'toolName': _sibling.get('toolName', ''),
                'argsHash': _sibling.get('argsHash', ''),
                'rearmedBy': decided_by,
                'rearmedAt': now,
            }
            _tool_approvals_value[_key] = _rearmed_entry
            _rearmed_calls.append(
                {
                    'callKey': _key,
                    'toolName': _rearmed_entry['toolName'],
                    'argsHash': _rearmed_entry['argsHash'],
                    'decidedBy': _rearmed_entry['decidedBy'],
                    'decidedAt': _rearmed_entry['decidedAt'],
                }
            )
        _names['#toolApprovals'] = TOOL_APPROVALS_ATTR
        _tool_approvals_clause = ', nodeResults.#nid.#toolApprovals = :toolApprovals'
        if _rearmed_calls:
            # DynamoDB rejects an alias no expression uses, so declare it only
            # on the branch that writes the attribute.
            _names['#rearmedCalls'] = 'rearmedCalls'
            _tool_approvals_clause += (
                ', approvalRequests.#nid.#rearmedCalls = :rearmedCalls'
            )

    # Execution-scope approvals (CIT-031 commit 2): a call whose policy has
    # ``cache: execution`` also approves the tool, with any arguments, for
    # every node of this execution.  Same fenced write.  The map is rewritten
    # whole from the pre-read row: two approvals landing at once may lose one
    # entry, which only means that tool asks again, never that an unapproved
    # call runs.
    _exec_approvals_value = None
    _exec_calls = [c for c in _pending_calls if c.get('cacheScope') == 'execution' and c['toolName']]
    if _exec_calls:
        _exec_existing = _pre.get(EXECUTION_TOOL_APPROVALS_ATTR)
        _exec_approvals_value = dict(_exec_existing) if isinstance(_exec_existing, dict) else {}
        for _call in _exec_calls:
            _entry = {
                'decidedBy': decided_by,
                'decidedAt': now,
                'toolName': _call['toolName'],
            }
            if _call.get('policyId'):
                _entry['policyId'] = _call['policyId']
            _exec_approvals_value.setdefault(tool_scope_key(_call['toolName']), _entry)
        _names['#toolApprovalsExecution'] = EXECUTION_TOOL_APPROVALS_ATTR
        _tool_approvals_clause += ', #toolApprovalsExecution = :toolApprovalsExecution'

    # Terminal executions are absorbing: this write sets the execution status
    # to running, so it must not run against a completed/failed/cancelled row.
    _not_terminal, _not_terminal_values = _status_guard()
    # An expired request cannot be approved (Continuum 01a2484c4c7f); only the
    # timeout watchdog used to enforce expiresAt.
    _not_expired, _not_expired_values = _approval_not_expired_condition(
        'approvalRequests.#nid.#expiresAt', now,
    )
    _approve_values = {
        ':pending': 'pending',
        ':awaiting': AWAITING_APPROVAL,
        ':decidedBy': decided_by,
        ':decidedAt': now,
        ':decision': 'approved',
        ':token': resume_token,
        ':org': org_id,
        ':undecided': None,
        ':running': 'running',
        ':pausedSeconds': _new_paused_seconds,
        **_not_terminal_values,
        **_not_expired_values,
    }
    if _tool_approvals_value is not None:
        _approve_values[':toolApprovals'] = _tool_approvals_value
    if _rearmed_calls:
        _approve_values[':rearmedCalls'] = _rearmed_calls
    if _exec_approvals_value is not None:
        _approve_values[':toolApprovalsExecution'] = _exec_approvals_value
    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=(
                'SET nodeResults.#nid.#status = :pending, '
                'approvalRequests.#nid.#decidedBy = :decidedBy, '
                'approvalRequests.#nid.#decidedAt = :decidedAt, '
                'approvalRequests.#nid.#decision = :decision, '
                '#status = :running, '
                '#pausedSeconds = :pausedSeconds'
                f'{_tool_approvals_clause} '
                f'REMOVE {_remove_clause}'
            ),
            ConditionExpression=(
                'nodeResults.#nid.#status = :awaiting '
                'AND approvalRequests.#nid.#resumeToken = :token '
                'AND #orgId = :org '
                'AND (attribute_not_exists(approvalRequests.#nid.#decision) '
                'OR approvalRequests.#nid.#decision = :undecided '
                'OR approvalRequests.#nid.#decision = :decision) '
                f'AND {_not_expired} '
                f'AND {_not_terminal}'
            ),
            ExpressionAttributeNames=_names,
            ExpressionAttributeValues=_approve_values,
        )
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            try:
                cur = _load_execution(execution_id)
                cur_decision = (cur.get('approvalRequests') or {}).get(node_id, {}).get('decision')
                if cur_decision is not None and cur_decision != 'approved':
                    _log_event(
                        'approve_execution_conflict',
                        executionId=execution_id, nodeId=node_id,
                        existingDecision=cur_decision,
                    )
                    return False
            except Exception:  # noqa: BLE001
                pass
            _log_event(
                'approve_execution_noop',
                executionId=execution_id, nodeId=node_id,
            )
            return False
        _logger.error(
            'approve_execution: conditional write failed for execution=%s node=%s: %s',
            execution_id, node_id, exc,
        )
        raise

    _log_event(
        'approve_execution',
        executionId=execution_id, nodeId=node_id, decidedBy=decided_by,
    )

    execution = _load_execution(execution_id)
    if not execution:
        return True

    workflow = _load_workflow_for_execution(execution)
    if not workflow:
        return True

    _run_id_kwargs = {'run_id': execution.get('runId')} if execution.get('runId') else {}
    events.publish_event('execution.resumed', {
        'executionId': execution_id,
        'workflowId': execution.get('workflowId', ''),
        'nodeId': node_id,
        'decidedBy': decided_by,
        'correlationId': execution_id,
    }, **_run_id_kwargs)

    schedule_frontier(execution, workflow)
    return True


def _approve_execution_scoped(
    execution_id: str,
    resume_token: str,
    decided_by: str,
    org_id: str,
) -> bool:
    """Approve an execution-scoped pause: flip ALL nodeIds
    awaiting_approval → pending in a single conditional write."""
    now = _now_iso()
    _pre = _load_execution(execution_id) or {}
    exec_req = (_pre.get('approvalRequests') or {}).get(EXECUTION_SENTINEL)
    if not exec_req:
        _log_event('approve_execution_noop', executionId=execution_id, nodeId=EXECUTION_SENTINEL)
        return False

    # Fence: token + org + decision absent/same
    if exec_req.get('resumeToken') != resume_token:
        _log_event('approve_execution_noop', executionId=execution_id, nodeId=EXECUTION_SENTINEL)
        return False
    if _pre.get('orgId') != org_id:
        _log_event('approve_execution_noop', executionId=execution_id, nodeId=EXECUTION_SENTINEL)
        return False
    cur_decision = exec_req.get('decision')
    if cur_decision is not None and cur_decision != 'approved':
        _log_event('approve_execution_conflict', executionId=execution_id,
                    nodeId=EXECUTION_SENTINEL, existingDecision=cur_decision)
        return False

    parked_node_ids = exec_req.get('nodeIds', [])

    # Filter to only nodes still awaiting_approval (idempotent)
    node_results = _pre.get('nodeResults', {})
    still_parked = [nid for nid in parked_node_ids
                    if node_results.get(nid, {}).get('status') == AWAITING_APPROVAL]

    if not still_parked and cur_decision == 'approved':
        # Already fully approved — idempotent no-op
        _log_event('approve_execution_noop', executionId=execution_id, nodeId=EXECUTION_SENTINEL)
        return False

    # Compute paused seconds (int)
    _paused_at_raw = _pre.get('pausedAt')
    _prior_paused_seconds = 0
    _raw_ps = _pre.get('pausedSeconds')
    if isinstance(_raw_ps, (int, float, Decimal)):
        _prior_paused_seconds = int(_raw_ps)
    _delta_seconds = 0
    if _paused_at_raw:
        try:
            _paused_at_dt = datetime.fromisoformat(_paused_at_raw)
            _now_dt = datetime.fromisoformat(now)
            _delta_seconds = max(0, int(round((_now_dt - _paused_at_dt).total_seconds())))
        except (TypeError, ValueError):
            pass
    _new_paused_seconds = _prior_paused_seconds + _delta_seconds

    # Build a single UpdateItem:
    # - Flip each still-parked node awaiting_approval -> pending
    # - Stamp decision on __execution__ request
    # - Set execution status = running, pausedSeconds
    # - REMOVE pauseRequested, pausedAt
    # - REMOVE pendingApproval if no other undecided request
    set_parts = []
    names = {
        '#ar': 'approvalRequests',
        '#sentinel': EXECUTION_SENTINEL,
        '#decidedBy': 'decidedBy',
        '#decidedAt': 'decidedAt',
        '#decision': 'decision',
        '#status': 'status',
        '#pauseRequested': 'pauseRequested',
        '#pausedAt': 'pausedAt',
        '#pausedSeconds': 'pausedSeconds',
    }
    values = {
        ':decidedBy': decided_by,
        ':decidedAt': now,
        ':approved': 'approved',
        ':running': 'running',
        ':pending': 'pending',
        ':pausedSeconds': _new_paused_seconds,
    }

    for i, nid in enumerate(still_parked):
        n_alias = f'#sn{i}'
        names[n_alias] = nid
        set_parts.append(f'nodeResults.{n_alias}.#status = :pending')

    set_parts.append('#ar.#sentinel.#decidedBy = :decidedBy')
    set_parts.append('#ar.#sentinel.#decidedAt = :decidedAt')
    set_parts.append('#ar.#sentinel.#decision = :approved')
    set_parts.append('#status = :running')
    set_parts.append('#pausedSeconds = :pausedSeconds')

    # Determine if pendingApproval should be removed
    _approval_requests = _pre.get('approvalRequests') or {}
    _has_other_undecided = any(
        v.get('decision') is None
        for k, v in _approval_requests.items()
        if k != EXECUTION_SENTINEL and isinstance(v, dict)
    )

    remove_parts = ['#pauseRequested', '#pausedAt']
    if not _has_other_undecided:
        # Declared only here: DynamoDB rejects an alias the expressions never use.
        remove_parts.append('#pendingApproval')
        names['#pendingApproval'] = 'pendingApproval'

    update_expr = 'SET ' + ', '.join(set_parts) + ' REMOVE ' + ', '.join(remove_parts)

    # The checks above ran on an earlier read. Re-assert them in the write so a
    # decision, a token rotation, a cancel, or a node that moved on in between
    # makes this a refusal instead of a blind overwrite (Continuum
    # 01a22962c9607b): the execution is not terminal, the token and org still
    # match, the request is still undecided (or already approved: idempotent
    # retry), and every node we are about to flip is still awaiting approval.
    _not_terminal, _not_terminal_values = _status_guard()
    names.update({
        '#orgId': 'orgId',
        '#resumeToken': 'resumeToken',
        '#expiresAt': 'expiresAt',
    })
    # An expired request cannot be approved (Continuum 01a2484c4c7f).
    _not_expired, _not_expired_values = _approval_not_expired_condition(
        '#ar.#sentinel.#expiresAt', now,
    )
    values.update({
        ':org': org_id,
        ':token': resume_token,
        ':undecided': None,
        ':awaiting': AWAITING_APPROVAL,
        **_not_terminal_values,
        **_not_expired_values,
    })
    conditions = [
        _not_terminal,
        '#orgId = :org',
        '#ar.#sentinel.#resumeToken = :token',
        '(attribute_not_exists(#ar.#sentinel.#decision) '
        'OR #ar.#sentinel.#decision = :undecided '
        'OR #ar.#sentinel.#decision = :approved)',
        _not_expired,
    ]
    for i in range(len(still_parked)):
        conditions.append(f'nodeResults.#sn{i}.#status = :awaiting')

    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=update_expr,
            ConditionExpression=' AND '.join(conditions),
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values,
        )
    except ClientError as exc:
        if _is_conditional_check_failed(exc):
            _log_event(
                'approve_execution_noop',
                executionId=execution_id, nodeId=EXECUTION_SENTINEL,
                reason='condition_failed',
            )
            return False
        _logger.error(
            '_approve_execution_scoped: write failed for execution=%s: %s',
            execution_id, exc,
        )
        raise

    _log_event(
        'approve_execution',
        executionId=execution_id, nodeId=EXECUTION_SENTINEL,
        decidedBy=decided_by, nodeCount=len(still_parked),
    )

    execution = _load_execution(execution_id)
    if not execution:
        return True

    workflow = _load_workflow_for_execution(execution)
    if not workflow:
        return True

    _run_id_kwargs = {'run_id': execution.get('runId')} if execution.get('runId') else {}
    events.publish_event('execution.resumed', {
        'executionId': execution_id,
        'workflowId': execution.get('workflowId', ''),
        'nodeId': EXECUTION_SENTINEL,
        'decidedBy': decided_by,
        'scope': 'execution',
        'nodeIds': parked_node_ids,
        'correlationId': execution_id,
    }, **_run_id_kwargs)

    schedule_frontier(execution, workflow)
    return True


def deny_execution(
    execution_id: str,
    node_id: str,
    resume_token: str,
    decided_by: str,
    org_id: str,
    reason: str = '',
) -> bool:
    """Deny a parked node (or all parked nodes under an execution-scoped
    request) — fail it via ``handle_node_failure``.

    When ``node_id == EXECUTION_SENTINEL``, stamps ``denied`` on the
    ``__execution__`` request and fails ALL ``nodeIds`` via the existing
    failure path → execution failed.

    Same conditional fence as ``approve_execution`` (checks the execution's
    top-level ``orgId``).  On success the approval-request is stamped
    ``denied``, the node(s) are failed via ``handle_node_failure``.

    Idempotent: a second call is a no-op.

    Returns ``True`` if this call performed the denial, ``False`` on no-op.
    """
    if node_id == EXECUTION_SENTINEL:
        return _deny_execution_scoped(execution_id, resume_token, decided_by, org_id, reason)

    now = _now_iso()
    # Compute accumulated paused time (same logic as approve_execution).
    _pre = _load_execution(execution_id) or {}
    _paused_at_raw = _pre.get('pausedAt')
    _prior_paused_seconds = 0
    _raw_ps = _pre.get('pausedSeconds')
    if isinstance(_raw_ps, (int, float, Decimal)):
        _prior_paused_seconds = int(_raw_ps)
    _delta_seconds = 0
    if _paused_at_raw:
        try:
            _paused_at_dt = datetime.fromisoformat(_paused_at_raw)
            _now_dt = datetime.fromisoformat(now)
            _delta_seconds = max(0, int(round((_now_dt - _paused_at_dt).total_seconds())))
        except (TypeError, ValueError):
            pass
    _new_paused_seconds = _prior_paused_seconds + _delta_seconds

    # Check whether removing pendingApproval is warranted
    _approval_requests = _pre.get('approvalRequests') or {}
    _has_other_undecided = any(
        v.get('decision') is None
        for k, v in _approval_requests.items()
        if k != node_id and isinstance(v, dict)
    )

    _names = {
        '#nid': node_id,
        '#status': 'status',
        '#decidedBy': 'decidedBy',
        '#decidedAt': 'decidedAt',
        '#decision': 'decision',
        '#resumeToken': 'resumeToken',
        '#orgId': 'orgId',
        '#pauseRequested': 'pauseRequested',
        '#pausedAt': 'pausedAt',
        '#pausedSeconds': 'pausedSeconds',
    }
    _remove_clause = '#pauseRequested, #pausedAt'
    if not _has_other_undecided:
        # DynamoDB rejects an alias that no expression references, so declare
        # this one only on the branch whose REMOVE clause uses it.
        _remove_clause += ', #pendingApproval'
        _names['#pendingApproval'] = 'pendingApproval'

    # A denial fails the node and so the execution: refuse it on an execution
    # that has already ended.
    _not_terminal, _not_terminal_values = _status_guard()
    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=(
                'SET approvalRequests.#nid.#decidedBy = :decidedBy, '
                'approvalRequests.#nid.#decidedAt = :decidedAt, '
                'approvalRequests.#nid.#decision = :decision, '
                '#pausedSeconds = :pausedSeconds '
                f'REMOVE {_remove_clause}'
            ),
            ConditionExpression=(
                'nodeResults.#nid.#status = :awaiting '
                'AND approvalRequests.#nid.#resumeToken = :token '
                'AND #orgId = :org '
                'AND (attribute_not_exists(approvalRequests.#nid.#decision) '
                'OR approvalRequests.#nid.#decision = :undecided '
                'OR approvalRequests.#nid.#decision = :decision) '
                f'AND {_not_terminal}'
            ),
            ExpressionAttributeNames=_names,
            ExpressionAttributeValues={
                ':awaiting': AWAITING_APPROVAL,
                ':decidedBy': decided_by,
                ':decidedAt': now,
                ':decision': 'denied',
                ':token': resume_token,
                ':org': org_id,
                ':undecided': None,
                ':pausedSeconds': _new_paused_seconds,
                **_not_terminal_values,
            },
        )
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            try:
                cur = _load_execution(execution_id)
                cur_decision = (cur.get('approvalRequests') or {}).get(node_id, {}).get('decision')
                if cur_decision is not None and cur_decision != 'denied':
                    _log_event(
                        'deny_execution_conflict',
                        executionId=execution_id, nodeId=node_id,
                        existingDecision=cur_decision,
                    )
                    return False
            except Exception:  # noqa: BLE001
                pass
            _log_event(
                'deny_execution_noop',
                executionId=execution_id, nodeId=node_id,
            )
            return False
        _logger.error(
            'deny_execution: conditional write failed for execution=%s node=%s: %s',
            execution_id, node_id, exc,
        )
        raise

    _log_event(
        'deny_execution',
        executionId=execution_id, nodeId=node_id, decidedBy=decided_by,
    )

    execution = _load_execution(execution_id)
    _run_id_kwargs = {}
    if execution:
        _run_id_kwargs = {'run_id': execution.get('runId')} if execution.get('runId') else {}

    denial_reason = f'approval_denied:{reason}' if reason else 'approval_denied'
    events.publish_event('execution.approval_denied', {
        'executionId': execution_id,
        'workflowId': (execution or {}).get('workflowId', ''),
        'nodeId': node_id,
        'decidedBy': decided_by,
        'reason': denial_reason,
        'correlationId': execution_id,
    }, **_run_id_kwargs)

    handle_node_failure(execution_id, node_id, denial_reason)
    return True


def _deny_execution_scoped(
    execution_id: str,
    resume_token: str,
    decided_by: str,
    org_id: str,
    reason: str = '',
) -> bool:
    """Deny an execution-scoped pause: stamp denied, fail all nodeIds."""
    now = _now_iso()
    _pre = _load_execution(execution_id) or {}
    exec_req = (_pre.get('approvalRequests') or {}).get(EXECUTION_SENTINEL)
    if not exec_req:
        _log_event('deny_execution_noop', executionId=execution_id, nodeId=EXECUTION_SENTINEL)
        return False

    # Fence: token + org + decision absent/same
    if exec_req.get('resumeToken') != resume_token:
        _log_event('deny_execution_noop', executionId=execution_id, nodeId=EXECUTION_SENTINEL)
        return False
    if _pre.get('orgId') != org_id:
        _log_event('deny_execution_noop', executionId=execution_id, nodeId=EXECUTION_SENTINEL)
        return False
    cur_decision = exec_req.get('decision')
    if cur_decision is not None and cur_decision != 'denied':
        _log_event('deny_execution_conflict', executionId=execution_id,
                    nodeId=EXECUTION_SENTINEL, existingDecision=cur_decision)
        return False
    if cur_decision == 'denied':
        # Already denied — idempotent no-op
        _log_event('deny_execution_noop', executionId=execution_id, nodeId=EXECUTION_SENTINEL)
        return False

    parked_node_ids = exec_req.get('nodeIds', [])

    # Compute paused seconds
    _paused_at_raw = _pre.get('pausedAt')
    _prior_paused_seconds = 0
    _raw_ps = _pre.get('pausedSeconds')
    if isinstance(_raw_ps, (int, float, Decimal)):
        _prior_paused_seconds = int(_raw_ps)
    _delta_seconds = 0
    if _paused_at_raw:
        try:
            _paused_at_dt = datetime.fromisoformat(_paused_at_raw)
            _now_dt = datetime.fromisoformat(now)
            _delta_seconds = max(0, int(round((_now_dt - _paused_at_dt).total_seconds())))
        except (TypeError, ValueError):
            pass
    _new_paused_seconds = _prior_paused_seconds + _delta_seconds

    # Stamp denied + remove pendingApproval if no other undecided
    _approval_requests = _pre.get('approvalRequests') or {}
    _has_other_undecided = any(
        v.get('decision') is None
        for k, v in _approval_requests.items()
        if k != EXECUTION_SENTINEL and isinstance(v, dict)
    )

    remove_parts = ['#pauseRequested', '#pausedAt']
    _names = {
        '#ar': 'approvalRequests',
        '#sentinel': EXECUTION_SENTINEL,
        '#decidedBy': 'decidedBy',
        '#decidedAt': 'decidedAt',
        '#decision': 'decision',
        '#pauseRequested': 'pauseRequested',
        '#pausedAt': 'pausedAt',
        '#pausedSeconds': 'pausedSeconds',
        '#status': 'status',
        '#orgId': 'orgId',
        '#resumeToken': 'resumeToken',
    }
    if not _has_other_undecided:
        # Declared only here: DynamoDB rejects an alias the expressions never use.
        remove_parts.append('#pendingApproval')
        _names['#pendingApproval'] = 'pendingApproval'

    # The checks above ran on an earlier read. Re-assert them in the write: a
    # concurrent approve or deny, a token rotation, or the execution ending in
    # between makes this a refusal (no node is failed, no event is published)
    # instead of overwriting the other decision (Continuum 01a22962c9607b).
    _not_terminal, _not_terminal_values = _status_guard()
    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=(
                'SET #ar.#sentinel.#decidedBy = :decidedBy, '
                '#ar.#sentinel.#decidedAt = :decidedAt, '
                '#ar.#sentinel.#decision = :denied, '
                '#pausedSeconds = :pausedSeconds '
                'REMOVE ' + ', '.join(remove_parts)
            ),
            ConditionExpression=(
                f'{_not_terminal} '
                'AND #orgId = :org '
                'AND #ar.#sentinel.#resumeToken = :token '
                'AND (attribute_not_exists(#ar.#sentinel.#decision) '
                'OR #ar.#sentinel.#decision = :undecided)'
            ),
            ExpressionAttributeNames=_names,
            ExpressionAttributeValues={
                ':decidedBy': decided_by,
                ':decidedAt': now,
                ':denied': 'denied',
                ':pausedSeconds': _new_paused_seconds,
                ':org': org_id,
                ':token': resume_token,
                ':undecided': None,
                **_not_terminal_values,
            },
        )
    except ClientError as exc:
        if _is_conditional_check_failed(exc):
            _log_event(
                'deny_execution_noop',
                executionId=execution_id, nodeId=EXECUTION_SENTINEL,
                reason='condition_failed',
            )
            return False
        _logger.error(
            '_deny_execution_scoped: write failed for execution=%s: %s',
            execution_id, exc,
        )
        raise

    _log_event(
        'deny_execution',
        executionId=execution_id, nodeId=EXECUTION_SENTINEL, decidedBy=decided_by,
    )

    denial_reason = f'approval_denied:{reason}' if reason else 'approval_denied'
    execution = _load_execution(execution_id)
    _run_id_kwargs = {}
    if execution:
        _run_id_kwargs = {'run_id': execution.get('runId')} if execution.get('runId') else {}

    events.publish_event('execution.approval_denied', {
        'executionId': execution_id,
        'workflowId': (execution or _pre).get('workflowId', ''),
        'nodeId': EXECUTION_SENTINEL,
        'decidedBy': decided_by,
        'reason': denial_reason,
        'scope': 'execution',
        'nodeIds': parked_node_ids,
        'correlationId': execution_id,
    }, **_run_id_kwargs)

    # Fail all parked nodes via the existing failure path
    for nid in parked_node_ids:
        handle_node_failure(execution_id, nid, denial_reason)
    return True


def resume_execution(execution_id: str, *, approval_decision: dict | None = None) -> None:
    """Advance-only resume of a stuck execution (decisions O1 + O5).

    When ``approval_decision`` is provided, routes to ``approve_execution`` or
    ``deny_execution`` instead of the generic frontier re-derivation.  The dict
    must contain ``node_id``, ``resume_token``, ``decided_by``, ``org_id``,
    ``decision`` ('approved'|'denied'), and optionally ``reason`` (for deny).

    SECURITY: the caller supplies ONLY ``executionId``; the server re-derives
    the entire frontier from the persisted EXECUTIONS_TABLE row via
    ``schedule_frontier`` — never from a caller-provided node list or status
    override (the ``execution.resume.requested`` event carries no frontier
    data; any extra fields are ignored). This prevents a caller from forcing
    dispatch of arbitrary nodes, resurrecting skipped/false-branch nodes, or
    replaying completed side-effecting nodes.

    Contract:
      * running   -> allowed, idempotent. Re-derives the frontier and dispatches
                     only pending-ready nodes; NEVER re-dispatches a 'running'
                     node (decision O1 — re-driving a possibly-live worker is the
                     watchdog stall-detector's job, gated by the stall threshold
                     + first-write-wins). Concurrency-safe: every dispatch funnels
                     through the conditional pending->running guard, so a resume
                     racing a live advance or a watchdog sweep converges to one
                     dispatch per node.
      * pending   -> allowed, equivalent to (re)start: flip to running, then
                     schedule roots.
      * completed / cancelled / failed -> REJECTED (decision O5): terminal,
                     nothing to resume; no event/dispatch, returns unchanged.
    """
    # Route to approve/deny when an approval decision payload is present.
    if approval_decision is not None:
        decision = approval_decision.get('decision')
        common_kwargs = dict(
            execution_id=execution_id,
            node_id=approval_decision['node_id'],
            resume_token=approval_decision['resume_token'],
            decided_by=approval_decision['decided_by'],
            org_id=approval_decision['org_id'],
        )
        if decision == 'approved':
            approve_execution(**common_kwargs)
        elif decision == 'denied':
            deny_execution(**common_kwargs, reason=approval_decision.get('reason', ''))
        else:
            _log_event('resume_execution_unknown_decision',
                       executionId=execution_id, decision=decision)
        return

    execution = _load_execution(execution_id)
    if not execution:
        _log_event('resume_execution_not_found', executionId=execution_id)
        return

    status = execution.get('status')
    if status in ('completed', 'cancelled', 'failed'):
        # O5: terminal states are not resumable. Idempotent reject — no event,
        # no dispatch.
        _log_event('resume_execution_rejected_terminal', executionId=execution_id, status=status)
        return

    workflow = _load_workflow_for_execution(execution)
    if not workflow:
        _log_event('resume_execution_workflow_missing', executionId=execution_id)
        return

    if status == 'pending':
        # Equivalent to (re)start: flip pending->running (conditional) so the
        # frontier + finalize guard operate on a 'running' row. A concurrent
        # real start winning the flip just means we reload and advance.
        now = _now_iso()
        try:
            _executions_table.update_item(
                Key={'executionId': execution_id},
                UpdateExpression='SET #status = :running, #startedAt = :startedAt',
                ConditionExpression='#status = :pending',
                ExpressionAttributeNames={'#status': 'status', '#startedAt': 'startedAt'},
                ExpressionAttributeValues={
                    ':running': 'running',
                    ':pending': 'pending',
                    ':startedAt': now,
                },
            )
            execution['status'] = 'running'
        except ClientError as exc:
            if exc.response.get('Error', {}).get('Code') != 'ConditionalCheckFailedException':
                raise
            execution = _load_execution(execution_id) or execution

    _log_event('resume_execution', executionId=execution_id, workflowId=execution.get('workflowId', ''))

    # Repair any false-branch skip lost to a crash (§6), then re-derive and
    # advance the frontier from persisted state. Reload after the skip writes
    # so schedule_frontier sees the freshest statuses.
    _reconcile_completed_edges(execution, workflow)
    execution = _load_execution(execution_id) or execution
    schedule_frontier(execution, workflow)


def handle_node_failure(execution_id: str, node_id: str, error: str) -> None:
    """Handle a failed node — retry or fail the execution.

    1. Check retry policy for the node (``maxRetries`` is capped at
       ``retry.MAX_RETRIES_PLATFORM_CAP``)
    2. If retryable → increment retryCount, calculate backoff, record
       ``retryNotBefore`` and re-dispatch the node with the backoff applied as
       the SQS ``DelaySeconds`` of the worker message (CIT-594; nothing sleeps)
    3. If not retryable or retries exhausted → mark node failed
    4. Publish appropriate events
    5. Mark execution as failed if no retry
    """
    execution = _load_execution(execution_id)
    if not execution:
        return

    # Terminal states are absorbing: a failure arriving after the execution
    # completed or was cancelled must not turn it into 'failed' or schedule a
    # retry. (An execution that is already 'failed' still records a second
    # parallel node's own failure below; the status write refuses only
    # completed and cancelled.)
    if execution.get('status') in ('completed', 'cancelled'):
        _log_event(
            'node_failure_dropped_terminal_execution',
            executionId=execution_id,
            workflowId=execution.get('workflowId', ''),
            nodeId=node_id,
            status=execution.get('status'),
        )
        return

    workflow = _load_workflow_for_execution(execution)
    if not workflow:
        return

    definition = _parse_definition(workflow)
    nodes = definition.get('nodes', [])
    edges = definition.get('edges', [])
    node_results = execution.get('nodeResults', {})

    node_data = node_results.get(node_id, {})
    agent_id = node_data.get('agentId', '')
    try:
        # DynamoDB hands numbers back as Decimal; the backoff arithmetic needs int.
        retry_count = int(node_data.get('retryCount', 0))
    except (TypeError, ValueError, ArithmeticError):
        retry_count = 0

    # Idempotency guard against duplicate deliveries. If the persisted node
    # status is already the terminal 'failed' (retries exhausted), this is a
    # replay of the same node-failed event — return without re-updating state
    # or re-emitting the terminal workflow.failed event. A node still
    # 'running'/'pending' is NOT terminal, so the legitimate retry path below
    # (retries remaining) still runs.
    if node_data.get('status') == 'failed':
        return

    # Find the node definition to check retry policy
    node_def = next((n for n in nodes if n['id'] == node_id), None)
    retry_policy = node_def.get('data', {}).get('retryPolicy', {}) if node_def else {}
    if not isinstance(retry_policy, dict):
        retry_policy = {}

    # retryPolicy is author-controlled: clamp every number to the platform
    # limits before use (CIT-582) — retries to MAX_RETRIES_PLATFORM_CAP, the
    # backoff to the SQS DelaySeconds ceiling it is applied through (CIT-594).
    max_retries = effective_max_retries(retry_policy.get('maxRetries', 0))
    retryable_errors = retry_policy.get('retryableErrors', [])
    backoff_base = effective_backoff_seconds(
        retry_policy.get('backoffBase', DEFAULT_BACKOFF_BASE_SECONDS), DEFAULT_BACKOFF_BASE_SECONDS,
    )
    backoff_max = effective_backoff_seconds(
        retry_policy.get('backoffMax', DEFAULT_BACKOFF_MAX_SECONDS), DEFAULT_BACKOFF_MAX_SECONDS,
    )

    now = _now_iso()

    # Governance-smell backstop (board task 9099b8cb, decision 843a959e /
    # design storm-proof path). A SETTLED denial (policy-denied / authz) is
    # never-retry; if a stale or tampered per-node ``retryableErrors`` lists
    # such a class, that is an attempt to WIDEN a never-retry governance class —
    # the taxonomy refuses the retry (should_retry vetoes below), and reaching
    # this decision at all is the signal to file. Storm-proof BY CONSTRUCTION:
    # a never-retry class fails the node immediately (no node.retrying
    # scheduled), and the terminal-status idempotency guard above returns on a
    # duplicate delivery — so at most ONE smell is emitted per node-failure.
    failure_class = failure_taxonomy.classify(error)
    if (
        error in retryable_errors
        and failure_taxonomy.is_governance_smell_on_retry(failure_class)
    ):
        _log_event(
            'retry_governance_smell',
            executionId=execution_id,
            workflowId=execution.get('workflowId', ''),
            nodeId=node_id,
            agentId=agent_id or None,
            errorClass=error,
            failureClass=failure_class.value,
        )
        _emit_metric(
            METRIC_RETRY_GOVERNANCE_SMELL, 1.0, UNIT_COUNT,
            workflow_id=execution.get('workflowId', ''),
        )

    if should_retry(error, retryable_errors, retry_count, max_retries):
        # Retry the node
        backoff = calculate_backoff(retry_count, backoff_base, backoff_max)
        new_retry_count = retry_count + 1
        # The wait is applied as the queue delay below; ``retryNotBefore``
        # records when it ends so no other path dispatches the node earlier.
        delay_seconds = backoff_delay_seconds(backoff)
        retry_not_before = (
            datetime.now(timezone.utc) + timedelta(seconds=delay_seconds)
        ).isoformat()

        # Never schedule a retry into an execution that has ended since the
        # read above (the node would be reset to pending with nothing left to
        # dispatch it, and the retrying event would be a lie).
        _not_terminal, _not_terminal_values = _status_guard()
        try:
            _executions_table.update_item(
                Key={'executionId': execution_id},
                UpdateExpression=(
                    'SET nodeResults.#nid.#rc = :rc, nodeResults.#nid.#status = :status, '
                    'nodeResults.#nid.#rnb = :rnb'
                ),
                ConditionExpression=_not_terminal,
                ExpressionAttributeNames={
                    '#nid': node_id,
                    '#rc': 'retryCount',
                    '#status': 'status',
                    '#rnb': 'retryNotBefore',
                },
                ExpressionAttributeValues={
                    ':rc': new_retry_count, ':status': 'pending',
                    ':rnb': retry_not_before, **_not_terminal_values,
                },
            )
        except ClientError as exc:
            if _is_conditional_check_failed(exc):
                _log_event(
                    'node_failure_dropped_terminal_execution',
                    executionId=execution_id,
                    workflowId=execution.get('workflowId', ''),
                    nodeId=node_id,
                    reason='retry_refused',
                )
                return
            _logger.error(
                'handle_node_failure: retry write failed for execution=%s node=%s: %s',
                execution_id, node_id, exc,
            )
            raise

        events.publish_node_retrying(
            execution_id=execution_id,
            workflow_id=execution.get('workflowId', ''),
            node_id=node_id,
            agent_id=agent_id,
            retry_count=new_retry_count,
            backoff=backoff,
            org_id=execution.get('orgId') or None,
        )
        # Correlation log only — a retry is not a terminal failure, so it does
        # NOT emit the NodeFailure metric (that would double-count retries).
        _log_event(
            'node_retrying',
            executionId=execution_id,
            workflowId=execution.get('workflowId', ''),
            nodeId=node_id,
            agentId=agent_id or None,
            retryCount=new_retry_count,
            backoffSeconds=delay_seconds,
        )

        # Re-dispatch now, with the backoff as the queue delay. The node is
        # already 'pending' with its retry marker, so if this dispatch fails the
        # watchdog re-drives it once ``retryNotBefore`` has passed. It must NOT
        # re-raise: EventBridge would redeliver the node-failed event and the
        # redelivery would consume a second retry for the same failure.
        try:
            _retry_execution = _load_execution(execution_id) or execution
            schedule_frontier(
                _retry_execution, workflow,
                retry_delays={node_id: delay_seconds},
                # CIT-601: carry the first dispatch's input, not ``{}``.
                retry_inputs={node_id: _rebuild_node_input(
                    _retry_execution, nodes, edges, node_id)},
            )
        except Exception:  # noqa: BLE001 — see comment above
            _logger.exception(
                'handle_node_failure: delayed re-dispatch failed for execution=%s node=%s; '
                'the watchdog will re-drive it after retryNotBefore',
                execution_id, node_id,
            )
    else:
        # No retry — mark node and execution as failed.
        # The single ``#status`` alias ('status') is reused for BOTH the node
        # (nodeResults.#nid.#status) and the execution (#status) attributes.
        # (A leftover ``#nstatus`` alias here was declared but never referenced
        # in the expression, so DynamoDB rejected the whole UpdateItem with
        # "Value provided in ExpressionAttributeNames unused in expressions" —
        # crashing the handler on every retry and stranding the execution in
        # status=running. Both statuses ARE meant to persist; the alias was the
        # only defect.)
        _not_completed_or_cancelled, _blocked_values = _status_guard(('completed', 'cancelled'))
        try:
            _executions_table.update_item(
                Key={'executionId': execution_id},
                UpdateExpression='SET nodeResults.#nid.#status = :nstatus, nodeResults.#nid.#error = :error, #status = :estatus, #failedAt = :failedAt',
                ConditionExpression=_not_completed_or_cancelled,
                ExpressionAttributeNames={
                    '#nid': node_id,
                    '#status': 'status',
                    '#failedAt': 'failedAt',
                    '#error': 'error',
                },
                ExpressionAttributeValues={
                    ':nstatus': 'failed',
                    ':error': error,
                    ':estatus': 'failed',
                    ':failedAt': now,
                    **_blocked_values,
                },
            )
        except ClientError as exc:
            if _is_conditional_check_failed(exc):
                # The execution completed or was cancelled after the read
                # above. Do not flip it to failed, publish workflow.failed, or
                # start a compensation unwind for it.
                _log_event(
                    'node_failure_dropped_terminal_execution',
                    executionId=execution_id,
                    workflowId=execution.get('workflowId', ''),
                    nodeId=node_id,
                    reason='failure_write_refused',
                )
                return
            _logger.error(
                'handle_node_failure: failure write failed for execution=%s node=%s: %s',
                execution_id, node_id, exc,
            )
            raise

        # NOTE: workflow.node.failed is NOT re-emitted here. Like completion,
        # this handler is triggered BY that event (the worker is its sole
        # producer) and the step runner's own EventBridge rule consumes it, so
        # re-emitting would self-trigger. We keep the terminal workflow.failed.

        # Best-effort telemetry (WF-053): terminal failure count + correlation
        # log. Both are non-fatal — execution failure handling proceeds
        # regardless of the telemetry backend.
        workflow_id = execution.get('workflowId', '')
        _log_event(
            'node_failed',
            executionId=execution_id,
            workflowId=workflow_id,
            nodeId=node_id,
            agentId=agent_id or None,
            error=error,
        )
        _emit_metric(METRIC_NODE_FAILURE, 1, UNIT_COUNT, workflow_id=workflow_id)

        events.publish_workflow_failed(
            execution_id=execution_id,
            workflow_id=execution.get('workflowId', ''),
            failed_node_id=node_id,
            error=error,
            failed_at=now,
            eval_run_id=execution.get('evalRunId'),
            org_id=execution.get('orgId') or None,
        )

        # CIT-123 slice 3: compensation unwind trigger (design D1/D2, decision
        # dfe2d9a1). Evaluated AFTER the terminal failure is fully persisted
        # and published above, so a workflow with no compensation policy (the
        # overwhelmingly common case today) is byte-identical to the
        # pre-feature code path up to this point, and the gate itself is a
        # pure read + at most one additional conditional write — never a
        # second failure path.
        _maybe_trigger_compensation_unwind(
            execution_id, node_id, error, workflow, execution, node_results,
        )


def _reverse_topo_compensation_plan(nodes, edges, node_results, failing_node_id) -> list[str]:
    """Return the ORIGINAL node ids to compensate, in strict reverse-
    topological order (design D5).

    Selection (design D1/D5/D1-INDETERMINATE-nuance): a node qualifies only
    when ALL of:
      * it is not the failing node itself (its output is indeterminate);
      * its persisted status is exactly 'completed' (a 'skipped' or
        'pending' predecessor never ran a side effect);
      * its definition carries a well-formed ``compensation`` block
        (``workflow_contract.normalize_compensation_block``);
      * that block's ``sideEffecting`` is True (the default).

    Pure function — no I/O, no mutation of any input.
    """
    order = topological_sort(nodes, edges)
    qualifying: set[str] = set()
    for node in nodes:
        nid = node['id']
        if nid == failing_node_id:
            continue
        if node_results.get(nid, {}).get('status') != 'completed':
            continue
        try:
            block = workflow_contract.normalize_compensation_block(node)
        except ValueError:
            # A malformed block at unwind time is treated the same as
            # 'absent' (fail-safe: never let a data error stop workflows
            # from completing their forward run, which already happened) —
            # skip this node's compensation. Slice 1 validation already
            # rejects malformed blocks at definition-write time; reaching
            # this branch means a definition was authored before that
            # validation existed.
            continue
        if block is None or not block.get('sideEffecting', True):
            continue
        qualifying.add(nid)

    # Reverse of forward topological order, filtered to qualifying nodes —
    # this is strictly reverse-topological (a node's compensation always
    # runs before any of its own predecessors' compensations).
    return [nid for nid in reversed(order) if nid in qualifying]


def _comp_key(original_node_id: str) -> str:
    """The ``nodeResults`` pseudo-node key for a node's compensation state
    (design D7). Never collides with a real node id (real ids come only
    from the workflow definition's ``nodes[].id``, which the frontend/
    backend validator disallows containing '#' — the same discriminator
    convention CIT-121 uses for tool-call sort keys)."""
    return f'{original_node_id}#comp'


def _dispatch_compensation(
    execution_id: str, workflow_id: str, original_node_id: str, block: dict,
    compensation_generation: int, *, run_id: str | None = None,
) -> None:
    """Write the #comp pseudo-node to 'compensating' and dispatch it to the
    worker seam over the shared SQS queue (design D2/D4).

    Inert-safety (scope item d): with no ``WORKER_QUEUE_URL`` configured this
    degrades exactly like ``invoke_node``'s own missing-queue-url branch — it
    logs and returns without dispatching, never raising. The message carries
    the RAW, unresolved template ``args`` (the slice-2 renderer is NOT
    imported here); rendering is worker-side, slice 4.
    """
    now = _now_iso()
    comp_key = _comp_key(original_node_id)

    _executions_table.update_item(
        Key={'executionId': execution_id},
        UpdateExpression=(
            'SET nodeResults.#cid.#status = :status, '
            'nodeResults.#cid.#dispatchedAt = :dispatchedAt, '
            'nodeResults.#cid.#gen = :gen'
        ),
        ExpressionAttributeNames={
            '#cid': comp_key,
            '#status': 'status',
            '#dispatchedAt': 'dispatchedAt',
            '#gen': 'compensationGeneration',
        },
        ExpressionAttributeValues={
            ':status': 'compensating',
            ':dispatchedAt': now,
            ':gen': compensation_generation,
        },
    )

    _log_event(
        'compensation_dispatch',
        executionId=execution_id,
        workflowId=workflow_id,
        nodeId=original_node_id,
        tool=block['tool'],
    )

    queue_url = os.environ.get('WORKER_QUEUE_URL')
    if not queue_url:
        _logger.warning(
            'WORKER_QUEUE_URL is not set; cannot dispatch compensation for node %s of execution %s',
            original_node_id, execution_id,
        )
        return

    message = workflow_contract.build_compensation_dispatch_message(
        execution_id=execution_id,
        node_id=comp_key,
        workflow_id=workflow_id,
        tool=block['tool'],
        args=block['args'],
        compensation_generation=compensation_generation,
        dispatched_at=now,
        run_id=run_id,
    )
    _get_sqs_client().send_message(QueueUrl=queue_url, MessageBody=json.dumps(message))


def _summary_add_completed(summary: dict, node_id: str) -> dict:
    return {**summary, 'completed': summary.get('completed', []) + [node_id]}


# --- CIT-123 slice 5 (interim sink, scope A item 2) --------------------------
#
# INTERIM CONTRACT, pending CIT-126 (the recovery queue does not exist yet).
# ``compensationSummary`` is the durable, resumable checkpoint a future
# CIT-126 consumer will drain — it must carry enough for that consumer to act
# WITHOUT re-deriving a failure classification from the raw error string a
# second time (the taxonomy module, ``common/failure_taxonomy.py``, is
# already the single source of truth for that classification — this reuses
# it, never re-implements a second classifier).
#
# Shape (additive to the existing 'completed'/'failed'/'stoppedAt'/'reason'
# keys already written by slice 3 — none of those are removed or renamed, so
# any existing reader of this dict keeps working unchanged):
#
#   compensationSummary = {
#     'completed': [nodeId, ...],       # unchanged (slice 3)
#     'failed': [nodeId, ...],          # unchanged (slice 3)
#     'stoppedAt': nodeId,              # unchanged (slice 3) — present only
#                                       # once the unwind has stopped
#     'reason': str,                    # unchanged (slice 3) — raw error
#                                       # string of the stopping compensation
#     'entries': [                      # NEW, slice 5 — one entry per
#       {                                #   FAILED compensation, in the
#         'nodeId': str,                 #   order they failed (currently at
#         'error': str,                  #   most one, since onFailure='stop'
#         'failureClass': str,           #   halts the unwind at the first
#         'recommendedAction': str,      #   failure — the list shape is kept
#       },                               #   so a future onFailure='continue'
#       ...                              #   mode can append more without a
#     ],                                 #   contract change.
#   }
#
# ``failureClass`` is the ``str``-valued ``FailureClass`` member name (e.g.
# 'policy-denied', 'unknown') — the SAME classification
# ``_maybe_trigger_compensation_unwind`` already uses to decide whether to
# compensate at all (CIRCUIT_OPEN/APPROVAL_ABSENT carve-out), so a consumer
# reading this row sees one consistent vocabulary end to end.
#
# ``recommendedAction`` is a FIXED, closed interim vocabulary (never a free
# string) so CIT-126 can switch on it without NLP/string-matching over
# ``error``:
#   * 'escalate_to_human'  — a settled governance DENY (POLICY_DENIED) or an
#     authorization failure (AUTHZ). Never auto-retryable; a human decision
#     is required (mirrors D6's "escalate rather than bypass").
#   * 'retry_after_target_recovery' — the target was known-bad at call time
#     (CIRCUIT_OPEN) or the call was transient/throttled/timed-out
#     (TRANSIENT/THROTTLE/TIMEOUT). A future recovery queue would re-drive
#     these once the target is healthy; today they just stop the unwind.
#   * 'manual_review_required' — everything else (VALIDATION, APPROVAL_ABSENT,
#     INDETERMINATE, UNKNOWN, and any tool-crash class the taxonomy has no
#     specific mapping for). The conservative default: never silently assume
#     safe-to-retry or safe-to-ignore for an unclassified/ambiguous failure.
COMPENSATION_RECOMMENDED_ACTIONS = (
    'escalate_to_human',
    'retry_after_target_recovery',
    'manual_review_required',
)

_FAILURE_CLASS_TO_RECOMMENDED_ACTION = {
    failure_taxonomy.FailureClass.POLICY_DENIED: 'escalate_to_human',
    failure_taxonomy.FailureClass.AUTHZ: 'escalate_to_human',
    failure_taxonomy.FailureClass.CIRCUIT_OPEN: 'retry_after_target_recovery',
    failure_taxonomy.FailureClass.TRANSIENT: 'retry_after_target_recovery',
    failure_taxonomy.FailureClass.THROTTLE: 'retry_after_target_recovery',
    failure_taxonomy.FailureClass.TIMEOUT: 'retry_after_target_recovery',
}


def _recommended_action_for(failure_class: 'failure_taxonomy.FailureClass') -> str:
    """Map a taxonomy ``FailureClass`` to the fixed interim vocabulary above.
    Any class with no explicit mapping (VALIDATION, APPROVAL_ABSENT,
    INDETERMINATE, UNKNOWN, ...) conservatively defaults to
    'manual_review_required' — never silently assumed retryable or
    auto-escalated."""
    return _FAILURE_CLASS_TO_RECOMMENDED_ACTION.get(failure_class, 'manual_review_required')


def _summary_mark_stopped(summary: dict, node_id: str, reason: str) -> dict:
    """Additive: keeps writing the pre-slice-5 'failed'/'stoppedAt'/'reason'
    keys UNCHANGED (byte-identical for any reader that only looks at those),
    and appends one classified 'entries' record — the CIT-126-facing interim
    contract documented above."""
    failure_class = failure_taxonomy.classify(reason)
    entry = {
        'nodeId': node_id,
        'error': reason,
        'failureClass': failure_class.value,
        'recommendedAction': _recommended_action_for(failure_class),
    }
    return {
        **summary,
        'failed': summary.get('failed', []) + [node_id],
        'stoppedAt': node_id,
        'reason': reason,
        'entries': summary.get('entries', []) + [entry],
    }


def _maybe_trigger_compensation_unwind(
    execution_id: str, failing_node_id: str, error: str, workflow: dict,
    execution: dict, node_results: dict,
) -> None:
    """Evaluate the slice-1 workflow-level compensation policy and, if it
    applies to this terminal failure, compute the reverse-topological plan
    and dispatch the FIRST compensation (design D5: sequential, one at a
    time).

    Gates, all of which must hold for an unwind to fire (scope item a):
      1. The workflow's ``configuration.compensation`` policy normalizes to
         ``enabled: True`` and ``trigger.mode == 'on_terminal_failure'``
         (``workflow_contract.normalize_compensation_policy`` — absent
         policy defaults to disabled, so this is the byte-identical-when-
         absent path).
      2. The failing node's classified failure is NOT in the
         CIRCUIT_OPEN / RETRY_AFTER_HUMAN carve-out (decision dfe2d9a1) —
         those are left for the future recovery queue, never compensated.
      3. At least ``trigger.minCompletedNodes`` qualifying nodes exist in
         the reverse-topo plan (an early failure with too few completed
         side effects skips the unwind ceremony entirely).

    A workflow with no policy, a disabled policy, or a plan of zero
    qualifying nodes writes NOTHING beyond what ``handle_node_failure``
    already wrote — no ``compensationStatus``, no ``compensationGeneration``,
    no ``#comp`` keys. This is the byte-identical assertion under test.
    """
    raw_policy = None
    configuration = workflow.get('configuration')
    if isinstance(configuration, str):
        try:
            configuration = json.loads(configuration)
        except ValueError:
            configuration = None
    if isinstance(configuration, dict):
        raw_policy = configuration.get('compensation')

    try:
        policy = workflow_contract.normalize_compensation_policy(raw_policy)
    except ValueError:
        # A malformed policy behaves as disabled (fail-safe) — a workflow's
        # compensation config must never be able to CRASH the already-
        # terminal failure path it is layered on top of.
        return

    if not policy['enabled'] or policy['trigger']['mode'] != 'on_terminal_failure':
        return

    failure_class = failure_taxonomy.classify(error)
    if failure_class in (failure_taxonomy.FailureClass.CIRCUIT_OPEN,
                          failure_taxonomy.FailureClass.APPROVAL_ABSENT):
        # decision dfe2d9a1: CIRCUIT_OPEN and RETRY_AFTER_HUMAN (the
        # disposition for APPROVAL_ABSENT) do NOT compensate — left for the
        # future recovery queue.
        return

    definition = _parse_definition(workflow)
    nodes = definition.get('nodes', [])
    edges = definition.get('edges', [])

    plan = _reverse_topo_compensation_plan(nodes, edges, node_results, failing_node_id)
    if len(plan) < policy['trigger']['minCompletedNodes']:
        return
    if not plan:
        return

    # Mint the per-execution compensationGeneration fence (design D3/scope
    # item e) exactly once per unwind, and seed compensationStatus='running'
    # + the ordered plan. A SINGLE update_item call so a reader can never
    # observe compensationGeneration without compensationStatus (or vice
    # versa) — there is no partial-write window visible to another caller.
    _executions_table.update_item(
        Key={'executionId': execution_id},
        UpdateExpression=(
            'SET #compStatus = :running, #compPlan = :plan, #compSummary = :summary '
            'ADD #compGen :one'
        ),
        ExpressionAttributeNames={
            '#compStatus': 'compensationStatus',
            '#compPlan': 'compensationPlan',
            '#compSummary': 'compensationSummary',
            '#compGen': 'compensationGeneration',
        },
        ExpressionAttributeValues={
            ':running': 'running',
            ':plan': plan,
            ':summary': {'completed': [], 'failed': []},
            ':one': 1,
        },
    )
    fresh = _load_execution(execution_id) or execution
    generation = fresh.get('compensationGeneration', 1)

    first_node_id = plan[0]
    first_node_def = next((n for n in nodes if n['id'] == first_node_id), None)
    block = workflow_contract.normalize_compensation_block(first_node_def) if first_node_def else None
    if block is None:
        # Defensive: the plan was just built from a successful normalize —
        # this branch should be unreachable, but never dispatch a malformed
        # block if it somehow is.
        return

    workflow_id = execution.get('workflowId', '')
    _dispatch_compensation(
        execution_id, workflow_id, first_node_id, block, generation,
        run_id=execution.get('runId'),
    )


def handle_compensation_result(
    execution_id: str, original_node_id: str, *, success: bool,
    output: dict | None = None, error: str | None = None,
    compensation_generation: int | None = None,
) -> None:
    """Advance (or stop) a running unwind after one compensation's result.

    This is the compensation-side analogue of ``handle_node_completion`` /
    ``handle_node_failure`` — it is the single re-entry point the (future,
    slice-4) worker result event drives, and is called directly by tests
    that simulate that event today.

    Fencing (design D3/scope item e): if ``compensation_generation`` is
    supplied and does not match the execution's CURRENT
    ``compensationGeneration``, the result is a STALE delivery (e.g. a
    watchdog already re-drove the unwind and minted a new generation) and is
    ignored entirely — no state write, no further dispatch. Mirrors CIT-121's
    forward-dispatch generation fence.

    Idempotency: a result for a #comp pseudo-node that is already terminal
    ('compensated' or 'compensation_failed') is a no-op — no re-write, no
    re-dispatch of the next plan entry. This absorbs a duplicate delivery
    exactly like ``handle_node_completion``'s first-write-wins guard.

    On failure (onFailure='stop', the only supported/default behaviour per
    decision dfe2d9a1): the #comp node is marked 'compensation_failed', the
    execution's ``compensationStatus`` becomes 'partial', and
    ``compensationSummary`` records the stop point. The remaining plan is
    NEVER dispatched.
    """
    execution = _load_execution(execution_id)
    if not execution:
        return

    if execution.get('compensationStatus') not in ('running',):
        # No unwind in flight (never started, or already reached a terminal
        # compensationStatus) — a stray/duplicate result has nothing to
        # advance.
        return

    current_generation = execution.get('compensationGeneration')
    if compensation_generation is not None and compensation_generation != current_generation:
        _log_event(
            'compensation_result_stale_generation',
            executionId=execution_id,
            nodeId=original_node_id,
            resultGeneration=compensation_generation,
            currentGeneration=current_generation,
        )
        return

    comp_key = _comp_key(original_node_id)
    node_results = execution.get('nodeResults', {})
    comp_state = node_results.get(comp_key, {})
    if comp_state.get('status') in ('compensated', 'compensation_failed'):
        # Idempotent no-op: already terminal (duplicate delivery).
        return

    plan = execution.get('compensationPlan', [])
    try:
        current_index = plan.index(original_node_id)
    except ValueError:
        # Not part of the tracked plan — ignore rather than corrupt state.
        return

    summary = execution.get('compensationSummary', {'completed': [], 'failed': []})
    workflow_id = execution.get('workflowId', '')

    if not success:
        # onFailure='stop' (decision dfe2d9a1 — the only mode this slice
        # implements; 'continue' is deferred, see design D5 owner-call).
        # STOP the unwind: mark this compensation failed, record the stop
        # point, and never dispatch the remaining plan entries.
        new_summary = _summary_mark_stopped(summary, original_node_id, error or 'compensation_failed')
        # Mirror the SAME classification the summary entry just computed
        # (never re-classify) onto the #comp pseudo-node row (design D7),
        # so a UI or CIT-126 consumer reading either location sees identical
        # failureClass/recommendedAction values.
        new_entry = new_summary['entries'][-1]
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=(
                'SET nodeResults.#cid.#status = :failed, '
                'nodeResults.#cid.#error = :error, '
                'nodeResults.#cid.#failureClass = :failureClass, '
                'nodeResults.#cid.#recommendedAction = :recommendedAction, '
                '#compStatus = :partial, #compSummary = :summary'
            ),
            ConditionExpression='nodeResults.#cid.#status = :compensating',
            ExpressionAttributeNames={
                '#cid': comp_key,
                '#status': 'status',
                '#error': 'error',
                '#failureClass': 'failureClass',
                '#recommendedAction': 'recommendedAction',
                '#compStatus': 'compensationStatus',
                '#compSummary': 'compensationSummary',
            },
            ExpressionAttributeValues={
                ':failed': 'compensation_failed',
                ':error': error or 'compensation_failed',
                ':failureClass': new_entry['failureClass'],
                ':recommendedAction': new_entry['recommendedAction'],
                ':partial': 'partial',
                ':summary': new_summary,
                ':compensating': 'compensating',
            },
        )
        _log_event(
            'compensation_failed_stop',
            executionId=execution_id,
            workflowId=workflow_id,
            nodeId=original_node_id,
            error=error,
            failureClass=new_entry['failureClass'],
            recommendedAction=new_entry['recommendedAction'],
        )
        return

    # Success: mark this #comp node compensated, advance to the next plan
    # entry (if any), or finish the unwind.
    new_summary = _summary_add_completed(summary, original_node_id)
    is_last = current_index == len(plan) - 1
    final_status = 'completed' if is_last else 'running'
    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression=(
                'SET nodeResults.#cid.#status = :compensated, '
                '#compStatus = :finalStatus, #compSummary = :summary'
            ),
            ConditionExpression='nodeResults.#cid.#status = :compensating',
            ExpressionAttributeNames={
                '#cid': comp_key,
                '#status': 'status',
                '#compStatus': 'compensationStatus',
                '#compSummary': 'compensationSummary',
            },
            ExpressionAttributeValues={
                ':compensated': 'compensated',
                ':finalStatus': final_status,
                ':summary': new_summary,
                ':compensating': 'compensating',
            },
        )
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            # Another delivery already advanced this #comp node — benign,
            # absorbs the duplicate.
            return
        _logger.error(
            'handle_compensation_result: advance write failed for execution=%s node=%s: %s',
            execution_id, original_node_id, exc,
        )
        raise

    if is_last:
        return

    workflow = _load_workflow_for_execution(execution)
    if not workflow:
        return
    definition = _parse_definition(workflow)
    nodes = definition.get('nodes', [])
    next_node_id = plan[current_index + 1]
    next_node_def = next((n for n in nodes if n['id'] == next_node_id), None)
    if not next_node_def:
        return
    block = workflow_contract.normalize_compensation_block(next_node_def)
    if block is None:
        return

    fresh = _load_execution(execution_id) or execution
    generation = fresh.get('compensationGeneration', current_generation or 1)
    _dispatch_compensation(
        execution_id, workflow_id, next_node_id, block, generation,
        run_id=execution.get('runId'),
    )


def cancel_execution(execution_id: str) -> None:
    """Cancel a running execution.

    1. Load execution from DynamoDB
    2. Update execution status → cancelled, only while it is not already
       terminal (conditional write); a lost race is a refusal: nothing is
       written and no event is published
    3. Mark the nodes still pending/running as cancelled (each write is
       conditioned on that node's status, so a node that completed in between
       keeps its result)
    4. Publish workflow.failed event with cancellation reason

    The execution status is written FIRST so that, once cancelled, a late node
    completion is dropped (terminal states are absorbing) instead of
    dispatching more agents while the node writes are still in flight.
    """
    execution = _load_execution(execution_id)
    if not execution:
        return

    now = _now_iso()
    node_results = execution.get('nodeResults', {})

    # Update execution status to cancelled — the decision point. completed,
    # failed and cancelled are absorbing, so the write is refused on any of
    # them (cancelling a cancelled execution is an idempotent refusal and does
    # not re-publish the event).
    _not_terminal, _not_terminal_values = _status_guard()
    try:
        _executions_table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression='SET #status = :status, #completedAt = :completedAt',
            ConditionExpression=_not_terminal,
            ExpressionAttributeNames={'#status': 'status', '#completedAt': 'completedAt'},
            ExpressionAttributeValues={
                ':status': 'cancelled', ':completedAt': now, **_not_terminal_values,
            },
        )
    except ClientError as exc:
        if _is_conditional_check_failed(exc):
            _log_event(
                'cancel_execution_refused',
                executionId=execution_id,
                workflowId=execution.get('workflowId', ''),
                status=execution.get('status'),
                reason='terminal_execution',
            )
            return
        _logger.error(
            'cancel_execution: status write failed for execution=%s: %s',
            execution_id, exc,
        )
        raise

    # Mark the nodes that are still pending/running as cancelled. Each write is
    # conditioned on the node still being pending/running, so a node that
    # completed after the read keeps its result.
    for nid, nr in node_results.items():
        if nr.get('status') in ('pending', 'running'):
            try:
                _executions_table.update_item(
                    Key={'executionId': execution_id},
                    UpdateExpression='SET nodeResults.#nid.#status = :status',
                    ConditionExpression='nodeResults.#nid.#status IN (:pending, :running)',
                    ExpressionAttributeNames={'#nid': nid, '#status': 'status'},
                    ExpressionAttributeValues={
                        ':status': 'cancelled', ':pending': 'pending', ':running': 'running',
                    },
                )
            except ClientError as exc:
                if not _is_conditional_check_failed(exc):
                    _logger.error(
                        'cancel_execution: node write failed for execution=%s node=%s: %s',
                        execution_id, nid, exc,
                    )
                    raise
                _log_event(
                    'cancel_node_skipped_moved_on',
                    executionId=execution_id, nodeId=nid,
                )

    events.publish_workflow_failed(
        execution_id=execution_id,
        workflow_id=execution.get('workflowId', ''),
        failed_node_id='',
        error='Execution cancelled',
        failed_at=now,
        eval_run_id=execution.get('evalRunId'),
        org_id=execution.get('orgId') or None,
    )


def handle_pause_requested(
    execution_id: str,
    *,
    reason: str = '',
    requested_by: str = '',
) -> None:
    """Handle an ``execution.pause.requested`` event from the API.

    When ``APPROVAL_GATE_ENABLED`` is on, parks every currently **pending**
    (not yet dispatched) node of the given execution via a SINGLE
    ``approvalRequests.__execution__`` entry that covers all pending nodes
    (execution-scoped pause — CIT-237).

    If an ``__execution__`` request already exists (e.g. a prior
    ``schedule_frontier`` batch already parked some nodes), new node ids are
    appended under the SAME token via ``list_append``.

    If no pending nodes exist the handler logs an INFO event and returns —
    the pause marker written by the API layer still ensures
    ``schedule_frontier`` parks the next frontier when it materialises.

    When the feature flag is off the handler logs and returns (no-op).

    The park writes are conditioned on what the decision above was based on:
    the execution is not terminal, each node to park is still ``pending``
    (a node dispatched since the read must not be parked), and the
    ``__execution__`` request is still undecided (append) or absent / already
    decided (create). A lost race is a refusal (``pause_requested_refused``
    log, no event), never an exception; the ``pauseRequested`` marker stays, so
    ``schedule_frontier`` still parks the next frontier.
    """
    if not APPROVAL_GATE_ENABLED:
        _logger.info(
            'handle_pause_requested: APPROVAL_GATE_ENABLED is off, ignoring '
            'pause request for execution=%s', execution_id,
        )
        return

    execution = _load_execution(execution_id)
    if not execution:
        return

    workflow_id = execution.get('workflowId', '')
    node_results = execution.get('nodeResults', {})

    # Terminal states are absorbing: nothing is left to pause.
    if execution.get('status') in TERMINAL_EXECUTION_STATUSES:
        _log_event(
            'pause_requested_refused',
            executionId=execution_id,
            workflowId=workflow_id,
            status=execution.get('status'),
            reason='terminal_execution',
        )
        return

    pending_nodes = [
        nid for nid, nr in node_results.items()
        if nr.get('status') == 'pending'
    ]

    if not pending_nodes:
        _log_event(
            'pause_requested_no_pending_nodes',
            executionId=execution_id,
            workflowId=workflow_id,
        )
        return

    now = _now_iso()
    org_id = execution.get('orgId', '')

    # Check whether an __execution__ request already exists (concurrent
    # schedule_frontier may have created one).
    existing_exec_req = (execution.get('approvalRequests') or {}).get(EXECUTION_SENTINEL)

    if existing_exec_req and existing_exec_req.get('decision') is None:
        # Append new node ids under the SAME token via list_append.
        # Build SET clauses to flip each pending node to awaiting_approval.
        set_parts = []
        names = {
            '#ar': 'approvalRequests',
            '#sentinel': EXECUTION_SENTINEL,
            '#nids': 'nodeIds',
            '#pausedAt': 'pausedAt',
            '#pauseRequested': 'pauseRequested',
            '#pendingApproval': 'pendingApproval',
        }
        values = {
            ':newIds': pending_nodes,
            ':emptyList': [],
            ':awaiting': AWAITING_APPROVAL,
            ':now': now,
            ':Y': 'Y',
        }

        for i, nid in enumerate(pending_nodes):
            n_alias = f'#pn{i}'
            names[n_alias] = nid
            names['#status'] = 'status'
            names['#parkedAt'] = 'parkedAt'
            set_parts.append(f'nodeResults.{n_alias}.#status = :awaiting')
            set_parts.append(f'nodeResults.{n_alias}.#parkedAt = :now')

        set_parts.append(
            '#ar.#sentinel.#nids = list_append(if_not_exists(#ar.#sentinel.#nids, :emptyList), :newIds)'
        )
        set_parts.append('#pausedAt = if_not_exists(#pausedAt, :now)')
        set_parts.append('#pendingApproval = :Y')

        update_expr = 'SET ' + ', '.join(set_parts) + ' REMOVE #pauseRequested'

        # Append only while the request is still there and undecided, the
        # execution is live, and every node we park is still pending.
        _not_terminal, _not_terminal_values = _status_guard()
        names['#decision'] = 'decision'
        values[':undecided'] = None
        values[':pending'] = 'pending'
        values.update(_not_terminal_values)
        conditions = [
            _not_terminal,
            '(attribute_not_exists(#ar.#sentinel.#decision) '
            'OR #ar.#sentinel.#decision = :undecided)',
        ]
        conditions.extend(
            f'nodeResults.#pn{i}.#status = :pending' for i in range(len(pending_nodes))
        )

        try:
            _executions_table.update_item(
                Key={'executionId': execution_id},
                UpdateExpression=update_expr,
                ConditionExpression=' AND '.join(conditions),
                ExpressionAttributeNames=names,
                ExpressionAttributeValues=values,
            )
        except ClientError as exc:
            if _is_conditional_check_failed(exc):
                _log_event(
                    'pause_requested_refused',
                    executionId=execution_id,
                    workflowId=workflow_id,
                    reason='condition_failed',
                )
                return
            _logger.error(
                'handle_pause_requested: append write failed for '
                'execution=%s: %s', execution_id, exc,
            )
            return
    else:
        # Create a fresh __execution__ request covering all pending nodes.
        approval_record = build_approval_request(
            request_type='execution_pause',
            reason=reason or 'Execution pause requested',
            requested_by=requested_by or 'system',
            expires_at=None,
            metadata={},
            org_id=org_id,
            scope='execution',
            node_ids=pending_nodes,
        )

        # Build a single UpdateItem that:
        # - Sets approvalRequests.__execution__ = record
        # - Flips each pending node to awaiting_approval with parkedAt
        # - Sets pausedAt if_not_exists
        # - Sets pendingApproval = 'Y'
        # - REMOVEs pauseRequested
        set_parts = []
        names = {
            '#ar': 'approvalRequests',
            '#sentinel': EXECUTION_SENTINEL,
            '#pausedAt': 'pausedAt',
            '#pauseRequested': 'pauseRequested',
            '#pendingApproval': 'pendingApproval',
        }
        values = {
            ':record': approval_record,
            ':awaiting': AWAITING_APPROVAL,
            ':now': now,
            ':Y': 'Y',
        }

        set_parts.append('#ar.#sentinel = :record')
        for i, nid in enumerate(pending_nodes):
            n_alias = f'#pn{i}'
            names[n_alias] = nid
            names['#status'] = 'status'
            names['#parkedAt'] = 'parkedAt'
            set_parts.append(f'nodeResults.{n_alias}.#status = :awaiting')
            set_parts.append(f'nodeResults.{n_alias}.#parkedAt = :now')

        set_parts.append('#pausedAt = if_not_exists(#pausedAt, :now)')
        set_parts.append('#pendingApproval = :Y')

        update_expr = 'SET ' + ', '.join(set_parts) + ' REMOVE #pauseRequested'

        _not_terminal, _not_terminal_values = _status_guard()

        # Ensure approvalRequests map exists (not on a terminal execution).
        try:
            _executions_table.update_item(
                Key={'executionId': execution_id},
                UpdateExpression='SET approvalRequests = if_not_exists(approvalRequests, :emptyMap)',
                ConditionExpression=_not_terminal,
                ExpressionAttributeNames={'#status': 'status'},
                ExpressionAttributeValues={':emptyMap': {}, **_not_terminal_values},
            )
        except ClientError as exc:
            if _is_conditional_check_failed(exc):
                _log_event(
                    'pause_requested_refused',
                    executionId=execution_id,
                    workflowId=workflow_id,
                    reason='terminal_execution',
                )
                return
            _logger.error(
                'handle_pause_requested: approvalRequests map write failed '
                'for execution=%s: %s', execution_id, exc,
            )
            return

        # Create a fresh request only while the execution is live, no
        # undecided __execution__ request has appeared since the read, and
        # every node we park is still pending.
        names['#decision'] = 'decision'
        values[':undecided'] = None
        values[':pending'] = 'pending'
        values.update(_not_terminal_values)
        conditions = [
            _not_terminal,
            '(attribute_not_exists(#ar.#sentinel) '
            'OR #ar.#sentinel.#decision <> :undecided)',
        ]
        conditions.extend(
            f'nodeResults.#pn{i}.#status = :pending' for i in range(len(pending_nodes))
        )

        try:
            _executions_table.update_item(
                Key={'executionId': execution_id},
                UpdateExpression=update_expr,
                ConditionExpression=' AND '.join(conditions),
                ExpressionAttributeNames=names,
                ExpressionAttributeValues=values,
            )
        except ClientError as exc:
            if _is_conditional_check_failed(exc):
                _log_event(
                    'pause_requested_refused',
                    executionId=execution_id,
                    workflowId=workflow_id,
                    reason='condition_failed',
                )
                return
            _logger.error(
                'handle_pause_requested: park write failed for '
                'execution=%s: %s', execution_id, exc,
            )
            return

    _log_event(
        'execution_pause_requested',
        executionId=execution_id,
        workflowId=workflow_id,
        nodeCount=len(pending_nodes),
    )

    _run_id_kwargs = {'run_id': execution.get('runId')} if execution.get('runId') else {}
    events.publish_event('execution.node.awaiting_approval', {
        'executionId': execution_id,
        'workflowId': workflow_id,
        'scope': 'execution',
        'nodeIds': pending_nodes,
        'correlationId': execution_id,
    }, **_run_id_kwargs)
