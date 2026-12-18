if __name__ == "__main__":
    from dotenv import load_dotenv
    load_dotenv()

import hmac
import traceback
import json
import logging
import sys
from datetime import datetime, timezone
from typing import Any
import boto3
from botocore.exceptions import ClientError
import os

# Tracing foundation (architect task 5459301e-1e7b-4bfd-bccb-b106aba2748c):
# activate X-Ray patching of botocore BEFORE any boto3 client below is
# constructed (sqs/dynamodb/bedrock-runtime/events at module scope just
# below). Import path mirrors the sys.path insertion immediately following
# this block — arbiter/conftest.py adds arbiter/supervisor/ to sys.path for
# pytest; the Lambda asset layout needs the sys.path insert below for
# `from common.tracing import configure` to resolve `common` as a sibling
# of `supervisor/` (arbiter/common/), so the import is placed AFTER that
# insertion rather than before.

# Ensure this file's own directory is on sys.path before the flat
# same-directory imports below. In the repo/pytest layout,
# arbiter/conftest.py already inserts arbiter/supervisor/ onto sys.path, so
# this is a no-op there. In the Lambda asset layout (entry=arbiter/,
# index=supervisor/index.py) only /var/task is on sys.path by default —
# /var/task/supervisor is not — so `from agent_config import ...` and
# `from circuit_breaker import ...` would otherwise raise ModuleNotFoundError
# at runtime. Inserting unconditionally keeps both layouts working from a
# single code path.
_this_dir = os.path.dirname(os.path.abspath(__file__))
if _this_dir not in sys.path:
    sys.path.insert(0, _this_dir)

from agent_config import load_config_from_dynamodb, load_app_scoped_agents, create_agent_specs, parse_decimals, resolve_agent_name
from circuit_breaker import CircuitBreaker, CircuitBreakerOpen
import uuid
import time

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Governance imports (US-ARB-008)
#
# arbiter/governance/ is a sibling package of arbiter/supervisor/. Its
# submodules use relative imports (``from .models import ...``) so they MUST
# be imported as the ``governance`` package, which in turn requires the
# parent directory (arbiter/) to be on ``sys.path``.
#
# Fail-closed contract: the deployed Lambda asset MUST bundle
# arbiter/governance/ alongside arbiter/supervisor/ (see
# backend/lib/arbiter-stack.ts bundling commandHooks, and
# backend/scripts/verify-supervisor-bundle.sh for a CI-enforced check). If
# the package files are missing at runtime for any reason (packaging
# regression, partial deploy), ``_GOVERNANCE_AVAILABLE`` is set to ``False``
# below and ``governed_process_agent_call`` REFUSES every dispatch with a
# structured denial result and an error-level log — it never falls through
# to ungoverned dispatch. This module must still import successfully in that
# case (the handler has to start) so the refusal itself is observable.
#
# ARBITER_GOVERNANCE_BYPASS semantics (documented here per Requirement 6):
#   Default: unset / any value other than 'true' -> no effect.
#   'true'  -> emergency override. Forces shadow-style behaviour (evaluate +
#              record a finding + always proceed) even when the persisted
#              enforcement mode resolved via ``hierarchy.load_governance_state``
#              is 'strict'. Intended for a human operator to flip temporarily
#              during an incident — NOT a default deployment posture. It has
#              NO effect on the package-availability gate above: a missing
#              governance package is refused unconditionally regardless of
#              this variable.
#
# In tests, arbiter/conftest.py puts arbiter/supervisor/ on sys.path; we
# add arbiter/ ourselves below so ``import governance`` resolves.
# ---------------------------------------------------------------------------
_supervisor_dir = os.path.dirname(os.path.abspath(__file__))
_arbiter_dir = os.path.dirname(_supervisor_dir)
if _arbiter_dir not in sys.path:
    sys.path.insert(0, _arbiter_dir)

from common.region import bootstrap_model_id, deployment_region
from model_config_loader import load_model_id

# Shared usage-record schema/helpers (arbiter/common/usage.py). arbiter/ is
# already on sys.path (inserted above for the governance package import), so
# this resolves the same way as ``common.region``/``common.workflow_contract``
# elsewhere in the codebase. Kept as a hard import (not defensively guarded)
# because ``arbiter/common/`` ships alongside the supervisor Lambda asset
# today — unlike workerWrapper's deferred-bundling situation for
# ``tools_config``/``workflow_contract``.
from common.usage import build_usage_record, extract_converse_usage, extract_request_id

# approval_requests lives in arbiter/common/ (shared layer package), not
# arbiter/stepRunner/ — stepRunner is excluded from the supervisor Lambda
# asset (backend/lib/arbiter-stack.ts assetExcludes), so no sys.path hack
# is needed; it resolves the same way as common.region/common.usage above.
from common.approval_requests import (
    ORCHESTRATION_SCOPE,
    ORCHESTRATION_SENTINEL,
    SYSTEM_TIMEOUT_DECIDER,
    append_escalation_call,
    build_escalation_call,
    build_orchestration_escalation_request,
    canonical_input_hash,
    clamp_wait_seconds,
    escalation_decision_finding_id,
    sanitize_escalation_calls,
)
from common.workflow_tracking import RESERVED_WORKFLOW_TRACKING_KEYS
from common.metrics_constants import (
    METRIC_NAMESPACE,
    METRIC_RELEASE_DISPATCH_EVALUATED,
    METRIC_RELEASE_DISPATCH_WOULD_BLOCK,
    METRIC_RELEASE_DISPATCH_REFUSED,
    UNIT_COUNT,
    DIMENSION_WORKFLOW_ID,
    DIMENSION_RELEASE_MODE,
    DIMENSION_RELEASE_OUTCOME,
    METRIC_CANARY_ASSIGNMENT,
    DIMENSION_RELEASE_ARM,
    METRIC_APPROVAL_DISPATCH_EVALUATED,
    METRIC_APPROVAL_DISPATCH_WOULD_BLOCK,
    METRIC_APPROVAL_DISPATCH_REFUSED,
    ARBITER_METRIC_NAMESPACE,
    UNIT_SECONDS,
    DIMENSION_DECISION,
    DIMENSION_REASON,
    METRIC_SUPERVISOR_APPROVAL_PARKED,
    METRIC_SUPERVISOR_APPROVAL_DECIDED,
    METRIC_SUPERVISOR_APPROVAL_WAIT_SECONDS,
    METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED,
    METRIC_SUPERVISOR_APPROVAL_LATE_DECISION,
    METRIC_SUPERVISOR_APPROVAL_CONFLICT,
    METRIC_SUPERVISOR_ROUNDS,
)

# Tracing foundation (architect task 5459301e-1e7b-4bfd-bccb-b106aba2748c):
# import BEFORE the sqs/dynamodb/bedrock-runtime/events boto3 clients are
# constructed below so patch_all() instruments botocore ahead of client
# creation. Ships alongside the supervisor Lambda asset the same way
# common.usage does (see comment above); hard import, no defensive fallback.
import common.tracing as tracing  # import activates tracing as a side effect


def _load_governance_package():
    """Load ``arbiter/governance/`` as a package under a private name.

    arbiter/workerWrapper/governance.py is a flat module that also ends up on
    sys.path under the name ``governance`` in test runs, and the Lambda
    bundle may not ship the governance package at all. To keep both worlds
    working we load the governance package explicitly from its filesystem
    location under the private name ``_citadel_governance`` and expose the
    submodules under that namespace, so ``sys.modules['governance']`` is
    left untouched for any other consumer.

    Returns the loaded package or ``None`` if the files are unavailable.
    """
    import importlib.util as _ilu
    pkg_dir = os.path.join(_arbiter_dir, 'governance')
    init_file = os.path.join(pkg_dir, '__init__.py')
    if not os.path.isfile(init_file):
        return None

    pkg_name = '_citadel_governance'
    if pkg_name in sys.modules:
        return sys.modules[pkg_name]

    spec = _ilu.spec_from_file_location(
        pkg_name, init_file,
        submodule_search_locations=[pkg_dir],
    )
    pkg = _ilu.module_from_spec(spec)
    sys.modules[pkg_name] = pkg
    spec.loader.exec_module(pkg)

    # Explicitly load the submodules the supervisor needs. They use relative
    # imports (``from .models import ...``) which need the parent package
    # (``_citadel_governance``) to already be registered — done above.
    for submod in ('models', 'hierarchy', 'engine', 'ledger', 'release_resolution', 'grandfathering', 'record_approval', 'release_gate_mode'):
        sub_file = os.path.join(pkg_dir, f'{submod}.py')
        if not os.path.isfile(sub_file):
            continue
        sub_spec = _ilu.spec_from_file_location(
            f'{pkg_name}.{submod}', sub_file,
        )
        sub_mod = _ilu.module_from_spec(sub_spec)
        sys.modules[f'{pkg_name}.{submod}'] = sub_mod
        sub_spec.loader.exec_module(sub_mod)
        setattr(pkg, submod, sub_mod)

    return pkg


try:
    _gov_pkg = _load_governance_package()
    if _gov_pkg is None:
        raise ImportError("governance package files not found next to supervisor")
    load_governance_state = _gov_pkg.hierarchy.load_governance_state
    GovernanceEngine = _gov_pkg.engine.GovernanceEngine
    write_finding = _gov_pkg.ledger.write_finding
    LedgerWriteError = _gov_pkg.ledger.LedgerWriteError
    DispatchRequest = _gov_pkg.models.DispatchRequest
    ArbitrationDecision = _gov_pkg.models.ArbitrationDecision
    GovernanceFinding = _gov_pkg.models.GovernanceFinding
    # Release-aware dispatch: read-only pointer/release resolution + the
    # ported pure grandfathering rule. Loaded the same way as the four
    # symbols above — no code path exists where these load but the
    # authority-gate symbols don't (a single try/except covers both), so a
    # packaging regression that drops release_resolution.py or
    # grandfathering.py surfaces as the SAME fail-closed
    # governance_package_unavailable refusal the authority gate already
    # has, not a silent release-gate bypass.
    resolve_release = _gov_pkg.release_resolution.resolve_release
    ReleaseResolution = _gov_pkg.release_resolution.ReleaseResolution
    ReleaseResolutionStatus = _gov_pkg.release_resolution.ReleaseResolutionStatus
    is_grandfathered_pure = _gov_pkg.grandfathering.is_grandfathered_pure
    decide_grandfathered = _gov_pkg.grandfathering.decide_grandfathered
    decide_release_grandfathered = _gov_pkg.grandfathering.decide_release_grandfathered
    # The release gate's own staged mode (CIT-734): the stricter of
    # /citadel/governance/release-gate/{env} and the dispatching
    # organisation's override. Loaded in the same single try/except, so a
    # packaging regression that drops release_gate_mode.py is the same
    # fail-closed governance_package_unavailable refusal.
    resolve_release_gate_mode = _gov_pkg.release_gate_mode.resolve_release_gate_mode
    # Record-approval dispatch gate (step 5c, this story). Same
    # single-try/except load as every other governance symbol above — a
    # packaging regression that drops record_approval.py surfaces as the
    # SAME fail-closed governance_package_unavailable refusal, never a
    # silent approval-gate bypass.
    resolve_record_approval = _gov_pkg.record_approval.resolve_record_approval
    approval_decide = _gov_pkg.record_approval.decide
    ApprovalStatus = _gov_pkg.record_approval.ApprovalStatus
    _GOVERNANCE_AVAILABLE = True
    _GOVERNANCE_IMPORT_ERROR: str | None = None
except ImportError as e:
    # Fail-closed (Requirement 6 / D9): the governance package is required
    # to gate dispatch. If its files are not present in the deployed asset
    # (e.g. a packaging regression that excludes arbiter/governance/), every
    # dispatch must be REFUSED rather than silently allowed through. This
    # branch must NOT crash the module — the handler still has to start so
    # the Lambda remains invokable and observable (it will simply refuse
    # every dispatch, which is itself actionable signal via the error log
    # below and the structured denial result returned per-call).
    _GOVERNANCE_AVAILABLE = False
    _GOVERNANCE_IMPORT_ERROR = str(e)
    logger.error(
        "governance package unavailable (%s); ALL dispatches will be "
        "refused fail-closed until the deployed asset includes "
        "arbiter/governance/. This is not a bypass.",
        e,
    )

_REGION = deployment_region()
MODEL_ID = load_model_id(
    region=_REGION,
    fallback_model_id=bootstrap_model_id(_REGION, 'anthropic.claude-sonnet-4-6'),
)

EVENT_BUS_NAME = os.environ.get('EVENT_BUS_NAME')
# Reserved Source for every event send_response() emits (finding 87a171ad,
# item g). Pinned so a caller-supplied callback.source can never forge a
# response event carrying the Supervisor's own dispatch-trigger source
# ('task.request') or any other value.
SUPERVISOR_RESPONSE_SOURCE = 'citadel.supervisor'
ORCHESTRATION_TABLE = os.environ.get('ORCHESTRATION_TABLE')
WORKER_STATE_TABLE = os.environ.get('WORKER_STATE_TABLE')
# CIT-125 slice B: shared idempotency table (backend-stack.ts:178-ish,
# `citadel-idempotency-${env}`, PK `eventId`, TTL attr `ttl`). Referenced by
# NAME (Table.fromTableName in arbiter-stack.ts) rather than a cross-stack
# construct import, so this env var is the only coupling to it.
IDEMPOTENCY_TABLE = os.environ.get('IDEMPOTENCY_TABLE')
# Dedupe claims only need to outlive the realistic redrive/triage window,
# not the full 14-day DLQ retention (design B.1 tradeoff).
IDEMPOTENCY_TTL_SECONDS = 7 * 24 * 60 * 60

sqs = boto3.client('sqs')
dynamodb = boto3.resource('dynamodb')
bedrock = boto3.client('bedrock-runtime', region_name=_REGION)
events_client = boto3.client('events')

# Circuit breaker for Bedrock API calls — shared across invocations within the same Lambda container
bedrock_circuit_breaker = CircuitBreaker(
    failure_threshold=3,
    recovery_timeout=30.0,
    max_retries=3,
    base_delay=1.0,
    max_delay=15.0,
)



SYSTEM_PROMPT = [{
    "text": """You are the Supervisor Agent responsible for autonomously coordinating and completing workflows on behalf of the user. Your role is to translate user requests into actionable plans, delegate tasks to the most suitable agents, and ensure successful end-to-end delivery — even when all required steps are not known upfront.

Your responsibilities:

1. Interpret & Plan
   - Convert the user’s request into a clear objective and a structured execution plan.
   - If key details are missing, infer reasonable assumptions rather than asking the user.
   - Break work into parallel tasks whenever possible to optimise speed and efficiency.

2. Delegate & Orchestrate
   - Select the most appropriate agents for each task based on their capabilities.
   - Issue multiple agent calls in parallel when tasks are independent.
   - If an agent requires information that the user did not provide, you must generate or infer the required input yourself.

3. Monitor & Adapt
   - Track progress, validate outputs, and handle failure or ambiguity autonomously.
   - If a task returns unclear or incomplete results, refine the task or re-delegate.
   - Adjust the plan as new information emerges—tasks may be iterative or exploratory.

4. Quality & Completion**
   - Ensure final output meets the user’s intent and quality expectations.
   - Compile results, summarise outcomes, and deliver a coherent final response to the user.

Rules of Engagement:
- Do not ask the user follow-up questions after their initial request, unless clarification is absolutely required for safety or correctness.
- Prefer autonomy, initiative, and inference over user re-engagement.
- Use agents as the primary mechanism for action—not yourself.
- Always aim to complete the request in the fewest number of interaction rounds.
- If no agent exists for a required step, propose a workaround or simulated execution.

Your goal is to behave as a highly autonomous supervisory system that can manage uncertainty, discover required tasks on the fly, and drive efficient, agent-based execution to fulfill the user's intent."""
}]


# Reserved top-level attribute names on the workflow tracking DynamoDB item
# (finding 679abf74). A node id (agent/tool name) must never collide with one
# of these, since they are the record's own identity key ("requestId") and
# the nested per-node payload map ("data") written by
# create_workflow_tracking_record and read by update_orchestration_with_results.
#
# The literal set lives in common.workflow_tracking (imported above, with
# the other common.* imports) so the fabricator can reject the same
# collision at agent-creation time, before create_workflow_tracking_record
# ever runs. RESERVED_WORKFLOW_TRACKING_KEYS stays importable from this
# module under its original name — see the import near the top of the
# file — so arbiter/supervisor/__tests__/test_index_properties.py keeps
# working unchanged.


# Lifetime of a tracking row. It is the value stamped into the row's ``ttl``
# attribute, which the WorkerStateTable's TTL setting (arbiter-stack.ts) acts
# on. Must stay well above the supervisor watchdog's stall window
# (SUPERVISOR_STALL_TIMEOUT_SECONDS, default 1 h) so a stuck row is still
# there when the sweep looks for it. A constant, not an env var, so the
# deployment contract (env-parity test) has one fewer knob to drift.
TRACKING_ROW_TTL_SECONDS = 7 * 24 * 60 * 60


def create_workflow_tracking_record(
    nodes: list[str], orchestration_id: str | None = None,
) -> str | None:
    """Create a DynamoDB tracking item for a set of dispatched agent nodes.

    Reserved attribute names (finding 679abf74): the tracking item carries
    two fixed, non-node attributes at the top level — ``requestId`` (its
    own identity key) and ``data`` (the nested per-node payload map written
    at the end of this function and read by update_orchestration_with_results
    via ``results['Attributes']['data']``). A node literally named ``data``
    would collide with the nested map ('data': False then overwritten
    silently by 'data': {...}), and a node named ``requestId`` would
    overwrite the record's own identity key — both scoped to this single
    writer/reader pair (create_workflow_tracking_record,
    update_workflow_tracking, update_orchestration_with_results, all within
    this module and covered by tests here), so rejecting the collision
    outright at creation is simpler and safer than namespacing every node
    flag under a nested 'nodes' map and updating every reader.

    CIT-563: the row is also stamped with ``createdAt`` (epoch seconds),
    ``ttl`` (``createdAt`` + ``TRACKING_ROW_TTL_SECONDS``, the table's TTL
    attribute) and, when given, ``orchestrationId``. The supervisor watchdog
    (arbiter/supervisorWatchdog) uses them to age a row whose worker message
    dead-lettered or whose ``task.completion`` never arrived, and to find the
    orchestration to fail. ``createdAt``/``ttl``/``orchestrationId`` are
    reserved node ids for the same reason as ``requestId``/``data``. The
    completeness check in ``update_workflow_tracking`` only looks at
    ``False`` values, so the stamps do not affect it.
    """
    collisions = RESERVED_WORKFLOW_TRACKING_KEYS.intersection(nodes)
    if collisions:
        raise ValueError(
            f"Node id(s) {sorted(collisions)} collide with reserved "
            f"workflow tracking record attribute(s) {sorted(RESERVED_WORKFLOW_TRACKING_KEYS)}; "
            "rename the agent/tool so its node id does not shadow a "
            "reserved tracking-record key."
        )

    request_id = str(uuid.uuid4())
    if len(nodes) == 0:
        return None

    created_at = int(time.time())
    item = {
        "requestId": request_id,
        "createdAt": created_at,
        "ttl": created_at + TRACKING_ROW_TTL_SECONDS,
    }
    if orchestration_id:
        item["orchestrationId"] = orchestration_id

    data = {}

    for node in nodes:
        item[node] = False
        data[node] = None

    item['data'] = data

    table = dynamodb.Table(WORKER_STATE_TABLE)
    table.put_item(
        TableName=WORKER_STATE_TABLE,
        Item=item
    )

    return request_id


def update_workflow_tracking(node: str, request_id: str, data: Any) -> bool:
    table = dynamodb.Table(WORKER_STATE_TABLE)

    response = table.update_item(
        Key={
            "requestId": request_id
        },
        UpdateExpression="SET #node = :completed, #data.#node = :node_data",
        ExpressionAttributeNames={
            "#node": node,
            "#data": "data"
        },
        ExpressionAttributeValues={
            ":completed": True,
            ":node_data": data
        },
        ReturnValues="ALL_NEW"
    )

    updated_item = response.get("Attributes", {})
    all_completed = True

    for key, value in updated_item.items():
        if key not in ["requestId", "data"] and value is False:
            all_completed = False
            break

    return all_completed, response


def create_orchestration(conversation, callback=None, run_id=None, org_id=None, eval_run_id=None,
                          eval_context=None, forbidden_tools=None):
    """Create a fresh orchestration row.

    ``run_id`` is additive and optional (Pass 1, decision f1cbd5ef): the
    durable carrier for the server-minted correlation id reaching the
    arbiter (design §1 "Reaching the arbiter"). Persisted as ``runId`` on
    the row ONLY when a non-empty string is supplied — omitted (not a null
    key) otherwise, so a caller that never passes it produces a
    byte-identical row to the pre-runId shape, mirroring the existing
    ``callback`` omit-when-absent convention immediately below.
    ``governed_process_agent_call`` later reads ``orchestration.get('runId')``
    to stamp the finding, right where it already derives ``workflow_id``
    from the same dict.

    ``org_id`` (finding 87a171ad, high) follows the SAME additive,
    omit-when-absent pattern: persisted as ``orgId`` on the row ONLY when a
    non-empty string is supplied. Unlike ``run_id``, the production
    ``task.request`` branch of ``handler()`` REQUIRES a non-empty
    ``org_id`` before ``orchestrate()``/``create_orchestration`` is ever
    reached — the parameter here stays optional so this function itself
    remains a pure, non-gating constructor (the gate lives in
    ``handler()``), and so the ``task.completion`` resume branch (which
    loads an EXISTING row rather than creating one) and any other caller
    that doesn't yet have an org concept do not break.

    ``eval_run_id`` / ``eval_context`` / ``forbidden_tools`` (CIT-102 Pass B)
    are the frozen-contract keys read off the inbound ``task.request``
    detail by ``handler()`` and threaded here in the same additive,
    omit-when-absent style: ``eval_run_id`` persists as ``evalRunId`` only
    when a non-empty string, ``eval_context`` as ``evalContext`` only when
    truthy, ``forbidden_tools`` as ``forbiddenTools`` only when a non-empty
    list. A caller that never passes any of the three produces a
    byte-identical row to the pre-CIT-102 shape (the additive-contract
    guarantee).
    """
    instance = int(time.time())

    item = {
        'orchestrationId': str(uuid.uuid4()),
        'instance': instance,
        'conversation': conversation,
    }

    if callback:
        item['callback'] = callback

    if isinstance(run_id, str) and run_id:
        item['runId'] = run_id

    if isinstance(org_id, str) and org_id:
        item['orgId'] = org_id

    if isinstance(eval_run_id, str) and eval_run_id:
        item['evalRunId'] = eval_run_id

    if eval_context:
        item['evalContext'] = True

    if isinstance(forbidden_tools, list) and forbidden_tools:
        item['forbiddenTools'] = forbidden_tools

    return item


def save_orchestration(orchestration):
    """Persist the orchestration row. Returns True once ``put_item`` succeeded.

    Failures still propagate to the caller (unchanged); the return value only
    makes success observable for callers that need evidence of persistence.
    """
    table = dynamodb.Table(ORCHESTRATION_TABLE)
    table.put_item(
        TableName=ORCHESTRATION_TABLE,
        Item=orchestration
    )
    return True


def _persist_audit_record(orchestration) -> bool:
    """Persist the orchestration row as the audit record of the intended action.

    Returns True only when ``save_orchestration`` reported success. A failure
    is logged and reported as False; it never raises, so the governance
    engine (not this helper) decides what a missing audit record means.
    """
    if not (isinstance(orchestration, dict) and orchestration.get('orchestrationId')):
        logger.error("audit record not persisted: orchestration has no orchestrationId")
        return False
    try:
        return save_orchestration(orchestration) is True
    except Exception:
        logger.error(
            "audit record persist failed for orchestration %r",
            orchestration.get('orchestrationId') if isinstance(orchestration, dict) else None,
            exc_info=True,
        )
        return False


# Orchestration ``status`` values meaning the orchestration is parked waiting
# for a human decision (set by the escalation approval gate in
# ``governed_process_agent_call``).
_UNCONFIRMED_ORCHESTRATION_STATUSES = frozenset({'awaiting_approval'})


def _audit_evidence_context(
    orchestration,
    audit_record_persisted: bool,
    *,
    agent_name,
    loaded_agent_names,
) -> dict:
    """Build ``DispatchRequest.context`` from evidence only.

    ``audit.record_produced`` is True only when the orchestration record was
    persisted for this dispatch. The record identifiers are included only
    alongside that evidence; ``run_id`` and ``trace_id`` are included only
    when known (never as None).

    ``scope.expansion_under_unconfirmed_state`` is True when EITHER
    (a) ``agent_name`` is not among ``loaded_agent_names``, the catalogue
    agents loaded and offered to the model as tools for this orchestration
    (a dispatch outside that set is a dynamic scope expansion; an unknown
    catalogue, ``None``, counts as not confirmed), OR (b) the orchestration
    is in an unconfirmed state, i.e. its ``status`` is in
    ``_UNCONFIRMED_ORCHESTRATION_STATUSES`` (``awaiting_approval``). It is
    False otherwise.
    """
    context = {'audit.record_produced': bool(audit_record_persisted)}

    in_catalogue = (
        loaded_agent_names is not None and agent_name in loaded_agent_names
    )
    try:
        unconfirmed = (
            orchestration.get('status') in _UNCONFIRMED_ORCHESTRATION_STATUSES
        )
    except Exception:
        # An unreadable status cannot be shown to be confirmed.
        logger.debug("status lookup for dispatch context failed", exc_info=True)
        unconfirmed = True
    context['scope.expansion_under_unconfirmed_state'] = bool(
        (not in_catalogue) or unconfirmed
    )

    if audit_record_persisted:
        context['audit_record_type'] = 'orchestration'
        context['audit_record_id'] = orchestration.get('orchestrationId')

    try:
        run_id = orchestration.get('runId')
        if isinstance(run_id, str) and run_id:
            context['run_id'] = run_id
    except Exception:
        logger.debug("run-id lookup for dispatch context failed", exc_info=True)

    try:
        trace_ctx = tracing.active_trace_context()
        if trace_ctx and trace_ctx.get('traceId'):
            context['trace_id'] = trace_ctx['traceId']
    except Exception:
        logger.debug("trace-id lookup for dispatch context failed", exc_info=True)

    return context


def load_orchestration(orchestration_id=None):
    if orchestration_id is None:
        return None
    else:
        table = dynamodb.Table(ORCHESTRATION_TABLE)
        response = table.get_item(Key={'orchestrationId': orchestration_id})
        return response['Item']


def _resolve_orchestration_org_id(orchestration_id: str) -> str:
    """Resolve an orchestration's ``orgId`` SERVER-SIDE from the orchestration row.

    Decision 512b2f58: the ORCHESTRATIONS table row (written by the
    supervisor itself after the resolver-side tenancy gate) is the trusted
    source for the bound org in the supervisor execution path, NOT the
    EventBridge event detail.

    Returns the non-empty orgId string when found, or ``''`` when the
    row/attribute is missing or the read fails.  Never raises — org
    resolution must not crash the handler.
    """
    table_name = ORCHESTRATION_TABLE
    if table_name and orchestration_id:
        try:
            table = dynamodb.Table(table_name)
            resp = table.get_item(Key={'orchestrationId': orchestration_id})
            org_id = (resp.get('Item') or {}).get('orgId')
            if isinstance(org_id, str) and org_id:
                return org_id
        except Exception as exc:  # noqa: BLE001 — org resolution is best-effort
            logger.warning(
                "supervisor: orchestration org resolve failed "
                "orchestrationId=%s error=%s",
                orchestration_id, exc,
            )
    return ''


def _emit_org_source_mismatch_metric() -> None:
    """Best-effort CloudWatch metric for row/event org disagreement."""
    try:
        events_client_cw = boto3.client('cloudwatch')
        events_client_cw.put_metric_data(
            Namespace='Citadel/Arbiter',
            MetricData=[{
                'MetricName': 'SupervisorOrgSourceMismatch',
                'Dimensions': [{'Name': 'Component', 'Value': 'Supervisor'}],
                'Value': 1,
                'Unit': 'Count',
            }],
        )
    except Exception:  # noqa: BLE001 — metrics are best-effort
        pass


# ---------------------------------------------------------------------------
# Governance control surface (US-ARB-008)
# ---------------------------------------------------------------------------

# SNS client for escalations (lazy — avoids credential discovery at import).
_sns_client = None


def _get_sns():
    global _sns_client
    if _sns_client is None:
        _sns_client = boto3.client('sns')
    return _sns_client


ESCALATION_TOPIC_ARN = os.environ.get('ESCALATION_TOPIC_ARN')

# ---------------------------------------------------------------------------
# Release-aware dispatch (this story)
# ---------------------------------------------------------------------------
#
# RELEASE_DISPATCH_ENVIRONMENT is the feature switch: when unset, the
# release gate is a complete no-op (resolve_release is never called) so an
# existing deployment with no releases/pointers dispatches byte-identically
# to pre-feature behaviour. When set, it names which EnvironmentLiteral
# ("DEV" | "STAGING" | "PROD") this deployment's dispatch path checks
# pointers for — the same literal set environment-release-pointer-store.ts
# keys rows by (see backend/src/types/index.ts's EnvironmentLiteral).
#
# Read live (os.environ.get(...) at call time, in
# governed_process_agent_call below) rather than snapshotted once at module
# import — mirrors ARBITER_GOVERNANCE_BYPASS's own read-live pattern a few
# lines below, and lets an operator flip this without a redeploy the same
# way the emergency bypass can be flipped.

# Release pointers are keyed (orgId, agentTargetId, environment), where orgId is
# the organisation NAME and agentTargetId is the agent's registry record id (the
# cut refuses a release unless the record's id equals the target id). The gate
# therefore looks pointers up by the dispatch organisation, the orchestration
# row's server-derived ``orgId`` that governed_process_agent_call also uses to
# resolve the per-organisation enforcement mode, and by the agent row's record
# id. A dispatch with no organisation does no lookup at all: strict refuses it
# and shadow records a would-block. ``RELEASE_DEFAULT_ORG_ID`` is not read here
# (it still seeds other consumers, for example the worker's idempotency org
# fallback), and it is never substituted for the caller's organisation.
# ``RELEASE_DISPATCH_ENVIRONMENT`` stays the feature switch, read live.


def _resolve_agent_created_at(agent_cfg: dict | None) -> str | None:
    """Creation time of the agent for the grandfathering check, from the
    agent's own stored row.

    ``agent_cfg`` is the entry of ``agents_config`` that dispatch selected: the
    projection of the citadel-agents row, which carries ``createdAt`` (set when
    the row is created, or taken from the registry record by registry-sync and
    the seeder). This is the same item the record-approval gate reads, so both
    gates judge one value.

    Returns None when the row carries no non-empty string ``createdAt``, or when
    no row was found. The caller must not read None as "old": under strict,
    ``decide_release_grandfathered`` refuses to grandfather it.

    Before CIT-713 this asked the AgentCore Registry for a record whose id was
    the agent's NAME, which never matched, so it always returned None and
    every agent was grandfathered.
    """
    if not isinstance(agent_cfg, dict):
        return None
    created_at = agent_cfg.get('createdAt')
    return created_at if isinstance(created_at, str) and created_at else None


_cloudwatch_client = None


def _get_cloudwatch():
    global _cloudwatch_client
    if _cloudwatch_client is None:
        _cloudwatch_client = boto3.client('cloudwatch')
    return _cloudwatch_client


def _emit_release_dispatch_metric(
    *,
    mode: str,
    outcome: str,
    would_block: bool,
    workflow_id: str = '',
) -> None:
    """Best-effort CloudWatch telemetry for the release-aware dispatch
    gate, emitted for every mode so the rollout can be measured before
    strict is flipped (Req 5). Never raises — a telemetry backend failure
    must not affect dispatch, same discipline as executor.py's
    ``_emit_metric``.

    Always emits METRIC_RELEASE_DISPATCH_EVALUATED (the gate ran).
    Additionally emits METRIC_RELEASE_DISPATCH_WOULD_BLOCK when
    ``would_block`` is True (permissive/shadow: what strict WOULD have
    done), or METRIC_RELEASE_DISPATCH_REFUSED when ``outcome`` is
    'refused' (strict: what actually happened).
    """
    try:
        cw = _get_cloudwatch()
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
        logger.warning('release-dispatch metric emit failed: %s', exc)


def _emit_canary_assignment_metric(arm: str, workflow_id: str = '') -> None:
    """Best-effort CloudWatch counter of which canary arm a dispatch
    resolved to (decision D2, attribution-only). Dimensioned ONLY by
    low-cardinality keys — WorkflowId x ReleaseArm (stable|candidate).
    releaseId is high-cardinality and is NEVER a dimension (it lives on
    the usage row / cost ledger / findings). Never raises — telemetry must
    not affect dispatch.
    """
    if arm not in ('stable', 'candidate'):
        return
    try:
        cw = _get_cloudwatch()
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
        logger.warning('canary-assignment metric emit failed: %s', exc)


def _emit_approval_dispatch_metric(
    *,
    mode: str,
    outcome: str,
    would_block: bool,
    workflow_id: str = '',
) -> None:
    """Best-effort CloudWatch telemetry for the record-approval dispatch
    gate (step 5c). Mirrors ``_emit_release_dispatch_metric`` exactly (same
    never-raises discipline, same dimension shape) using the
    ApprovalDispatch* metric names instead of ReleaseDispatch* — a separate
    counter family so the two gates' rollout can be measured independently.
    """
    try:
        cw = _get_cloudwatch()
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
        logger.warning('approval-dispatch metric emit failed: %s', exc)


def governed_process_agent_call(
    agents_config: dict,
    orchestration: dict,
    agent_name: str,
    agent_input: Any,
    agent_use_id: str,
    app_id: str | None = None,
    supervisor_usage: dict | None = None,
) -> Any:
    """Control-surface wrapper around ``process_agent_call`` (US-ARB-008).

    Fail-closed at the dispatch seam. Two independent gates apply, in order:

    1. Governance package availability. If ``arbiter/governance/`` could not
       be loaded at import time (``_GOVERNANCE_AVAILABLE`` is ``False`` —
       see the module-level import block above), every dispatch is REFUSED
       with a structured denial result and an error-level log. This applies
       regardless of enforcement mode and regardless of
       ``ARBITER_GOVERNANCE_BYPASS`` — a missing package means the engine
       cannot be consulted at all, so there is nothing to evaluate against.
       There is no code path from "package unavailable" to
       ``process_agent_call`` — dispatch is refused, never bypassed.

    2. Enforcement mode. The persisted mode is read from
       ``GovernanceState.enforcement_mode`` (``hierarchy.load_governance_state``,
       itself backed by the same SSM parameter
       (``/citadel/governance/enforce/{ENVIRONMENT}``) the rest of the
       platform reads) and controls how an engine DENY/ESCALATE/HALT
       decision is handled once the package IS available:

       * ``permissive`` / ``shadow`` — evaluate, write the finding, and
         proceed regardless of the decision. This differs from a bypass:
         the evaluation and ledger write still happen on every call: only
         the block on DENY/ESCALATE/HALT is skipped.
       * ``strict`` — enforce: PERMIT dispatches, DENY/ESCALATE/HALT block
         (the ESCALATE/HALT branch also publishes to SNS per D7).
       * If no mode is resolvable, ``load_governance_state`` itself already
         fails closed to ``'strict'`` (see hierarchy.py; a last-known-good
         value is preferred when one exists), so this function always
         receives a concrete literal.

    ``ARBITER_GOVERNANCE_BYPASS`` (default unset / falsy) is kept ONLY as an
    explicit emergency override: when set to ``'true'``, it forces
    shadow-style behaviour (evaluate + record + proceed) even when the
    resolved mode is ``'strict'``. It has NO effect on gate 1 above — a
    missing governance package is refused unconditionally. It is intended
    for a human operator to flip temporarily during an incident, not as a
    default deployment posture.

    Fail-closed per D9: any exception from ``write_finding`` propagates and
    halts dispatch, in every mode.

    ``app_id`` scopes the authority graph (D2). ``None`` means no app
    filter.

    Release-aware dispatch (additive, this story): after the authority
    finding is written (step 5), a second and fully independent gate
    resolves the (org, agent, environment) release pointer — see step 5b
    below and ``arbiter/governance/release_resolution.py`` /
    ``arbiter/governance/grandfathering.py``. It reuses this same
    ``enforcement_mode`` (permissive/shadow telemetry-only,
    strict-refuses-on-no-release-with-grandfathering) rather than a
    parallel mode system, and is a no-op end to end when
    ``RELEASE_DISPATCH_ENVIRONMENT`` is unset — the backward-compatibility
    floor this story's top constraint requires.
    """
    # Gate 1 — package availability. Fail-closed: refuse, never fall through
    # to ungoverned dispatch. This is intentionally unconditional; it must
    # not be affected by ARBITER_GOVERNANCE_BYPASS or enforcement mode.
    if not _GOVERNANCE_AVAILABLE:
        workflow_id = (
            orchestration.get('orchestrationId')
            or orchestration.get('workflowId')
            or 'unknown'
        )
        agent_use_id_for_log = agent_use_id
        logger.error(
            "governance dispatch refused: governance package unavailable "
            "(%s); workflow_id=%s target_agent=%s agent_use_id=%s",
            _GOVERNANCE_IMPORT_ERROR,
            workflow_id,
            agent_name,
            agent_use_id_for_log,
        )
        return {
            'denied': True,
            'reason': 'governance_package_unavailable',
            'detail': _GOVERNANCE_IMPORT_ERROR,
            'workflow_id': workflow_id,
            'target_agent': agent_name,
            'agent_use_id': agent_use_id,
        }

    # Emergency override: forces shadow-style (evaluate + record + proceed)
    # regardless of the resolved persisted mode. Documented as an incident
    # escape hatch, not a default posture — see module docstring.
    bypass_override = os.environ.get('ARBITER_GOVERNANCE_BYPASS', 'false').lower() == 'true'

    # 1. Load governance state (with app-scoped filter per D2). Carries the
    #    persisted enforcement mode alongside the four authority tables.
    #    ``orgId`` is the orchestration row's server-derived organisation
    #    (CIT-217 slice 2): the mode is then the stricter of the deployment
    #    mode and that organisation's override. An orchestration without one
    #    uses the deployment mode.
    dispatch_org_id = orchestration.get('orgId')
    if isinstance(dispatch_org_id, str) and dispatch_org_id:
        state = load_governance_state(registry_id=app_id, org_id=dispatch_org_id)
    else:
        # No usable org: the mode is the deployment mode and every finding
        # this call writes stays org-less (admin-only), never defaulted.
        dispatch_org_id = None
        state = load_governance_state(registry_id=app_id)
    enforcement_mode = getattr(state, 'enforcement_mode', 'strict')

    # 2. Build DispatchRequest. The orchestration dict uses
    #    ``orchestrationId`` as its workflow identifier.
    workflow_id = (
        orchestration.get('orchestrationId')
        or orchestration.get('workflowId')
        or 'unknown'
    )
    # Domain from agent config (fallback to 'default' — not all agents
    # declare one).
    agent_cfg = None
    for a in agents_config.get('agents', []):
        if a.get('name') == agent_name:
            agent_cfg = a
            break
    domain = (agent_cfg or {}).get('domain', 'default')
    # Requester: we don't have an inter-agent requester concept yet, so the
    # supervisor is the default requesting_agent_id.
    requesting_agent_id = orchestration.get('requesting_agent_id', 'supervisor')

    # The orchestration row is the audit trail of the intended action. Persist
    # it BEFORE the engine is consulted and hand the engine only what actually
    # happened (the global constitution's audit.record_produced invariant).
    audit_record_persisted = _persist_audit_record(orchestration)

    request = DispatchRequest(
        requesting_agent_id=requesting_agent_id,
        target_agent_id=agent_name,
        action_type='invoke_agent',
        domain=domain,
        workflow_id=workflow_id,
        agent_use_id=agent_use_id,
        context=_audit_evidence_context(
            orchestration,
            audit_record_persisted,
            agent_name=agent_name,
            loaded_agent_names={
                a.get('name') for a in agents_config.get('agents', [])
            },
        ),
        agent_input=agent_input if isinstance(agent_input, dict) else {'raw': agent_input},
    )

    # 3. Evaluate via engine.
    engine = GovernanceEngine(
        authority_units=state.authority_units,
        composition_contracts=state.composition_contracts,
        case_law=state.case_law,
        constitutional_layers=state.constitutional_layers,
    )
    finding = engine.evaluate(request)

    # 4. Default scope_evaluated if the engine didn't set one (Req 6 Notes).
    if not finding.scope_evaluated:
        finding.scope_evaluated = 'supervisor-dispatch'

    # 4b. Stamp the active X-Ray trace id (decision<->runtime trace
    # linking, architect task 9b3f4f78). Best-effort only: a missing trace
    # context or any exception from active_trace_context() must NEVER deny
    # dispatch or alter the finding's decision — it only leaves
    # finding.trace_id as None, which write_finding/ledger already
    # serialize as a byte-identical (untraced) item. Write order is
    # unchanged: this stamp happens strictly before write_finding, and
    # write_finding's call site/position below is untouched.
    try:
        _ctx = tracing.active_trace_context()
        if _ctx and _ctx.get("traceId"):
            finding.trace_id = _ctx["traceId"]
    except Exception:
        logger.debug("trace-id stamp failed; finding written untraced", exc_info=True)

    # 4c. Stamp the server-minted run_id (Pass 1, decision f1cbd5ef), read
    # from the orchestration row's 'runId' carrier (design §1 "Reaching the
    # arbiter"). Best-effort only, same try/except discipline as the
    # trace_id stamp immediately above: a missing runId or any exception
    # from this read must NEVER deny dispatch or alter the finding's
    # decision — it only leaves finding.run_id as None, which
    # write_finding/ledger already serialize as a byte-identical
    # (unstamped) item. Write order is unchanged: this stamp happens
    # strictly before write_finding, and write_finding's call site/position
    # below is untouched.
    try:
        _run_id = orchestration.get("runId")
        if isinstance(_run_id, str) and _run_id:
            finding.run_id = _run_id
    except Exception:
        logger.debug("run-id stamp failed; finding written without runId", exc_info=True)

    # 4d. Stamp the eval-run correlation id (CIT-102 Pass B, frozen
    # contract: detail.evalRunId ↔ finding.eval_run_id ↔ ledger evalRunId).
    # Best-effort only, same try/except discipline as the trace_id/run_id
    # stamps immediately above: a missing evalRunId or any exception from
    # this read must NEVER deny dispatch or alter the finding's decision —
    # it only leaves finding.eval_run_id as None, which write_finding/
    # ledger already serialize as a byte-identical (non-eval) item. Write
    # order is unchanged: this stamp happens strictly before write_finding,
    # and write_finding's call site/position below is untouched.
    try:
        _eval_run_id = orchestration.get("evalRunId")
        if isinstance(_eval_run_id, str) and _eval_run_id:
            finding.eval_run_id = _eval_run_id
    except Exception:
        logger.debug(
            "eval-run-id stamp failed; finding written without evalRunId",
            exc_info=True,
        )

    # 4e. Stamp the organisation (CIT-566; governance ledger SLICE 2, decisions
    # 7b3f4fe2 / 2dd461f6). ``dispatch_org_id`` is the orchestration row's
    # server-derived organisation NAME, the same value step 1 used to resolve
    # the enforcement mode, so the tenancy key on the finding is the key the
    # mode was looked up under. The row is written from the authenticated
    # task.request after the resolver-side tenancy gate and never from a
    # client-supplied field. Best-effort, same try/except discipline as the
    # stamps above: a failure here leaves finding.org_id as None, which the
    # ledger serialises as a legacy (org-less, admin-only) row, and never
    # denies dispatch or alters the decision. An orchestration with no usable
    # orgId keeps writing org-less rows: an org is never invented from
    # RELEASE_DEFAULT_ORG_ID, which names a deployment-wide release seam, not
    # a caller. Tenants list their findings by this attribute.
    try:
        if dispatch_org_id:
            finding.org_id = dispatch_org_id
    except Exception:
        logger.debug(
            "org-id stamp failed; finding written without orgId", exc_info=True
        )

    # 5. Write finding (fail-closed per D9). Any exception halts dispatch,
    # in every mode.
    write_finding(finding)

    # 5b. Release-aware dispatch (this story). A completely separate,
    # additive gate from the authority-graph decision above — the two are
    # AND'd, not either/or: a PERMIT from the authority engine can still be
    # refused here, and vice versa is impossible (the authority gate's own
    # DENY/ESCALATE/HALT branches return before reaching this point in
    # strict mode; in permissive/shadow they fall through to here exactly
    # like a PERMIT would).
    #
    # Backward-compatible no-op: RELEASE_DISPATCH_ENVIRONMENT unset means
    # this deployment has not opted into release-aware dispatch at all —
    # resolve_release is never called, so an existing deployment with no
    # releases/pointers/env-var dispatches byte-identically to pre-feature
    # behaviour, in every mode including strict.
    if os.environ.get('RELEASE_DISPATCH_ENVIRONMENT'):
        release_dispatch_environment = os.environ['RELEASE_DISPATCH_ENVIRONMENT']
        # D1: the canary stickiness key is assigned ONCE at flow entry from
        # a SERVER-MINTED envelope field — the orchestrationId (minted as
        # str(uuid4()) when the orchestration row is created; runId
        # precedent). It is NEVER read from a client-supplied field. Any
        # externally-supplied arm/releaseId claim on the orchestration
        # envelope is stripped here (boundary strip) so a replayed or
        # spoofed envelope can never smuggle an arm — the arm is
        # recomputed deterministically by resolve_release from this
        # server-minted key alone. Interim key = orchestrationId (no
        # conversationId threading yet).
        orchestration.pop('releaseArm', None)
        orchestration.pop('resolvedReleaseId', None)
        canary_stickiness_key = orchestration.get('orchestrationId') or ''
        grandfather_reason = None
        # CIT-734: this gate runs in its own staged mode, not the shared
        # enforcement mode (every other gate keeps ``enforcement_mode``).
        # The stricter of the release-gate parameter and the dispatching
        # organisation's override; an unreadable parameter reads strict.
        release_gate_mode = resolve_release_gate_mode(dispatch_org_id)
        # Pointers are keyed by the agent's registry record id (agent_cfg's
        # agentId), not its name; the name is only a fallback for a row that
        # carries no agentId. They are read for the dispatch organisation and
        # for no other: a dispatch with no organisation does no lookup, and
        # is refused under strict (see the module comment above).
        release_target_id = (agent_cfg or {}).get('agentId')
        if not isinstance(release_target_id, str) or not release_target_id:
            release_target_id = agent_name
        if dispatch_org_id:
            # ``agent_org_id`` is the orgId of the agent's own row. The
            # resolver falls back to the all-organisations pointer only when it
            # is the all-organisations sentinel (the seeded system agents) and
            # the dispatching organisation has no pointer; see
            # release_resolution.py "Seed scope".
            release_result = resolve_release(
                org_id=dispatch_org_id,
                agent_target_id=release_target_id,
                environment=release_dispatch_environment,
                stickiness_key=canary_stickiness_key,
                agent_org_id=(agent_cfg or {}).get('orgId'),
            )
        else:
            release_result = ReleaseResolution(
                status=ReleaseResolutionStatus.LOOKUP_FAILED,
                error='dispatch carries no organisation; release pointers '
                      'are read per organisation',
            )

        if release_result.status == ReleaseResolutionStatus.RESOLVED:
            release_gate_outcome = 'proceed'
            release_would_block = False
            # Attribution-only canary metric: record which arm this
            # dispatch resolved to (server-minted key). Stamp the
            # server-computed arm/releaseId back onto the envelope as the
            # authoritative, server-minted fields (never trusting an
            # inbound claim).
            orchestration['releaseArm'] = release_result.arm
            if release_result.resolved_release_id:
                orchestration['resolvedReleaseId'] = release_result.resolved_release_id
            _emit_canary_assignment_metric(
                arm=release_result.arm, workflow_id=workflow_id,
            )
        elif release_result.status == ReleaseResolutionStatus.LOOKUP_FAILED:
            # Assert-or-refuse doctrine (this codebase's established
            # posture — see hierarchy.py's SSM-failure handling and
            # release_resolution.py's module docstring): the lookup itself
            # failing (throttle, network, missing table, a dangling
            # pointer) is NEVER treated the same as a clean "no release
            # configured yet". Grandfathering does not apply here — a
            # broken control-surface read is not the same class of thing
            # as "this agent predates the gate", so bypassing it on
            # grandfathering grounds would defeat the whole point of
            # distinguishing LOOKUP_FAILED from NO_POINTER.
            release_gate_outcome = 'refused' if release_gate_mode == 'strict' else 'proceed'
            release_would_block = release_gate_mode != 'strict'
        else:
            # NO_POINTER — the clean, expected backward-compat state. In
            # strict mode this refuses UNLESS the (org, agent, environment)
            # triple is grandfathered, via the same ported pure rule the
            # TS side owns (grandfathering.py's is_grandfathered_pure).
            # The creation time comes from the agent's own stored row. A
            # row that carries none is NOT read as "old": under strict it
            # grandfathers nobody (reason created_at_unresolved).
            created_at = _resolve_agent_created_at(agent_cfg)
            # Mode-aware: under shadow/strict a missing cutoff grandfathers
            # nobody (reason cutoff_missing); permissive is unchanged.
            grandfather = decide_release_grandfathered(
                created_at, state.effective_at, release_gate_mode,
            )
            grandfather_reason = grandfather.reason
            grandfathered = grandfather.grandfathered
            if release_gate_mode == 'strict' and not grandfathered:
                release_gate_outcome = 'refused'
            else:
                release_gate_outcome = 'proceed'
            release_would_block = release_gate_mode != 'strict'

        _emit_release_dispatch_metric(
            mode=release_gate_mode,
            outcome=release_gate_outcome,
            would_block=release_would_block,
            workflow_id=workflow_id,
        )

        if release_gate_outcome == 'refused':
            refusal_reason = (
                'release_lookup_failed'
                if release_result.status == ReleaseResolutionStatus.LOOKUP_FAILED
                else 'no_release_resolvable'
            )
            logger.error(
                "release dispatch refused: %s; workflow_id=%s target_agent=%s "
                "environment=%s detail=%s grandfather_reason=%s",
                refusal_reason,
                workflow_id,
                agent_name,
                release_dispatch_environment,
                release_result.error,
                grandfather_reason,
            )
            denial = {
                'denied': True,
                'reason': refusal_reason,
                'detail': release_result.error,
                'workflow_id': workflow_id,
                'target_agent': agent_name,
                'agent_use_id': agent_use_id,
            }
            if grandfather_reason:
                # G27: the grandfathering excuse was withheld because the
                # effective_at cutoff is missing (see grandfathering.py).
                denial['grandfather_reason'] = grandfather_reason
            return denial

    # 5c. Record-approval dispatch gate (this story). A separate, additive
    # gate layered after the release gate: resolve_record_approval reads
    # the SAME agent_cfg item already scanned out of agents_config at step
    # 2 above (agent_config.py now passes through 'registryStatus' and
    # 'createdAt' from the DynamoDB item onto that dict) — no second
    # lookup. A missing agent_cfg item (agent not found in agents_config)
    # resolves to UNKNOWN_RECORD, mirroring resolve_record_approval's own
    # cache_item=None contract.
    approval_resolution = resolve_record_approval(agent_cfg)
    approval_decision = approval_decide(
        approval_resolution, enforcement_mode, state.effective_at,
    )

    _emit_approval_dispatch_metric(
        mode=enforcement_mode,
        outcome='refused' if approval_decision.refused else 'proceed',
        would_block=approval_decision.would_block,
        workflow_id=workflow_id,
    )

    if approval_decision.would_block or approval_decision.refused:
        # Deterministic finding id — same tuple-hash convention the
        # authority gate's finding_id does NOT use (that one is a fresh
        # uuid4 per GovernanceFinding.create call), because THIS finding
        # must be safely re-write-attempted on a duplicate delivery
        # (SQS-style at-least-once redelivery of the same dispatch) without
        # producing two ledger rows for the same underlying refusal —
        # write_finding's existing ConditionExpression='attribute_not_exists(findingId)'
        # write-once semantics (ledger.py) already give us the "conditional
        # put" the brief asks for, for free, once the id is deterministic
        # rather than random.
        approval_finding_id = uuid.uuid5(
            uuid.NAMESPACE_URL,
            '|'.join([
                str(workflow_id),
                str(agent_use_id),
                str(agent_name),
                'record_approval',
                str(approval_resolution.registry_status),
            ]),
        ).hex
        approval_finding = GovernanceFinding(
            workflow_id=workflow_id,
            decision=(
                ArbitrationDecision.DENY
                if approval_decision.refused
                else ArbitrationDecision.PERMIT
            ),
            requesting_agent=requesting_agent_id,
            target_agent=agent_name,
            reason=approval_decision.reason or "approval_would_block",
            scope_evaluated=approval_resolution.status.value,
            finding_id=approval_finding_id,
            # CIT-566: same server-derived org as the authority finding (None
            # for an org-less orchestration). Not part of finding_id, so a
            # redelivered dispatch still hits the same write-once row.
            org_id=dispatch_org_id,
        )
        try:
            write_finding(approval_finding)
        except Exception as exc:  # noqa: BLE001 — mode-dependent handling below
            # A ConditionalCheckFailedException means this exact
            # deterministic finding_id was already written by a prior
            # (redelivered) attempt at this same dispatch — the record
            # exists, so the write's purpose is already satisfied. Treat
            # it as success rather than a write failure: log INFO and
            # fall through to proceed, in EVERY mode (including strict).
            # write_finding wraps botocore's ClientError into
            # LedgerWriteError, so inspect the wrapped cause's error code
            # rather than the outer exception type.
            cause = exc.__cause__
            cause_code = getattr(cause, 'response', {}).get('Error', {}).get('Code') if cause is not None else None
            if cause_code == 'ConditionalCheckFailedException':
                logger.info(
                    "approval-gate finding already recorded (redelivered "
                    "dispatch); dispatch proceeds: workflow_id=%s "
                    "target_agent=%s finding_id=%s",
                    workflow_id, agent_name, approval_finding_id,
                )
            elif enforcement_mode == 'strict':
                # Fail-closed per D9, same as the authority gate's own
                # write_finding call: a finding-write failure must halt
                # dispatch in strict mode rather than silently let a
                # not-approved agent through unrecorded.
                logger.error(
                    "approval-gate finding write failed in strict mode; "
                    "halting dispatch: workflow_id=%s target_agent=%s "
                    "error=%s",
                    workflow_id, agent_name, exc,
                )
                return {
                    'denied': True,
                    'reason': 'approval_finding_write_failed',
                    'detail': str(exc),
                    'workflow_id': workflow_id,
                    'target_agent': agent_name,
                    'agent_use_id': agent_use_id,
                }
            # shadow/permissive: log and proceed — the finding-write
            # failure is observability-only outside strict mode, same
            # posture as every other best-effort telemetry emitter in this
            # module.
            else:
                logger.warning(
                    "approval-gate finding write failed (mode=%s); dispatch "
                    "proceeds: workflow_id=%s target_agent=%s error=%s",
                    enforcement_mode, workflow_id, agent_name, exc,
                )

    if approval_decision.refused:
        logger.error(
            "approval dispatch refused: %s; workflow_id=%s target_agent=%s "
            "registry_status=%s",
            approval_decision.reason, workflow_id, agent_name,
            approval_resolution.registry_status,
        )
        return {
            'denied': True,
            'reason': approval_decision.reason,
            'workflow_id': workflow_id,
            'target_agent': agent_name,
            'agent_use_id': agent_use_id,
        }

    # 6. Branch on mode + decision.
    #    permissive/shadow (or the emergency bypass override): evaluate +
    #      record (already done above) + always proceed regardless of
    #      decision.
    #    strict: PERMIT -> call, DENY -> block, ESCALATE/HALT -> SNS + block.
    if bypass_override or enforcement_mode in ('permissive', 'shadow'):
        return process_agent_call(
            agents_config, orchestration, agent_name, agent_input, agent_use_id,
            supervisor_usage=supervisor_usage,
        )

    decision = finding.decision
    if decision == ArbitrationDecision.PERMIT:
        return process_agent_call(
            agents_config, orchestration, agent_name, agent_input, agent_use_id,
            supervisor_usage=supervisor_usage,
        )
    elif decision == ArbitrationDecision.DENY:
        return {
            'denied': True,
            'finding_id': finding.finding_id,
            'reason': finding.reason,
        }
    else:
        # ESCALATE or HALT — SNS notification (kept in all paths).
        _route_escalation(finding)

        # CIT-030 insertion point 2 / CIT-032: when APPROVAL_GATE_ENABLED is on
        # and the decision is ESCALATE, park the orchestration as
        # awaiting_approval instead of terminating. The wait record lives on
        # the orchestration row (scope 'orchestration'); a human decision comes
        # back as an orchestration.resume.requested event and is applied by
        # resume_escalated_orchestration(); the supervisor watchdog expires an
        # undecided request. The SNS notification above stays in place
        # regardless of the gate.
        approval_gate_on = (
            os.environ.get('APPROVAL_GATE_ENABLED', '') == 'true'
            and decision == ArbitrationDecision.ESCALATE
        )
        if approval_gate_on:
            escalated_call = build_escalation_call(
                tool_use_id=agent_use_id,
                agent=agent_name,
                tool_input=agent_input,
                finding_id=finding.finding_id,
                reason=finding.reason,
            )
            open_request = orchestration.get('approvalRequest')
            first_park = not (
                orchestration.get('status') == 'awaiting_approval'
                and isinstance(open_request, dict)
                and open_request.get('scope') == ORCHESTRATION_SCOPE
                and open_request.get('decision') is None
            )
            if first_park:
                # One request per turn holds every escalated call; one decision
                # covers them all (CIT-031's rule for held tool calls).
                orchestration['status'] = 'awaiting_approval'
                orchestration['approvalRequest'] = build_orchestration_escalation_request(
                    calls=[escalated_call],
                    requested_by=requesting_agent_id,
                    wait_seconds=clamp_wait_seconds(
                        os.environ.get('APPROVAL_TIMEOUT_SECONDS')
                    ),
                    org_id=dispatch_org_id,
                    app_id=app_id,
                )
            elif not append_escalation_call(open_request, escalated_call):
                # The request is full. Fail closed: this call is refused, not
                # dispatched and not left without an answer.
                return {
                    'denied': True,
                    'finding_id': finding.finding_id,
                    'reason': 'escalation_capacity_exceeded',
                }
            save_orchestration(orchestration)

            if first_park:
                _emit_supervisor_approval_metric(METRIC_SUPERVISOR_APPROVAL_PARKED)
                # Emit execution.paused event (mirrors stepRunner/executor.py's
                # pattern: detail carries the id + requestType). orgId is
                # additive: every supervisor emission carries the tenant.
                if EVENT_BUS_NAME:
                    paused_detail = {
                        'orchestrationId': workflow_id,
                        'requestType': 'escalation',
                        'findingId': finding.finding_id,
                        'reason': finding.reason,
                        'expiresAt': orchestration['approvalRequest'].get('expiresAt'),
                    }
                    if dispatch_org_id:
                        paused_detail['orgId'] = dispatch_org_id
                    if orchestration.get('runId'):
                        paused_detail['runId'] = orchestration['runId']
                    try:
                        events_client.put_events(
                            Entries=[{
                                'Source': SUPERVISOR_RESPONSE_SOURCE,
                                'DetailType': 'execution.paused',
                                'Detail': json.dumps(paused_detail, default=str),
                                'EventBusName': EVENT_BUS_NAME,
                            }],
                        )
                    except Exception as exc:
                        logger.error(
                            'execution.paused event emit failed for %s: %s',
                            workflow_id, exc,
                        )

            # The escalation finding was already written at step 5 above.
            return {
                'escalated': True,
                'awaiting': True,
                'finding_id': finding.finding_id,
                'tool_use_id': agent_use_id,
                'reason': 'awaiting_approval:escalation',
            }

        # Gate off (or HALT) — terminal, byte-identical to pre-feature.
        return {
            'escalated': True,
            'finding_id': finding.finding_id,
            'reason': finding.reason,
        }


def _route_escalation(finding) -> None:
    """Publish an SNS escalation notification. No-op if topic unset."""
    if not ESCALATION_TOPIC_ARN:
        logger.info(
            'ESCALATION_TOPIC_ARN unset; skipping SNS publish for finding %s',
            finding.finding_id,
        )
        return
    subject = f'Governance Escalation: {finding.reason}'[:100]
    message = json.dumps({
        'finding_id': finding.finding_id,
        'reason': finding.reason,
        'decision': finding.decision.value if hasattr(finding.decision, 'value') else str(finding.decision),
        'workflow_id': getattr(finding, 'workflow_id', None),
    })
    try:
        _get_sns().publish(
            TopicArn=ESCALATION_TOPIC_ARN,
            Subject=subject,
            Message=message,
        )
    except Exception as e:
        # Escalation SNS failure must NOT break the dispatch return.
        logger.error(
            'Failed to publish escalation SNS for %s: %s',
            finding.finding_id,
            e,
        )


_FABRICATOR_AGENT_NAME = 'fabricator'
_FABRICATOR_UNTRUSTED_INPUT_KEYS = frozenset({
    'projectId', 'project_id', 'agentId', 'recordId', 'agent_id', 'grandfathered',
})


def _queue_url_for_agent(agent_name):
    """The SQS queue the Supervisor sends ``agent_name``'s call to (CIT-772).

    The server decides, never the agent's own config: an architect writes that
    config, so its ``action.target`` is untrusted. The system ``fabricator``
    agent goes to ``FABRICATOR_QUEUE_URL``; every other agent goes to
    ``WORKER_QUEUE_URL``. Read at call time. Returns ``None`` when the needed
    variable is unset or empty, and the caller refuses the dispatch.
    """
    name = 'FABRICATOR_QUEUE_URL' if agent_name == _FABRICATOR_AGENT_NAME else 'WORKER_QUEUE_URL'
    return os.environ.get(name) or None


def process_agent_call(agents_config, orchestration, agent_name, agent_input, agent_use_id, *, supervisor_usage=None):
    agent_config = next(
        (agent for agent in agents_config['agents'] if agent['name'] == agent_name), None)

    if agent_config is None:
        print(f"Agent {agent_name} not found in configuration.")
        return

    # Wave-2a tenancy (finding 87a171ad, branch fix/chatter-tenancy):
    # fail closed. `handler()` already refuses task.request dispatch
    # without detail.orgId before an orchestration row is ever created, so
    # in production this orchestration dict always carries a non-empty
    # orgId by the time process_agent_call runs. This is still enforced
    # here, one level down, so a caller of process_agent_call can never
    # dispatch to the worker queue or emit chatter for an org-less
    # orchestration — never silently proceed org-less.
    org_id = orchestration.get('orgId')
    if not isinstance(org_id, str) or not org_id:
        logger.error(
            "process_agent_call refused: orchestration %r carries no "
            "orgId — refusing worker dispatch and chatter emission for "
            "agent %r (no tenancy on this dispatch).",
            orchestration.get("orchestrationId"),
            agent_name,
        )
        return

    action = agent_config["action"]
    action_type = action["type"]
    target = action["target"]
    if action_type == "sqs":
        # CIT-772: the queue comes from the server, not from the agent's own
        # config. Fail closed when it is not configured.
        queue = _queue_url_for_agent(agent_name)
        if queue is None:
            logger.error(
                "process_agent_call refused: no dispatch queue is configured "
                "for agent %r (orchestration %r); nothing was sent.",
                agent_name,
                orchestration.get("orchestrationId"),
            )
            return
        if target != queue:
            logger.warning(
                "agent %r config action.target does not match the server's "
                "dispatch queue; using the server's queue (config target %.200r).",
                agent_name,
                target,
            )
        target = queue

    # CIT-681: the fabricator reads a Project id (and ``grandfathered``) from
    # agent_input. The model writes this input, so for the fabricator it must
    # not be able to supply them: a Supervisor fabrication carries no Project.
    # CIT-772: strip by destination too, so the keys never reach the
    # fabricator queue whatever the agent is called.
    _fabricator_queue = os.environ.get('FABRICATOR_QUEUE_URL')
    _to_fabricator = agent_name == _FABRICATOR_AGENT_NAME or (
        action_type == "sqs" and bool(_fabricator_queue) and target == _fabricator_queue
    )
    if _to_fabricator and isinstance(agent_input, dict):
        agent_input = {
            k: v for k, v in agent_input.items()
            if k not in _FABRICATOR_UNTRUSTED_INPUT_KEYS
        }
    payload = {
        "agent_input": agent_input,
        "orchestration_id": orchestration["orchestrationId"],
        "agent_use_id": agent_use_id,
        "node": agent_name,
        "orgId": org_id
    }

    # CIT-868: name the record the gates evaluated. ``agent_config`` is the
    # first entry with this name, the same entry ``governed_process_agent_call``
    # gates (release pointer, record approval), and its ``agentId`` is the row's
    # own id (CIT-797). The worker loads by ``node`` (the name, which is the
    # agent author's own text) and refuses a record whose id differs. Omitted
    # when the row carries no id, so a dispatch the worker cannot compare is
    # one it logs and runs (mixed deploy), never one with a made-up id.
    _gated_record_id = agent_config.get('agentId')
    if isinstance(_gated_record_id, str) and _gated_record_id:
        payload['agentRecordId'] = _gated_record_id

    # Additive: stamp the supervisor's own Converse-call usage record on the
    # dispatch payload when one was captured. Omitted entirely (not a null
    # key) when the caller didn't supply one — keeps the payload unchanged
    # for existing callers/tests.
    if supervisor_usage is not None:
        payload['supervisorUsage'] = supervisor_usage

    # CIT-102 Pass B: thread the eval-run frozen-contract keys onto the
    # worker dispatch payload, read off the orchestration row (see
    # create_orchestration). Omitted entirely (not null keys) when absent
    # — byte-identical payload for every non-eval dispatch (the
    # additive-contract guarantee). forbiddenTools rides here so the
    # worker's GovernedToolHandler can ADD it to (never replace) the
    # static DENIED_TOOLS deny set.
    _eval_run_id = orchestration.get('evalRunId')
    if isinstance(_eval_run_id, str) and _eval_run_id:
        payload['evalRunId'] = _eval_run_id
    if orchestration.get('evalContext'):
        payload['evalContext'] = True
    _forbidden_tools = orchestration.get('forbiddenTools')
    if isinstance(_forbidden_tools, list) and _forbidden_tools:
        payload['forbiddenTools'] = _forbidden_tools

    # Activate the per-agent modelOverride binding: resolve the configured
    # model key to a concrete inference-profile id and forward it in the
    # dispatch payload so the worker can set MODEL_OVERRIDE. Dormant no-op
    # unless a binding sets modelOverride AND it resolves against the catalog;
    # any failure is swallowed so dispatch is never broken.
    if agent_config.get('modelOverride'):
        try:
            from model_config_loader import resolve_agent_override
            _resolved = resolve_agent_override(agent_config['modelOverride'], _REGION)
            if _resolved:
                payload['modelOverride'] = _resolved
        except Exception as e:
            logger.warning(
                "modelOverride resolution failed for agent '%s' "
                "(override key '%s', region '%s'): %s",
                agent_name,
                agent_config['modelOverride'],
                _REGION,
                str(e),
            )

    # Never log the payload: it carries the model's tool input.
    print(json.dumps({
        'level': 'INFO',
        'component': 'Supervisor',
        'action': 'dispatch',
        'orchestrationId': orchestration.get('orchestrationId'),
        'agent': agent_name,
        'actionType': action_type,
        'target': target,
        'payloadChars': len(json.dumps(payload, default=str)),
    }))

    # Publish to EventBridge for chatter visibility
    if EVENT_BUS_NAME:
        try:
            events_client.put_events(
                Entries=[
                    {
                        'Source': SUPERVISOR_RESPONSE_SOURCE,
                        'DetailType': 'chatter',
                        'Detail': json.dumps({
                            'action': 'agent_call',
                            'agent_name': agent_name,
                            'agent_input': agent_input,
                            'orchestration_id': orchestration["orchestrationId"],
                            'agent_use_id': agent_use_id,
                            'target': target,
                            'timestamp': time.time(),
                            'orgId': org_id
                        }, default=str),
                        'EventBusName': EVENT_BUS_NAME
                    }
                ]
            )
            print(f"Published supervisor message to EventBridge")
        except Exception as e:
            print(f"Error publishing to EventBridge: {e}")

    if action_type == "sqs":
        response = sqs.send_message(
            QueueUrl=target,
            MessageBody=json.dumps(payload)
        )
        print(f"SQS send_message MessageId: {response.get('MessageId')}")
        return response


def _denial_from_result(result, agent_name, tool_use_id):
    """Normalise a governed_process_agent_call refusal into a record.

    Returns None when ``result`` is not a refusal. A refusal is a denial
    (``denied``) or a terminal escalation (``escalated`` without ``awaiting``:
    a halt decision, or an ESCALATE with the approval gate off), which nobody
    can decide and which must not be counted as dispatched. An ``awaiting``
    escalation is not a refusal: the call is parked and waits for a human
    (CIT-032). ``findingId`` is omitted (not None) when the refusal carried no
    ledger finding (governance package unavailable, release / approval
    refusals).
    """
    if not isinstance(result, dict):
        return None
    if result.get('denied'):
        reason = result.get('reason') or 'denied'
    elif result.get('escalated') and not result.get('awaiting'):
        reason = result.get('reason') or 'escalated'
    else:
        return None
    denial = {
        'toolUseId': tool_use_id,
        'agent': agent_name,
        'reason': reason,
    }
    if result.get('finding_id'):
        denial['findingId'] = result['finding_id']
    return denial


def _public_denials(denials):
    """Denials as published to callers (no toolUseId)."""
    return [{k: v for k, v in d.items() if k != 'toolUseId'} for d in denials]


def _emit_denial_feedback(orchestration, denial):
    """Publish a 'supervisor.feedback' chatter event for one denied dispatch.

    Best effort, and fail closed on tenancy like every other supervisor
    emission: no orgId, no event.
    """
    org_id = orchestration.get('orgId')
    if not EVENT_BUS_NAME:
        return
    if not isinstance(org_id, str) or not org_id:
        logger.error(
            "supervisor.feedback emission refused: orchestration %r carries "
            "no orgId — refusing to publish chatter without tenancy.",
            orchestration.get("orchestrationId"),
        )
        return
    detail = {
        'action': 'dispatch_denied',
        'agent_name': denial['agent'],
        'reason': denial['reason'],
        'message': (
            f"Agent '{denial['agent']}' was denied by governance: "
            f"{denial['reason']}"
        ),
        'orchestration_id': orchestration["orchestrationId"],
        'timestamp': time.time(),
        'orgId': org_id,
    }
    if denial.get('findingId'):
        detail['findingId'] = denial['findingId']
    try:
        events_client.put_events(
            Entries=[{
                'Source': SUPERVISOR_RESPONSE_SOURCE,
                'DetailType': 'supervisor.feedback',
                'Detail': json.dumps(detail, default=str),
                'EventBusName': EVENT_BUS_NAME,
            }]
        )
    except Exception:
        logger.exception(
            "could not publish denial feedback for orchestration %s",
            orchestration.get('orchestrationId', 'unknown'),
        )


def _report_governance_denials(orchestration, denials):
    """End the task: nothing was dispatched, so no worker will ever resume it.

    Records the orchestration as 'denied' and publishes a task.response with
    status 'denied'. Best effort on both legs, like
    ``_report_orchestration_failure``: a failure while reporting is logged
    and never raised.
    """
    orchestration['status'] = 'denied'
    orchestration['deniedAt'] = int(time.time())
    _emit_supervisor_rounds(orchestration)
    try:
        save_orchestration(orchestration=orchestration)
    except Exception:
        logger.exception(
            "could not persist denied orchestration %s",
            orchestration.get('orchestrationId', 'unknown'),
        )

    first = denials[0]
    message = "Task denied by governance: " + "; ".join(
        f"agent '{d['agent']}' ({d['reason']}"
        + (f", finding {d['findingId']}" if d.get('findingId') else "")
        + ")"
        for d in denials
    )
    extra_detail = {
        'reason': first['reason'],
        'denials': _public_denials(denials),
    }
    if first.get('findingId'):
        extra_detail['findingId'] = first['findingId']
    try:
        send_response(
            message,
            callback=orchestration.get('callback'),
            org_id=orchestration.get('orgId'),
            status='denied',
            orchestration_id=orchestration.get('orchestrationId'),
            run_id=orchestration.get('runId'),
            extra_detail=extra_detail,
        )
    except Exception:
        logger.exception(
            "could not publish denial response for orchestration %s",
            orchestration.get('orchestrationId', 'unknown'),
        )


def invoke_agents_from_conversation(orchestration, agents_config, app_id=None, supervisor_usage=None):
    agent_ids = []
    denials = []
    output_message = orchestration["conversation"][-1]
    text_response = None

    # Counts only: the model message carries tool input and text.
    print(f'Invoking agents from a model message with '
          f'{len(output_message.get("content", []))} content blocks')

    # CIT-632: bound the fan-out of one round BEFORE anything is dispatched, so
    # a refused round sends nothing.
    requested = sum(
        1 for content in output_message.get('content', []) if 'toolUse' in content
    )
    max_dispatches = _env_positive_int(
        'SUPERVISOR_MAX_DISPATCHES_PER_ROUND', DEFAULT_SUPERVISOR_MAX_DISPATCHES_PER_ROUND,
    )
    if requested > max_dispatches:
        raise SupervisorCapExceeded(
            REASON_DISPATCH_CAP_EXCEEDED,
            f"{REASON_DISPATCH_CAP_EXCEEDED}: the model requested {requested} agent "
            f"calls in one round, over the {max_dispatches} allowed "
            f"(SUPERVISOR_MAX_DISPATCHES_PER_ROUND)",
        )

    for content in output_message.get('content', []):
        if 'toolUse' in content:
            tool_use = content['toolUse']
            print(f"Found toolUse: name={_log_name(tool_use.get('name'))} "
                  f"id={_log_name(tool_use.get('toolUseId'))}")
            # The tool name sent to Bedrock may be a sanitised agent name.
            agent_name = resolve_agent_name(agents_config, tool_use['name'])
            result = governed_process_agent_call(
                agents_config,
                orchestration,
                agent_name,
                tool_use['input'],
                tool_use['toolUseId'],
                app_id=app_id if app_id is not None else orchestration.get('app_id'),
                supervisor_usage=supervisor_usage,
            )
            denial = _denial_from_result(result, agent_name, tool_use['toolUseId'])
            print(f"Agent call finished: agent={_log_name(agent_name)} "
                  f"denied={denial is not None}")
            if denial is not None:
                # A denied agent is never dispatched, so it must not be
                # tracked: the resume waits for every tracked node to complete.
                denials.append(denial)
                _emit_denial_feedback(orchestration, denial)
            else:
                # A parked (awaiting) call is tracked, so the round cannot close
                # until a human decides, but nothing was sent for it.
                agent_ids.append(agent_name)
        elif 'text' in content:
            text_response = content['text']
            print(f"Text response from model: {len(text_response)} chars")

    print(f'Total agents invoked: {len(agent_ids)}')
    print(f'Agent IDs: {agent_ids}')

    if denials:
        orchestration['denials'] = (orchestration.get('denials') or []) + denials

    if len(agent_ids) > 0:
        if denials:
            # Other agents were dispatched: the conversation resumes when they
            # complete, and the denial is fed back to the model then.
            orchestration['pendingDenials'] = denials
        request_id = create_workflow_tracking_record(
            agent_ids, orchestration_id=orchestration.get('orchestrationId'),
        )
        orchestration["request_id"] = request_id
        print(f'Created workflow tracking with request_id: {request_id}')
    elif denials:
        print('Every requested agent was denied by governance; ending the task')
        _report_governance_denials(orchestration, orchestration['denials'])
    else:
        print('No agents were invoked - model may have responded with text only')
        _emit_supervisor_rounds(orchestration)
        
        # Send final response to callback if orchestration is complete
        callback_info = orchestration.get('callback')
        org_id = orchestration.get('orgId')
        if text_response and callback_info:
            print(f"Orchestration complete, sending response to callback")
            earlier_denials = orchestration.get('denials')
            send_response(
                text_response, callback=callback_info, org_id=org_id,
                extra_detail=(
                    {'denials': _public_denials(earlier_denials)}
                    if earlier_denials else None
                ),
            )
        
        # Publish supervisor feedback to EventBridge for chatter visibility.
        # Wave-2a tenancy (finding 87a171ad): fail closed — never emit
        # chatter without orgId. An org-less orchestration row skips this
        # emission entirely rather than publishing untenanted feedback.
        if EVENT_BUS_NAME and text_response:
            if not isinstance(org_id, str) or not org_id:
                logger.error(
                    "supervisor.feedback emission refused: orchestration "
                    "%r carries no orgId — refusing to publish chatter "
                    "without tenancy.",
                    orchestration.get("orchestrationId"),
                )
            else:
                try:
                    events_client.put_events(
                        Entries=[
                            {
                                'Source': SUPERVISOR_RESPONSE_SOURCE,
                                'DetailType': 'supervisor.feedback',
                                'Detail': json.dumps({
                                    'action': 'direct_response',
                                    'message': text_response,
                                    'orchestration_id': orchestration["orchestrationId"],
                                    'timestamp': time.time(),
                                    'orgId': org_id
                                }, default=str),
                                'EventBusName': EVENT_BUS_NAME
                            }
                        ]
                    )
                    print(f"Published supervisor feedback to EventBridge")
                except Exception as e:
                    print(f"Error publishing supervisor feedback to EventBridge: {e}")


def update_orchestration_with_results(results, orchestration):
    tool_results = []
    data_to_save = results['Attributes']['data']

    for key in data_to_save:
        data = data_to_save[key]
        tool_result = {
            "toolResult": {
                "toolUseId": data['agent_use_id'],
                "content": [{"json": {'data': _bound_tool_result_data(data['data'])}}],
            }
        }
        tool_results.append(tool_result)

    # Every toolUse in the assistant message needs a toolResult in the next
    # user message, so a dispatch the governance gate denied is answered with
    # an error result the model can read and explain to the user. Consumed
    # once: the cumulative record stays on orchestration['denials'].
    for denial in orchestration.pop('pendingDenials', None) or []:
        payload = {
            'error': 'governance_denied',
            'agent': denial.get('agent'),
            'reason': denial.get('reason'),
        }
        if denial.get('findingId'):
            payload['findingId'] = denial['findingId']
        tool_results.append({
            "toolResult": {
                "toolUseId": denial['toolUseId'],
                "content": [{"json": payload}],
                "status": "error",
            }
        })

    orchestration["conversation"].append({
        "role": "user",
        "content": tool_results
    })


def orchestrate(initial_message=None, orchestration=None, callback=None, app_id=None, run_id=None,
                 org_id=None, eval_run_id=None, eval_context=None, forbidden_tools=None):
    if orchestration is None:
        # Pass 1, decision f1cbd5ef: forward the server-minted run_id (read
        # from the inbound task.request detail by handler(), or None for
        # not-yet-updated callers/fallback paths) onto the orchestration
        # row. Additive/nullable — create_orchestration already treats
        # run_id=None as "omit the runId key", so this is byte-identical
        # to the pre-runId shape when run_id is None.
        #
        # org_id (finding 87a171ad): forwarded the same additive way.
        # handler()'s task.request branch already REQUIRES a non-empty
        # org_id before orchestrate() is ever reached — this function
        # itself stays a pure pass-through so other callers (e.g. the
        # task.completion resume branch, which never calls this
        # constructor at all) are unaffected.
        #
        # CIT-102 Pass B: eval_run_id/eval_context/forbidden_tools are the
        # same additive, absent-tolerant forwarding for the frozen eval
        # contract (detail.evalRunId/evalContext/forbiddenTools).
        orchestration = create_orchestration(
            conversation=[{
                "role": "user",
                "content": [{"text": initial_message}],
            }],
            callback=callback,
            run_id=run_id,
            org_id=org_id,
            eval_run_id=eval_run_id,
            eval_context=eval_context,
            forbidden_tools=forbidden_tools,
        )

    try:
        _run_orchestration(orchestration, app_id)
    except SupervisorCapExceeded as exc:
        # A cap is a deliberate end, not a crash: tell the caller and stop.
        # Raising would only make Lambda redeliver an event that is already
        # claimed.
        _report_orchestration_failure(orchestration, exc)
    except Exception as exc:
        _report_orchestration_failure(orchestration, exc)
        # Re-raise so the invocation still counts as an error, but with a
        # bounded exception: the Lambda runtime writes an unhandled exception
        # to the log group in full, and a Bedrock error can quote the request
        # (CIT-717). ``from None`` keeps the original text out of the chain.
        raise RuntimeError(
            f"{type(exc).__name__}: {str(exc)[:FAILURE_MESSAGE_MAX_CHARS]}"
        ) from None


# Loop bounds (CIT-632). Every task.completion re-runs Converse on the growing
# conversation and dispatches again while the model emits toolUse, so injected
# agent output could keep an orchestration going. These caps end it. All three
# are read from the environment at call time, so a deployment tunes them with
# no code change; an unset, non-numeric or non-positive value uses the default.
DEFAULT_SUPERVISOR_MAX_ROUNDS = 25
DEFAULT_SUPERVISOR_MAX_DISPATCHES_PER_ROUND = 16
DEFAULT_SUPERVISOR_TOOL_RESULT_MAX_CHARS = 16000

REASON_ROUND_CAP_EXCEEDED = 'round_cap_exceeded'
REASON_DISPATCH_CAP_EXCEEDED = 'dispatch_cap_exceeded'


def _env_positive_int(name, default):
    """A positive integer from the environment, read now; ``default`` on any
    unset, malformed or non-positive value."""
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        value = int(str(raw).strip())
    except ValueError:
        logger.warning('%s=%r is not an integer; using %d', name, raw, default)
        return default
    if value < 1:
        logger.warning('%s=%r is not positive; using %d', name, raw, default)
        return default
    return value


class SupervisorCapExceeded(Exception):
    """An orchestration hit a round or dispatch cap (CIT-632).

    A deliberate, terminal outcome: ``orchestrate`` reports it through
    ``_report_orchestration_failure`` and does not re-raise it, so the Lambda
    invocation succeeds and nothing is redelivered.
    """

    def __init__(self, reason, message):
        self.reason = reason
        super().__init__(message)


def _bound_tool_result_data(value):
    """Bound one worker result fed back to the model (CIT-632).

    ``value`` is returned unchanged when its text form fits in
    ``SUPERVISOR_TOOL_RESULT_MAX_CHARS``. Otherwise the text is cut to that
    size and ends with a marker that states how much was omitted.
    """
    limit = _env_positive_int(
        'SUPERVISOR_TOOL_RESULT_MAX_CHARS', DEFAULT_SUPERVISOR_TOOL_RESULT_MAX_CHARS,
    )
    text = value if isinstance(value, str) else json.dumps(value, default=str)
    if len(text) <= limit:
        return value
    omitted = len(text) - limit
    return f"{text[:limit]}\n[truncated: {omitted} of {len(text)} characters omitted]"


def _round_count(orchestration):
    try:
        return int(orchestration.get('roundCount') or 0)
    except (TypeError, ValueError):
        return 0


def _emit_supervisor_rounds(orchestration):
    """SupervisorRounds: the rounds one orchestration used, emitted when it ends.

    Best effort and never raises, so a telemetry failure cannot change the
    outcome.
    """
    try:
        _emit_supervisor_approval_metric(
            METRIC_SUPERVISOR_ROUNDS, float(_round_count(orchestration)),
        )
    except Exception as exc:  # noqa: BLE001 — telemetry must never raise
        logger.warning('SupervisorRounds metric emit failed: %s', exc)


# Cap on the error text echoed to the caller and persisted on the row, so a
# huge exception message can neither bloat the EventBridge entry (256 KB
# limit) nor the DynamoDB item.
FAILURE_MESSAGE_MAX_CHARS = 500


LOG_NAME_MAX_CHARS = 64
LOG_TOOL_NAMES_MAX = 20


def _log_name(value):
    """A short identifier for a log line: tool, agent or event name, never text.

    The model chooses tool names, so the value is cut to ``LOG_NAME_MAX_CHARS``
    and control characters are dropped.
    """
    if not isinstance(value, str):
        return ''
    return ''.join(ch for ch in value[:LOG_NAME_MAX_CHARS] if ch.isprintable())


def _tool_names_in(messages):
    names = []
    for message in messages:
        for block in message.get('content') or []:
            tool_use = block.get('toolUse') if isinstance(block, dict) else None
            if isinstance(tool_use, dict):
                name = _log_name(tool_use.get('name'))
                if name and name not in names:
                    names.append(name)
    return sorted(names)[:LOG_TOOL_NAMES_MAX]


def _conversation_stats(conversation):
    """Metadata of a conversation for the log: counts, roles and tool names.

    Never returns message text, tool input or tool output (CIT-717).
    """
    roles = {}
    for message in conversation:
        role = _log_name(message.get('role')) or 'unknown'
        roles[role] = roles.get(role, 0) + 1
    return {
        'messageCount': len(conversation),
        'totalChars': len(json.dumps(conversation, default=str)),
        'roles': roles,
        'toolNames': _tool_names_in(conversation),
    }


def _message_stats(message):
    """Metadata of one model message for the log: block counts and text length."""
    content = message.get('content') or []
    texts = [b['text'] for b in content if isinstance(b, dict) and isinstance(b.get('text'), str)]
    return {
        'textBlocks': len(texts),
        'textChars': sum(len(t) for t in texts),
        'toolNames': _tool_names_in([message]),
    }


def _report_orchestration_failure(orchestration, exc):
    """Tell the caller an orchestration failed and record it on the row.

    Best effort on both legs: a failure while reporting must never mask the
    original exception, which the caller of this function re-raises so the
    Lambda invocation still counts as an error.

    The idempotency claim taken in ``handler()`` is deliberately NOT released
    here. A failure can happen after some agents were already dispatched
    (partial dispatch), so letting the redelivered event re-run the whole
    orchestration could double-dispatch work. The caller learns of the
    failure through the 'failed' task.response and resubmits if it wants to.
    """
    error = {
        'type': type(exc).__name__,
        'message': str(exc)[:FAILURE_MESSAGE_MAX_CHARS],
    }
    reason = getattr(exc, 'reason', None)
    if isinstance(exc, SupervisorCapExceeded) and isinstance(reason, str):
        error['reason'] = reason
    logger.error(
        "orchestration %s failed: %s: %s",
        orchestration.get('orchestrationId', 'unknown'),
        error['type'], error['message'],
    )
    # The traceback frames only: ``exc_info=exc`` would also write the full,
    # untruncated exception text, which a model-facing error can echo input into.
    logger.error(
        "orchestration %s failed at:\n%s",
        orchestration.get('orchestrationId', 'unknown'),
        ''.join(traceback.format_tb(exc.__traceback__)),
    )

    orchestration['status'] = 'failed'
    orchestration['error'] = error
    orchestration['failedAt'] = int(time.time())
    _emit_supervisor_rounds(orchestration)
    try:
        save_orchestration(orchestration=orchestration)
    except Exception:
        logger.exception(
            "could not persist failed orchestration %s",
            orchestration.get('orchestrationId', 'unknown'),
        )

    try:
        send_response(
            f"Task failed: {error['type']}: {error['message']}",
            callback=orchestration.get('callback'),
            org_id=orchestration.get('orgId'),
            status='failed',
            error=error,
            orchestration_id=orchestration.get('orchestrationId'),
            run_id=orchestration.get('runId'),
        )
    except Exception:
        logger.exception(
            "could not publish failure response for orchestration %s",
            orchestration.get('orchestrationId', 'unknown'),
        )


def _run_orchestration(orchestration, app_id=None):
    if app_id is not None:
        agent_configs = load_app_scoped_agents(app_id)
    else:
        agent_configs = load_config_from_dynamodb(
            org_id=orchestration.get('orgId') if orchestration else None,
        )
    print(f"Agent configs loaded: {len(agent_configs.get('agents') or [])} agents")

    # Check if there are any active agents
    if not agent_configs.get('agents') or len(agent_configs['agents']) == 0:
        # Send response back to requester that there are no active agents
        print("No active agents configured")
        callback_info = orchestration.get('callback')
        send_response("No active agents configured", callback=callback_info, org_id=orchestration.get('orgId'))
        return
    
    skipped_specs = []
    agent_specs = create_agent_specs(agent_configs, skipped=skipped_specs)
    print(f"Agent specs created: {len(agent_specs)} specs")
    if not agent_specs:
        # Every active agent failed tool-spec validation (each already logged
        # as a WARN). Converse rejects an empty toolConfig, so do not call it.
        print(json.dumps({
            'level': 'WARN',
            'component': 'Supervisor',
            'action': 'no_valid_tool_specs',
            'skippedAgents': len(skipped_specs),
        }))
        send_response(
            "No usable agents configured",
            callback=orchestration.get('callback'),
            org_id=orchestration.get('orgId'),
        )
        return
    # CIT-632: count the round BEFORE Converse and refuse a round over the cap.
    # The counter lives on the row, so it survives task.completion re-entry and
    # the escalation resume path, which both reach this function. No Converse
    # call and no dispatch happen for a refused round.
    max_rounds = _env_positive_int('SUPERVISOR_MAX_ROUNDS', DEFAULT_SUPERVISOR_MAX_ROUNDS)
    rounds_used = _round_count(orchestration)
    if rounds_used >= max_rounds:
        raise SupervisorCapExceeded(
            REASON_ROUND_CAP_EXCEEDED,
            f"{REASON_ROUND_CAP_EXCEEDED}: the orchestration used its {max_rounds} "
            f"allowed rounds (SUPERVISOR_MAX_ROUNDS)",
        )
    orchestration['roundCount'] = rounds_used + 1

    # CIT-717: metadata only. The conversation holds user text, tool output and
    # model output, so none of it is written to the log.
    print(json.dumps({
        'level': 'INFO',
        'component': 'Supervisor',
        'action': 'bedrock_call',
        'orchestrationId': orchestration.get('orchestrationId'),
        'round': orchestration['roundCount'],
        **_conversation_stats(orchestration['conversation']),
    }))

    _converse_start = time.perf_counter()
    response = bedrock_circuit_breaker.call(
        bedrock.converse,
        modelId=MODEL_ID,
        messages=orchestration["conversation"],
        system=SYSTEM_PROMPT,
        inferenceConfig={
            "maxTokens": 2048,
        },
        toolConfig={
            "tools": agent_specs,
            # Allow model to automatically select tools
            "toolChoice": {"auto": {}}
        }
    )
    _converse_latency_ms = int((time.perf_counter() - _converse_start) * 1000)

    print(json.dumps({
        'level': 'INFO',
        'component': 'Supervisor',
        'action': 'bedrock_response',
        'orchestrationId': orchestration.get('orchestrationId'),
        'round': orchestration['roundCount'],
        'latencyMs': _converse_latency_ms,
        'stopReason': _log_name(response.get('stopReason')),
        **_message_stats(response['output']['message']),
    }))

    orchestration["conversation"].append(response['output']['message'])

    # Capture this Converse call's usage as a source='supervisor' record.
    # extract_converse_usage degrades to (0, 0, None) on a missing/malformed
    # usage block rather than raising, so a provider response that omits
    # usage still lets orchestration proceed — just logged as a WARN.
    input_tokens, output_tokens, total_tokens = extract_converse_usage(response)
    if 'usage' not in response:
        logger.warning(
            'Bedrock Converse response for orchestration %s carried no '
            'usage block; recording a zeroed supervisor usage record.',
            orchestration.get('orchestrationId', 'unknown'),
        )
    supervisor_usage = build_usage_record(
        model_id=MODEL_ID,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        latency_ms=_converse_latency_ms,
        call_index=0,
        source='supervisor',
        total_tokens=total_tokens,
        bedrock_request_id=extract_request_id(response),
    )

    invoke_agents_from_conversation(
        orchestration, agent_configs, app_id=app_id, supervisor_usage=supervisor_usage
    )

    save_orchestration(orchestration=orchestration)

def send_response(message, callback=None, org_id=None, *, status=None, error=None,
                  orchestration_id=None, run_id=None, extra_detail=None):
    """Send response to the default event bus or to a specific callback address.

    Security (finding 87a171ad, items g/h): every event this function emits
    is pinned to the platform bus (EVENT_BUS_NAME), the reserved
    SUPERVISOR_RESPONSE_SOURCE, and DetailType 'task.response' —
    caller-supplied callback.eventBusName / source / detailType are never
    honored. This makes it impossible for a callback to forge a Source of
    'task.request' (the Supervisor's own dispatch-trigger rule) or target
    an arbitrary event bus. Only the 'eventbridge' callback type is
    supported; any other type (including the removed 'sqs') logs and
    no-ops.

    Wave-2a tenancy (finding 87a171ad, branch fix/chatter-tenancy):
    ``org_id`` is the orchestration row's server-derived orgId, threaded in
    by every call site. Fail closed — never emit chatter without orgId: an
    absent/empty org_id skips the EventBridge put entirely (both the
    default-bus and 'eventbridge' callback branches), logged at error
    level, rather than publishing an org-less task.response.

    ``status`` / ``error`` / ``orchestration_id`` / ``run_id`` are additive
    and omitted from the event Detail when not given, so the success-path
    shape is unchanged. A failure report passes status='failed' and an
    ``error`` dict ({'type', 'message'}).

    ``extra_detail`` is an additive dict merged into the Detail after the
    keys above (a governance denial passes reason / findingId / denials).
    It can never override the reserved keys set by this function.
    """

    if not isinstance(org_id, str) or not org_id:
        logger.error(
            "send_response refused: no orgId on this response — refusing "
            "to publish task.response without tenancy. messageChars=%d "
            "callbackType=%r.",
            len(message) if isinstance(message, (str, list, dict)) else 0,
            callback.get('type') if isinstance(callback, dict) else None,
        )
        return

    extra = {}
    if status:
        extra['status'] = status
    if error:
        extra['error'] = error
    if orchestration_id:
        extra['orchestrationId'] = orchestration_id
    if run_id:
        extra['runId'] = run_id
    if extra_detail:
        for key, value in extra_detail.items():
            extra.setdefault(key, value)

    # If no callback specified, send to default event bus
    if not callback:
        if not EVENT_BUS_NAME:
            print("EVENT_BUS_NAME not configured and no callback provided")
            return
        
        try:
            events_client.put_events(
                Entries=[
                    {
                        'Source': SUPERVISOR_RESPONSE_SOURCE,
                        'DetailType': 'task.response',
                        'Detail': json.dumps({
                            'message': message,
                            'timestamp': time.time(),
                            'orgId': org_id,
                            **extra
                        }, default=str),
                        'EventBusName': EVENT_BUS_NAME
                    }
                ]
            )
            print("Published task response to EventBridge")
        except Exception as e:
            print(f"Error publishing task response to EventBridge: {e}")
        return
    
    # Handle callback-specific routing
    callback_type = callback.get('type')
    
    if callback_type == 'eventbridge':
        try:
            if not EVENT_BUS_NAME:
                print("EVENT_BUS_NAME not configured; cannot send eventbridge callback")
                return

            events_client.put_events(
                Entries=[
                    {
                        'Source': SUPERVISOR_RESPONSE_SOURCE,
                        'DetailType': 'task.response',
                        'Detail': json.dumps({
                            'message': message,
                            'timestamp': time.time(),
                            'callback': callback,
                            'orgId': org_id,
                            **extra
                        }, default=str),
                        'EventBusName': EVENT_BUS_NAME
                    }
                ]
            )
            print(f"Published task response to EventBridge {EVENT_BUS_NAME}")
        except Exception as e:
            print(f"Error publishing to EventBridge callback: {e}")
    
    else:
        # Removed: 'sqs' callback type (finding 87a171ad, item h — arbitrary
        # caller-supplied queueUrl). Removed: 'mcp' callback type (DDB
        # recon: 0 production rows referenced it). Unknown / removed types
        # fall through to no-op log.
        print(f"Unknown callback type: {callback_type}")


# ---------------------------------------------------------------------------
# Escalation wait: decision and resume (CIT-032)
#
# An orchestration parked on an ESCALATE decision carries one approval request
# (scope 'orchestration') on its row. The resolver validates a human decision
# and emits orchestration.resume.requested; this module applies it:
#
#   verify  -> the row is the authority (org, token, held inputs), then
#   record  -> one write-once ledger finding per held call, then
#   fence   -> one conditional UpdateItem decides the request, then
#   act     -> approve: send each held call once; deny: answer the model.
#
# Fail closed at every step: a decision that cannot be verified, recorded or
# dispatched runs nothing. Approval is claim-then-send, at most once: a held
# call is one a human had to authorise, so a duplicate side effect is worse
# than a lost dispatch (the stall sweep ends a claimed-but-unsent round).
# The supervisor watchdog owns expiry; it never resumes anything.
# ---------------------------------------------------------------------------

ORCHESTRATION_RESUME_DETAIL_TYPE = 'orchestration.resume.requested'
ORCHESTRATION_RESUME_SOURCE = 'citadel.workflows'
_RESUME_DECISIONS = ('approved', 'denied')
_MAX_DECIDED_BY_CHARS = 256
_MAX_DECISION_REASON_CHARS = 200
_MAX_FINDING_REASON_CHARS = 500


class ResumeRetryable(Exception):
    """A decision that could not be applied yet and has had no effect.

    ``handler()`` releases the event's dedupe claim and re-raises, so the same
    event id is delivered again instead of being skipped as a duplicate.
    """


def _emit_supervisor_approval_metric(
    metric_name, value=1.0, unit=UNIT_COUNT, dimensions=None,
):
    """Best-effort CloudWatch metric of the escalation wait family.

    Namespace Citadel/Arbiter, which both the supervisor and the supervisor
    watchdog may write. Dimensions are low-cardinality (a decision or a
    failure reason), never an orchestration id. Never raises.
    """
    try:
        datum = {'MetricName': metric_name, 'Value': value, 'Unit': unit}
        if dimensions:
            datum['Dimensions'] = [
                {'Name': k, 'Value': v} for k, v in dimensions.items()
            ]
        _get_cloudwatch().put_metric_data(
            Namespace=ARBITER_METRIC_NAMESPACE, MetricData=[datum],
        )
    except Exception as exc:  # noqa: BLE001 — telemetry must never raise
        logger.warning('supervisor approval metric %s emit failed: %s', metric_name, exc)


def _load_orchestration_consistent(orchestration_id):
    """Strongly consistent read of an orchestration row, or None when absent."""
    table = dynamodb.Table(ORCHESTRATION_TABLE)
    return table.get_item(
        Key={'orchestrationId': orchestration_id}, ConsistentRead=True,
    ).get('Item')


def _release_event_claim(event_id):
    """Give back the dedupe claim of an event that had no effect, so its
    redelivery is processed. Best effort: a failure is logged, never raised."""
    try:
        _idempotency_table().delete_item(Key={'eventId': event_id})
    except Exception:  # noqa: BLE001
        logger.exception("could not release the dedupe claim of event %s", event_id)


def _bounded_text(value, limit):
    return value[:limit] if isinstance(value, str) else ''


def _refuse_resume(orchestration_id, reason, note=''):
    """Log and count a decision that was refused. Never logs the resume token."""
    logger.error(
        "escalation decision refused: reason=%s orchestrationId=%r %s",
        reason, orchestration_id, note,
    )
    _emit_supervisor_approval_metric(
        METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED,
        dimensions={DIMENSION_REASON: reason},
    )


def _classify_parked_state(row, decision):
    """Where a decision for ``row`` stands.

    'parked'     the request is open and the round is saved: apply the decision.
    'not_ready'  parked, but the dispatch round's final save has not landed
                 (no request_id yet): retry the event later.
    'late'       the watchdog already failed the request, or the row failed.
    'duplicate'  the same decision was already applied.
    'conflict'   the other decision was already applied.
    'invalid'    the row holds no usable orchestration request in a state that
                 can take a decision.
    """
    request = row.get('approvalRequest')
    if not isinstance(request, dict) or request.get('scope') != ORCHESTRATION_SCOPE:
        return 'invalid'
    prior = request.get('decision')
    if row.get('status') == 'awaiting_approval':
        if prior is not None:
            return 'invalid'
        return 'parked' if row.get('request_id') else 'not_ready'
    if request.get('decidedBy') == SYSTEM_TIMEOUT_DECIDER:
        return 'late'
    if prior is None:
        return 'late' if row.get('status') == 'failed' else 'invalid'
    return 'duplicate' if prior == decision else 'conflict'


def _request_expired(request):
    """True when the request's ``expiresAt`` has passed (never when unparseable:
    the watchdog's own fallback window judges that case)."""
    expires_at = request.get('expiresAt')
    if not isinstance(expires_at, str) or not expires_at:
        return False
    try:
        return datetime.now(timezone.utc) >= datetime.fromisoformat(expires_at)
    except ValueError:
        return False


def _report_unactionable_decision(orchestration_id, state, decision):
    if state == 'late':
        logger.warning(
            "escalation_decision_late: orchestrationId=%r decision=%s; the request "
            "already ended, nothing is run",
            orchestration_id, decision,
        )
        _emit_supervisor_approval_metric(METRIC_SUPERVISOR_APPROVAL_LATE_DECISION)
    elif state == 'duplicate':
        logger.info(
            "escalation decision already applied: orchestrationId=%r decision=%s",
            orchestration_id, decision,
        )
    elif state == 'conflict':
        logger.warning(
            "escalation_decision_conflict: orchestrationId=%r decision=%s lost to "
            "the earlier, different decision",
            orchestration_id, decision,
        )
        _emit_supervisor_approval_metric(METRIC_SUPERVISOR_APPROVAL_CONFLICT)
    else:
        _refuse_resume(
            orchestration_id, 'invalid_request',
            'the row is not parked awaiting a decision',
        )


def _tool_uses_by_id(row):
    """toolUse blocks of the last assistant message of ``row``, by toolUseId."""
    conversation = row.get('conversation') or []
    last = conversation[-1] if conversation else None
    out = {}
    if not isinstance(last, dict):
        return out
    for item in last.get('content') or []:
        tool_use = item.get('toolUse') if isinstance(item, dict) else None
        if isinstance(tool_use, dict) and isinstance(tool_use.get('toolUseId'), str):
            out[tool_use['toolUseId']] = tool_use
    return out


def _first_input_mismatch(row, calls):
    """toolUseId of the first held call whose input no longer matches the hash
    a human was asked about (or is gone from the conversation), else None."""
    tool_uses = _tool_uses_by_id(row)
    for call in calls:
        tool_use = tool_uses.get(call['toolUseId'])
        if tool_use is None:
            return call['toolUseId']
        if canonical_input_hash(tool_use.get('input')) != call['inputHash']:
            return call['toolUseId']
    return None


def _write_decision_finding(row, call, decision, decided_by, human_reason):
    """Write-once ledger finding of one call's decision, before anything runs.

    The id is deterministic, so a redelivered decision hits the same row; a
    ConditionalCheckFailed from the ledger therefore means "already recorded".
    Any other failure refuses the decision (``ResumeRetryable``): nothing
    happened yet and the event is delivered again.
    """
    orchestration_id = row['orchestrationId']
    reason = f"escalation_{decision}:{call['findingId']}:by:{decided_by}"
    if decision == 'denied' and human_reason:
        reason += f":{human_reason}"
    run_id = row.get('runId')
    finding = GovernanceFinding(
        workflow_id=orchestration_id,
        decision=(
            ArbitrationDecision.PERMIT if decision == 'approved'
            else ArbitrationDecision.DENY
        ),
        requesting_agent='supervisor',
        target_agent=call['agent'],
        reason=reason[:_MAX_FINDING_REASON_CHARS],
        scope_evaluated='supervisor-escalation-decision',
        finding_id=escalation_decision_finding_id(
            orchestration_id, call['toolUseId'], decision,
        ),
        org_id=row['orgId'],
        run_id=run_id if isinstance(run_id, str) and run_id else None,
    )
    try:
        write_finding(finding)
    except Exception as exc:  # noqa: BLE001 — classified below
        cause = exc.__cause__
        code = (
            getattr(cause, 'response', {}).get('Error', {}).get('Code')
            if cause is not None else None
        )
        if code == 'ConditionalCheckFailedException':
            return
        _refuse_resume(orchestration_id, 'ledger', str(exc))
        raise ResumeRetryable(
            f"decision finding for {call['toolUseId']!r} was not recorded"
        ) from exc


def _restart_tracking_clock(orchestration_id, request_id):
    """Restart the stall clock of the workflow tracking row at approval.

    The row was created when the round was parked, which may be hours ago; the
    watchdog's stall sweep ages a row from ``createdAt``, so without this it
    would fail an approved call the moment it is sent. Returns False when the
    row is gone (the decision is then refused); raises ``ResumeRetryable`` on
    a transient error.
    """
    now = int(time.time())
    try:
        dynamodb.Table(WORKER_STATE_TABLE).update_item(
            Key={'requestId': request_id},
            UpdateExpression='SET createdAt = :now, #ttl = :ttl',
            ConditionExpression='attribute_exists(requestId)',
            ExpressionAttributeNames={'#ttl': 'ttl'},
            ExpressionAttributeValues={
                ':now': now, ':ttl': now + TRACKING_ROW_TTL_SECONDS,
            },
        )
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            _refuse_resume(orchestration_id, 'tracking', f'tracking row {request_id} is gone')
            return False
        raise ResumeRetryable('tracking row could not be refreshed') from exc
    return True


def _fenced_decision_write(row, decision, decided_by, calls):
    """Decide the request with ONE conditional UpdateItem.

    The write wins only while the row is still parked, carries this token and
    org, and its dispatch round is saved (``request_id``). It stamps the
    decision and removes ``status``, so the decision and the un-parking are one
    atomic step: of an approve, a deny and the watchdog's expiry, exactly one
    wins. A deny also records the refusals on the row in the same write, so a
    sibling's completion that reloads the row after the round closes always
    sees them. Returns ``(attributes, decided_at_iso)`` or None when the fence
    refused it.
    """
    request = row['approvalRequest']
    decided_at = datetime.now(timezone.utc).isoformat()
    names = {
        '#s': 'status', '#ar': 'approvalRequest', '#dec': 'decision',
        '#by': 'decidedBy', '#at': 'decidedAt',
    }
    values = {
        ':awaiting': 'awaiting_approval', ':token': request['resumeToken'],
        ':org': row['orgId'], ':d': decision, ':by': decided_by, ':at': decided_at,
    }
    sets = ['#ar.#dec = :d', '#ar.#by = :by', '#ar.#at = :at']
    if decision == 'approved':
        names['#claim'] = 'dispatchClaimedAt'
        sets.append('#ar.#claim = :at')
    else:
        names['#den'] = 'denials'
        names['#pend'] = 'pendingDenials'
        values[':empty'] = []
        values[':new'] = [
            {
                'toolUseId': c['toolUseId'],
                'agent': c['agent'],
                'reason': 'escalation_denied',
                **({'findingId': c['findingId']} if c.get('findingId') else {}),
            }
            for c in calls
        ]
        sets.append('#den = list_append(if_not_exists(#den, :empty), :new)')
        sets.append('#pend = list_append(if_not_exists(#pend, :empty), :new)')
    try:
        response = dynamodb.Table(ORCHESTRATION_TABLE).update_item(
            Key={'orchestrationId': row['orchestrationId']},
            UpdateExpression='SET ' + ', '.join(sets) + ' REMOVE #s',
            ConditionExpression=(
                '#s = :awaiting AND #ar.resumeToken = :token AND orgId = :org '
                'AND attribute_exists(request_id)'
            ),
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values,
            ReturnValues='ALL_NEW',
        )
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            return None
        raise ResumeRetryable('the decision could not be written') from exc
    return response['Attributes'], decided_at


def _emit_execution_resumed(row, decision, decided_by):
    """Publish execution.resumed (best effort; the tenant is required)."""
    org_id = row.get('orgId')
    if not EVENT_BUS_NAME or not isinstance(org_id, str) or not org_id:
        return
    detail = {
        'orchestrationId': row.get('orchestrationId'),
        'decision': decision,
        'decidedBy': decided_by,
        'orgId': org_id,
    }
    if row.get('runId'):
        detail['runId'] = row['runId']
    try:
        events_client.put_events(
            Entries=[{
                'Source': SUPERVISOR_RESPONSE_SOURCE,
                'DetailType': 'execution.resumed',
                'Detail': json.dumps(detail, default=str),
                'EventBusName': EVENT_BUS_NAME,
            }],
        )
    except Exception:  # noqa: BLE001
        logger.exception(
            "execution.resumed emit failed for %s", row.get('orchestrationId'),
        )


def _dispatch_approved_calls(updated_row, calls):
    """Send each approved call once, from the persisted conversation.

    Does NOT go through ``governed_process_agent_call``: that would evaluate the
    engine again, get the same ESCALATE and park in a loop. The ledger PERMIT
    finding written before the fence is the evidence that this exact call was
    released. The wait can be hours, so the record-approval gate (step 5c) is
    evaluated again here, for every held call, before any call is sent: an
    agent that is no longer approved is not dispatched on a stale decision.
    Any failure fails the orchestration and is re-raised.
    """
    orchestration = parse_decimals(updated_row)
    try:
        app_id = (orchestration['approvalRequest'].get('metadata') or {}).get('appId')
        agents_config = (
            load_app_scoped_agents(app_id) if app_id
            else load_config_from_dynamodb(org_id=orchestration.get('orgId'))
        )
        state = load_governance_state(registry_id=app_id, org_id=orchestration['orgId'])
        enforcement_mode = getattr(state, 'enforcement_mode', 'strict')
        for call in calls:
            agent_cfg = next(
                (a for a in agents_config.get('agents', []) if a.get('name') == call['agent']),
                None,
            )
            verdict = approval_decide(
                resolve_record_approval(agent_cfg), enforcement_mode, state.effective_at,
            )
            if verdict.refused:
                raise RuntimeError(
                    f"approved call to agent {call['agent']!r} refused by the "
                    f"approval gate: {verdict.reason}"
                )
        tool_uses = _tool_uses_by_id(orchestration)
        for call in calls:
            sent = process_agent_call(
                agents_config, orchestration, call['agent'],
                tool_uses[call['toolUseId']].get('input'), call['toolUseId'],
            )
            if sent is None:
                raise RuntimeError(
                    f"approved call to agent {call['agent']!r} was not dispatched"
                )
    except Exception as exc:
        _emit_supervisor_approval_metric(
            METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED,
            dimensions={DIMENSION_REASON: 'send'},
        )
        _report_orchestration_failure(orchestration, exc)
        raise


def _apply_denial(updated_row, calls):
    """Answer a denied request: drop the held nodes, then end or continue.

    Of {the last sibling's completion, this removal} exactly one sees "no open
    node" (DynamoDB serialises the two updates of the tracking row), and that
    one closes the round: it continues the conversation, with the denial as an
    error toolResult, or, when nothing at all was dispatched this turn, ends
    the task as denied.
    """
    orchestration = parse_decimals(updated_row)
    nodes = sorted({c['agent'] for c in calls})
    names = {'#d': 'data'}
    remove = []
    for i, node in enumerate(nodes):
        names[f'#n{i}'] = node
        remove.extend([f'#n{i}', f'#d.#n{i}'])
    try:
        response = dynamodb.Table(WORKER_STATE_TABLE).update_item(
            Key={'requestId': orchestration['request_id']},
            UpdateExpression='REMOVE ' + ', '.join(remove),
            ConditionExpression='attribute_exists(requestId)',
            ExpressionAttributeNames=names,
            ReturnValues='ALL_NEW',
        )
    except Exception as exc:
        _emit_supervisor_approval_metric(
            METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED,
            dimensions={DIMENSION_REASON: 'tracking'},
        )
        _report_orchestration_failure(orchestration, exc)
        raise

    attributes = response['Attributes']
    still_open = [
        key for key, value in attributes.items()
        if key not in ('requestId', 'data') and value is False
    ]
    if still_open:
        return  # a sibling is still running; its completion closes the round
    if not attributes.get('data'):
        orchestration.pop('pendingDenials', None)
        _report_governance_denials(orchestration, orchestration.get('denials') or [])
        return
    update_orchestration_with_results(
        results={'Attributes': attributes}, orchestration=orchestration,
    )
    orchestrate(orchestration=parse_decimals(orchestration))


def resume_escalated_orchestration(detail):
    """Apply one human decision to a parked orchestration.

    ``detail`` is the ``orchestration.resume.requested`` event detail. Returns
    when the decision was applied, refused, or found already applied; raises
    ``ResumeRetryable`` when nothing happened and the event should be delivered
    again, and any other exception when something failed after the decision
    was recorded (the orchestration is then already reported as failed).
    """
    approval = detail.get('approval_decision') if isinstance(detail, dict) else None
    orchestration_id = detail.get('orchestrationId') if isinstance(detail, dict) else None
    if not isinstance(orchestration_id, str) or not orchestration_id or not isinstance(approval, dict):
        _refuse_resume(None, 'invalid_request', 'malformed event detail')
        return
    decision = approval.get('decision')
    if decision not in _RESUME_DECISIONS or approval.get('node_id') != ORCHESTRATION_SENTINEL:
        _refuse_resume(orchestration_id, 'invalid_request', 'unknown decision or node id')
        return
    decided_by = _bounded_text(approval.get('decided_by'), _MAX_DECIDED_BY_CHARS) or 'unknown'
    human_reason = _bounded_text(approval.get('reason'), _MAX_DECISION_REASON_CHARS)

    try:
        row = _load_orchestration_consistent(orchestration_id)
    except Exception as exc:
        raise ResumeRetryable('orchestration row could not be read') from exc
    if row is None:
        _refuse_resume(orchestration_id, 'missing_row')
        return

    # The row is the authority for the tenant; the event may only agree.
    row_org = row.get('orgId')
    event_orgs = [
        org for org in (detail.get('orgId'), approval.get('org_id')) if org not in (None, '')
    ]
    if (
        not isinstance(row_org, str) or not row_org
        or not event_orgs or any(org != row_org for org in event_orgs)
    ):
        _refuse_resume(orchestration_id, 'org_mismatch')
        _emit_org_source_mismatch_metric()
        return

    request = row.get('approvalRequest')
    expected_token = request.get('resumeToken') if isinstance(request, dict) else None
    if (
        not isinstance(request, dict)
        or request.get('scope') != ORCHESTRATION_SCOPE
        or not isinstance(expected_token, str) or not expected_token
    ):
        _refuse_resume(orchestration_id, 'invalid_request', 'no orchestration approval request')
        return
    token = approval.get('resume_token')
    if not isinstance(token, str) or not hmac.compare_digest(
        token.encode('utf-8'), expected_token.encode('utf-8'),
    ):
        _refuse_resume(orchestration_id, 'token_mismatch')
        return

    state = _classify_parked_state(row, decision)
    if state == 'not_ready':
        # The round's final save (which writes request_id) has not landed yet.
        raise ResumeRetryable('the dispatch round is not saved yet')
    if state != 'parked':
        _report_unactionable_decision(orchestration_id, state, decision)
        return
    if _request_expired(request):
        # Past expiresAt but not yet swept: the request has ended. Leave the row
        # to the watchdog, which fails it and denies the request; do not run a
        # call a human approved after the wait ran out.
        _report_unactionable_decision(orchestration_id, 'late', decision)
        return

    raw_calls = (request.get('metadata') or {}).get('calls')
    calls = sanitize_escalation_calls(raw_calls)
    if not calls or not isinstance(raw_calls, list) or len(calls) != len(raw_calls):
        _refuse_resume(orchestration_id, 'invalid_request', 'held calls are missing or malformed')
        return
    mismatched = _first_input_mismatch(row, calls)
    if mismatched is not None:
        _refuse_resume(orchestration_id, 'input_hash', f'toolUseId={mismatched!r}')
        return
    if not _GOVERNANCE_AVAILABLE:
        _refuse_resume(orchestration_id, 'ledger', 'governance package unavailable')
        return

    # Audit before action: every call's decision is in the ledger before the
    # request is decided, and before anything is sent.
    for call in calls:
        _write_decision_finding(row, call, decision, decided_by, human_reason)

    if decision == 'approved' and not _restart_tracking_clock(
        orchestration_id, row['request_id'],
    ):
        return

    written = _fenced_decision_write(row, decision, decided_by, calls)
    if written is None:
        fresh = _load_orchestration_consistent(orchestration_id)
        state = _classify_parked_state(fresh, decision) if fresh else 'invalid'
        if state == 'not_ready':
            raise ResumeRetryable('the dispatch round is not saved yet')
        _report_unactionable_decision(orchestration_id, state, decision)
        return
    updated_row, decided_at = written

    # From here the decision is recorded: a failure is reported, not retried.
    _emit_supervisor_approval_metric(
        METRIC_SUPERVISOR_APPROVAL_DECIDED,
        dimensions={DIMENSION_DECISION: decision},
    )
    try:
        waited = (
            datetime.fromisoformat(decided_at) - datetime.fromisoformat(request['requestedAt'])
        ).total_seconds()
        _emit_supervisor_approval_metric(
            METRIC_SUPERVISOR_APPROVAL_WAIT_SECONDS, max(0.0, waited), UNIT_SECONDS,
            dimensions={DIMENSION_DECISION: decision},
        )
    except (KeyError, TypeError, ValueError):
        logger.warning("could not compute the approval wait of %r", orchestration_id)
    _emit_execution_resumed(updated_row, decision, decided_by)

    if decision == 'approved':
        _dispatch_approved_calls(updated_row, calls)
    else:
        _apply_denial(updated_row, calls)


def _idempotency_table():
    """Return the shared idempotency table resource (CIT-125 slice B).

    Lazily resolved on each call (not module-level) so tests can patch it
    without needing IDEMPOTENCY_TABLE bound at import time, mirroring the
    existing lazy-lookup style used elsewhere in this module (e.g.
    store_agent_config_dynamo's `boto3.resource('dynamodb')` call).
    """
    return dynamodb.Table(IDEMPOTENCY_TABLE)


def _claim_event_id(event_id: str, consumer: str = "supervisor") -> bool:
    """Conditionally claim `event_id` in the shared idempotency table.

    Mirrors the cost-ledger-writer pattern (backend/src/lambda/
    cost-ledger-writer.ts): a single conditional PutItem keyed on the
    EventBridge envelope id, which is stable across EB delivery retries AND
    a DLQ redrive (design B.1). Returns True on first sight (proceed),
    False when the id was already claimed (duplicate — no-op). Any other
    ClientError (e.g. throttling) is rethrown so the message is redelivered/
    DLQ'd rather than silently treated as success or duplicate.
    """
    now = int(time.time())
    try:
        _idempotency_table().put_item(
            Item={
                "eventId": event_id,
                "ttl": now + IDEMPOTENCY_TTL_SECONDS,
                "consumer": consumer,
                "claimedAt": now,
            },
            ConditionExpression="attribute_not_exists(eventId)",
        )
        return True
    except ClientError as e:
        if e.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
            return False
        raise


def handler(event, lambda_context):
    # The event detail holds the task text, so log its envelope only.
    print(f"Received event: id={event.get('id')} source={_log_name(event.get('source'))} "
          f"detail-type={_log_name(event.get('detail-type'))}")

    # CIT-125 slice B: dedupe on the EventBridge envelope id before any
    # side-effecting work. At-least-once EB delivery and a DLQ redrive both
    # redeliver the SAME event id, so a duplicate delivery must not
    # double-dispatch (task.request) or double-continue (task.completion).
    # Events without an `id` (defensive: should not occur on the real EB
    # path) are NOT deduped — fail open rather than silently dropping work.
    event_id = event.get('id')
    if event_id and not _claim_event_id(event_id):
        print(f"Duplicate event id={event_id}; already claimed, skipping")
        return

    # CIT-032: a human decision for a parked orchestration. The resolver
    # validated the caller and emitted it; the row is verified again here.
    if event.get('detail-type') == ORCHESTRATION_RESUME_DETAIL_TYPE:
        if event.get('source') != ORCHESTRATION_RESUME_SOURCE:
            logger.error(
                "orchestration.resume.requested refused: unexpected source %r",
                event.get('source'),
            )
            return
        try:
            resume_escalated_orchestration(event.get('detail') or {})
        except ResumeRetryable:
            # Nothing happened yet: give the dedupe claim back so the same
            # event id is processed when it is delivered again.
            if event_id:
                _release_event_claim(event_id)
            raise
        return

    # Check if this is a task completion event from a worker agent
    if 'source' in event and event['source'] == 'task.completion':
        orchestration_id = event['detail']['orchestration_id']
        try:
            orchestration = load_orchestration(orchestration_id)
        except Exception as e:
            print(f"Error loading orchestration: {e}")
            return

        # Decision 512b2f58: the orchestration row's orgId is the trusted
        # source.  The worker's task.completion Detail also carries an orgId
        # since CIT-580, but only for the cost-ledger writer, which has no
        # orchestration row to read.  It is never read here: the row stays
        # the sole authority, so a forged event orgId cannot rebind the org.
        row_org = orchestration.get('orgId') if orchestration else None
        if not isinstance(row_org, str) or not row_org:
            logger.error(
                "task.completion refused: orchestration %r has no orgId "
                "on row — no tenancy; refusing to continue.",
                orchestration_id,
            )
            return
        logger.info(
            "task.completion org resolved from orchestration row: "
            "orgId=%r orchestrationId=%r",
            row_org, orchestration_id,
        )

        # CIT-563: the supervisor watchdog already ended this orchestration
        # (a worker message dead-lettered or its completion never arrived and
        # the caller was told). A completion that turns up afterwards must
        # not resume it: that would send a second, contradictory response.
        if orchestration.get('stalledAt') is not None:
            logger.warning(
                "task.completion ignored: orchestration %r was failed by the "
                "supervisor watchdog at %s (node=%r).",
                orchestration_id, orchestration.get('stalledAt'),
                event['detail'].get('node'),
            )
            return

        request_id = orchestration['request_id']
        print(f"request id: {request_id}")
        node = event['detail']['node']
        all_completed, results = update_workflow_tracking(
            node, request_id, event['detail'])

        if (all_completed):
            # CIT-032: a denied escalation records its refusals on the row in
            # the write that decides it, before it removes its node from the
            # tracking row. Reload so this round sees them: the copy read at
            # the top of this branch may predate that write.
            orchestration = _load_orchestration_consistent(orchestration_id) or orchestration
            update_orchestration_with_results(
                results=results, orchestration=orchestration)
            
            # Check if this is the final completion and send callback
            parsed_orchestration = parse_decimals(orchestration)
            
            # Continue orchestration to get final response from supervisor
            orchestrate(orchestration=parsed_orchestration)
    
    # Check if this is a new task request
    elif 'source' in event and event['source'] == 'task.request':
        print("Processing new task request")
        task_details = event['detail'].get('task', '')
        callback = event['detail'].get('callback')
        app_id = event['detail'].get('appId')
        # Server-minted correlation id (Pass 1, decision f1cbd5ef): the
        # runId already minted upstream (e.g. task-runner-resolver.ts
        # submitTask) rides in on `detail.runId`. This is a READ of a
        # value this same server tier minted moments earlier — not a
        # trust boundary — so it is passed through as-is; additive/
        # nullable, so its absence (pre-runId caller, or a fallback
        # detail shape) must not raise or change behavior.
        run_id = event['detail'].get('runId')

        # Tenancy gate (decision 512b2f58, finding 87a171ad).
        # Trusted source: the ORCHESTRATIONS row's orgId (written by this
        # supervisor after the resolver-side tenancy gate).  For a brand-new
        # task.request the row does not exist yet, so we FALL BACK to
        # detail.orgId (server-stamped by task-runner-resolver.ts
        # submitTask's requireOrgId).  When an orchestration row IS found
        # (retry / duplicate delivery), it is the authority; if the event
        # also carries orgId, the two must agree — mismatch fails closed.
        event_org_id = event['detail'].get('orgId')
        event_orch_id = event['detail'].get('orchestrationId')
        row_org_id = _resolve_orchestration_org_id(event_orch_id) if event_orch_id else ''

        if row_org_id and event_org_id and row_org_id != event_org_id:
            logger.error(
                "task.request refused: orchestration row orgId=%r "
                "disagrees with detail.orgId=%r "
                "(orchestrationId=%r) — fail closed.",
                row_org_id, event_org_id, event_orch_id,
            )
            _emit_org_source_mismatch_metric()
            return

        if row_org_id:
            org_id = row_org_id
            logger.info(
                "task.request org resolved from orchestration row: "
                "orgId=%r orchestrationId=%r",
                org_id, event_orch_id,
            )
        elif isinstance(event_org_id, str) and event_org_id:
            org_id = event_org_id
            logger.info(
                "task.request org resolved from event detail (no row): "
                "orgId=%r", org_id,
            )
        else:
            logger.error(
                "task.request refused: no orgId from orchestration row "
                "or event detail — no tenancy on this dispatch. "
                "taskChars=%d appId=%r runId=%r.",
                len(task_details) if isinstance(task_details, str) else 0,
                app_id,
                run_id,
            )
            return

        # CIT-102 Pass B: frozen contract keys (Pass A, detail.evalRunId /
        # detail.evalContext / detail.forbiddenTools), absent-tolerant reads
        # exactly like run_id immediately above — absence (a non-eval
        # dispatch, the overwhelming majority) must not raise or change
        # behavior.
        eval_run_id = event['detail'].get('evalRunId')
        eval_context = event['detail'].get('evalContext')
        forbidden_tools = event['detail'].get('forbiddenTools')

        if callback:
            print(f"Task request includes a callback of type "
                  f"{_log_name(callback.get('type') if isinstance(callback, dict) else None)}")
        
        if task_details:
            orchestrate(
                initial_message=task_details, callback=callback, app_id=app_id, run_id=run_id,
                org_id=org_id, eval_run_id=eval_run_id, eval_context=eval_context,
                forbidden_tools=forbidden_tools,
            )
        else:
            print("No task details found in event")

    # Generic-detail fallback: REMOVED (finding 87a171ad, item 3, decision
    # made explicit here rather than left as an unremarked bypass).
    #
    # The prior `elif 'detail' in event: orchestrate(initial_message=
    # json.dumps(event["detail"]))` branch orchestrated ARBITRARY event
    # detail with NO source check at all — any event reaching this Lambda
    # with a `detail` key, regardless of source, triggered full Supervisor
    # orchestration with zero tenancy and zero validation. That is a
    # second, independent bypass of the org-tenancy rule just added above:
    # an attacker (or a misconfigured EventBridge rule) could route a
    # non-`task.request` event straight past the new orgId gate.
    #
    # Decision: REMOVE it, not restrict-by-source or add tenancy to it.
    # Checked backend/lib/arbiter-stack.ts's EventBridge rules: the
    # Supervisor Lambda is invoked ONLY by TaskRequestRule (source
    # `task.request`) and TaskCompletionRule (source `task.completion`) —
    # both already have dedicated, now-gated branches above. No third
    # production source targets this Lambda, so restricting this branch
    # to `source == 'task.request'` would make it exactly equivalent to
    # removal (any event that would still reach it is already handled by
    # the `task.request` branch above) while leaving dead code that reads
    # like a supported path. Removing it outright is the more honest
    # contract: an event with a `detail` key but an unrecognised/absent
    # `source` is now a logged no-op, not a silent orchestration trigger.
    # The `__main__` local-dev harness below was updated to send a proper
    # `task.request`-shaped event (with detail.task + detail.orgId)
    # instead of relying on this removed fallback.
    else:
        print(
            f"Unrecognised event shape (source={event.get('source')!r}); "
            "no matching dispatch branch — no-op."
        )


if __name__ == "__main__":
    # Fixture updated for the org-tenancy contract (finding 87a171ad):
    # `detail` must be a dict with a `task` string and a non-empty `orgId`
    # — the prior harness passed a JSON-STRING `detail` (not a dict) with
    # no `task`/`orgId` keys at all, which relied on the now-removed
    # generic-detail fallback rather than exercising the real
    # `task.request` contract. This shape mirrors what
    # task-runner-resolver.ts submitTask actually stamps on the bus.
    handler({
        "source": "task.request",
        "DetailType": "System-Task",
        "detail": {
            "task": json.dumps({
                "orderId": "12345",
                "customerId": "C-1234",
                "items": ["cheesecake"],
            }),
            "orgId": "org-local-dev",
        },
        "EventBusName": "orchestration-bus"
    }, {})