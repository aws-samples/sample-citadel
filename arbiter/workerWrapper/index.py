import atexit
import base64
import contextlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
import boto3
from boto3.dynamodb.types import TypeDeserializer
from botocore.exceptions import ClientError

# Tracing foundation (architect task 5459301e-1e7b-4bfd-bccb-b106aba2748c):
# import BEFORE any boto3 client is constructed below so patch_all()
# instruments botocore ahead of client creation. Same deferred-bundling
# situation as workflow_contract/common.usage below — the worker Lambda
# bundle currently ships only arbiter/workerWrapper/. A missing import
# must NOT break dispatch: tracing is best-effort, never required.
try:
    from common.tracing import annotate_from_carried, execution_trace_scope, extract_carried  # noqa: E402 — import activates tracing as a side effect
except ImportError: # pragma: no cover — Lambda bundle path before follow-up
    def annotate_from_carried(carried): # type: ignore[no-redef]
        pass

    def extract_carried(detail): # type: ignore[no-redef]
        return None

    class execution_trace_scope: # type: ignore[no-redef] # noqa: N801 — matches real no-op contract
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc_val, exc_tb):
            return None

from worker_governance import (
    apply_step_constraints,
    apply_tool_restrictions,
    apply_system_prompt_addition,
    build_subprocess_env,
    get_blocked_tools,
)

# PR-4 fail-closed credentialing (owner decision 5750aeec: FAIL CLOSED, no
# grandfathering). Bundle-sibling, top-level importable module shipped
# alongside this file in every worker Lambda bundle — no try/except fallback
# needed (unlike the layer-staged imports above): credential_guard.py is
# always co-deployed with index.py.
from credential_guard import (
    APPROVAL_POLICIES_UNAVAILABLE,
    CredentialRefusal,
    MODEL_CATALOG_UNAVAILABLE,
    MODEL_NOT_ENABLED,
    NO_ORG,
    NO_REQUIRED_PERMISSIONS,
    TENANT_ID_UNUSABLE,
    VEND_FAILED,
    VEND_REFUSED,
    build_agent_credential_env,
    scrub_ambient_aws_env,
)

# Agent code never runs in this process tree. The worker holds the broad
# execution role; the agent child runs in the agent runner function
# (``agent_runner_host``), whose role holds no data permissions. The earlier
# control here, ``prctl(PR_SET_DUMPABLE, 0)`` at import (commit ff1f1249), is
# refused by the Lambda sandbox with errno 1, so the worker could not start
# (CIT-812).
import agent_runner_host
# The tenant id the runner is invoked with (CIT-866), co-deployed with this file.
import runner_tenant

import emf_metrics
from supervisor_path_policy import (
    SupervisorPolicyUnavailable,
    evaluate_supervisor_path_policies,
)

# Governed single-tool-run request path (board task 10c3bf48, Slice 1):
# bundle-sibling module, always co-deployed with index.py (same convention
# as credential_guard.py above) — no try/except fallback needed.
import tool_run_handler

# Shared workflow node dispatch/result contract (source of truth co-owned with
# the step runner). Imported defensively: a workflow-node message only appears
# once the step runner's dispatch path is live, and the shared module is
# bundled into this Lambda by the same deployment change. Until that bundling
# lands, a missing import must NOT break the supervisor task path — so we fall
# back to None and treat every message as a supervisor task (see process_event).
try:
    from common import workflow_contract # noqa: E402
except ImportError: # pragma: no cover — Lambda bundle path before follow-up
    workflow_contract = None # type: ignore[assignment]

# Park-signal sanitiser (CIT-031): the awaiting-approval list the agent child
# reports is model-influenced, so the parent re-validates it with the same
# helpers the step runner uses. Without them a reported park cannot be
# validated, so ``_interpret_agent_result`` fails the node rather than park on
# unvalidated data.
try:
    from common import approval_requests as _approval_requests # noqa: E402
except ImportError: # pragma: no cover — Lambda bundle path before follow-up
    _approval_requests = None # type: ignore[assignment]

# CIT-123 slice 5 (scope A, closing the missing worker-side compensation
# seam): same deferred-bundling situation as workflow_contract above. A
# missing import must NOT break the (overwhelmingly common, non-
# compensation) dispatch path — only a 'workflow_compensation' message
# needs this module, and process_event checks workflow_contract.
# is_workflow_compensation_message before ever touching it.
try:
    import compensation_executor # noqa: E402
except ImportError: # pragma: no cover — Lambda bundle path before follow-up
    compensation_executor = None # type: ignore[assignment]

# Shared usage-record boundary sanitizer (same deferred-bundling situation as
# workflow_contract above — the worker Lambda bundle currently ships only
# arbiter/workerWrapper/). A missing import must NOT break dispatch: fall
# back to an inline mirror with the same never-raises contract.
try:
    from common.usage import parse_usage_array # noqa: E402
except ImportError: # pragma: no cover — Lambda bundle path before follow-up
    def parse_usage_array(raw): # type: ignore[no-redef]
        try:
            if not isinstance(raw, list):
                return []
            return [entry for entry in raw if isinstance(entry, dict)]
        except Exception: # noqa: BLE001 — boundary sanitizer must never raise
            return []

# aggregate_usage: same deferred-bundling fallback contract. Used by the
# write-then-signal node-completion persist to record per-node usageTotals in
# the SAME shape the stepRunner writes, so the persisted node is identical
# regardless of which writer wins first-write-wins.
try:
    from common.usage import aggregate_usage # noqa: E402
except ImportError: # pragma: no cover — Lambda bundle path before follow-up
    def aggregate_usage(records): # type: ignore[no-redef]
        totals = {'inputTokens': 0, 'outputTokens': 0, 'totalTokens': 0, 'callCount': 0}
        try:
            for entry in records or []:
                if not isinstance(entry, dict):
                    continue
                i = int(entry.get('inputTokens', 0) or 0)
                o = int(entry.get('outputTokens', 0) or 0)
                totals['inputTokens'] += i
                totals['outputTokens'] += o
                totals['totalTokens'] += i + o
                totals['callCount'] += 1
        except Exception: # noqa: BLE001 — boundary sanitizer must never raise
            return {'inputTokens': 0, 'outputTokens': 0, 'totalTokens': 0, 'callCount': 0}
        return totals

# Shared CloudWatch metric constants (same deferred-bundling situation as
# workflow_contract/common.usage above). A missing import must NOT break
# dispatch: fall back to inline literals matching the shared contract module
# exactly — kept in lockstep by common/__tests__/test_metrics_constants.py.
try:
    from common.metrics_constants import ( # noqa: E402
        METRIC_NAMESPACE,
        METRIC_NODE_COLD_START,
        UNIT_COUNT,
        DIMENSION_AGENT_ID,
    )
except ImportError: # pragma: no cover — Lambda bundle path before follow-up
    METRIC_NAMESPACE = 'Citadel/Workflows' # type: ignore[assignment]
    METRIC_NODE_COLD_START = 'NodeColdStart' # type: ignore[assignment]
    UNIT_COUNT = 'Count' # type: ignore[assignment]
    DIMENSION_AGENT_ID = 'AgentId' # type: ignore[assignment]

# QT3-6: dispatch-time defence-in-depth for the code-generating
# tool / ExecutionSpecification binding rule. We depend on the rule predicate
# ``is_code_generating`` and the status checker ``assert_spec_approved`` so
# that worker dispatch and fabricator manifest validation stay in lockstep —
# do NOT duplicate the rule.
#
# Both live in ``common.spec_binding``: ``common`` ships in the shared
# ArbiterCatalogLayer, whereas this Lambda's own bundle contains only
# ``arbiter/workerWrapper/`` (CIT-578; ``fabricator/tools_config.py``, where
# the rule used to live, is not deployed with the worker, so the dispatch gate
# could never resolve it). The ``tools_config`` fallback keeps a layer that
# predates ``common.spec_binding`` working in local runs.
try:
    from common.spec_binding import ( # noqa: E402
        assert_spec_approved,
        is_code_generating,
    )
except ImportError: # pragma: no cover — layer without common.spec_binding
    try:
        from tools_config import ( # noqa: E402
            assert_spec_approved,
            is_code_generating,
        )
    except ImportError: # pragma: no cover — neither location is bundled
        assert_spec_approved = None # type: ignore[assignment]
        is_code_generating = None # type: ignore[assignment]

CONFIG_TABLE = os.environ.get('AGENT_CONFIG_TABLE')
TOOLS_CONFIG_TABLE = os.environ.get('TOOLS_CONFIG_TABLE')
EXECUTION_SPECS_TABLE = os.environ.get('EXECUTION_SPECS_TABLE')
CREDENTIAL_VENDER_FUNCTION = os.environ.get('CREDENTIAL_VENDER_FUNCTION')
# CIT-834: the function URL of the tool-execution ledger broker. Configuration
# only: the switch that sends an agent child's ledger steps to the broker is a
# different variable (CITADEL_LEDGER_BROKER_URL), set for the child alone, so
# this process keeps using the table with its own role.
LEDGER_BROKER_URL = os.environ.get('LEDGER_BROKER_URL')

# ---------------------------------------------------------------------------
# Record-approval second layer (defence in depth), CIT-041 PR2.
#
# Mirrors stepRunner/executor.py's ``_load_release_governance_modules`` /
# ``_check_approval_gate`` exactly (same private-namespace loading
# technique, same fail-closed contract, same reuse of the already-loaded
# ``AGENT_CONFIG_TABLE`` cache item). This is a SEPARATE gate from the
# exec-spec ExecutionSpecification binding check above — the two are
# additive, not either/or.
_workerWrapper_dir = os.path.dirname(os.path.abspath(__file__))
_arbiter_dir_for_governance = os.path.dirname(_workerWrapper_dir)


def _load_approval_governance_modules():
    """Load hierarchy + record_approval from either the sibling
    arbiter/governance/ directory (pytest / local dev, where conftest.py
    puts arbiter/ on sys.path the same way it does for supervisor/
    stepRunner) or the Lambda layer path /opt/python/governance/ (deployed
    Worker Lambda). Returns None if neither is available.
    """
    import importlib.util as _ilu

    candidates = [
        os.path.join(_arbiter_dir_for_governance, 'governance'),
        '/opt/python/governance',
    ]
    pkg_dir = next((c for c in candidates if os.path.isfile(os.path.join(c, '__init__.py'))), None)
    if pkg_dir is None:
        return None

    pkg_name = '_citadel_governance_workerWrapper'
    if pkg_name in sys.modules:
        return sys.modules[pkg_name]

    spec = _ilu.spec_from_file_location(
        pkg_name, os.path.join(pkg_dir, '__init__.py'),
        submodule_search_locations=[pkg_dir],
    )
    pkg = _ilu.module_from_spec(spec)
    sys.modules[pkg_name] = pkg
    spec.loader.exec_module(pkg)

    for submod in ('hierarchy', 'record_approval'):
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
    _approval_gov_pkg = _load_approval_governance_modules()
    if _approval_gov_pkg is None:
        raise ImportError("governance package files not found for workerWrapper")
    load_governance_state = _approval_gov_pkg.hierarchy.load_governance_state
    resolve_record_approval = _approval_gov_pkg.record_approval.resolve_record_approval
    approval_decide = _approval_gov_pkg.record_approval.decide
    ApprovalStatus = _approval_gov_pkg.record_approval.ApprovalStatus
    ApprovalResolution = _approval_gov_pkg.record_approval.ApprovalResolution
    RecordNotApprovedError = _approval_gov_pkg.record_approval.RecordNotApprovedError
    ApprovalStatusReadError = _approval_gov_pkg.record_approval.ApprovalStatusReadError
    _APPROVAL_GOVERNANCE_AVAILABLE = True
except ImportError as e:  # pragma: no cover — deployment bundling gap, see module docstring
    _APPROVAL_GOVERNANCE_AVAILABLE = False
    _logger_bootstrap_approval = None
    print(json.dumps({
        'level': 'WARN',
        'component': 'WorkerWrapper',
        'action': 'approval_governance_package_unavailable',
        'error': str(e),
    }))


def _check_approval_gate(
    agent_record: dict, agent_id: str, org_id: str | None = None,
) -> None:
    """Second layer (defence in depth) beside the exec-spec gate: re-check
    the already-fetched agent record's registry approval status.

    ``agent_record`` is the SAME dict ``load_config_from_dynamodb`` already
    returned at this call site (the full DDB Item) — no extra GetItem is
    issued here. Reuses ``registryStatus`` / ``createdAt`` off that item,
    which the exec-spec gate never reads (only ``config`` is used there).

    Resolves + decides with the governance mode/effective_at loaded via
    ``load_governance_state()`` (module-level cached, same TTL/semantics
    the supervisor and stepRunner choke points already rely on). ``org_id``
    is the execution's (or dispatching orchestration's) organisation NAME:
    when set, the mode is the stricter of the deployment mode and that
    organisation's override, and the cutoff the earliest of the two
    (CIT-217 slice 2). An unresolved org uses the deployment values.

    strict + refused -> raises ``RecordNotApprovedError`` (classify() maps
    it to APPROVAL_ABSENT). shadow/permissive -> log only when the
    decision would_block; never raises. If the governance package failed
    to load, fails closed: raises ``ApprovalStatusReadError`` (TRANSIENT)
    so a packaging regression can never silently bypass this gate.
    """
    _check_record_approval(agent_record, agent_id, org_id, kind='agent')


def _check_tool_approval_gate(
    tool_record: dict, tool_id: str, org_id: str | None = None,
) -> None:
    """Dispatch-time registry approval check for a declared tool's row (CIT-837).

    Same decision as :func:`_check_approval_gate`, applied to the tools table
    row the dispatch already loaded: the row's ``registryStatus`` and
    ``createdAt``, the governance mode and cutoff of ``org_id``. The row's
    bindings are live as soon as a tool is edited, while the registry demotes
    the record to DRAFT; without this check the worker handed an approved
    agent credentials for the edited tool's new target with no re-approval, and
    used a tool that was never approved the same way.

    strict + a status other than APPROVED -> raises ``RecordNotApprovedError``
    (APPROVAL_ABSENT). A row without ``registryStatus`` is refused unless its
    ``createdAt`` predates the cutoff. shadow/permissive only log would-block.
    """
    _check_record_approval(tool_record, tool_id, org_id, kind='tool')


def _check_record_approval(
    record: dict, subject_id: str, org_id: str | None, *, kind: str,
) -> None:
    """Shared body of the agent and tool dispatch approval checks.
    ``kind`` is ``'agent'`` or ``'tool'`` and only names the subject in the
    log line and the error text."""
    if not _APPROVAL_GOVERNANCE_AVAILABLE:
        raise ApprovalStatusReadError(
            "approval-governance package unavailable; refusing to dispatch "
            f"{kind} '{subject_id}' without a second-layer approval check."
        )

    try:
        state = load_governance_state(org_id=org_id) if org_id else load_governance_state()
        enforcement_mode = getattr(state, 'enforcement_mode', 'strict')
        effective_at = getattr(state, 'effective_at', None)
        resolution = resolve_record_approval(record)
        decision = approval_decide(resolution, enforcement_mode, effective_at)
    except Exception as exc:  # noqa: BLE001 — a resolve/decide crash is a lookup failure, not a bypass
        if isinstance(exc, (RecordNotApprovedError, ApprovalStatusReadError)):
            raise
        raise ApprovalStatusReadError(
            f"approval resolution failed for {kind} '{subject_id}': "
            f"{type(exc).__name__}: {exc}"
        ) from exc

    if decision.would_block or decision.refused:
        print(json.dumps({
            'level': 'ERROR' if decision.refused else 'WARN',
            'component': 'WorkerWrapper',
            'action': (
                'approval_dispatch_second_layer' if kind == 'agent'
                else 'tool_approval_dispatch'
            ),
            f'{kind}Id': subject_id,
            'outcome': 'refused' if decision.refused else 'would_block',
            'reason': decision.reason,
        }))

    if decision.refused:
        raise RecordNotApprovedError(
            decision.reason if kind == 'agent'
            else f"tool '{subject_id}': {decision.reason}"
        )


def _approval_required_tools() -> list[str]:
    """Assemble the OPT-IN approval-required tool set SERVER-SIDE from the
    worker's ``APPROVAL_REQUIRED_TOOLS`` env (finding c947aa77).

    Delivered like ``DENIED_TOOLS`` on the server-assembled dispatch path —
    NEVER via the S3-hosted tool module (finding 588c7fb8, which runs stale).
    Comma-separated, whitespace-tolerant, empty by default (opt-in). Returned
    as a sorted list for deterministic subprocess env serialization; an empty
    list leaves the pre-feature subprocess env untouched."""
    raw = os.environ.get('APPROVAL_REQUIRED_TOOLS', '')
    return sorted({t.strip() for t in raw.split(',') if t.strip()})

# Structural agent-body failure marker (finding 56d763d4). Imported from
# agent_runner (the PRODUCER of the envelope) so producer and consumer stay in
# lockstep. Defensive fallback to the literal keeps the consumer working even
# if the co-bundled module can't be imported (mirrors this file's
# deferred-bundling pattern); a parity test pins the fallback to agent_runner's
# constant.
try:
    from agent_runner import AGENT_EXECUTION_FAILURE_MARKER  # noqa: E402
except ImportError:  # pragma: no cover — co-bundled with index.py; fallback only
    AGENT_EXECUTION_FAILURE_MARKER = 'agentExecutionFailed'


class AgentExecutionError(RuntimeError):
    """An agent execution failed and must surface as a FAILED node result
    (finding 56d763d4).

    Carries the exception CLASS name (``error_class``) so the step runner's
    retry.py failure-class logic (``should_retry``: ``error_type in
    retryableErrors``) can classify it, alongside the human-readable
    ``message`` diagnostic. Raised by ``run_agent_in_subprocess`` /
    ``_interpret_agent_result`` whenever the subprocess stdout carries the
    agent-body failure marker (REGARDLESS of exit code) or, with
    ``raise_on_error=True``, on any non-zero exit without a marker.
    """

    def __init__(self, error_class, message):
        self.error_class = error_class or 'AgentExecutionError'
        self.message = message or self.error_class
        super().__init__(self.message)


# Canned supervisor-path fallback for a subprocess-level crash WITHOUT a
# failure marker (OOM/timeout kill/runner import crash) when raise_on_error is
# False. Unchanged pre-fix string — the supervisor path intentionally degrades
# for infra-level subprocess failures (an agent-body exception, by contrast,
# always raises via the marker; see _interpret_agent_result).
_SUBPROCESS_FALLBACK_RESPONSE = (
    "The task could not be completed, this agent has issues, please ignore for now."
)

# QB-013-1: lazy boto3 client construction. Keeps the module importable
# without AWS credentials in the local dev env. Matches the pattern used
# by arbiter/governance/ledger.py and arbiter/fabricator/tools_config.py.
# Previously `dynamodb = boto3.resource('dynamodb')` and
# `lambda_client = boto3.client('lambda')` ran at import time and triggered
# credential resolution, which made pytest collection fail on dev machines
# with expired credentials.
_dynamodb = None
_lambda_client = None
_cloudwatch_client = None

# Cold-start detection (module-scope flag): a Lambda execution environment
# reuses this module across invocations, so a plain module-level boolean —
# flipped to False the first time a workflow node is processed in this
# container — is the cheapest possible signal. True (the import-time
# default) on the FIRST invocation in a fresh container only; every
# subsequent invocation in the same (warm) container observes False. This is
# a Lambda-tier-only signal: the AgentCore Runtime intake container has no
# equivalent module-scope entry point (see service/agent_intake_single/tools/
# emf.py — EMF there is a per-turn emitter, not a per-container-lifecycle
# one), so cold-start is intentionally NOT emitted for that runtime.
_is_cold_start = True

def _get_cloudwatch_client():
    """Lazily construct the boto3 CloudWatch client. Cached per process."""
    global _cloudwatch_client
    if _cloudwatch_client is None:
        _cloudwatch_client = boto3.client('cloudwatch')
    return _cloudwatch_client

def _now_iso() -> str:
    """Return current UTC time as ISO 8601 string. Mirrors the step
    runner's identical helper (arbiter/stepRunner/executor.py)."""
    return datetime.now(timezone.utc).isoformat()

def _emit_cold_start_metric_if_applicable(agent_id: str) -> None:
    """Emit NodeColdStart exactly once per container lifetime, best-effort.

    Reads-then-flips the module-scope ``_is_cold_start`` flag: the check and
    the flip happen together so a re-entrant/duplicate call within the same
    container never double-emits. Wrapped so a CloudWatch failure (throttling,
    missing PutMetricData permission, network) can never break node
    execution — mirrors the step runner's ``_emit_metric`` best-effort
    contract (arbiter/stepRunner/executor.py).
    """
    global _is_cold_start
    if not _is_cold_start:
        return
    _is_cold_start = False
    try:
        datum = {'MetricName': METRIC_NODE_COLD_START, 'Value': 1, 'Unit': UNIT_COUNT}
        if agent_id:
            datum['Dimensions'] = [{'Name': DIMENSION_AGENT_ID, 'Value': agent_id}]
        _get_cloudwatch_client().put_metric_data(
            Namespace=METRIC_NAMESPACE,
            MetricData=[datum],
        )
    except Exception as exc: # noqa: BLE001 — telemetry must never raise
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'cold_start_metric_emit_failed',
            'error': str(exc),
        }))

def _get_dynamodb():
    """Lazily construct the boto3 DynamoDB resource. Cached per process."""
    global _dynamodb
    if _dynamodb is None:
        _dynamodb = boto3.resource('dynamodb')
    return _dynamodb

def _get_lambda_client():
    """Lazily construct the boto3 Lambda client. Cached per process."""
    global _lambda_client
    if _lambda_client is None:
        _lambda_client = boto3.client('lambda')
    return _lambda_client

def __reset_boto3_clients_for_test() -> None:
    """Test-only: clear cached boto3 clients so mocks can bind fresh."""
    global _dynamodb, _lambda_client, _cloudwatch_client
    _dynamodb = None
    _lambda_client = None
    _cloudwatch_client = None

def __reset_cold_start_for_test() -> None:
    """Test-only: reset the cold-start flag to its fresh-container default."""
    global _is_cold_start
    _is_cold_start = True

class SpecificationNotBoundError(Exception):
    """Raised at worker dispatch when a code-generating tool is invoked without
    a bound spec_id referencing an APPROVED ExecutionSpecification.

    QT3-6 — dispatch-time defence-in-depth. The fabricator raises
    a FabricationError at manifest validation time; this worker-side exception
    is the equivalent dispatch-time failure mode (Requirement 5.8).
    """


class InvalidAgentConfigError(Exception):
    """Raised when the agent record's ``config`` field is a string that does
    not parse as JSON (or fails some other type expectation while decoding).

    The class NAME is the classification key ``failure_taxonomy`` maps to
    ``FailureClass.INVALID_AGENT_CONFIG`` (finding c4cb69f9), disposition
    NEVER — a malformed stored config cannot self-heal on retry.
    """


#: Cap on how much of the offending ``config`` value is ever logged. Agent
#: config values can be arbitrarily large (a full agent definition blob);
#: logging it whole would flood the log stream and could leak unrelated
#: config content. 200 chars is enough to identify the malformed value
#: without ever logging more.
_INVALID_CONFIG_LOG_CHARS = 200


def _parse_agent_config(config, *, agent_id, field_name='config'):
    """Parse a possibly-string ``config`` value into a dict, raising
    :class:`InvalidAgentConfigError` on failure.

    Mirrors the pre-existing ``if isinstance(config, str): config =
    json.loads(config)`` shape at both call sites, but never lets a raw
    ``JSONDecodeError``/``TypeError`` escape unclassified: those exception
    class names have no entry in ``failure_taxonomy``, so an unguarded raise
    would classify as UNKNOWN and defer to the per-node ``retryableErrors``
    list — the opposite of the required never-retry disposition. Logs
    agentId, the field name, and at most the first
    ``_INVALID_CONFIG_LOG_CHARS`` characters of the offending value (never
    more), then raises so the caller's existing failure path takes over.
    """
    if not isinstance(config, str):
        return config
    try:
        parsed = json.loads(config)
    except (json.JSONDecodeError, TypeError) as exc:
        print(json.dumps({
            'level': 'ERROR',
            'component': 'WorkerWrapper',
            'action': 'invalid_agent_config',
            'agentId': agent_id,
            'field': field_name,
            'value': str(config)[:_INVALID_CONFIG_LOG_CHARS],
            'error': str(exc),
        }))
        raise InvalidAgentConfigError(
            f"agent {agent_id!r} field {field_name!r} is not valid JSON"
        ) from exc
    if not isinstance(parsed, dict):
        print(json.dumps({
            'level': 'ERROR',
            'component': 'WorkerWrapper',
            'action': 'invalid_agent_config',
            'agentId': agent_id,
            'field': field_name,
            'value': str(config)[:_INVALID_CONFIG_LOG_CHARS],
            'error': f'parsed to {type(parsed).__name__}, expected an object',
        }))
        raise InvalidAgentConfigError(
            f"agent {agent_id!r} field {field_name!r} did not parse to an object"
        )
    return parsed

def assert_tool_spec_binding(tool_config: dict, spec_id: str | None) -> None:
    """Dispatch-time enforcement mirroring fabricator's validate_code_tool_binding.

    Delegates the rule decision to ``tools_config.is_code_generating`` so both
    sides stay in lockstep (QT3-6). Raises ``SpecificationNotBoundError`` on
    violation. A non-code-generating tool is always allowed. A malformed
    ``outputs`` value falls through as a ``ValueError`` from ``is_code_generating``
    — intentional: malformed manifests should fail loudly at dispatch.

    If the predicate is unavailable (module-load import miss — see the note
    above the imports at the top of this file), we attempt a lazy re-import here. If it is
    still unavailable, we fail closed: a missing governance predicate must
    never silently allow a code-generating tool through dispatch. The error
    surface is ``SpecificationNotBoundError`` to keep the caller contract
    uniform.
    """
    predicate = is_code_generating
    if predicate is None:
        try:
            from common.spec_binding import is_code_generating as predicate # noqa: WPS433
        except ImportError as exc: # pragma: no cover — deployment misconfig
            raise SpecificationNotBoundError(
                "Governance predicate 'is_code_generating' is unavailable; "
                "refusing to dispatch tool "
                f"'{tool_config.get('name', '<unknown>')}'. "
                "common/spec_binding.py must be in the shared layer."
            ) from exc

    if predicate(tool_config) and not spec_id:
        raise SpecificationNotBoundError(
            f"Tool '{tool_config.get('name', '<unknown>')}' is code-generating "
            "and requires a bound spec_id referencing an APPROVED ExecutionSpecification."
        )

# ---------------------------------------------------------------------------
# Per-invocation isolation (warm worker).
#
# The agent child and anything it forks run as the same uid as this process
# and share /tmp, and the execution environment is reused. Two controls:
# every agent artefact lives in a fresh private directory that is removed when
# the dispatch ends, and ``sweep_stray_processes`` kills whatever outlived the
# child's process group (a grandchild that called ``setsid()`` escapes the
# group kill).
# ---------------------------------------------------------------------------
INVOCATION_DIR_PREFIX = 'citadel-inv-'
# Variables that point scratch space and home at the private directory.
_PRIVATE_DIR_ENV_VARS = ('TMPDIR', 'TMP', 'TEMP', 'HOME')
LOADED_MODULE_NAME = 'loaded_module.py'
_REAL_TMP_ROOT = '/tmp'
# Where per-invocation directories live and where stale entries are swept.
# Tests point this at a pytest directory; production always uses /tmp.
INVOCATION_TMP_ROOT = _REAL_TMP_ROOT
_invocation_dir: str | None = None


def _make_tree_removable(path: str) -> None:
    """Restore owner rwx on a directory tree so it can be deleted.

    A stale directory left at mode 0500 or 0000 cannot be listed or emptied by
    ``shutil.rmtree``. Symlinks are skipped: ``chmod`` would follow them out of
    the tree.
    """
    def _open_up(target: str) -> None:
        if os.path.islink(target):
            return
        try:
            os.chmod(target, 0o700)
        except OSError:
            pass  # intentional-empty-catch: best effort, the removal retry reports

    _open_up(path)  # a 0000 top directory cannot even be listed by the walk
    for dirpath, dirnames, _filenames in os.walk(path, followlinks=False):
        for name in dirnames:
            _open_up(os.path.join(dirpath, name))  # before the walk descends


def _remove_tmp_entry(path: str) -> bool:
    """Remove one entry without following symlinks. Never raises."""
    try:
        if os.path.islink(path) or not os.path.isdir(path):
            os.unlink(path)  # a symlink is unlinked; its target is never touched
            return True
        try:
            shutil.rmtree(path)
        except OSError:
            _make_tree_removable(path)
            shutil.rmtree(path)
        return True
    except FileNotFoundError:
        return True  # already gone
    except OSError as exc:
        print(json.dumps({'level': 'WARN', 'component': 'WorkerWrapper',
                          'action': 'stale_tmp_entry_remove_failed',
                          'entry': os.path.basename(path), 'error': str(exc)}))
        return False


def sweep_stale_tmp(*, keep: str | None = None) -> int:
    """Remove every entry under the temp root left by an earlier invocation.

    The execution environment is reused across tenants, so anything an earlier
    agent left in /tmp must not be readable by the next one. ``keep`` (the
    directory just created for this invocation) is spared. Symlinks are
    unlinked, never followed. Returns the number of entries removed; never
    raises.

    Against the real /tmp this runs only inside the Lambda sandbox: on a
    developer or CI machine /tmp holds other people's files.
    """
    root = INVOCATION_TMP_ROOT
    if os.path.abspath(root) == _REAL_TMP_ROOT and not _in_lambda_sandbox():
        return 0
    keep_name = os.path.basename(os.path.normpath(keep)) if keep else None
    removed = 0
    try:
        with os.scandir(root) as entries:
            stale = [e.path for e in entries if e.name != keep_name]
    except OSError as exc:
        print(json.dumps({'level': 'WARN', 'component': 'WorkerWrapper',
                          'action': 'stale_tmp_scan_failed', 'error': str(exc)}))
        return 0
    for path in stale:
        if _remove_tmp_entry(path):
            removed += 1
    return removed


def _begin_invocation_dir() -> str:
    """Return this dispatch's private directory, creating it (0700) on first use.

    Creating a fresh directory marks the start of an invocation, so every stale
    entry an earlier tenant left under the temp root is removed at that point.
    """
    global _invocation_dir
    if _invocation_dir is None or not os.path.isdir(_invocation_dir):
        path = tempfile.mkdtemp(prefix=INVOCATION_DIR_PREFIX, dir=INVOCATION_TMP_ROOT)
        os.chmod(path, 0o700)
        _invocation_dir = path
        sweep_stale_tmp(keep=path)
    return _invocation_dir


def _end_invocation_dir() -> None:
    """Remove the per-invocation directory. Never raises."""
    global _invocation_dir
    path, _invocation_dir = _invocation_dir, None
    if path:
        shutil.rmtree(path, ignore_errors=True)


@contextlib.contextmanager
def _isolated_in_process_run():
    """Run in-process work (the direct tool-run path) in a private directory.

    The SQS dispatch paths isolate a child process; the direct tool run has no
    child, so the process itself is isolated for the duration: TMPDIR, TMP,
    TEMP, HOME, the cwd and ``tempfile``'s default directory all point at the
    per-invocation directory. Creating it sweeps stale entries under the temp
    root, and stray processes from an earlier dispatch are killed first. On
    exit, on every path, the directory is removed and the prior environment,
    cwd and ``tempfile`` default are restored.
    """
    sweep_stray_processes()
    _end_invocation_dir()
    private_dir = _begin_invocation_dir()
    saved_env = {var: os.environ.get(var) for var in _PRIVATE_DIR_ENV_VARS}
    saved_tempdir = tempfile.tempdir
    try:
        saved_cwd = os.getcwd()
    except OSError:
        saved_cwd = None  # the working directory was already removed
    try:
        for var in _PRIVATE_DIR_ENV_VARS:
            os.environ[var] = private_dir
        tempfile.tempdir = private_dir
        os.chdir(private_dir)
        yield private_dir
    finally:
        # Leave the directory before removing it.
        if saved_cwd is not None:
            try:
                os.chdir(saved_cwd)
            except OSError as exc:
                print(json.dumps({'level': 'WARN', 'component': 'WorkerWrapper',
                                  'action': 'cwd_restore_failed', 'error': str(exc)}))
        tempfile.tempdir = saved_tempdir
        for var, value in saved_env.items():
            if value is None:
                os.environ.pop(var, None)
            else:
                os.environ[var] = value
        _end_invocation_dir()


def loaded_module_path() -> str:
    """Where this dispatch's agent module is written and run from."""
    return os.path.join(_begin_invocation_dir(), LOADED_MODULE_NAME)


_PR_SET_CHILD_SUBREAPER = 36
_REAL_PROC_ROOT = '/proc'
_stray_baseline: frozenset = frozenset()


def _in_lambda_sandbox() -> bool:
    """True only inside a Lambda execution environment.

    Both variables are set by the Lambda runtime. Requiring both keeps a
    developer shell or CI job that happens to export one of them from being
    treated as a disposable sandbox.
    """
    return bool(os.environ.get('AWS_LAMBDA_FUNCTION_NAME')) and bool(
        os.environ.get('LAMBDA_TASK_ROOT'))


def _resolve_proc_root(proc_root: str | None) -> str | None:
    """The /proc tree the stray-process code may read, or None to do nothing.

    The real /proc is only ever read inside the Lambda sandbox. Anywhere else
    (a laptop, a CI runner) the caller must inject a fake tree.
    """
    if proc_root is None or os.path.abspath(proc_root) == _REAL_PROC_ROOT:
        return _REAL_PROC_ROOT if _in_lambda_sandbox() else None
    return proc_root


def _proc_stat(pid: int, proc_root: str = '/proc'):
    """(uid, ppid, starttime, state) for a pid from /proc, or None when unreadable."""
    try:
        uid = ppid = None
        state = ''
        with open(os.path.join(proc_root, str(pid), 'status')) as fh:
            for line in fh:
                if line.startswith('Uid:'):
                    uid = int(line.split()[1])
                elif line.startswith('PPid:'):
                    ppid = int(line.split()[1])
                elif line.startswith('State:'):
                    state = line.split()[1]
        if uid is None or ppid is None:
            return None
        start = ''
        try:
            with open(os.path.join(proc_root, str(pid), 'stat')) as fh:
                start = fh.read().rsplit(')', 1)[-1].split()[19]
        except (OSError, IndexError):
            start = ''  # intentional-empty-catch: start time is only a pid-reuse guard
        return uid, ppid, start, state
    except (OSError, ValueError):
        return None


def _list_pids(proc_root: str = '/proc') -> list:
    try:
        return [int(n) for n in os.listdir(proc_root) if n.isdigit()]
    except OSError:
        return []


def _capture_stray_baseline(proc_root: str | None = None) -> None:
    """Remember who was running at init (runtime, extensions) so the sweep spares them."""
    global _stray_baseline
    proc_root = _resolve_proc_root(proc_root)
    if proc_root is None:
        return  # not in the function sandbox: never enumerate this machine's processes
    uid = os.getuid()
    found = set()
    for pid in _list_pids(proc_root):
        st = _proc_stat(pid, proc_root)
        if st and st[0] == uid:
            found.add((pid, st[2]))
    _stray_baseline = frozenset(found)


def _adopt_orphans() -> None:
    """Make this process the reaper of orphaned descendants (best effort).

    A grandchild whose parent exits is re-parented here instead of to init, so
    it stays reachable by the sweep. Only done inside the function sandbox.
    """
    if not _in_lambda_sandbox():
        return
    try:
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        libc.prctl(_PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
    except Exception:  # noqa: BLE001 — sweep still works by uid inside Lambda
        print(json.dumps({'level': 'WARN', 'component': 'WorkerWrapper',
                          'action': 'subreaper_unavailable'}))


def _reap(pid: int) -> None:
    """Collect an exit status if ``pid`` is our child; wait briefly for a killed one."""
    for _ in range(20):
        try:
            done, _status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return  # intentional-empty-catch: not our child, nothing to reap
        if done:
            return
        time.sleep(0.01)


def sweep_stray_processes(
    *, proc_root: str | None = None, uid: int | None = None,
    self_pid: int | None = None, baseline: frozenset | None = None,
    lambda_mode: bool | None = None, kill_fn=None,
    allowed_pids: frozenset | None = None,
) -> int:
    """SIGKILL processes that must not survive into the next invocation.

    Candidates are processes owned by this uid other than this process, its
    ancestors and pid 1, and not present at init (``_stray_baseline``).

    The sweep runs only inside the Lambda sandbox (``AWS_LAMBDA_FUNCTION_NAME``
    and ``LAMBDA_TASK_ROOT`` both set), where every such process is ours to
    kill. Anywhere else it does nothing and never reads the real /proc, because
    other same-uid processes there belong to a person. A caller (a test) may
    inject a fake ``proc_root``; then ``kill_fn`` or ``allowed_pids`` is
    required, and ``allowed_pids`` limits every signal and reap to those pids.
    Returns the number killed; never raises.
    """
    try:
        injected = proc_root is not None and os.path.abspath(proc_root) != _REAL_PROC_ROOT
        proc_root = _resolve_proc_root(proc_root)
        if proc_root is None:
            return 0
        if injected and kill_fn is None and allowed_pids is None:
            return 0  # a fake tree must never drive os.kill on real pids
        uid = os.getuid() if uid is None else uid
        self_pid = os.getpid() if self_pid is None else self_pid
        baseline = _stray_baseline if baseline is None else baseline
        if lambda_mode is None:
            lambda_mode = _in_lambda_sandbox()
        kill = kill_fn or (lambda pid: os.kill(pid, signal.SIGKILL))
        reap = kill_fn is None  # an injected callback only simulates; nothing to wait on

        table = {}
        for pid in _list_pids(proc_root):
            st = _proc_stat(pid, proc_root)
            if st:
                table[pid] = st
        protected = {1, self_pid}
        cur, seen = self_pid, set()
        while cur in table and cur not in seen:
            seen.add(cur)
            parent = table[cur][1]
            if parent <= 0:
                break
            protected.add(parent)
            cur = parent

        def _descends_from_self(pid: int) -> bool:
            seen_ids = set()
            while pid in table and pid not in seen_ids:
                seen_ids.add(pid)
                pid = table[pid][1]
                if pid == self_pid:
                    return True
            return False

        victims = []
        for pid, (p_uid, _ppid, start, state) in table.items():
            if p_uid != uid or pid in protected or (pid, start) in baseline:
                continue
            if not lambda_mode and not _descends_from_self(pid):
                continue
            if allowed_pids is not None and pid not in allowed_pids:
                continue
            if state == 'Z':
                if reap:
                    _reap(pid)  # already dead; only the exit status is left to collect
                continue
            victims.append(pid)

        killed = 0
        for pid in victims:
            try:
                kill(pid)
                killed += 1
            except ProcessLookupError:
                pass  # intentional-empty-catch: exited on its own
            except OSError as exc:
                print(json.dumps({'level': 'WARN', 'component': 'WorkerWrapper',
                                  'action': 'stray_process_kill_failed',
                                  'pid': pid, 'error': str(exc)}))
        if reap:
            for pid in victims:
                _reap(pid)
        if killed:
            print(json.dumps({
                'level': 'WARNING', 'component': 'WorkerWrapper',
                'action': 'stray_processes_killed', 'count': killed,
                'metric': emf_metrics.METRIC_WORKER_STRAY_PROCESSES_KILLED,
            }))
            emf_metrics.emit_count(emf_metrics.METRIC_WORKER_STRAY_PROCESSES_KILLED, killed)
        return killed
    except Exception as exc:  # noqa: BLE001 — the sweep must never break dispatch
        print(json.dumps({'level': 'ERROR', 'component': 'WorkerWrapper',
                          'action': 'stray_sweep_failed', 'error': str(exc)}))
        return 0


# The bounded number of passes of ``kill_descendants`` (CIT-867).
DESCENDANT_KILL_MAX_PASSES = 20
# A pass that finds no live descendant does not end the loop on its own: a
# process that forks and calls setsid() in a loop can be between its fork and
# its exit when the listing is read, and the listing then holds only zombies.
# The loop ends after this many such passes in a row, pausing between them.
DESCENDANT_KILL_QUIET_PASSES = 3
DESCENDANT_KILL_QUIET_PAUSE_S = 0.002


def _live_descendants(table: dict, root_pid: int) -> tuple:
    """(live, zombies): pids whose parent chain reaches ``root_pid``.

    ``table`` maps pid to (uid, ppid, starttime, state), as built by the sweep.
    A walk from the root over a parent-to-children map, so a cycle that never
    reaches the root is never visited.
    """
    children: dict = {}
    for pid, (_uid, ppid, _start, _state) in table.items():
        children.setdefault(ppid, []).append(pid)
    live, zombies, seen, stack = [], [], {root_pid}, [root_pid]
    while stack:
        for pid in children.get(stack.pop(), ()):
            if pid in seen:
                continue
            seen.add(pid)
            stack.append(pid)
            (zombies if table[pid][3] == 'Z' else live).append(pid)
    return sorted(live), sorted(zombies)


def kill_descendants(
    *, proc_root: str | None = None, self_pid: int | None = None,
    signal_fn=None, allowed_pids: frozenset | None = None,
    max_passes: int = DESCENDANT_KILL_MAX_PASSES,
) -> int:
    """Kill every descendant of this process before it ends (CIT-867).

    ``sweep_stray_processes`` spares what ``_stray_baseline`` holds, and the
    baseline is taken when ``index`` is imported. The agent runner imports it
    in a process that serves one event, after the event has arrived, so a
    process an earlier run left behind is in that baseline. This does not read
    the baseline: it kills what descends from this process, by parent chain
    (an orphan is adopted here, see ``_adopt_orphans``).

    Each pass lists /proc once (newest pid first), sends SIGSTOP to every live
    descendant, then SIGKILL, so none can fork again between the listing and
    the kill, and reaps the ones that are our children. The loop ends after
    ``DESCENDANT_KILL_QUIET_PASSES`` passes in a row that find no live
    descendant (a short pause between them), because one empty listing can
    miss a process that was between its fork and its exit. At most
    ``max_passes`` passes may find a descendant. A tree still there after that
    is logged as ``descendant_kill_incomplete``; nothing more is attempted. A
    process that forks and exits faster than a listing can still be missed,
    and then nothing is logged.

    Gated like the sweep: only inside the Lambda sandbox does it read the real
    /proc. A caller (a test) may inject a fake ``proc_root``; then ``signal_fn``
    or ``allowed_pids`` is required, and ``allowed_pids`` limits every signal and
    reap. ``signal_fn(pid, signum)`` replaces ``os.kill``. Returns the number
    of processes killed; never raises.
    """
    try:
        injected = proc_root is not None and os.path.abspath(proc_root) != _REAL_PROC_ROOT
        proc_root = _resolve_proc_root(proc_root)
        if proc_root is None:
            return 0
        if injected and signal_fn is None and allowed_pids is None:
            return 0  # a fake tree must never drive os.kill on real pids
        self_pid = os.getpid() if self_pid is None else self_pid
        send = signal_fn or os.kill
        reap = signal_fn is None  # an injected callback only simulates; nothing to wait on

        def _descendants() -> tuple:
            table = {}
            # Newest pid first: the youngest generation of a fork-and-setsid()
            # loop has the highest pid, and by the time an ascending scan has
            # read it, it has forked its successor and exited.
            for pid in sorted(_list_pids(proc_root), reverse=True):
                st = _proc_stat(pid, proc_root)
                if st:
                    table[pid] = st
            live, zombies = _live_descendants(table, self_pid)
            if allowed_pids is not None:
                live = [p for p in live if p in allowed_pids]
                zombies = [p for p in zombies if p in allowed_pids]
            return live, zombies

        killed = 0
        refused: set = set()
        clean = False
        quiet = 0  # passes in a row that found no live descendant
        busy = 0   # passes that found one; only these count toward ``max_passes``
        while busy < max(0, max_passes):
            live, zombies = _descendants()
            if reap:
                for pid in zombies:
                    _reap(pid)  # already dead; only the exit status is left to collect
            if not live:
                quiet += 1
                if quiet >= DESCENDANT_KILL_QUIET_PASSES:
                    clean = True
                    break
                time.sleep(DESCENDANT_KILL_QUIET_PAUSE_S)
                continue
            quiet = 0
            busy += 1
            progress = 0
            for signum in (signal.SIGSTOP, signal.SIGKILL):
                for pid in live:
                    try:
                        send(pid, signum)
                        if signum == signal.SIGKILL:
                            killed += 1
                        progress += 1
                    except ProcessLookupError:
                        progress += 1  # intentional: exited on its own
                    except OSError as exc:
                        if pid not in refused:
                            refused.add(pid)
                            print(json.dumps({'level': 'WARN', 'component': 'WorkerWrapper',
                                              'action': 'descendant_kill_failed',
                                              'pid': pid, 'error': str(exc)}))
            if reap:
                for pid in live:
                    _reap(pid)
            if not progress:
                break  # every signal was refused: another pass changes nothing
        remaining = 0 if clean else len(_descendants()[0])
        if remaining:
            print(json.dumps({'level': 'ERROR', 'component': 'WorkerWrapper',
                              'action': 'descendant_kill_incomplete',
                              'remaining': remaining, 'passes': max_passes}))
        if killed:
            print(json.dumps({
                'level': 'WARNING', 'component': 'WorkerWrapper',
                'action': 'descendant_processes_killed', 'count': killed,
                'metric': emf_metrics.METRIC_WORKER_STRAY_PROCESSES_KILLED,
            }))
            emf_metrics.emit_count(emf_metrics.METRIC_WORKER_STRAY_PROCESSES_KILLED, killed)
        return killed
    except Exception as exc:  # noqa: BLE001 — the kill must never break dispatch
        print(json.dumps({'level': 'ERROR', 'component': 'WorkerWrapper',
                          'action': 'descendant_kill_crashed', 'error': str(exc)}))
        return 0


_capture_stray_baseline()
_adopt_orphans()
atexit.register(_end_invocation_dir)  # nothing private outlives the process


def _agent_code_scoped_key(record_id, basename):
    return f"agents/{record_id}/{basename}"


class AgentCodeNotBoundError(ValueError):
    """The agent record names no code key and digest, so its code is not loaded.

    Raised by ``load_file_from_s3_into_tmp`` before any S3 read (CIT-750).
    """


def _refuse_unbound_agent_code(record_id, code_key, expected_sha256):
    """Log and count one refused load of an agent whose record names no code."""
    print(json.dumps({
        'level': 'ERROR',
        'component': 'WorkerWrapper',
        'action': 'agent_code_unbound',
        'record_id': record_id,
        'has_code_key': bool(code_key),
        'has_code_sha256': bool(expected_sha256),
        'metric': emf_metrics.METRIC_UNBOUND_AGENT_CODE_REFUSED,
    }))
    emf_metrics.emit_count(
        emf_metrics.METRIC_UNBOUND_AGENT_CODE_REFUSED, 1,
        dimensions={'Site': 'load_file_from_s3_into_tmp'},
    )
    raise AgentCodeNotBoundError(
        "agent record names no code key and digest; its code is not loaded"
    )


def load_file_from_s3_into_tmp(bucket_name, file_name, record_id=None, expected_sha256=None, code_key=None):
    """Download agent code from the key its own record names and verify it.

    An agent's code is read only when its record carries BOTH ``code_key`` and
    ``expected_sha256`` (stamped by the fabricator, ``updateAgentCode`` or the
    seeder). The key must be the record's own ``agents/{record_id}/{basename}``;
    a ``code_key`` that names any other key is refused, a missing object
    raises, and the downloaded file's SHA-256 must match ``expected_sha256``. A
    mismatch raises ``ValueError`` and REMOVES the file.

    A record without a code key and digest, or a call without a record id,
    fails closed with ``AgentCodeNotBoundError`` before any S3 call: there is
    no fallback to the shared flat key ``agents/{basename}`` (CIT-750). Its
    name comes from a creator-chosen ``config.filename``, so reading it would
    let one tenant load another tenant's pre-scoped object.

    Basename enforcement strips traversal components.
    """
    import hashlib
    if not (
        record_id
        and isinstance(code_key, str) and code_key
        and isinstance(expected_sha256, str) and expected_sha256
    ):
        _refuse_unbound_agent_code(record_id, code_key, expected_sha256)
    s3 = boto3.client('s3')
    basename = os.path.basename(file_name)  # strip traversal
    module_path = loaded_module_path()

    scoped_key = _agent_code_scoped_key(record_id, basename)
    if code_key != scoped_key:
        raise ValueError(
            f"agent codeKey {code_key!r} does not match the record's own key "
            f"{scoped_key!r}"
        )
    s3.download_file(bucket_name, code_key, module_path)
    s3_key = code_key

    with open(module_path, "rb") as f:
        actual = hashlib.sha256(f.read()).hexdigest()
    if actual != expected_sha256.lower():
        os.remove(module_path)
        raise ValueError(
            f"S3 artifact digest mismatch: expected={expected_sha256}, "
            f"actual={actual}, key={s3_key}"
        )

def load_config_from_dynamodb(agent_name: str):
    """Load agent config by name; follows thin pointers to canonical rows.

    When the name-keyed row is a thin pointer (has ``_canonicalRecordId``
    and empty/missing ``config``), a second GetItem fetches the canonical
    recordId-keyed row which carries the full config. The canonical row's
    ``config`` is merged onto the pointer item so downstream code (tenant
    guard, approval gate, S3 load) sees a single item with both the
    dispatch-relevant fields from the pointer AND the full config from
    the canonical row.

    The ``agentId`` on the returned item is REPLACED with the canonical
    row's agentId (= recordId) when pointer resolution fires, so
    ``load_file_from_s3_into_tmp`` derives the scoped S3 key correctly.
    """
    print(CONFIG_TABLE)
    table = _get_dynamodb().Table(CONFIG_TABLE)
    response = table.get_item(Key={'agentId': agent_name})
    print(response)
    item = response.get('Item')
    if not item:
        raise KeyError(f"Agent config not found: {agent_name}")

    # Thin-pointer resolution: follow _canonicalRecordId to the full-config row
    canonical_id = item.get('_canonicalRecordId')
    config = item.get('config')
    if canonical_id and (not config or config == {}):
        canonical_resp = table.get_item(Key={'agentId': canonical_id})
        canonical_item = canonical_resp.get('Item')
        if canonical_item and canonical_item.get('config'):
            # Merge: canonical provides config + projection fields;
            # pointer provides state/approval for dispatch gates.
            item['config'] = canonical_item['config']
            # Use the canonical agentId (= recordId) for S3 scoped key
            item['agentId'] = canonical_item['agentId']
            # The code binding (CIT-625) lives on the canonical row; without
            # it a bound record would be read as a legacy one.
            for binding_field in ('codeSha256', 'codeKey'):
                if canonical_item.get(binding_field):
                    item[binding_field] = canonical_item[binding_field]
            print(json.dumps({
                'level': 'INFO',
                'component': 'WorkerWrapper',
                'action': 'pointer_resolved',
                'agentName': agent_name,
                'canonicalId': canonical_id,
            }))
        else:
            raise KeyError(
                f"Canonical row '{canonical_id}' for agent '{agent_name}' "
                "not found or has no config"
            )

    return item


class AgentRecordMismatchError(Exception):
    """The record the worker loaded is not the record the Supervisor gated (CIT-868).

    The dispatch carries ``agentRecordId``, the id of the entry whose release
    and approval gates the Supervisor evaluated. The worker loads by the agent's
    name, which the agent's author writes, so two records can share a name (or
    one record's name can equal another's id). Refused before any credential,
    code or tool work. ``failure_taxonomy`` classifies the class name UNKNOWN,
    so the step runner's automatic retry never retries it. On the worker's SQS
    path ``lambda_handler`` returns the message as a batch item failure (as it
    does for the tenant and approval refusals): SQS delivers it again after the
    visibility timeout, up to 3 receives, each refused the same way, and then
    moves it to the worker DLQ.
    """


def _check_gated_record_id(event: dict, agent: dict, agent_name: str) -> None:
    """Refuse a Supervisor dispatch whose gated record is not the loaded one.

    ``agent`` is the item ``load_config_from_dynamodb`` returned, whose
    ``agentId`` is the canonical record id after a thin pointer is followed.
    A dispatch with no ``agentRecordId`` (a Supervisor from before CIT-868,
    during a mixed deploy) runs and is logged; any other value that is not
    exactly the loaded record's id fails closed.
    """
    gated_id = event.get('agentRecordId')
    loaded_id = agent.get('agentId')
    if gated_id is None:
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'dispatch_without_record_id',
            'node': agent_name,
            'loadedRecordId': loaded_id if isinstance(loaded_id, str) else None,
        }))
        return
    if isinstance(gated_id, str) and gated_id and gated_id == loaded_id:
        return
    print(json.dumps({
        'level': 'ERROR',
        'component': 'WorkerWrapper',
        'action': 'agent_record_mismatch',
        'node': agent_name,
        'gatedRecordId': gated_id if isinstance(gated_id, str) else repr(type(gated_id).__name__),
        'loadedRecordId': loaded_id if isinstance(loaded_id, str) else None,
    }))
    raise AgentRecordMismatchError(
        f"the dispatch gated agent record for '{agent_name}' is not the record "
        "the worker loaded; nothing was run"
    )


#: How many times a strict tool-config read re-asks for keys DynamoDB left
#: unprocessed (throttling) before giving up. The first call counts.
TOOL_CONFIG_LOAD_ATTEMPTS = 3


class ToolConfigLoadError(Exception):
    """A strict tool-config read could not be completed (CIT-578).

    Raised by ``load_tool_configs(..., strict=True)`` when the batch read
    fails or keys stay unprocessed after ``TOOL_CONFIG_LOAD_ATTEMPTS``. The
    dispatch gate cannot tell "no tool needs a spec" from "the read failed",
    so it refuses. ``error_class`` feeds the step runner's retry
    classification like ``CredentialRefusal.error_class`` does; the supervisor
    path lets the exception propagate so SQS redelivers a transient failure.
    """

    error_class = 'ToolConfigLoadError'


def load_tool_configs(tool_ids: list[str], table_name: str, *, strict: bool = False) -> list[dict]:
    """Load tool configs via BatchGetItem for minimal latency (Req 10.6).

    Uses a single DynamoDB round-trip instead of individual GetItem calls.
    Missing tool configs are logged and skipped (Req 10.5).
    BatchGetItem supports max 100 keys per call; we chunk accordingly.

    ``strict=False`` (default, used by the single-tool run path) keeps the
    historical best-effort contract: a failed read or unprocessed keys are
    logged and the rows that did load are returned. ``strict=True`` (the
    dispatch gate) never returns a partial result silently: a failed read, or
    keys still unprocessed after ``TOOL_CONFIG_LOAD_ATTEMPTS`` tries, raises
    :class:`ToolConfigLoadError`. A tool with no row is still just absent.
    """
    if not tool_ids:
        return []

    results: list[dict] = []
    # BatchGetItem supports max 100 keys per request
    chunk_size = 100
    attempts = TOOL_CONFIG_LOAD_ATTEMPTS if strict else 1
    for i in range(0, len(tool_ids), chunk_size):
        chunk = tool_ids[i:i + chunk_size]
        pending = [{'toolId': {'S': tid}} for tid in chunk]
        for attempt in range(1, attempts + 1):
            try:
                response = boto3.client('dynamodb').batch_get_item(
                    RequestItems={
                        table_name: {
                            'Keys': pending,
                        }
                    }
                )
            except Exception as e:
                print(json.dumps({
                    'level': 'ERROR',
                    'component': 'WorkerWrapper',
                    'error': f"Failed to load tool configs: {e}",
                    'action': 'failed',
                }))
                if strict:
                    raise ToolConfigLoadError(
                        f"tool config batch read failed: {e}"
                    ) from e
                pending = []
                break
            raw_items = response.get('Responses', {}).get(table_name, [])
            # Deserialize DynamoDB items to plain dicts
            deserializer = TypeDeserializer()
            for raw in raw_items:
                item = {k: deserializer.deserialize(v) for k, v in raw.items()}
                results.append(item)

            # Handle unprocessed keys (DynamoDB throttling)
            unprocessed = response.get('UnprocessedKeys', {}).get(table_name)
            pending = (unprocessed or {}).get('Keys', [])
            if not pending:
                break
            print(json.dumps({
                'level': 'WARN',
                'component': 'WorkerWrapper',
                'error': f"BatchGetItem had {len(pending)} unprocessed keys",
                'action': 'degraded',
            }))
            if attempt < attempts:
                time.sleep(0.05 * (2 ** attempt))
        if strict and pending:
            raise ToolConfigLoadError(
                f"tool config batch read left {len(pending)} unprocessed "
                f"key(s) after {attempts} attempt(s)"
            )
    return results

def aggregate_tool_bindings(tool_configs: list[dict]) -> dict:
    """Aggregate integration and data store IDs from tool bindings.

    Collects unique integrationIds and dataStoreIds from all tool configs'
    bindings. Malformed bindings are caught, logged, and skipped (Req 10.5).

    Returns dict with 'integrations' and 'dataStores' lists of unique IDs.
    """
    integration_ids: set[str] = set()
    datastore_ids: set[str] = set()

    for tool in tool_configs:
        tool_id = tool.get('toolId', 'unknown')

        # Process integration bindings
        try:
            for binding in tool.get('integrationBindings', []):
                if isinstance(binding, dict) and 'integrationId' in binding:
                    integration_ids.add(binding['integrationId'])
                else:
                    print(json.dumps({
                        'level': 'WARN',
                        'component': 'WorkerWrapper',
                        'toolId': tool_id,
                        'error': 'Malformed integration binding: missing integrationId',
                        'action': 'skipped',
                    }))
        except (TypeError, AttributeError) as e:
            print(json.dumps({
                'level': 'WARN',
                'component': 'WorkerWrapper',
                'toolId': tool_id,
                'error': f'Invalid integrationBindings format: {e}',
                'action': 'skipped',
            }))

        # Process data store bindings
        try:
            for binding in tool.get('dataStoreBindings', []):
                if isinstance(binding, dict) and 'dataStoreId' in binding:
                    datastore_ids.add(binding['dataStoreId'])
                else:
                    print(json.dumps({
                        'level': 'WARN',
                        'component': 'WorkerWrapper',
                        'toolId': tool_id,
                        'error': 'Malformed data store binding: missing dataStoreId',
                        'action': 'skipped',
                    }))
        except (TypeError, AttributeError) as e:
            print(json.dumps({
                'level': 'WARN',
                'component': 'WorkerWrapper',
                'toolId': tool_id,
                'error': f'Invalid dataStoreBindings format: {e}',
                'action': 'skipped',
            }))

    return {
        'integrations': list(integration_ids),
        'dataStores': list(datastore_ids),
    }

def _merge_required_permissions(agent_permissions: dict | None, tool_bindings: dict) -> dict:
    """Merge agent-level requiredPermissions with tool-level binding IDs.

    Agent-level permissions may already contain 'integrations' and 'dataStores'
    arrays. Tool-level bindings add additional IDs from tool configs.
    The result is a union of both sets for each category.
    """
    merged = {}
    if agent_permissions:
        merged = dict(agent_permissions)

    # Merge integration IDs
    existing_integrations = set(merged.get('integrations', []))
    existing_integrations.update(tool_bindings.get('integrations', []))
    if existing_integrations:
        merged['integrations'] = list(existing_integrations)

    # Merge data store IDs
    existing_datastores = set(merged.get('dataStores', []))
    existing_datastores.update(tool_bindings.get('dataStores', []))
    if existing_datastores:
        merged['dataStores'] = list(existing_datastores)

    return merged if merged else None


# ---------------------------------------------------------------------------
# PR-4 dispatch-time fail-closed credential gate (owner decision 5750aeec:
# FAIL CLOSED, no grandfathering). Shared by BOTH worker dispatch paths
# (workflow-node and supervisor task) so the refusal contract — what counts
# as "no permissions", what the no-cloud sentinel looks like, and how a
# refusal is logged/ledgered — cannot drift between them.
# ---------------------------------------------------------------------------

NO_CLOUD_SENTINEL = {"credentialMode": "none"}


# ---------------------------------------------------------------------------
# Runtime model resolution for the fail-closed credential gate (PR-5 task 2).
#
# At dispatch, the worker resolves the effective foundation model id the
# subprocess will actually invoke and unions it into requiredPermissions.models
# BEFORE calling the vender. This ensures:
# (a) a later change of the slot default cannot strand agents on stale stamped
#     models — the runtime-resolved model is always present in the vend request;
# (b) the vender computes IAM resources (foundation-model ARN + inference-
#     profile ARN) for the actual model, not just the stamped one.
#
# Resolution is SERVER-SIDE only (config/catalog DDB tables); never from agent
# output.
# ---------------------------------------------------------------------------

# Module-level cache: resolved once per Lambda container, reused across
# invocations. None means "not yet resolved"; a string is the base_model_id;
# '' means "resolution failed (no tables or no config)".
_cached_runtime_model: str | None = None


def _index_model_catalog(
    catalog_items: list[dict],
) -> tuple[dict[str, dict], dict[str, dict]]:
    """Index catalog items by ``modelKey`` and by every region inference-profile
    id, so an override given as either resolves to its catalog entry."""
    catalog_by_key: dict[str, dict] = {}
    catalog_by_profile: dict[str, dict] = {}
    for item in catalog_items:
        mk = item.get('modelKey', '')
        if mk:
            catalog_by_key[mk] = item
        for profile_id in (item.get('regionProfiles') or {}).values():
            if profile_id:
                catalog_by_profile[profile_id] = item
    return catalog_by_key, catalog_by_profile


def _model_override_refusal_reason(model_override: str) -> str | None:
    """Check a workflow node's ``modelOverride`` against the model catalog —
    the same catalog lookup (modelKey or inference-profile id) and ``enabled``
    gate that agent-binding model overrides get.

    Returns ``None`` when the override may run, else the refusal reason:
    ``MODEL_NOT_ENABLED`` (unknown or not ``enabled``) or
    ``MODEL_CATALOG_UNAVAILABLE`` (the catalog could not be read — fail
    closed). When ``MODEL_CATALOG_TABLE`` is not configured (the deployment
    does not wire the catalog) the check is skipped, mirroring the
    save/publish-time check in ``backend/src/utils/model-catalog.ts``.
    """
    catalog_table = os.environ.get('MODEL_CATALOG_TABLE')
    if not catalog_table:
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'model_override_catalog_check_skipped',
            'reason': 'MODEL_CATALOG_TABLE is not configured',
        }))
        return None

    try:
        table = _get_dynamodb().Table(catalog_table)
        catalog_items: list[dict] = []
        scan_kwargs: dict = {}
        while True:
            page = table.scan(**scan_kwargs)
            catalog_items.extend(page.get('Items', []))
            last_key = page.get('LastEvaluatedKey')
            if not last_key:
                break
            scan_kwargs['ExclusiveStartKey'] = last_key
    except Exception as exc:  # noqa: BLE001 — unreadable catalog must refuse, not run unchecked
        print(json.dumps({
            'level': 'ERROR',
            'component': 'WorkerWrapper',
            'action': 'model_override_catalog_read_failed',
            'error': str(exc),
        }))
        return MODEL_CATALOG_UNAVAILABLE

    catalog_by_key, catalog_by_profile = _index_model_catalog(catalog_items)
    entry = catalog_by_profile.get(model_override) or catalog_by_key.get(model_override)
    if not entry or entry.get('status') != 'enabled':
        return MODEL_NOT_ENABLED
    return None


def _resolve_runtime_model_id(*, model_override: str | None = None) -> str | None:
    """Resolve the foundation model id (baseModelId) the subprocess will invoke.

    When *model_override* is an inference-profile id (e.g.
    ``us.anthropic.claude-sonnet-5``), reverse-maps it to the catalog entry's
    ``baseModelId``. When no override is set, resolves the
    ``fabricated_agent_default`` slot (or global default) from the model
    config table.

    Returns ``None`` on any failure (missing env, DDB error). Never raises.
    """
    global _cached_runtime_model

    config_table = os.environ.get('MODEL_CONFIG_TABLE')
    catalog_table = os.environ.get('MODEL_CATALOG_TABLE')
    if not config_table or not catalog_table:
        return None

    try:
        resource = _get_dynamodb()
        config_item = resource.Table(config_table).get_item(
            Key={'scope': 'platform'}
        ).get('Item')
        catalog_items = resource.Table(catalog_table).scan().get('Items', [])
    except Exception as exc:  # noqa: BLE001 — model resolution must never break dispatch
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'runtime_model_resolution_failed',
            'error': str(exc),
        }))
        return None

    if not config_item or not catalog_items:
        return None

    # Build a lookup: {modelKey: item, profileId: item} for reverse mapping
    catalog_by_key, catalog_by_profile = _index_model_catalog(catalog_items)

    # If model_override is an inference-profile id, reverse-map to baseModelId
    if model_override:
        entry = catalog_by_profile.get(model_override)
        if entry and entry.get('baseModelId'):
            return entry['baseModelId']
        # Might be a modelKey directly
        entry = catalog_by_key.get(model_override)
        if entry and entry.get('baseModelId'):
            return entry['baseModelId']
        # Can't resolve override — fall through to slot/global default

    # Resolve via precedence: fabricated_agent_default slot → global default
    slot_defaults = config_item.get('slotDefaults') or {}
    global_key = config_item.get('globalDefaultKey')

    for key in [slot_defaults.get('fabricated_agent_default'), global_key]:
        if key:
            entry = catalog_by_key.get(key)
            if entry and entry.get('status') == 'enabled' and entry.get('baseModelId'):
                return entry['baseModelId']

    return None


def _union_runtime_model(
    required_permissions: dict | None,
    *,
    model_override: str | None = None,
) -> dict:
    """Union the runtime-resolved model id into requiredPermissions.models.

    Returns the (possibly augmented) requiredPermissions dict. Graceful
    degradation: if model resolution fails, returns the input unchanged.
    Never raises.
    """
    perms = dict(required_permissions) if required_permissions else {}
    try:
        resolved = _resolve_runtime_model_id(model_override=model_override)
        if resolved:
            models = list(perms.get('models') or [])
            if resolved not in models:
                models.append(resolved)
            perms['models'] = models
    except Exception as exc:  # noqa: BLE001 — must never break dispatch
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'runtime_model_union_failed',
            'error': str(exc),
        }))
    return perms


def __reset_cached_runtime_model_for_test() -> None:
    """Test-only: reset the cached runtime model."""
    global _cached_runtime_model
    _cached_runtime_model = None


def _is_absent_or_empty_permissions(required_permissions: dict | None) -> bool:
    """True when *required_permissions* declares no resource access at all —
    the deny-default condition the fail-closed gate refuses on (unless the
    explicit no-cloud sentinel is set)."""
    if not required_permissions:
        return True
    return not (
        required_permissions.get('models')
        or required_permissions.get('integrations')
        or required_permissions.get('dataStores')
    )


def _resolve_credential_mode(config: dict, required_permissions: dict | None) -> str:
    """Resolve the explicit credential mode for this dispatch: ``'none'``
    IFF the agent config (or its ``requiredPermissions`` dict) carries the
    explicit no-cloud sentinel ``{"credentialMode": "none"}`` / top-level
    ``credentialMode == "none"``; ``'scoped'`` otherwise. This is the ONLY
    way an agent with no declared resource access may still run — every
    other absent/empty case is refused by :func:`_is_absent_or_empty_permissions`."""
    if config.get('credentialMode') == 'none':
        return 'none'
    if isinstance(required_permissions, dict) and required_permissions.get('credentialMode') == 'none':
        return 'none'
    return 'scoped'


def _write_credential_refusal_finding(
    *, agent_id: str, reason: str, workflow_id: str | None, org_id: str | None = None,
) -> None:
    """Best-effort governance ledger write for a fail-closed credential
    refusal. Layer-staged import (mirrors ``tool_breaker_hook._emit_finding``
    / ``governed_tool_handler``'s pattern elsewhere in this bundle): a
    missing ``governance`` package must never prevent the refusal itself —
    the structured ERROR log (written by both call sites before this helper
    runs) is the backstop."""
    try:
        from governance.models import ArbitrationDecision, GovernanceFinding
        from governance.ledger import write_finding
    except ImportError as exc:  # pragma: no cover — Lambda bundle path before follow-up
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'credential_refusal_finding_import_failed',
            'agentId': agent_id,
            'error': str(exc),
        }))
        return
    try:
        write_finding(GovernanceFinding.create(
            workflow_id=workflow_id or "unknown-workflow",
            decision=ArbitrationDecision.DENY,
            requesting_agent=agent_id or "unknown-agent",
            target_agent=agent_id or "unknown-agent",
            reason=f"credential_refusal_fail_closed:{reason}",
            org_id=org_id or None,
        ))
    except Exception as exc:  # noqa: BLE001 — ledger write must never mask the refusal
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'credential_refusal_finding_write_failed',
            'agentId': agent_id,
            'error': str(exc),
        }))


def _refuse_dispatch_fail_closed(
    *, agent_id: str, reason: str, workflow_id: str | None, org_id: str | None = None,
) -> None:
    """Log + ledger a fail-closed dispatch refusal, then raise
    ``CredentialRefusal`` so the caller's existing exception handling emits
    the failed node/task result. Never spawns a subprocess — this always
    runs BEFORE ``run_agent_in_subprocess`` is reached."""
    print(json.dumps({
        'level': 'ERROR',
        'component': 'WorkerWrapper',
        'action': 'agent_dispatch_refused_fail_closed',
        'reason': reason,
        'agentId': agent_id,
        'workflowId': workflow_id,
    }))
    _write_credential_refusal_finding(
        agent_id=agent_id, reason=reason, workflow_id=workflow_id, org_id=org_id,
    )
    raise CredentialRefusal(reason, agent_id)


def _refuse_tool_spec_gate(
    reason: str, detail: str, *, agent_id: str, workflow_id: str | None, org_id: str | None,
) -> None:
    """Refuse a dispatch because the tool ExecutionSpecification gate could
    not run (CIT-578). Always raises.

    Emits the ``ToolSpecGateRefused`` metric (one of
    ``common.metrics_constants.TOOL_SPEC_GATE_REASONS``) and a structured log
    line carrying the same reason, so a misconfigured worker shows up on a
    dashboard and not only in an agent's failure text. A configuration gap
    (``table_unset``, ``spec_table_unset``) never self-heals, so it raises the
    non-retryable ``CredentialRefusal`` through the shared refusal path
    (ledger finding included). A failed read (``load_error``) may be
    transient: it raises ``ToolConfigLoadError`` so the supervisor path's SQS
    message is redelivered and a workflow node reports a classified failure.
    """
    full_reason = f"tool_spec_gate_{reason}: {detail}"
    print(json.dumps({
        'level': 'ERROR',
        'component': 'WorkerWrapper',
        'action': 'tool_spec_gate_refused',
        'reason': full_reason,
        'agentId': agent_id,
        'workflowId': workflow_id,
        'metric': emf_metrics.METRIC_TOOL_SPEC_GATE_REFUSED,
    }))
    emf_metrics.emit_count(
        emf_metrics.METRIC_TOOL_SPEC_GATE_REFUSED, 1,
        dimensions={emf_metrics.DIMENSION_GATE_REASON: reason},
    )
    if reason == 'load_error':
        raise ToolConfigLoadError(full_reason)
    _refuse_dispatch_fail_closed(
        agent_id=agent_id, reason=full_reason, workflow_id=workflow_id, org_id=org_id,
    )


def _enforce_tool_spec_gate(
    *, agent_id: str, tool_ids: list, org_id: str | None, workflow_id: str | None,
) -> list[dict]:
    """Dispatch-time ExecutionSpecification gate for an agent's declared tools
    (QT3-6 + H2 hardening, made unskippable by CIT-578).

    Runs on BOTH worker dispatch paths (supervisor task and workflow node).
    Returns the loaded tool configs so the caller can aggregate their
    bindings. FAILS CLOSED when the gate cannot run:

    * ``TOOLS_CONFIG_TABLE`` unset: refused (it used to skip the gate);
    * the tool-config read fails or leaves keys unprocessed: refused (it used
      to return a short list that looked like "no tool needs a spec").

    A declared tool with no config row is skipped with a WARN (a built-in
    tool has none). Spec resolution never reads the event: the spec id comes
    from the SERVER-SIDE tool config record (finding 01a1ebbc4847 site 1).
    Layers: (0) the tool row's registry approval, by the same enforcement mode
    and cutoff as the agent gate (CIT-837: an edited tool's bindings are live
    on the row while its record is DRAFT again); (1) a code-generating tool
    needs a stored spec id; (2) that spec must be APPROVED in
    EXECUTION_SPECS_TABLE, which must be configured; (3) the spec's org and
    tool must match this dispatch.
    """
    if not tool_ids:
        return []
    if not TOOLS_CONFIG_TABLE:
        _refuse_tool_spec_gate(
            'table_unset',
            f"TOOLS_CONFIG_TABLE is not configured; cannot verify the "
            f"{len(tool_ids)} declared tool(s)",
            agent_id=agent_id, workflow_id=workflow_id, org_id=org_id,
        )
    print(f"Loading tool configs for {len(tool_ids)} tools...")
    try:
        tool_configs = load_tool_configs(tool_ids, TOOLS_CONFIG_TABLE, strict=True)
    except ToolConfigLoadError as exc:
        _refuse_tool_spec_gate(
            'load_error', str(exc),
            agent_id=agent_id, workflow_id=workflow_id, org_id=org_id,
        )

    # Log missing tool configs (Req 10.5)
    loaded_tool_ids = {tc.get('toolId') for tc in tool_configs}
    for tid in tool_ids:
        if tid not in loaded_tool_ids:
            print(json.dumps({
                'level': 'WARN',
                'component': 'WorkerWrapper',
                'agentId': agent_id,
                'toolId': tid,
                'error': 'Tool config not found in DynamoDB',
                'action': 'skipped',
            }))

    for tool_cfg in tool_configs:
        stored_spec = (
            tool_cfg.get('specId')
            or (tool_cfg.get('config') or {}).get('specId')
        )
        tool_name = tool_cfg.get('name') or tool_cfg.get('toolId') or '<unknown>'

        # Layer 0 (CIT-837): the row's registry approval. An edited tool's
        # bindings are live on the row while its record is DRAFT again.
        _check_tool_approval_gate(
            tool_cfg, tool_cfg.get('toolId') or tool_name, org_id,
        )

        # Layer 1: binding check (mirrors fabricator's validate_code_tool_binding)
        assert_tool_spec_binding(tool_cfg, stored_spec)

        # Layer 2+3: mandatory DDB-backed approval + scope check
        if stored_spec:
            if not EXECUTION_SPECS_TABLE:
                # FAIL CLOSED: a tool with a spec binding but no table
                # configured (decision 5750aeec).
                _refuse_tool_spec_gate(
                    'spec_table_unset',
                    f"{tool_name} — EXECUTION_SPECS_TABLE not configured; "
                    f"cannot verify spec '{stored_spec}'",
                    agent_id=agent_id, workflow_id=workflow_id, org_id=org_id,
                )
            try:
                if assert_spec_approved is None:
                    raise SpecificationNotBoundError(
                        "spec status checker 'assert_spec_approved' is unavailable"
                    )
                assert_spec_approved(
                    stored_spec,
                    table_name=EXECUTION_SPECS_TABLE,
                    org_id=org_id,
                    tool_id=tool_cfg.get('toolId') or tool_name,
                )
            except SpecificationNotBoundError:
                raise
            except Exception as spec_err:
                raise SpecificationNotBoundError(
                    f"ExecutionSpecification '{stored_spec}' for tool "
                    f"'{tool_name}' is not APPROVED or cannot be "
                    f"resolved: {spec_err}"
                ) from spec_err
    return tool_configs


_BROKER_INTEGRATION_RE = re.compile(
    r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
)
_BROKER_CAPABILITY_RE = re.compile(r'[a-z][a-z0-9-]{1,31}')
_BROKER_URL_RE = re.compile(
    r'https://[a-z0-9]{32}\.lambda-url\.[a-z]{2}(?:-[a-z]+)+-[0-9]{1,2}\.on\.aws/?'
)


def _valid_capability_brokers(raw) -> list[dict]:
    """The well-formed entries of the vender's ``capabilityBrokers`` (CIT-826).

    Each entry keeps exactly ``integrationId``, ``capability`` and ``url``, in
    the shapes ``common.capabilities`` accepts. Anything else is dropped,
    never repaired, and nothing but these three strings reaches the child.
    """
    if not isinstance(raw, list):
        return []
    kept = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        integration_id = entry.get('integrationId')
        capability = entry.get('capability')
        url = entry.get('url')
        if (
            isinstance(integration_id, str) and _BROKER_INTEGRATION_RE.fullmatch(integration_id)
            and isinstance(capability, str) and _BROKER_CAPABILITY_RE.fullmatch(capability)
            and isinstance(url, str) and _BROKER_URL_RE.fullmatch(url)
        ):
            kept.append({'integrationId': integration_id, 'capability': capability, 'url': url})
    return kept


def _ledger_broker_url() -> str:
    """The ledger broker's function URL when it is configured and well formed.

    Empty string otherwise: the child then has no ledger transport and a tool
    call fails closed at the hook, as before the broker existed.
    """
    url = LEDGER_BROKER_URL
    if isinstance(url, str) and _BROKER_URL_RE.fullmatch(url):
        return url
    return ''


def get_scoped_credentials(agent_name: str, required_permissions: dict, app_id: str | None = None, org_id: str | None = None, brokers_sink: list | None = None, ledger_broker: bool = False, ledger_sink: list | None = None) -> dict | None:
    """
    Invoke the credential vender Lambda to get scoped IAM credentials
    for this agent based on its declared permissions.
    When app_id is provided, the credential vender uses the app-scoped IAM role
    (citadel-agent-{appId}) instead of the agent-level role (Req 4 AC 5).

    ``org_id`` is the SERVER-DERIVED org carried on the Supervisor's worker
    dispatch payload (never trusted from agent/subprocess output).

    ``ledger_broker`` (CIT-834) asks the vender to add the tool-execution
    ledger broker to the session; ``ledger_sink`` gets ``True`` when the vender
    confirms it did. The session then holds nothing for the ledger table itself.

    ``brokers_sink`` (CIT-826) receives the capability brokers the vender
    resolved for the agent's declared integrations, validated, so the caller
    can pass them to the agent child. The vend adds no credential for them:
    the broker URLs are granted to the same scoped session.

    PR-4 (owner decision 5750aeec: FAIL CLOSED, no grandfathering) replaces
    the former fail-OPEN contract (finding b): a vend refusal, a vend
    transport/parse failure, or a missing org_id now RAISE
    ``credential_guard.CredentialRefusal`` instead of returning ``None``.
    Returning ``None`` previously let the caller silently fall through to
    an un-vetted (ambient-role) dispatch; a raised ``CredentialRefusal`` is
    non-retryable and propagates to the dispatch gate, which refuses the
    node/task and never spawns the agent subprocess.

    The ONE remaining ``None`` return is the deliberately-unchanged
    "vending is not wired up in this deployment at all" case
    (``CREDENTIAL_VENDER_FUNCTION`` unset) — that is an environment
    configuration fact, not a vend failure, and is left to the dispatch
    gate's ``credential_mode`` decision (the explicit ``"none"`` sentinel
    for pure-compute agents, or a refusal otherwise).
    """
    if not CREDENTIAL_VENDER_FUNCTION:
        print("CREDENTIAL_VENDER_FUNCTION not set, skipping credential vending")
        return None

    if not isinstance(org_id, str) or not org_id:
        print(json.dumps({
            'level': 'ERROR',
            'component': 'WorkerWrapper',
            'action': 'credential_vend_refused_no_org',
            'agentId': agent_name,
            'error': 'org_id missing/empty on dispatch payload — refusing to '
                     'request scoped credentials (fail closed, no vender call).',
        }))
        raise CredentialRefusal(NO_ORG, agent_name)

    try:
        payload_data = {
            'agentId': agent_name,
            'requiredPermissions': required_permissions,
            'org': org_id,
        }
        if app_id:
            payload_data['appId'] = app_id
            payload_data['scope'] = 'agent'
        if ledger_broker:
            payload_data['ledgerBroker'] = True

        response = _get_lambda_client().invoke(
            FunctionName=CREDENTIAL_VENDER_FUNCTION,
            InvocationType='RequestResponse',
            Payload=json.dumps(payload_data),
        )
        payload = json.loads(response['Payload'].read())
        print(f"Credential vender response: {json.dumps({k: v for k, v in payload.items() if k!= 'credentials'})}")

        if payload.get('error'):
            print(f"Credential vender error: {payload['error']}")
            raise CredentialRefusal(VEND_REFUSED, agent_name)

        if brokers_sink is not None:
            brokers_sink.extend(_valid_capability_brokers(payload.get('capabilityBrokers')))
        if ledger_sink is not None and payload.get('ledgerBroker') is True and payload.get('credentials'):
            ledger_sink.append(True)
        return payload.get('credentials')
    except CredentialRefusal:
        raise
    except Exception as e:
        print(f"Failed to invoke credential vender: {e}")
        raise CredentialRefusal(VEND_FAILED, agent_name) from e

def _vend_ledger_only_session(
    agent_id: str, org_id: str, ledger_url: str, ledger_sink: list,
) -> dict | None:
    """A session that can call the ledger broker and nothing else, for an agent
    that declares ``credentialMode: none`` (CIT-834).

    ``None`` when the broker is not configured, the vender is not wired, or the
    vend is refused or fails: the agent then runs credential-less as before and
    any tool call fails closed at the idempotency hook. A refusal here never
    stops an agent that calls no tool.
    """
    if not ledger_url:
        return None
    try:
        return get_scoped_credentials(
            agent_id, {}, org_id=org_id, ledger_broker=True, ledger_sink=ledger_sink,
        )
    except CredentialRefusal as refusal:
        print(json.dumps({
            'level': 'WARN', 'component': 'WorkerWrapper',
            'action': 'ledger_session_unavailable', 'agentId': agent_id,
            'reason': refusal.reason,
        }))
        return None


def _prepare_governance_snapshot(
    execution_id: str, org_id: str | None = None, *, agent_id: str,
    node_id: str | None = None, declared_tools: list | None = None,
    run_id: str | None = None,
) -> str | None:
    """Load the constitution gate's read-only evidence with the worker's role.

    ``org_id`` is the execution's organisation, resolved by the caller before
    this call so the snapshot carries that org's effective enforcement mode
    (CIT-217 slice 2). An empty or missing org yields the deployment values.

    ``agent_id`` is the agent the child runs as: the snapshot holds only the
    rows that agent's tool checks can reach (CIT-642). ``node_id`` is the
    dispatching node: the execution record keeps only its status and that
    node's status (CIT-679).

    ``declared_tools`` and ``run_id`` are the two inputs the child's constitution
    gate takes from its environment; with them the parent computes the per-tool
    verdict table it compares the child's findings with (CIT-664, shadow).

    None (logged) leaves the subprocess to read live, which fails closed.
    """
    try:
        from constitution_gate import prepare_governance_snapshot
        return prepare_governance_snapshot(
            execution_id=execution_id, org_id=org_id or None, agent_id=agent_id,
            node_id=node_id, directory=_begin_invocation_dir(),
            declared_tools=declared_tools, run_id=run_id,
        )
    except Exception:  # noqa: BLE001 — subprocess falls back to a fail-closed live read
        print(json.dumps({
            'level': 'ERROR', 'component': 'WorkerWrapper',
            'action': 'governance_snapshot_unavailable', 'executionId': execution_id,
        }))
        return None


def _governance_snapshot_sha256(path: str | None) -> str | None:
    if not path:
        return None
    from constitution_gate import snapshot_sha256
    return snapshot_sha256(path)


def _governance_verdict_table(path: str | None):
    """The parent's constitution verdict table for this snapshot, or None.

    The drain writes the constitution findings from it (CIT-664). Any failure
    yields None, and the drain then writes only the rows that need no table.
    """
    if not path:
        return None
    try:
        from constitution_gate import snapshot_verdict_table
        return snapshot_verdict_table(path)
    except Exception:  # noqa: BLE001 — shadow must never break the drain
        print(json.dumps({
            'level': 'WARN', 'component': 'WorkerWrapper',
            'action': 'governance_verdict_table_unavailable',
        }))
        return None


def _governance_constitution_mode(path: str | None) -> str | None:
    """The enforcement mode the parent loaded for this snapshot, or None.

    The child follows it when the table cannot be trusted (CIT-664); None
    leaves it unset and the child treats that as strict.
    """
    if not path:
        return None
    try:
        from constitution_gate import snapshot_enforcement_mode
        return snapshot_enforcement_mode(path)
    except Exception:  # noqa: BLE001 — an unset mode means strict
        print(json.dumps({
            'level': 'WARN', 'component': 'WorkerWrapper',
            'action': 'governance_constitution_mode_unavailable',
        }))
        return None


def _outbox_identity(msg, org_id: str, snapshot_path: str | None):
    """What the parent knows about this node dispatch, for stamping ledger rows.

    Everything here comes from the validated dispatch message, the execution
    row and the parent's own trace context, never from the outbox file.
    """
    from constitution_gate import OutboxIdentity, snapshot_scope_ids
    trace_id = None
    try:
        import common.tracing as tracing
        ctx = tracing.active_trace_context()
        if ctx and ctx.get('traceId'):
            trace_id = ctx['traceId']
    except Exception:  # noqa: BLE001 — trace id is best-effort evidence
        trace_id = None
    return OutboxIdentity(
        workflow_id=msg.execution_id,
        org_id=org_id or '',
        agent_id=msg.agent_id,
        run_id=getattr(msg, 'run_id', None) or '',
        trace_id=trace_id,
        node_id=msg.node_id,
        allowed_scopes=snapshot_scope_ids(snapshot_path),
    )


def _remove_governance_snapshot(path: str | None) -> None:
    if not path:
        return
    from constitution_gate import remove_governance_snapshot
    remove_governance_snapshot(path)


def _prepare_governance_outbox() -> str | None:
    """Create the private file the subprocess queues its governance findings in.

    None (logged) leaves the subprocess to write directly, which fails closed.
    """
    try:
        from constitution_gate import prepare_findings_outbox
        return prepare_findings_outbox(directory=_begin_invocation_dir())
    except Exception:  # noqa: BLE001 — subprocess falls back to a fail-closed direct write
        print(json.dumps({
            'level': 'ERROR', 'component': 'WorkerWrapper',
            'action': 'governance_outbox_unavailable',
        }))
        return None


def _drain_governance_outbox(
    path: str | None, execution_id: str, identity=None, verdict_table=None,
):
    """Write the subprocess's queued findings with the worker's own role and
    remove the file. Never raises.

    Returns an ``AgentExecutionError`` when a PERMIT finding (a tool that
    ran) could not be recorded, else None. The caller raises it so the node
    fails through the existing node-failure path with the same
    ``LedgerWriteError`` class a governance-write refusal carries.
    """
    if not path:
        return None
    try:
        from constitution_gate import drain_findings_outbox, remove_findings_outbox
    except Exception:  # noqa: BLE001 — worker-bundle sibling; cannot drain without it
        print(json.dumps({
            'level': 'ERROR', 'component': 'WorkerWrapper',
            'action': 'governance_outbox_drain_unavailable', 'executionId': execution_id,
        }))
        return None
    try:
        result = drain_findings_outbox(
            path, expected_workflow_id=execution_id, identity=identity,
            verdict_table=verdict_table,
        )
    except Exception:  # noqa: BLE001 — drain must never mask the dispatch outcome
        print(json.dumps({
            'level': 'ERROR', 'component': 'WorkerWrapper',
            'action': 'governance_outbox_drain_failed', 'executionId': execution_id,
        }))
        return AgentExecutionError(
            'LedgerWriteError',
            'audit_write_failed: governance findings outbox could not be drained',
        )
    finally:
        remove_findings_outbox(path)
    print(json.dumps({
        'level': 'ERROR' if result.failed else 'INFO',
        'component': 'WorkerWrapper',
        'action': 'governance_outbox_drained',
        'executionId': execution_id,
        'written': result.written,
        'failed': result.failed,
        'rejected': getattr(result, 'rejected', 0),
    }))
    if result.permit_failures:
        return AgentExecutionError(
            'LedgerWriteError',
            'audit_write_failed: %d governance finding(s) for executed tool '
            'calls could not be recorded (%s)' % (
                len(result.permit_failures), ', '.join(result.permit_failures[:5]),
            ),
        )
    return None


# ---------------------------------------------------------------------------
# Agent runner function (CIT-812)
#
# The agent child runs in ``citadel-agent-runner-tenant-<env>``, a function
# whose execution role holds no data permissions and which has Lambda tenant
# isolation (CIT-866): every invoke names a tenant, the organisation of the run,
# and Lambda never serves two organisations from one execution environment.
# This process sends it the run and reads back the child's exit status, output
# and queued governance findings.
# ---------------------------------------------------------------------------
AGENT_RUNNER_FUNCTION_ENV = 'AGENT_RUNNER_FUNCTION'
# The child's own time limit (the function's limit is 15 minutes).
AGENT_RUNNER_TIMEOUT_SECONDS = 840
# A synchronous invoke accepts 6 MB; keep headroom for the envelope.
AGENT_RUNNER_MAX_REQUEST_BYTES = 5_500_000
# The invoke may run for the whole function time limit; never retry it, since
# a retry would run the agent twice.
AGENT_RUNNER_READ_TIMEOUT_SECONDS = 905
_agent_runner_client = None


def _agent_runner_function_name() -> str:
    name = os.environ.get(AGENT_RUNNER_FUNCTION_ENV)
    if not name:
        print(json.dumps({'level': 'ERROR', 'component': 'WorkerWrapper',
                          'action': 'agent_runner_not_configured'}))
        raise AgentExecutionError(
            'AgentRunnerNotConfigured',
            f'{AGENT_RUNNER_FUNCTION_ENV} is not set; agent code is never run in the worker process',
        )
    return name


def _get_agent_runner_client():
    """Lazily construct the Lambda client used to invoke the agent runner."""
    global _agent_runner_client
    if _agent_runner_client is None:
        from botocore.config import Config
        _agent_runner_client = boto3.client('lambda', config=Config(
            connect_timeout=10,
            read_timeout=AGENT_RUNNER_READ_TIMEOUT_SECONDS,
            retries={'max_attempts': 1, 'mode': 'standard'},
        ))
    return _agent_runner_client


def _read_file_b64(path, *, what: str) -> str | None:
    """Base64 of a local file, or None (logged) when it cannot be read."""
    if not path:
        return None
    try:
        with open(path, 'rb') as fh:
            return base64.b64encode(fh.read()).decode('ascii')
    except OSError as exc:
        print(json.dumps({'level': 'WARN', 'component': 'WorkerWrapper',
                          'action': f'{what}_unreadable', 'error': type(exc).__name__}))
        return None


def _build_agent_runner_payload(request, scoped_credentials, extra_env, credential_mode) -> bytes:
    """The serialised request to the agent runner function.

    ``baseEnv`` is this process's environment with every ambient AWS
    credential key removed, so the runner can give the child the same
    application configuration the child had before. The worker's own
    credentials are never sent.
    """
    scoped = None
    if credential_mode == 'scoped':
        scoped = {key: scoped_credentials[key]
                  for key in ('accessKeyId', 'secretAccessKey', 'sessionToken')}
    event = {
        'version': agent_runner_host.CONTRACT_VERSION,
        'credentialMode': credential_mode,
        'scopedCredentials': scoped,
        'baseEnv': scrub_ambient_aws_env(os.environ.copy()),
        'extraEnv': extra_env,
        'request': request,
        'moduleSource': _read_file_b64(loaded_module_path(), what='agent_module'),
        'governanceSnapshot': _read_file_b64(
            extra_env.get(agent_runner_host.SNAPSHOT_FILE_ENV), what='governance_snapshot'),
        'wantOutbox': bool(extra_env.get(agent_runner_host.FINDINGS_OUTBOX_ENV)),
        'timeoutSeconds': AGENT_RUNNER_TIMEOUT_SECONDS,
    }
    body = json.dumps(event).encode('utf-8')
    if len(body) > AGENT_RUNNER_MAX_REQUEST_BYTES:
        raise AgentExecutionError(
            'AgentRunnerPayloadTooLarge',
            f'run of {len(body)} bytes exceeds the {AGENT_RUNNER_MAX_REQUEST_BYTES} byte invoke limit',
        )
    return body


def _count_agent_runner_failure(kind: str) -> None:
    """Count one run that the agent runner function itself failed (CIT-872).

    ``kind`` is ``unavailable`` (the invoke raised, for example on a throttle),
    ``function_error`` or ``bad_response``. It goes in the log line only: the
    metric has no dimension, so one alarm covers all three. Neither line holds
    the payload, the answer or an exception text. Never raises: a telemetry
    failure must not change the error the run fails with.
    """
    try:
        print(json.dumps({'level': 'ERROR', 'component': 'WorkerWrapper',
                          'action': 'agent_runner_failed', 'kind': kind,
                          'metric': emf_metrics.METRIC_AGENT_RUNNER_FAILED}))
        emf_metrics.emit_count(emf_metrics.METRIC_AGENT_RUNNER_FAILED, 1)
    except Exception as exc:  # noqa: BLE001 — telemetry must never raise
        print(json.dumps({'level': 'WARN', 'component': 'WorkerWrapper',
                          'action': 'agent_runner_failed_metric_error',
                          'error': type(exc).__name__}))


def _invoke_agent_runner(payload: bytes, tenant_id: str) -> dict:
    """Invoke the agent runner function once and return its parsed result.

    ``tenant_id`` is the encoded organisation of the run
    (``runner_tenant.encode_tenant_id``): the function has tenant isolation, so
    Lambda refuses an invoke without it and serves each id from execution
    environments of its own. This is the only call of the runner function.

    Never retried. Failure text names the error type only: the payload holds
    credentials and is never echoed.
    """
    name = _agent_runner_function_name()
    started = time.monotonic()
    try:
        response = _get_agent_runner_client().invoke(
            FunctionName=name, InvocationType='RequestResponse', Payload=payload,
            TenantId=tenant_id,
        )
        raw = response['Payload'].read()
    except Exception as exc:  # noqa: BLE001 — any transport failure fails the run
        print(json.dumps({'level': 'ERROR', 'component': 'WorkerWrapper',
                          'action': 'agent_runner_invoke_failed', 'error': type(exc).__name__}))
        _count_agent_runner_failure('unavailable')
        raise AgentExecutionError(
            'AgentRunnerUnavailable',
            f'agent runner function could not be invoked ({type(exc).__name__})',
        ) from None
    try:
        body = json.loads(raw)
    except (TypeError, ValueError):
        _count_agent_runner_failure('bad_response')
        raise AgentExecutionError(
            'AgentRunnerBadResponse', 'agent runner function returned a body that is not JSON',
        ) from None
    if response.get('FunctionError'):
        error_type = body.get('errorType') if isinstance(body, dict) else None
        error_message = body.get('errorMessage') if isinstance(body, dict) else None
        print(json.dumps({'level': 'ERROR', 'component': 'WorkerWrapper',
                          'action': 'agent_runner_function_error', 'errorType': error_type}))
        _count_agent_runner_failure('function_error')
        raise AgentExecutionError(
            'AgentRunnerError',
            f'agent runner function failed: {error_type}: {str(error_message)[:300]}',
        )
    print(json.dumps({'level': 'INFO', 'component': 'WorkerWrapper', 'action': 'agent_runner_invoked',
                      'requestBytes': len(payload), 'durationMs': int((time.monotonic() - started) * 1000)}))
    return body


def _validate_agent_runner_result(result) -> None:
    """Refuse a response that is not the version-1 shape the worker relies on."""
    ok = (
        isinstance(result, dict)
        and result.get('version') == agent_runner_host.CONTRACT_VERSION
        and isinstance(result.get('returncode'), int) and not isinstance(result.get('returncode'), bool)
        and isinstance(result.get('timedOut'), bool)
        and isinstance(result.get('stdout'), str)
        and isinstance(result.get('stderr'), str)
        and (result.get('outbox') is None or isinstance(result.get('outbox'), str))
    )
    if not ok:
        _count_agent_runner_failure('bad_response')
        raise AgentExecutionError(
            'AgentRunnerBadResponse', 'agent runner function returned an unexpected response shape',
        )


def _store_runner_outbox(path: str, encoded: str) -> None:
    """Write the findings the child queued, byte for byte, into the file the
    parent drains. The drain decodes it strictly, as it did when the child
    wrote the file itself."""
    try:
        data = base64.b64decode(encoded, validate=True)
        with open(path, 'wb') as fh:
            fh.write(data)
    except ValueError:
        _count_agent_runner_failure('bad_response')
        raise AgentExecutionError(
            'AgentRunnerBadResponse', 'agent runner function returned an outbox that is not base64',
        ) from None
    except OSError as exc:
        print(json.dumps({'level': 'ERROR', 'component': 'WorkerWrapper',
                          'action': 'governance_outbox_store_failed', 'error': type(exc).__name__}))
        raise AgentExecutionError(
            'LedgerWriteError',
            'audit_write_failed: governance findings from the agent runner could not be stored',
        ) from None


def run_agent_in_subprocess(request: dict, scoped_credentials: dict | None, extra_env: dict | None = None, *, raise_on_error: bool = False, usage_sink: list | None = None, awaiting_sink: list | None = None, credential_mode: str, tenant_org_id) -> str:
    """
    Run the agent code in the agent runner function and return its answer.

    The worker never runs agent code. It sends the request, the scoped
    credentials and the files the child needs to the agent runner function
    (``agent_runner_host``), whose execution role holds no data permissions,
    and interprets the child's output exactly as it did when the child ran
    here (CIT-812: the earlier hardening of this process was refused by the
    Lambda sandbox, so the worker could not start).

    PR-4 (owner decision 5750aeec: FAIL CLOSED, no grandfathering) deletes
    the former ambient-inherit branch entirely (finding 9ef192d1's
    documented backward-compat path, "the agent runs using the Lambda's
    ambient IAM role when no requiredPermissions are declared"). The child
    env is now ALWAYS built by scrubbing every ambient AWS credential
    env var and then injecting ONLY the narrow, explicitly-chosen
    credential source — never both, never neither by accident:

    * ``credential_mode='scoped'`` requires a non-empty *scoped_credentials*
      dict; the child sees ONLY the narrowed role. Missing/empty credentials
      raise ``credential_guard.CredentialRefusal`` and ``subprocess.run`` is
      NEVER called — refusal happens before a subprocess is ever spawned.
    * ``credential_mode='none'`` is the explicit no-cloud sentinel for
      genuinely credential-less (pure-compute) agents: the child env carries
      NO AWS credential material at all.

    There is no third path. An agent that declares no ``requiredPermissions``
    and has not opted into the ``'none'`` sentinel is refused by the DISPATCH
    GATE before this function is ever called (see the two call sites in
    ``_process_workflow_node`` / the supervisor task path) — this function
    has no fallback of its own.

    ``raise_on_error`` controls the non-zero-exit behaviour. The default
    (False) preserves the supervisor task path: a failed subprocess returns a
    human-readable fallback string. The workflow-node path passes True so a
    subprocess failure raises and is surfaced as workflow.node.failed rather
    than a canned success.

    ``usage_sink`` is an optional list the caller supplies to collect worker
    usage records. The return type stays a bare ``str`` (backward
    compatible): the child's stdout envelope is
    ``{"response": str, "usage": [...]}`` (was response-only), and on a
    successful JSON parse this function extends ``usage_sink`` in place with
    the sanitized ``usage`` array via ``parse_usage_array``. Old
    ``{"response": ...}``-only stdout and legacy non-JSON stdout still parse
    exactly as before, leaving ``usage_sink`` unchanged (empty). Malformed
    usage data never raises here — ``parse_usage_array`` degrades to ``[]``.

    ``awaiting_sink`` (CIT-031) is the same pattern for the park signal: when
    the child held a tool call for approval, its envelope carries
    ``awaitingApproval`` and the sanitised calls are appended to the sink, so
    the signal recorded inside the child reaches the caller.

    ``tenant_org_id`` (CIT-866) is required: the organisation of the run, from
    the run's own server-side record (the execution row of a workflow node, the
    ``orgId`` the Supervisor stamped on a task dispatch), never from the agent,
    its code, its configuration or the run's input. It becomes the Lambda tenant
    id of the runner invoke. A run with no organisation, or one that cannot be
    written as a tenant id, is refused with ``CredentialRefusal`` before any
    client is built or invoke made: no default organisation stands in for it.
    """

    # Refuse before anything is sent: a scoped-mode request with no usable
    # credentials (or an unknown mode) raises ``CredentialRefusal`` and the
    # runner function is NEVER invoked. The runner builds the child's
    # environment itself; this call validates the request only.
    build_agent_credential_env({}, scoped_credentials, credential_mode=credential_mode)
    if scoped_credentials and credential_mode == 'scoped':
        print("Subprocess will use scoped credentials")
    elif credential_mode == 'none':
        print("Subprocess will run credential-less (explicit no-cloud sentinel)")

    try:
        tenant_id = runner_tenant.encode_tenant_id(tenant_org_id)
    except ValueError as exc:
        reason = NO_ORG if not (isinstance(tenant_org_id, str) and tenant_org_id.strip()) \
            else TENANT_ID_UNUSABLE
        print(json.dumps({'level': 'ERROR', 'component': 'WorkerWrapper',
                          'action': 'agent_runner_tenant_refused', 'reason': reason,
                          'error': str(exc)}))
        raise CredentialRefusal(reason) from None

    _agent_runner_function_name()  # fail fast; never fall back to running in-process

    # Governance and config overrides (stepConstraints, appConfig, modelOverride).
    extra_env = dict(extra_env or {})
    outbox_path = extra_env.get(agent_runner_host.FINDINGS_OUTBOX_ENV) or None

    payload = _build_agent_runner_payload(
        request, scoped_credentials, extra_env, credential_mode,
    )
    result = _invoke_agent_runner(payload, tenant_id)
    _validate_agent_runner_result(result)

    # The child's queued governance findings come back in the response; put
    # them in the file the parent drains, on every outcome including a timeout
    # (an empty outbox leaves the empty file the parent already created).
    if outbox_path and result['outbox']:
        _store_runner_outbox(outbox_path, result['outbox'])

    if result['timedOut']:
        raise subprocess.TimeoutExpired(
            cmd='agent_runner', timeout=AGENT_RUNNER_TIMEOUT_SECONDS,
            output=result['stdout'], stderr=result['stderr'],
        )

    # Log stderr from the child (agent print statements, errors)
    if result['stderr']:
        print(f"[agent stderr] {result['stderr']}")

    return _interpret_agent_result(
        result['returncode'], result['stdout'],
        raise_on_error=raise_on_error, usage_sink=usage_sink,
        awaiting_sink=awaiting_sink,
    )


def _extend_usage_sink(usage_sink, parsed) -> None:
    """Extend ``usage_sink`` from a parsed stdout envelope's ``usage`` array.

    Best-effort and never raises into dispatch — a malformed usage value
    degrades to no extension (``parse_usage_array`` returns ``[]``).
    """
    if usage_sink is None or not isinstance(parsed, dict):
        return
    try:
        usage_sink.extend(parse_usage_array(parsed.get('usage', [])))
    except Exception as exc:  # noqa: BLE001 — usage parsing must never break dispatch
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'usage_sink_extend_failed',
            'error': str(exc),
        }))


def _extend_awaiting_sink(awaiting_sink, parsed) -> None:
    """Extend ``awaiting_sink`` from a parsed stdout envelope's
    ``awaitingApproval`` list (CIT-031), keeping only well-formed calls.

    Raises ``AgentExecutionError`` when the child reported a park but the
    sanitiser is not bundled: parking on unvalidated data is not an option and
    completing the node would drop the held calls silently.
    """
    raw = parsed.get('awaitingApproval')
    if not raw:
        return
    if _approval_requests is None:  # pragma: no cover — bundle misconfiguration
        raise AgentExecutionError(
            'ApprovalSanitizerUnavailable',
            'agent reported a tool call awaiting approval but '
            'common.approval_requests is not bundled with the worker',
        )
    awaiting_sink.extend(_approval_requests.sanitize_pending_calls(raw))


def _interpret_agent_result(returncode, stdout, *, raise_on_error=False, usage_sink=None, awaiting_sink=None):
    """Pure result-builder mapping a subprocess ``(returncode, stdout)`` to a
    success response string OR an ``AgentExecutionError`` (finding 56d763d4).

    STRUCTURAL INVARIANT: a stdout envelope carrying the agent-body failure
    marker (``AGENT_EXECUTION_FAILURE_MARKER``) ALWAYS raises
    ``AgentExecutionError`` — for ANY ``returncode`` and ANY
    ``raise_on_error`` — carrying the exception CLASS and diagnostic. No caller
    can turn a marked (crashed) payload into a completed / success result; this
    is the single choke point both the workflow-node and supervisor paths flow
    through, so the "crash recorded as success" defect cannot recur on any
    path.

    This guard now covers TWO producers of the marker in ``agent_runner``, both
    of which must fail the node and can never complete it (finding be80ccd7
    extends finding 56d763d4 from the exception path to the tool-result path):
      1. An agent-body EXCEPTION (``build_failure_envelope``) — errorClass is
         the raised exception type.
      2. A governance / infrastructure REFUSAL during a turn that otherwise
         COMPLETED normally (``build_refusal_envelope``) — a ``LedgerError``
         from the idempotency/ledger gate that strands swallowed into an
         error-status ToolResult; errorClass is the LedgerError subclass. A
         DOMAIN-level tool error (the tool ran and returned status=error, or
         the agent handled it) records NO refusal and produces a normal success
         envelope, so it is NOT blanket-failed here.

    Non-marker outcomes preserve the pre-fix contract exactly:
      * non-zero exit + raise_on_error=True  -> raise (node path -> node.failed)
      * non-zero exit + raise_on_error=False -> canned fallback (supervisor path)
      * zero exit                            -> parsed 'response' (or raw stdout)
    """
    text = (stdout or '').strip()
    parsed = None
    if text:
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError:
            parsed = None

    # Usage is captured even on failure (harmless — dropped for failed nodes).
    _extend_usage_sink(usage_sink, parsed)

    # Structural guard: a failure-marked envelope can NEVER be a success. This
    # precedes the returncode/raise_on_error branches deliberately.
    if isinstance(parsed, dict) and parsed.get(AGENT_EXECUTION_FAILURE_MARKER) is True:
        raise AgentExecutionError(
            parsed.get('errorClass'),
            parsed.get('error'),
        )

    # A tool call held for approval (CIT-031): the hook runs inside the agent
    # child, so the park signal reaches this process only through the stdout
    # envelope. Read AFTER the failure-marker guard above (a failed run never
    # parks) and BEFORE the response is returned, sanitised because the child
    # is model-influenced.
    if awaiting_sink is not None and isinstance(parsed, dict) and returncode == 0:
        _extend_awaiting_sink(awaiting_sink, parsed)

    if returncode != 0:
        print(f"Agent subprocess exited with code {returncode}")
        if raise_on_error:
            raise AgentExecutionError(
                'AgentSubprocessError',
                f"Agent subprocess exited with code {returncode}",
            )
        return _SUBPROCESS_FALLBACK_RESPONSE

    # Parse the response from stdout (success path).
    if isinstance(parsed, dict):
        return parsed.get('response', text)
    return text or "Agent produced no output"

def _ledger_org_id(dispatch_org_id, agent_record) -> str | None:
    """Organisation to stamp on the ``task.completion`` usage event (CIT-580).

    The dispatch payload's server-derived ``orgId`` wins. When the dispatch
    carries none, the org of the agent row this worker loaded is used. A
    platform sentinel (``All Organizations``)
    is never returned: spend filed under a shared sentinel belongs to no
    tenant, so the ledger writer's own resolution decides instead. Never
    raises.
    """
    from common.tenant_guard import ALL_ORGS

    if isinstance(dispatch_org_id, str) and dispatch_org_id:
        return dispatch_org_id
    row_org = agent_record.get('orgId') if isinstance(agent_record, dict) else None
    if isinstance(row_org, str) and row_org and row_org != ALL_ORGS:
        return row_org
    return None


def post_task_complete(response, agent_use_id, agent_name, orchestration_id, *, usage=None, org_id=None):
    """Publish the supervisor-task completion event.

    ``usage`` is additive and optional: a list of worker usage records
    (or ``None``). The Detail always carries a ``'usage'`` key — ``usage or
    []`` so a missing/None value degrades to an empty list rather than
    omitting the key or passing ``None`` through to consumers.

    ``org_id`` (CIT-580) is the organisation the spend belongs to. The cost
    ledger files each row under ``ORG#<orgId>``, so an event without it lands
    under ``ORG#UNKNOWN``. The key is omitted, not nulled, when ``org_id`` is
    empty, which keeps the Detail byte-identical to the pre-CIT-580 shape.
    """
    client = boto3.client('events')

    COMPLETION_BUS_NAME = os.environ.get('COMPLETION_BUS_NAME')
    detail = {
        'orchestration_id': orchestration_id,
        'data': f"Task completed, details: {response}",
        'agent_use_id': agent_use_id,
        'node': agent_name,
        'usage': usage or [],
    }
    if org_id:
        detail['orgId'] = org_id
    event = {
        'Source': 'task.completion',
        'DetailType': 'task.completion',
        'EventBusName': COMPLETION_BUS_NAME,
        'Detail': json.dumps(detail)
    }
    print(f"posting event, {json.dumps(event)}")
    response = client.put_events(Entries=[event])
    print(f"event posted: {response}")
    return f"event posted: {event}"

def _persist_node_completion(msg, *, output, usage):
    """Durably persist a completed node's result to EXECUTIONS_TABLE BEFORE the
    worker emits ``workflow.node.completed`` (write-then-signal, decision O2).

    Conditional first-write-wins (``ConditionExpression: status <> completed``)
    so a duplicate or re-dispatched worker cannot overwrite an existing
    completion — whoever writes first wins; a later write is a benign no-op.
    Writes the same five nodeResults attributes the stepRunner does
    (status/completedAt/output/usage/usageTotals) so the persisted node shape
    is identical regardless of which writer wins.

    IAM (decision O2, HARD GATE): the worker's grant on EXECUTIONS_TABLE is
    ``dynamodb:UpdateItem`` ONLY, further restricted by FGAC
    (``dynamodb:Attributes`` = nodeResults, executionId) — NEVER a bare
    ``grantWriteData`` (which would grant Put/Delete and every attribute). See
    backend/lib/arbiter-stack.ts. The ConditionExpression here is a CORRECTNESS
    guard (first-write-wins), NOT a security boundary — a compromised worker
    can omit it; the IAM attribute-scope is what structurally prevents it from
    writing execution-level status/orgId/output.

    EXACTLY-ONCE LIMIT (decision O7): this guarantees the RECORDED-STATE
    invariant only — exactly one ``completed`` result is recorded per node
    (first-write-wins drops any second write). It does NOT provide agent-side
    exactly-once: if the watchdog re-dispatches a node whose original worker
    was merely slow (not dead), the agent BODY runs twice and only the first
    recorded completion survives. Downstream agent bodies must therefore be
    designed idempotent. A dispatch-generation/lease token would be required
    for true agent-side once and is deferred (see docs/EVENTBRIDGE_CATALOG.md
    and docs/TRACING_RUNBOOK.md).

    Defensive: when ``EXECUTIONS_TABLE`` is unset (a pre-feature deploy or a
    unit path) the durable write is skipped — the stepRunner's own conditional
    completion write remains the backstop; emission is never blocked on a
    missing table binding. A non-conditional DynamoDB error is logged and
    RE-RAISED so the signal is NOT emitted for an unpersisted completion (SQS
    redelivery + first-write-wins recover it), preserving the
    signal-only-after-durable-write invariant.
    """
    table_name = os.environ.get('EXECUTIONS_TABLE')
    if not table_name:
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'node_completion_persist_skipped_no_table',
            'executionId': msg.execution_id,
            'nodeId': msg.node_id,
        }))
        return

    sanitized_usage = parse_usage_array(usage or [])
    usage_totals = aggregate_usage(sanitized_usage)
    now = _now_iso()
    try:
        _get_dynamodb().Table(table_name).update_item(
            Key={'executionId': msg.execution_id},
            UpdateExpression=(
                'SET nodeResults.#nid.#status = :status, '
                'nodeResults.#nid.#completedAt = :completedAt, '
                'nodeResults.#nid.#output = :output, '
                'nodeResults.#nid.#usage = :usage, '
                'nodeResults.#nid.#usageTotals = :usageTotals'
            ),
            ConditionExpression='nodeResults.#nid.#status <> :completed',
            ExpressionAttributeNames={
                '#nid': msg.node_id,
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
                ':usageTotals': usage_totals,
                ':completed': 'completed',
            },
        )
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            # Node already completed (duplicate / re-dispatch) — benign
            # first-write-wins loss. Proceed to signal (advancement is
            # idempotent).
            print(json.dumps({
                'level': 'INFO',
                'component': 'WorkerWrapper',
                'action': 'node_completion_already_persisted',
                'executionId': msg.execution_id,
                'nodeId': msg.node_id,
            }))
            return
        # A real write error — never swallow, and never emit an unpersisted
        # completion. Re-raise so the Lambda invocation fails and SQS
        # redelivers the dispatch (first-write-wins makes the retry safe).
        print(json.dumps({
            'level': 'ERROR',
            'component': 'WorkerWrapper',
            'action': 'node_completion_persist_failed',
            'executionId': msg.execution_id,
            'nodeId': msg.node_id,
            'error': str(exc),
        }))
        raise

def _emit_node_result(
    msg, *, status, output=None, error=None, usage=None, trace_context=None,
    worker_started_at=None,
):
    """Emit a workflow node-result event (completed/failed) to the agent event
    bus the step runner consumes.

    Reuses the worker's existing EventBridge PutEvents client and bus-name env
    (COMPLETION_BUS_NAME, which resolves to the same citadel-agents bus the
    step runner's node.completed/failed rules listen on). This is SEPARATE from
    the supervisor task.completion path in post_task_complete — a distinct
    Source/DetailType, not a different client or bus.

    ``usage`` is additive and optional: forwarded to
    ``workflow_contract.build_node_result_detail`` so a completed result also
    carries a top-level ``usage`` key (in addition to the existing
    ``output['usage']``) for the step runner's usage rollup. Ignored for a
    failed result (the contract already drops it there).

    ``trace_context`` is additive and optional (architect task
    f4f4bab3-7a07-4acf-ba43-ba43bb488444, R17): forwarded to
    ``workflow_contract.build_node_result_detail`` so the emitted Detail
    carries a top-level ``traceContext`` key when available, regardless of
    ``status``. Omitted entirely when None, keeping the Detail
    byte-identical to pre-feature callers.

    ``worker_started_at`` is additive and optional (queue-wait metric): this
    invocation's start timestamp, forwarded alongside ``msg.dispatched_at``
    (the step runner's dispatch timestamp, carried on the parsed dispatch
    message) so the step runner can compute a queue-wait duration without a
    second round trip. Regardless of ``status`` — a failed node still had a
    queue wait worth measuring.

    ``run_id`` (Pass 1, decision f1cbd5ef) is read off ``msg.run_id`` — the
    server-minted correlation id already carried on the parsed dispatch
    message — and forwarded to ``build_node_result_detail`` regardless of
    ``status``. Never fabricated: ``msg.run_id`` is ``None`` for any
    pre-runId dispatch message, and the Detail is byte-identical in that
    case.
    """
    detail = workflow_contract.build_node_result_detail(
        execution_id=msg.execution_id,
        node_id=msg.node_id,
        workflow_id=msg.workflow_id,
        agent_id=msg.agent_id,
        status=status,
        output=output,
        error=error,
        usage=usage,
        trace_context=trace_context,
        dispatched_at=getattr(msg, 'dispatched_at', None),
        worker_started_at=worker_started_at,
        run_id=getattr(msg, 'run_id', None),
        # orgId (chatter-producer stamping fix): forwarded from the
        # dispatch message's org_id (the execution's orgId, carried by the
        # step runner at dispatch time) regardless of status. None for any
        # pre-org_id dispatch message, keeping the Detail byte-identical.
        org_id=getattr(msg, 'org_id', None),
    )
    detail_type = (
        workflow_contract.NODE_COMPLETED_DETAIL_TYPE
        if status == workflow_contract.STATUS_COMPLETED
        else workflow_contract.NODE_FAILED_DETAIL_TYPE
    )
    client = boto3.client('events')
    entry = {
        'Source': workflow_contract.WORKFLOW_EVENT_SOURCE,
        'DetailType': detail_type,
        'EventBusName': os.environ.get('COMPLETION_BUS_NAME'),
        'Detail': json.dumps(detail),
    }
    print(f"posting node-result event: {json.dumps(entry)}")
    result = client.put_events(Entries=[entry])
    print(f"node-result event posted: {result}")


def _emit_awaiting_approval_event(
    msg, *, awaiting_signals: list[dict],
):
    """Emit a ``workflow.node.awaiting_approval`` event to the agent event bus
    so the step runner parks the node (CIT-030/CIT-031).

    Called when the governance evaluator returned REQUIRE_APPROVAL for a tool
    call and APPROVAL_GATE_ENABLED is active. The node is NOT completed or
    failed — the step runner parks it as ``awaiting_approval`` and waits for
    a future approval-decision event to resume it.

    ``awaiting_signals`` is the sanitised list the agent child reported in its
    stdout envelope (``run_agent_in_subprocess(awaiting_sink=...)``) — one
    entry per tool call that was held. EVERY call goes into ``calls`` so one
    decision covers them all; the first call also drives the legacy top-level
    ``toolName`` / ``reason`` / ``idempotencyKey`` fields. Scope ids always
    come from the dispatch message, never from the child.
    """
    if not awaiting_signals:
        return

    signal = awaiting_signals[0]
    detail = {
        'executionId': msg.execution_id,
        'nodeId': msg.node_id,
        'workflowId': getattr(msg, 'workflow_id', ''),
        'requestType': 'tool_approval',
        'toolName': signal.get('toolName', ''),
        'reason': f"require_approval:{signal.get('toolName', '')}",
        'idempotencyKey': signal.get('idempotencyKey', ''),
        'calls': awaiting_signals,
    }
    client = boto3.client('events')
    entry = {
        'Source': workflow_contract.WORKFLOW_EVENT_SOURCE,
        'DetailType': workflow_contract.NODE_AWAITING_APPROVAL_DETAIL_TYPE,
        'EventBusName': os.environ.get('COMPLETION_BUS_NAME'),
        'Detail': json.dumps(detail),
    }
    print(f"posting awaiting-approval event: {json.dumps(entry)}")
    result = client.put_events(Entries=[entry])
    print(f"awaiting-approval event posted: {result}")

def extract_node_overrides(configuration) -> tuple[str | None, str | None]:
    """Extract ``(model_override, system_prompt_addition)`` from a
    node-dispatch ``configuration`` (decision 59376546).

    Exactly TWO keys are consumed — ``modelOverride`` and
    ``systemPromptAddition``. All other keys (including the explicitly
    deferred ``toolRestrictions``) are IGNORED for forward compatibility.

    Validation parity with the supervisor task path: only a present,
    non-empty STRING value applies (``apply_system_prompt_addition`` no-ops
    on falsy values; ``build_subprocess_env`` omits MODEL_OVERRIDE when
    ``None``). Size caps are enforced downstream in worker_governance: a
    ``systemPromptAddition`` over the cap (WORKER_MAX_PROMPT_ADDITION_CHARS,
    default 4000) is skipped, never truncated, and a ``modelOverride`` over
    256 chars is not installed. Defensive by contract: tolerates a dict, a
    JSON-string object, or ``None``. NEVER raises on malformed input — a
    WARN is logged and no overrides are returned, so the node still
    executes.
    """
    raw = configuration
    if raw is None:
        return None, None
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            raw = None
    if not isinstance(raw, dict):
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'node_configuration_ignored',
            'error': 'node configuration is not an object: '
                     f'{type(configuration).__name__}',
        }))
        return None, None

    def _string_override(key: str) -> str | None:
        value = raw.get(key)
        if isinstance(value, str) and value:
            return value
        if value is not None and not isinstance(value, str):
            print(json.dumps({
                'level': 'WARN',
                'component': 'WorkerWrapper',
                'action': 'node_configuration_ignored',
                'key': key,
                'error': f'expected a non-empty string, got {type(value).__name__}',
            }))
        return None

    return _string_override('modelOverride'), _string_override('systemPromptAddition')

def _extract_worker_trace_context(event, message_attributes):
    """Resolve the effective carried traceContext for a workflow-node
    dispatch (H3 SQS hop, architect task f4f4bab3-7a07-4acf-ba43-
    ba43bb488444, R16): the standard ``AWSTraceHeader`` SQS MessageAttribute
    takes priority (the attribute X-Ray/Lambda natively recognize for SQS
    linking); falls back to the message body's own ``traceContext`` (the
    belt-and-suspenders annotation floor) when the attribute is absent.
    Returns None when neither is present — never raises.
    """
    try:
        if isinstance(message_attributes, dict):
            attr = message_attributes.get('AWSTraceHeader')
            if isinstance(attr, dict):
                header = attr.get('stringValue') or attr.get('StringValue')
                if header:
                    return {'xrayTraceHeader': header}
    except Exception:  # noqa: BLE001 — extraction must never raise
        pass
    return extract_carried(event)

# (executionId, nodeId, callKey, armedAt) of every node-scope approval this
# process already consumed (CIT-606). ``armedAt`` (``rearmedAt`` when the grant
# was re-armed, else ``decidedAt``) is part of the key because a re-approval or
# a re-arm arms the grant again, and it must be usable exactly once more.
_CONSUMED_TOOL_APPROVALS: set = set()


def _consume_tool_approval(
    table,
    execution_id: str,
    node_id: str,
    call_key: str,
    armed_at,
) -> bool:
    """Consume a node-scope tool approval exactly once (CIT-606).

    A conditional ``UpdateItem`` sets
    ``nodeResults.<node>.toolApprovals.<callKey>.consumedAt`` only while the
    grant exists and has no ``consumedAt``. The agent child holds no AWS
    credentials, so the parent (which does) consumes the grant BEFORE the child
    may run the approved call. Returns True only when this call won the write.
    ``ConditionalCheckFailedException`` (already consumed) and any other write
    error return False: the call is then not approved and parks again (fail
    closed). The write touches only ``nodeResults``, inside the worker's
    existing attribute-scoped ``dynamodb:UpdateItem`` grant.
    """
    memo = (execution_id, node_id, call_key, str(armed_at))
    if memo in _CONSUMED_TOOL_APPROVALS:
        print(json.dumps({
            'level': 'INFO', 'component': 'WorkerWrapper',
            'action': 'tool_approval_not_granted', 'reason': 'already_consumed_in_process',
            'executionId': execution_id, 'nodeId': node_id, 'callKey': call_key,
        }))
        return False
    try:
        table.update_item(
            Key={'executionId': execution_id},
            UpdateExpression='SET nodeResults.#nid.#ta.#key.#consumedAt = :now',
            ConditionExpression=(
                'attribute_exists(nodeResults.#nid.#ta.#key) AND '
                'attribute_not_exists(nodeResults.#nid.#ta.#key.#consumedAt)'
            ),
            ExpressionAttributeNames={
                '#nid': node_id,
                '#ta': _approval_requests.TOOL_APPROVALS_ATTR,
                '#key': call_key,
                '#consumedAt': 'consumedAt',
            },
            ExpressionAttributeValues={':now': _now_iso()},
        )
    except ClientError as exc:
        reason = (
            'already_consumed'
            if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException'
            else f'consume_write_failed: {exc}'
        )
        print(json.dumps({
            'level': 'WARN', 'component': 'WorkerWrapper',
            'action': 'tool_approval_not_granted', 'reason': reason,
            'executionId': execution_id, 'nodeId': node_id, 'callKey': call_key,
        }))
        return False
    except Exception as exc:  # noqa: BLE001 — any write problem fails closed (call re-parks)
        print(json.dumps({
            'level': 'WARN', 'component': 'WorkerWrapper',
            'action': 'tool_approval_not_granted',
            'reason': f'consume_write_failed: {exc}',
            'executionId': execution_id, 'nodeId': node_id, 'callKey': call_key,
        }))
        return False
    _CONSUMED_TOOL_APPROVALS.add(memo)
    return True


def _read_approved_tool_calls(execution_id: str, node_id: str) -> list[str]:
    """Call keys approved for ``node_id`` of ``execution_id`` (CIT-031).

    ``approve_execution`` stores each approved tool call under
    ``nodeResults.<node>.toolApprovals`` in the write that flips the node back
    to pending, and, for a call whose approval policy has ``cache: execution``,
    the tool's scope key under the execution-level ``toolApprovalsExecution``
    map. The re-dispatch reads both here, SERVER-SIDE from the execution row
    (never from the dispatch message), and hands them to the agent child so the
    approved call runs instead of parking the node again. The child honours a
    tool-scope key only for a call whose policy asks for that scope.

    A node-scope approval is SINGLE-USE (CIT-606, Continuum 2026-12-04): each
    key is consumed here with a conditional write (:func:`_consume_tool_approval`)
    and handed to the child only when this call won it. A grant already carrying
    ``consumedAt``, a lost race, or a write error leaves the key out, so the call
    parks again. ``approve_execution`` clears ``consumedAt`` on re-approval.
    Execution-scope keys stay reusable by design.

    Strongly consistent (the approval was written an instant before the
    re-dispatch) and projected to this node's map plus the execution-level map.
    Best-effort and fail-safe: any read problem returns ``[]``, which only
    means a call may park again, never that an unapproved call runs.
    """
    table_name = os.environ.get('EXECUTIONS_TABLE')
    if not (table_name and execution_id and node_id) or _approval_requests is None:
        return []
    try:
        table = _get_dynamodb().Table(table_name)
        resp = table.get_item(
            Key={'executionId': execution_id},
            ProjectionExpression='nodeResults.#nid.#ta, #tae',
            ExpressionAttributeNames={
                '#nid': node_id,
                '#ta': _approval_requests.TOOL_APPROVALS_ATTR,
                '#tae': _approval_requests.EXECUTION_TOOL_APPROVALS_ATTR,
            },
            ConsistentRead=True,
        )
        item = resp.get('Item')
        if not isinstance(item, dict):
            return []
        node_results = item.get('nodeResults')
        node = node_results.get(node_id) if isinstance(node_results, dict) else None
        node_approvals = node.get(_approval_requests.TOOL_APPROVALS_ATTR) if isinstance(node, dict) else None
        exec_approvals = item.get(_approval_requests.EXECUTION_TOOL_APPROVALS_ATTR)

        keys: list = []
        if isinstance(node_approvals, dict):
            for call_key in _approval_requests.sanitize_call_keys(list(node_approvals)):
                entry = node_approvals.get(call_key)
                if isinstance(entry, dict) and entry.get('consumedAt'):
                    print(json.dumps({
                        'level': 'INFO', 'component': 'WorkerWrapper',
                        'action': 'tool_approval_not_granted', 'reason': 'already_consumed',
                        'executionId': execution_id, 'nodeId': node_id, 'callKey': call_key,
                    }))
                    continue
                # The moment this grant was last armed: a re-arm (CIT-808) keeps
                # the first approver's decidedAt and sets rearmedAt instead.
                armed_at = (
                    (entry.get('rearmedAt') or entry.get('decidedAt'))
                    if isinstance(entry, dict)
                    else None
                )
                if _consume_tool_approval(
                    table, execution_id, node_id, call_key, armed_at
                ):
                    keys.append(call_key)
        if isinstance(exec_approvals, dict):
            keys.extend(exec_approvals)
        return _approval_requests.sanitize_call_keys(keys)
    except Exception as exc:  # noqa: BLE001 — best-effort, fail-safe (nothing approved)
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'approved_tool_calls_read_failed',
            'executionId': execution_id,
            'nodeId': node_id,
            'error': str(exc),
        }))
        return []


def _approval_policies_enabled() -> bool:
    """True when ``APPROVAL_POLICIES_TABLE`` is configured for this worker
    (CIT-031). Unset means the policy phase is skipped end to end."""
    return bool((os.environ.get('APPROVAL_POLICIES_TABLE') or '').strip())


def _resolve_execution_org_id(execution_id: str) -> str:
    """Resolve an execution's ``orgId`` SERVER-SIDE from the execution row.

    Tool-call idempotency (PR1) org-scoping: ``orgId`` is the ledger PK prefix
    and provides structural cross-org isolation, so it MUST come from a
    trusted server-side source — the ``EXECUTIONS_TABLE`` row keyed by
    ``executionId`` — and NEVER from a subprocess-supplied payload that could
    be spoofed to cross orgs.

    Best-effort and non-fatal: returns ``''`` when the table binding is
    absent, the row/attribute is missing, or the read fails. An empty orgId is
    safe — ``executionId`` is globally unique, so the ledger key stays unique;
    the org prefix is defense-in-depth, not the uniqueness guarantee. Falls
    back to ``RELEASE_DEFAULT_ORG_ID`` (the same trusted env the release path
    uses) before ``''``. Never raises — org resolution must not fail a node.
    """
    table_name = os.environ.get('EXECUTIONS_TABLE')
    if table_name and execution_id:
        try:
            resp = _get_dynamodb().Table(table_name).get_item(
                Key={'executionId': execution_id}
            )
            org_id = (resp.get('Item') or {}).get('orgId')
            if isinstance(org_id, str) and org_id:
                return org_id
        except Exception as exc:  # noqa: BLE001 — org resolution is best-effort
            print(json.dumps({
                'level': 'WARN',
                'component': 'WorkerWrapper',
                'action': 'idempotency_org_resolve_failed',
                'executionId': execution_id,
                'error': str(exc),
            }))
    fallback = os.environ.get('RELEASE_DEFAULT_ORG_ID')
    return fallback if isinstance(fallback, str) and fallback else ''


def _resolve_run_tenant_org_id(execution_id: str) -> str:
    """The organisation of a workflow-node run, for the runner's tenant id
    (CIT-866). ``''`` when there is none.

    Read from the ``EXECUTIONS_TABLE`` row keyed by ``executionId``, the same
    server-side source as ``_resolve_execution_org_id`` and never from the
    dispatch payload, the agent record, the agent's code or the run's input.
    Unlike ``_resolve_execution_org_id`` it has no fallback: an execution row
    without an organisation, an unreadable row or an unset table gives ``''``,
    and ``run_agent_in_subprocess`` refuses the run. ``RELEASE_DEFAULT_ORG_ID``
    names a deployment-wide release seam, so using it would put every run
    without an organisation into one shared tenant. Never raises.
    """
    table_name = os.environ.get('EXECUTIONS_TABLE')
    if not (table_name and execution_id):
        return ''
    try:
        resp = _get_dynamodb().Table(table_name).get_item(Key={'executionId': execution_id})
        org_id = (resp.get('Item') or {}).get('orgId')
        if isinstance(org_id, str) and org_id.strip():
            return org_id
    except Exception as exc:  # noqa: BLE001 - no organisation means the run is refused
        print(json.dumps({
            'level': 'WARN',
            'component': 'WorkerWrapper',
            'action': 'runner_tenant_org_resolve_failed',
            'executionId': execution_id,
            'error': str(exc),
        }))
    return ''


#: CIT-123 slice 5 (scope A, interim): a compensation ``tool`` is resolved by
#: exact name from this REGISTRY, never by loading an agent's S3 module (that
#: loader resolves tools for an AGENT TURN inside the subprocess — a
#: compensation call is explicitly LLM-free/agent-free per D2, so it has no
#: agent config to load tools FROM). No compensation tool is registered here
#: today: no real compensation tool ships in ``arbiter/workerWrapper/tools/``
#: yet (only ``escalate.py`` exists there; ``close_ticket``/``release_lock``
#: are test-only fixtures in ``__tests__/test_compensation_executor.py``).
#: An unregistered tool name fails CLOSED — ``execute_compensation`` returns
#: ``compensation_failed`` with ``error_class='ToolNotFound'`` (see that
#: module) rather than raising, so the sink below still fires. Wiring real
#: compensation tools into this registry (or replacing it with a proper
#: resolver over the S3-bundled tool modules) is explicitly deferred; this
#: dict is the seam a future change plugs into, kept as a module-level
#: constant so a test can monkeypatch it without touching call sites.
COMPENSATION_TOOL_REGISTRY: dict = {}


def _compensation_tool_resolver(tool_name: str):
    return COMPENSATION_TOOL_REGISTRY.get(tool_name)


#: CIT-123 slice 5 (scope A, interim): the deny-list a compensation call is
#: evaluated against. The FORWARD agent path derives its denied-tool set from
#: three layered sources (stepConstraints.allowedTools, binding
#: toolRestrictions, eval-run forbiddenTools — see the union built earlier in
#: this file for the agent-turn path). A compensation call has none of that
#: per-node governance context available at the worker (it is dispatched
#: LLM-free, outside any agent turn) — so, for this interim slice, the
#: deny-list is this single flat, module-level set. This is intentionally
#: the SAME governance primitive (ComposedToolHook's deny-list phase) every
#: other tool call is evaluated against — see D2 — just sourced more simply
#: until a compensation-specific governance-context wiring (binding lookup
#: by tool name) is designed. Test-injectable via monkeypatch, same as
#: COMPENSATION_TOOL_REGISTRY above.
COMPENSATION_DENIED_TOOLS: set = set()


def _emit_compensation_result(result) -> None:
    """Publish a compensation-result event for ``result``
    (a ``compensation_executor.CompensationResult``) onto the SAME
    EventBridge bus / client ``_emit_node_result`` already uses, so the step
    runner's ``handle_compensation_result`` (routed via
    ``stepRunner/index.py``, slice 5) can advance or stop the unwind.

    This is the previously-missing half of the wire slice 3's
    ``_dispatch_compensation`` docstring anticipated but never built: nothing
    consumed a compensation's outcome before this function existed (confirmed
    by inspection — no prior caller of ``execute_compensation`` existed in
    this file).

    ``error`` on the wire detail prefers ``result.error_class`` (e.g.
    'GovernanceDenied', 'ToolNotFound', 'StaleWorkerFencedError') over
    ``result.error`` (a free-form human-readable message) — mirroring the
    SAME convention ``_process_workflow_node``'s exception handler already
    documents for the forward path: the executor's
    ``compensationSummary`` classification
    (``_summary_mark_stopped`` -> ``failure_taxonomy.classify``) is a
    CLASS-NAME lookup, so passing the free-form message here would make
    every compensation failure classify as UNKNOWN regardless of its real
    cause. The full human-readable message is still preserved in the log
    line above/below — only the WIRE 'error' field changes."""
    error_class_or_message = result.error_class or result.error or 'compensation_failed'
    detail = workflow_contract.build_compensation_result_detail(
        execution_id=result.execution_id,
        original_node_id=_origin_node_id_for_wire(result.node_id),
        workflow_id=result.workflow_id,
        tool=result.tool,
        status=(
            workflow_contract.STATUS_COMPLETED
            if result.status == compensation_executor.STATUS_COMPENSATED
            else workflow_contract.STATUS_FAILED
        ),
        output=result.result if isinstance(result.result, dict) else None,
        error=error_class_or_message,
    )
    detail_type = (
        workflow_contract.COMPENSATION_COMPLETED_DETAIL_TYPE
        if result.status == compensation_executor.STATUS_COMPENSATED
        else workflow_contract.COMPENSATION_FAILED_DETAIL_TYPE
    )
    client = boto3.client('events')
    entry = {
        'Source': workflow_contract.WORKFLOW_EVENT_SOURCE,
        'DetailType': detail_type,
        'EventBusName': os.environ.get('COMPLETION_BUS_NAME'),
        'Detail': json.dumps(detail),
    }
    print(f"posting compensation-result event: {json.dumps(entry)}")
    posted = client.put_events(Entries=[entry])
    print(f"compensation-result event posted: {posted}")


def _origin_node_id_for_wire(pseudo_or_origin_node_id: str) -> str:
    """Strip a ``'#comp'`` wire suffix if present (mirrors
    ``compensation_executor._origin_node_id``, duplicated here rather than
    imported to keep this module's only compensation-module dependency the
    deferred ``compensation_executor`` import above, matching the existing
    ``workflow_contract`` deferred-import convention)."""
    suffix = '#comp'
    if pseudo_or_origin_node_id.endswith(suffix):
        return pseudo_or_origin_node_id[: -len(suffix)]
    return pseudo_or_origin_node_id


def _process_workflow_compensation(event):
    """Run ONE governed compensation dispatch and emit its result.

    CIT-123 slice 5 (scope A): closes the gap between slice 4's
    ``execute_compensation`` (governed, LLM-free execution) and slice 3's
    ``handle_compensation_result`` (unwind advance/stop) — neither slice
    wired a caller for the other. ``event`` is the raw compensation-dispatch
    message body (``workflow_contract.build_compensation_dispatch_message``'s
    shape); ``recorded_output`` (the compensating node's recorded output,
    needed to render the template args) is read from the SAME
    ``EXECUTIONS_TABLE`` row the idempotency fence already reads, under
    ``nodeResults[originalNodeId].output`` — never re-fetched via a second
    path.

    Fail-closed, never raises: any exception constructing the call (missing
    table config, malformed dispatch) is caught and turned into a
    ``compensation_failed`` result so the sink still fires — mirroring
    ``_process_workflow_node``'s own try/except-then-emit-failure shape.
    """
    execution_id = event.get('execution_id', '')
    pseudo_node_id = event.get('node_id', '')
    origin_node_id = _origin_node_id_for_wire(pseudo_node_id)
    workflow_id = event.get('workflow_id', '')
    tool_name = event.get('tool', '')

    print(json.dumps({
        'level': 'INFO', 'component': 'WorkerWrapper',
        'action': 'workflow_compensation_started',
        'executionId': execution_id, 'nodeId': origin_node_id, 'tool': tool_name,
    }))

    try:
        org_id = _resolve_execution_org_id(execution_id)
        recorded_output = _load_recorded_node_output(execution_id, origin_node_id)
        result = compensation_executor.execute_compensation(
            event,
            recorded_output=recorded_output,
            org_id=org_id,
            denied_tools=COMPENSATION_DENIED_TOOLS,
            tool_resolver=_compensation_tool_resolver,
            agent_id='compensation-worker',
            workflow_definition_id=workflow_id,
        )
    except Exception as exc:  # noqa: BLE001 — never let a raise starve the sink
        print(json.dumps({
            'level': 'ERROR', 'component': 'WorkerWrapper',
            'action': 'workflow_compensation_crashed',
            'executionId': execution_id, 'nodeId': origin_node_id,
            'error': str(exc), 'errorClass': type(exc).__name__,
        }))
        result = compensation_executor.CompensationResult(
            execution_id=execution_id, node_id=pseudo_node_id, workflow_id=workflow_id,
            tool=tool_name, status=compensation_executor.STATUS_COMPENSATION_FAILED,
            error_class=type(exc).__name__, error=str(exc),
        )

    print(json.dumps({
        'level': 'INFO' if result.status == compensation_executor.STATUS_COMPENSATED else 'ERROR',
        'component': 'WorkerWrapper', 'action': 'workflow_compensation_finished',
        'executionId': execution_id, 'nodeId': origin_node_id, 'status': result.status,
    }))
    _emit_compensation_result(result)


def _load_recorded_node_output(execution_id: str, original_node_id: str):
    """Best-effort read of the compensating node's recorded output from
    EXECUTIONS_TABLE, for template rendering (D4). Returns ``None`` on any
    lookup failure (missing table config, missing row/key) — the slice-2
    renderer / rehydration step already fail CLOSED on a ``None``/absent
    output (see ``compensation_template.render_compensation_args`` and
    ``compensation_executor._rehydrate_recorded_output``), so this function
    itself never needs to raise; it only ever narrows what data is available."""
    table_name = os.environ.get('EXECUTIONS_TABLE')
    if not table_name:
        return None
    try:
        table = boto3.resource('dynamodb').Table(table_name)
        row = table.get_item(Key={'executionId': execution_id}).get('Item')
    except Exception:  # noqa: BLE001 — best-effort read, renderer fails closed on None
        return None
    if not row:
        return None
    node_results = row.get('nodeResults', {})
    node_state = node_results.get(original_node_id, {})
    return node_state.get('output')


def _process_workflow_node(event, message_attributes=None):
    """Run the agent for a dispatched workflow node and emit its result.

    Reuses the worker's existing agent-execution path — config load →
    credential vend → S3 module load → agent_runner subprocess — then emits
    workflow.node.completed on success. On any failure (bad config, missing
    module, or a non-zero subprocess exit) emits workflow.node.failed rather
    than a canned success, so the step runner's failure path is exercised.

    H3 trace-context propagation (architect task f4f4bab3-7a07-4acf-ba43-
    ba43bb488444): ``message_attributes`` (the SQS record's
    messageAttributes, threaded through from ``lambda_handler`) is checked
    first for the standard ``AWSTraceHeader`` attribute — the format
    X-Ray/Lambda natively recognize for SQS linking. Falls back to the
    message body's own ``traceContext`` (belt-and-suspenders annotation
    floor) when the attribute is absent. Neither present → no-op (R16).
    """
    msg = workflow_contract.parse_node_dispatch_message(event)
    # Queue-wait metric: this invocation's start timestamp, captured as early
    # as possible (right after parsing) so it best approximates worker-start.
    # Cold-start metric: module-scope flag check/emit, also as early as
    # possible in this container's first workflow-node invocation.
    worker_started_at = _now_iso()
    _emit_cold_start_metric_if_applicable(msg.agent_id)
    carried_ctx = _extract_worker_trace_context(event, message_attributes)
    annotate_from_carried(carried_ctx)
    print(json.dumps({
        'level': 'INFO',
        'component': 'WorkerWrapper',
        'action': 'workflow_node_started',
        'executionId': msg.execution_id,
        'nodeId': msg.node_id,
        'workflowId': msg.workflow_id,
        'agentId': msg.agent_id,
    }))
    # Finding 40061019 (supersedes 3d92ef6b / CIT-181): annotate_from_carried
    # above only fires when the dispatch carried a traceContext/AWSTraceHeader;
    # execution_trace_scope keeps a single annotated SUBSEGMENT open for the
    # agent-execution work below, stamping the ids the parsed
    # NodeDispatchMessage already carries so the worker span is queryable
    # even on a plain (non-carried-context) dispatch. Annotating
    # current_segment() (the prior design) silently drops the annotation in
    # Lambda, since that is the service-owned FacadeSegment and
    # FacadeSegment.put_annotation always raises. msg.run_id/msg.correlation_id
    # are None on a pre-runId dispatcher — annotate_execution omits those
    # keys when absent.
    with execution_trace_scope(
        run_id=msg.run_id,
        execution_id=msg.execution_id,
        correlation_id=msg.correlation_id,
        node_id=msg.node_id,
        workflow_id=msg.workflow_id,
    ):
        try:
            # Per-node configuration overrides (decision 59376546): consume exactly
            # modelOverride + systemPromptAddition from the merged configuration
            # dict the step runner dispatched. Unknown keys are ignored; malformed
            # values warn and the node executes without overrides.
            model_override, system_prompt_addition = extract_node_overrides(msg.configuration)

            agent = load_config_from_dynamodb(msg.agent_id)
            config = agent['config']
            # Tenant isolation: verify agent record belongs to execution's org
            _wf_exec_org = _resolve_execution_org_id(msg.execution_id)
            if _wf_exec_org:
                from common.tenant_guard import require_same_org
                require_same_org(
                    agent, _wf_exec_org,
                    record_id_field="agentId",
                    org_field="orgId",
                    component="worker",
                    allow_system=True,
                )
            # Second layer (defence in depth), CIT-041 PR2: re-check registry
            # approval on the SAME already-fetched item, beside the exec-spec
            # gate below. Raises before any further dispatch work on refusal.
            _check_approval_gate(agent, msg.agent_id, _wf_exec_org)
            config = _parse_agent_config(config, agent_id=msg.agent_id, field_name='config')

            # CIT-578: this path used to skip the tool / ExecutionSpecification
            # gate the supervisor path runs. Refuse BEFORE any credential vend,
            # S3 load or subprocess spawn; any raise below is turned into
            # workflow.node.failed by the except-Exception block.
            _enforce_tool_spec_gate(
                agent_id=msg.agent_id,
                tool_ids=list(config.get('tools') or []),
                org_id=_wf_exec_org,
                workflow_id=msg.workflow_id,
            )

            # A node's modelOverride gets the same enabled-model-catalog check
            # agent-binding overrides get. Fail closed BEFORE any credential
            # vend, S3 load, or subprocess spawn; the CredentialRefusal below
            # is handled by the except-Exception block (workflow.node.failed).
            if model_override:
                model_refusal = _model_override_refusal_reason(model_override)
                if model_refusal:
                    print(json.dumps({
                        'level': 'ERROR',
                        'component': 'WorkerWrapper',
                        'action': 'node_model_override_refused',
                        'reason': model_refusal,
                        'modelOverride': model_override,
                        'agentId': msg.agent_id,
                        'nodeId': msg.node_id,
                    }))
                    _refuse_dispatch_fail_closed(
                        agent_id=msg.agent_id,
                        reason=model_refusal,
                        workflow_id=msg.workflow_id,
                        org_id=_resolve_execution_org_id(msg.execution_id),
                    )

            # Same mechanism as the supervisor task path (Req 3.6): append the
            # addition to the agent's description via worker_governance.
            if system_prompt_addition:
                config['description'] = apply_system_prompt_addition(
                    config.get('description', ''), system_prompt_addition
                )

            required_permissions = config.get('requiredPermissions')
            credential_mode = _resolve_credential_mode(config, required_permissions)
            # PR-5 task 2: union the runtime-resolved model into the vend
            # request so a slot-default change cannot strand agents.
            if credential_mode != 'none':
                required_permissions = _union_runtime_model(
                    required_permissions, model_override=model_override,
                )
            if credential_mode != 'none' and _is_absent_or_empty_permissions(required_permissions):
                _refuse_dispatch_fail_closed(
                    agent_id=msg.agent_id,
                    reason=NO_REQUIRED_PERMISSIONS,
                    workflow_id=msg.workflow_id,
                    org_id=_resolve_execution_org_id(msg.execution_id),
                )
            capability_brokers: list = []
            # CIT-834: a workflow-node child reaches the tool-execution ledger
            # only through the ledger broker, with the session it is vended.
            ledger_url = _ledger_broker_url()
            ledger_session: list = []
            try:
                if credential_mode == 'none':
                    scoped_credentials = _vend_ledger_only_session(
                        msg.agent_id, _resolve_execution_org_id(msg.execution_id),
                        ledger_url, ledger_session,
                    )
                    if scoped_credentials:
                        # The explicit no-cloud sentinel still holds: the session
                        # can call the ledger broker's URL and nothing else.
                        credential_mode = 'scoped'
                else:
                    scoped_credentials = get_scoped_credentials(
                        msg.agent_id, required_permissions,
                        org_id=_resolve_execution_org_id(msg.execution_id),
                        brokers_sink=capability_brokers,
                        ledger_broker=bool(ledger_url), ledger_sink=ledger_session,
                    )
            except CredentialRefusal as refusal:
                # get_scoped_credentials itself raised (vend fail/refuse/
                # no-org, finding b). Design §1d requires a structured log +
                # governance ledger finding for EVERY CredentialRefusal
                # outcome, not only the NO_REQUIRED_PERMISSIONS gate — write
                # both here, then re-raise so the existing except-Exception
                # block below still emits workflow.node.failed.
                print(json.dumps({
                    'level': 'ERROR',
                    'component': 'WorkerWrapper',
                    'action': 'agent_dispatch_refused_fail_closed',
                    'reason': refusal.reason,
                    'agentId': msg.agent_id,
                    'workflowId': msg.workflow_id,
                }))
                _write_credential_refusal_finding(
                    agent_id=msg.agent_id, reason=refusal.reason,
                    workflow_id=msg.workflow_id,
                    org_id=_resolve_execution_org_id(msg.execution_id),
                )
                raise

            fileName = config['filename']
            load_file_from_s3_into_tmp(
                os.environ["AGENT_BUCKET_NAME"],
                fileName,
                record_id=agent.get('agentId'),
                expected_sha256=agent.get('codeSha256'),
                code_key=agent.get('codeKey'),
            )

            # Layer-2 governance parity with the supervisor task path: build the
            # same governance-carrying subprocess env so the subprocess layer-2
            # governance hook is installed for workflow-dispatched agents instead
            # of being silently bypassed. CITADEL_AGENT_ID is the trigger
            # (agent_runner._install_tool_call_hooks builds the GovernanceEvaluator
            # only when it is set, composed with idempotency on one
            # BeforeToolCallEvent seam — finding 027c4a89); without it the
            # governance hook is never installed and layer-2 tool governance is
            # skipped.
            # The workflow-node per-run correlation id is execution_id — mirroring
            # the supervisor path, which feeds its per-run orchestration_id into the
            # same slot — so ledger findings stay correlatable to a single
            # execution rather than the reusable workflow template id.
            # modelOverride rides the exact supervisor-path mechanism: the
            # MODEL_OVERRIDE env var consumed by agent_runner._install_model_override.
            # The subprocess runs with every ambient AWS credential scrubbed, so
            # the constitution gate's governance/executions reads are done HERE
            # with the worker's own role and handed over as a private file.
            governance_snapshot_path = None
            governance_outbox_path = None
            node_org_id = ''
            try:
                # The org is resolved BEFORE the snapshot: the snapshot bakes
                # in that org's effective enforcement mode (CIT-217 slice 2).
                node_org_id = _resolve_execution_org_id(msg.execution_id)
                governance_snapshot_path = _prepare_governance_snapshot(
                    msg.execution_id, node_org_id, agent_id=msg.agent_id,
                    node_id=msg.node_id,
                    declared_tools=list(config.get('tools') or []),
                    run_id=getattr(msg, 'run_id', None),
                )
                governance_outbox_path = _prepare_governance_outbox()
                extra_env = build_subprocess_env(
                    {},
                    model_override=model_override,
                    agent_id=msg.agent_id,
                    workflow_id=msg.execution_id,
                    governance_snapshot_path=governance_snapshot_path,
                    governance_findings_outbox_path=governance_outbox_path,
                    governance_snapshot_sha256=_governance_snapshot_sha256(
                        governance_snapshot_path,
                    ),
                    constitution_mode=_governance_constitution_mode(
                        governance_snapshot_path,
                    ),
                    # Tool-call idempotency (PR1) context. orgId is resolved
                    # SERVER-SIDE from the execution row (never trusted from the
                    # dispatch payload); executionId/nodeId come from the validated
                    # node-dispatch message. When these are threaded, agent_runner
                    # installs the idempotency hook in the subprocess.
                    execution_id=msg.execution_id,
                    node_id=msg.node_id,
                    org_id=node_org_id,
                    # PR2 dispatch-generation fence: carried on the validated
                    # node-dispatch message (server-minted by the step runner's
                    # dispatch guard). When present, agent_runner fences the tool-call
                    # reserve against it; when None (pre-fence dispatch) the reserve is
                    # unfenced, preserving back-compat.
                    dispatch_generation=msg.dispatch_generation,
                    # Approval-required tool gating (finding c947aa77). The OPT-IN set
                    # is assembled SERVER-SIDE here (never the S3 tool module). The
                    # grant scope's workflow-DEFINITION id is msg.workflow_id (the
                    # reusable template), distinct from the per-run execution_id above;
                    # the evaluator single-use-consumes the (org, workflowDef, node,
                    # tool) grant against execution_id.
                    approval_required_tools=_approval_required_tools(),
                    workflow_definition_id=msg.workflow_id,
                    # Constitution gate evidence: the server-minted run id from the
                    # dispatch message and the agent's declared tool list.
                    run_id=getattr(msg, 'run_id', None),
                    declared_tools=list(config.get('tools') or []),
                    # Tool calls a human already approved for THIS node on an
                    # earlier park (CIT-031), read server-side from the
                    # execution row so the re-run passes them instead of parking
                    # on them again.
                    approved_tool_calls=_read_approved_tool_calls(
                        msg.execution_id, msg.node_id,
                    ),
                    # Approval policies (CIT-031): tells the child to run the
                    # policy gate on the snapshot's policies; unset skips it.
                    approval_policies_enabled=_approval_policies_enabled(),
                    # CIT-826: the capability brokers the vender resolved for
                    # the agent's declared integrations (no credential in them).
                    capability_brokers=capability_brokers,
                    # CIT-834: the ledger broker, only when the vender confirmed
                    # the session can call it.
                    ledger_broker_url=ledger_url if ledger_session else None,
                )

                usage_sink: list = []
                # Calls the agent child held for approval: the hook runs in the
                # child, so they come back through its stdout envelope.
                awaiting_sink: list = []
                response = run_agent_in_subprocess(
                    msg.input, scoped_credentials, extra_env, raise_on_error=True,
                    usage_sink=usage_sink, awaiting_sink=awaiting_sink,
                    credential_mode=credential_mode,
                    # CIT-866: the runner's tenant is the execution row's own
                    # organisation, with no fallback to a default one.
                    tenant_org_id=_resolve_run_tenant_org_id(msg.execution_id),
                )
            finally:
                # Identity is built before the snapshot is removed: the scope
                # ids the parent saw live with the snapshot's metadata.
                outbox_identity = _outbox_identity(
                    msg, node_org_id, governance_snapshot_path,
                )
                verdict_table = _governance_verdict_table(governance_snapshot_path)
                _remove_governance_snapshot(governance_snapshot_path)
                # The subprocess queued its constitution findings (it has no
                # ledger access); write them with the worker's role whether it
                # succeeded or failed.
                outbox_error = _drain_governance_outbox(
                    governance_outbox_path, msg.execution_id,
                    identity=outbox_identity, verdict_table=verdict_table,
                )
                _end_invocation_dir()
            if outbox_error is not None:
                raise outbox_error
        except Exception as exc:  # noqa: BLE001 — any failure becomes node.failed
            # finding 56d763d4: carry the exception CLASS as the node-result error
            # so the step runner's retry.py failure-class logic (should_retry:
            # ``error_type in retryableErrors``) can act on it. An
            # AgentExecutionError from run_agent_in_subprocess carries the
            # agent-body class (e.g. 'TypeError' for the ground-truth
            # "'dict' object can't be awaited"); any other exception (config /
            # module / credential error) uses its own type name. The full
            # human-readable diagnostic is preserved in the ERROR log below — a
            # failed node has no ``output`` to carry the message, and the
            # node-result ``error`` field is the retry classification KEY, so it
            # must be the class, not the free-form message (which would never match
            # a retryableErrors entry).
            error_class = getattr(exc, 'error_class', None) or type(exc).__name__
            diagnostic = getattr(exc, 'message', None) or str(exc)
            print(json.dumps({
                'level': 'ERROR',
                'component': 'WorkerWrapper',
                'action': 'workflow_node_failed',
                'executionId': msg.execution_id,
                'nodeId': msg.node_id,
                'workflowId': msg.workflow_id,
                'agentId': msg.agent_id,
                'errorClass': error_class,
                'error': diagnostic,
            }))
            _emit_node_result(
                msg,
                status=workflow_contract.STATUS_FAILED,
                error=error_class,
                trace_context=carried_ctx,
                worker_started_at=worker_started_at,
            )
            return

        print(json.dumps({
            'level': 'INFO',
            'component': 'WorkerWrapper',
            'action': 'workflow_node_completed',
            'executionId': msg.execution_id,
            'nodeId': msg.node_id,
            'workflowId': msg.workflow_id,
            'agentId': msg.agent_id,
        }))
        # CIT-030/CIT-031: check for awaiting-approval signals BEFORE persisting
        # the node completion. If a tool call was held for approval, emit the
        # awaiting event and return WITHOUT completing the node. The node stays
        # running from the step runner's perspective; the step runner will park
        # it when it receives the awaiting_approval event.
        awaiting_signals = awaiting_sink
        if awaiting_signals:
            print(json.dumps({
                'level': 'INFO',
                'component': 'WorkerWrapper',
                'action': 'workflow_node_awaiting_approval',
                'executionId': msg.execution_id,
                'nodeId': msg.node_id,
                'workflowId': msg.workflow_id,
                'toolName': awaiting_signals[0].get('toolName', ''),
                'pendingCalls': len(awaiting_signals),
            }))
            _emit_awaiting_approval_event(msg, awaiting_signals=awaiting_signals)
            return

        # Write-then-signal (decision O2): persist this node's completed result to
        # EXECUTIONS_TABLE.nodeResults[nodeId] BEFORE emitting the signal, so a lost
        # event leaves a durable, reconcilable checkpoint (never a
        # signaled-but-unpersisted black hole). The signal below is emitted only
        # after this durable write commits.
        _persist_node_completion(
            msg,
            output={'response': response, 'usage': usage_sink},
            usage=usage_sink,
        )
        _emit_node_result(
            msg,
            status=workflow_contract.STATUS_COMPLETED,
            output={'response': response, 'usage': usage_sink},
            usage=usage_sink,
            trace_context=carried_ctx,
            worker_started_at=worker_started_at,
        )

def process_event(event, context, message_attributes=None):
    print("processing...")

    # Direct-invoke single-tool-run request (board task 10c3bf48, Slice 1):
    # checked FIRST and returns its result — this is a synchronous
    # RequestResponse call from the testTool resolver, not a fire-and-forget
    # dispatch, so process_event must hand the caller a value instead of
    # falling through to the SQS-oriented branches below (which all `return`
    # None having already emitted their own completion side effects).
    if tool_run_handler.is_tool_run_message(event):
        # Same per-invocation isolation and stale-/tmp sweep as the dispatch
        # paths: this branch is reached directly from lambda_handler too.
        with _isolated_in_process_run():
            return tool_run_handler.process_tool_run(event)

    # Discriminated shared queue: the step runner dispatches workflow-node
    # execution over the same SQS queue the supervisor uses for task messages.
    # A workflow-node message carries the contract's message_type discriminator;
    # a supervisor task message does not, so it falls through unchanged below.
    if workflow_contract is not None and workflow_contract.is_workflow_compensation_message(event):
        # CIT-123 slice 5 (scope A): checked BEFORE is_workflow_node_message —
        # both discriminators live on the SAME shared queue and are mutually
        # exclusive by construction (message_type is either
        # MESSAGE_TYPE_WORKFLOW_NODE or MESSAGE_TYPE_WORKFLOW_COMPENSATION,
        # never both), so branch order between these two is not itself a
        # behaviour change for either message type.
        _process_workflow_compensation(event)
        return
    if workflow_contract is not None and workflow_contract.is_workflow_node_message(event):
        _process_workflow_node(event, message_attributes=message_attributes)
        return

    orchestration_id = event["orchestration_id"]
    agent_use_id = event["agent_use_id"]
    request = event["agent_input"]
    agent_name = event['node']

    # Extract governance and override fields from event payload
    step_constraints = event.get('stepConstraints')
    app_config = event.get('appConfig')
    tool_restrictions = event.get('toolRestrictions', [])
    model_override = event.get('modelOverride')
    system_prompt_addition = event.get('systemPromptAddition')
    app_id = event.get('appId') # App-scoped credential vending (Req 4 AC 5)
    # Wave 2b (fix/vender-org-scoping): the Supervisor's process_agent_call
    # dispatch payload already carries a server-derived, non-empty orgId
    # (supervisor/index.py process_agent_call). Forward it verbatim to the
    # credential vender — never re-derive or default it here.
    org_id = event.get('orgId')

    # CIT-102 Pass B: frozen contract keys (Pass A dispatch payload —
    # supervisor.process_agent_call). Absent-tolerant reads: a non-eval
    # dispatch (the overwhelming majority) has none of these keys and
    # every downstream computation below degrades to its pre-CIT-102
    # value (empty forbidden set, eval_run_id=None).
    eval_run_id = event.get('evalRunId')
    forbidden_tools = event.get('forbiddenTools') or []

    agent = load_config_from_dynamodb(agent_name)
    config = agent['config']
    # CIT-868: the record the Supervisor gated must be the record just loaded.
    _check_gated_record_id(event, agent, agent_name)
    # Tenant isolation: verify agent record belongs to execution's org
    if org_id:
        from common.tenant_guard import require_same_org
        require_same_org(
            agent, org_id,
            record_id_field="agentId",
            org_field="orgId",
            component="worker",
            allow_system=True,
        )
    # Second layer (defence in depth), CIT-041 PR2: re-check registry
    # approval on the SAME already-fetched item, beside the exec-spec gate
    # below. Raises before any further dispatch work on refusal.
    _check_approval_gate(agent, agent_name, org_id)

    config = _parse_agent_config(config, agent_id=agent_name, field_name='config')

    # Apply step constraints tool filtering (Req 13.2)
    tool_ids = config.get('tools', [])
    blocked_tools = get_blocked_tools(tool_ids, step_constraints)
    tool_ids = apply_step_constraints(tool_ids, step_constraints)

    # Log governance enforcement: blocked tools (Req 13 AC 7)
    if blocked_tools:
        print(json.dumps({
            'level': 'WARN',
            'component': 'Governance',
            'action': 'tools_blocked',
            'agentId': agent_name,
            'blockedTools': blocked_tools,
            'allowedTools': list(step_constraints.get('allowedTools', [])) if step_constraints else [],
            'executionId': orchestration_id,
        }))

    # Apply agent binding tool restrictions (Req 3.6)
    tool_ids = apply_tool_restrictions(tool_ids, tool_restrictions)
    config['tools'] = tool_ids

    # Apply system prompt addition from binding (Req 3.6)
    if system_prompt_addition:
        config['description'] = apply_system_prompt_addition(
            config.get('description', ''), system_prompt_addition
        )

    # Log governance enforcement: max iterations (Req 13 AC 7)
    max_iterations_val = step_constraints.get('maxIterations') if step_constraints else None
    if max_iterations_val:
        print(json.dumps({
            'level': 'WARN',
            'component': 'Governance',
            'action': 'max_iterations_enforced',
            'agentId': agent_name,
            'maxIterations': max_iterations_val,
            'executionId': orchestration_id,
        }))

    # Get agent-level required permissions
    required_permissions = config.get('requiredPermissions')

    # Aggregate tool-level bindings into requiredPermissions (Req 2.1, 2.5)
    # Short-circuit: skip tool config loading when agent has no tools (Req 10.7)
    tool_ids = config.get('tools', [])
    if tool_ids:
        try:
            tool_configs = _enforce_tool_spec_gate(
                agent_id=agent_name, tool_ids=tool_ids,
                org_id=org_id, workflow_id=orchestration_id,
            )
        except CredentialRefusal as refusal:
            # Same notify-then-propagate contract as the credential gates
            # below: the orchestration learns of the terminal refusal, and
            # lambda_handler acks the message rather than retrying it.
            post_task_complete(
                f"Task refused: {refusal.message}", agent_use_id, agent_name,
                orchestration_id,
            )
            raise

        tool_bindings = aggregate_tool_bindings(tool_configs)

        # Merge tool-level bindings with agent-level permissions
        if tool_bindings.get('integrations') or tool_bindings.get('dataStores'):
            required_permissions = _merge_required_permissions(
                required_permissions, tool_bindings
            )
            print(f"Merged requiredPermissions with tool bindings: "
                  f"{len(tool_bindings.get('integrations', []))} integrations, "
                  f"{len(tool_bindings.get('dataStores', []))} dataStores")

    # PR-4 dispatch-time fail-closed credential gate (owner decision
    # 5750aeec: FAIL CLOSED, no grandfathering). Mirrors the workflow-node
    # gate exactly: an agent whose merged requiredPermissions declares no
    # resource access is refused BEFORE any credential vend attempt or
    # subprocess spawn, unless it opted into the explicit no-cloud sentinel.
    credential_mode = _resolve_credential_mode(config, required_permissions)
    # PR-5 task 2: union the runtime-resolved model into the vend request
    # so a slot-default change cannot strand agents on stale stamped models.
    if credential_mode != 'none':
        required_permissions = _union_runtime_model(
            required_permissions, model_override=model_override,
        )
    if credential_mode != 'none' and _is_absent_or_empty_permissions(required_permissions):
        try:
            _refuse_dispatch_fail_closed(
                agent_id=agent_name,
                reason=NO_REQUIRED_PERMISSIONS,
                workflow_id=orchestration_id,
                org_id=org_id,
            )
        except CredentialRefusal as refusal:
            # Notify the orchestration of the terminal failure (same
            # task.completion event mechanism the success path uses) before
            # propagating the non-retryable exception to lambda_handler — a
            # subprocess is NEVER spawned on this path.
            post_task_complete(
                f"Task refused: {refusal.message}", agent_use_id, agent_name,
                orchestration_id,
            )
            raise

    # CIT-628: approval policies on the supervisor task path. This path has
    # no execution row and so no snapshot or in-child policy gate, so the
    # parent reads the org's policies and, in strict mode, denies every tool a
    # deny / require_approval policy covers. A policy read failure refuses the
    # dispatch before any credential is vended or any child is spawned.
    try:
        policy_result = evaluate_supervisor_path_policies(
            agent_id=agent_name,
            # CIT-796: policies are written by registry record id. The loaded
            # item carries it as ``agentId`` after a pointer is followed, and
            # as ``_canonicalRecordId`` on the pointer itself.
            agent_ids={
                alias
                for alias in (agent.get('agentId'), agent.get('_canonicalRecordId'))
                if isinstance(alias, str) and alias.strip()
            },
            declared_tools=config.get('tools') or [],
            org_id=org_id,
            workflow_id=orchestration_id,
            enabled=_approval_policies_enabled(),
        )
    except SupervisorPolicyUnavailable as exc:
        print(json.dumps({
            'level': 'ERROR',
            'component': 'WorkerWrapper',
            'action': 'supervisor_path_policy_unavailable',
            'agentId': agent_name,
            'workflowId': orchestration_id,
            'error': str(exc),
        }))
        try:
            _refuse_dispatch_fail_closed(
                agent_id=agent_name,
                reason=APPROVAL_POLICIES_UNAVAILABLE,
                workflow_id=orchestration_id,
                org_id=org_id,
            )
        except CredentialRefusal as refusal:
            post_task_complete(
                f"Task refused: {refusal.message}", agent_use_id, agent_name,
                orchestration_id,
            )
            raise

    # Vend scoped credentials based on merged permissions
    # When appId is present, use app-scoped IAM role (Req 4 AC 5)
    # Eventual consistency: binding updates are picked up on next invocation (Req 10.8)
    capability_brokers: list = []
    try:
        scoped_credentials = None if credential_mode == 'none' else get_scoped_credentials(
            agent_name, required_permissions, app_id=app_id, org_id=org_id,
            brokers_sink=capability_brokers,
        )
    except CredentialRefusal as refusal:
        # get_scoped_credentials itself raised (vend fail/refuse/no-org,
        # finding b) — same notify-then-propagate contract as the gate
        # above; no subprocess is spawned. Design §1d requires a structured
        # log + governance ledger finding for EVERY CredentialRefusal
        # outcome, not only the NO_REQUIRED_PERMISSIONS gate — log+ledger
        # here before notifying/propagating.
        print(json.dumps({
            'level': 'ERROR',
            'component': 'WorkerWrapper',
            'action': 'agent_dispatch_refused_fail_closed',
            'reason': refusal.reason,
            'agentId': agent_name,
            'workflowId': orchestration_id,
        }))
        _write_credential_refusal_finding(
            agent_id=agent_name, reason=refusal.reason,
            workflow_id=orchestration_id, org_id=org_id,
        )
        post_task_complete(
            f"Task refused: {refusal.message}", agent_use_id, agent_name,
            orchestration_id,
        )
        raise

    fileName = config['filename']
    print("loading file from s3...")
    load_file_from_s3_into_tmp(
        os.environ["AGENT_BUCKET_NAME"],
        fileName,
        record_id=agent.get('agentId'),
        expected_sha256=agent.get('codeSha256'),
        code_key=agent.get('codeKey'),
    )

    # Build extra env vars for governance and config overrides
    max_iterations = step_constraints.get('maxIterations') if step_constraints else None

    # US-ARB-012a QD-5 layer-2 wiring: compute the denied-tool set that the
    # subprocess ``GovernedToolHandler`` will enforce at tool-call time.
    # Union of tools blocked by stepConstraints.allowedTools (layer-1
    # filtered) and binding toolRestrictions (layer-1 filtered). Layer-1
    # already stripped these from ``tools[]`` before dispatch, so layer-2
    # acts as defence-in-depth: even if a tool slips past layer 1 (e.g.
    # dynamic tool construction inside the agent) layer 2 denies at
    # preprocess time and writes a distinct 'worker-tool-handler' finding.
    # QD-5 mandates the two layers stay independent — findings MUST NOT
    # be deduplicated across scopes.
    #
    # CIT-102 Pass B: forbidden_tools (the eval-run's per-run deny set,
    # frozen contract detail.forbiddenTools) is ADDED to this union — it
    # never replaces the static/binding-derived denials. An empty
    # forbidden_tools (every non-eval dispatch) leaves denied_tools_set
    # byte-identical to the pre-CIT-102 computation.
    denied_tools_set = set(blocked_tools)
    if tool_restrictions:
        denied_tools_set.update(tool_restrictions)
    if forbidden_tools:
        denied_tools_set.update(forbidden_tools)
    # CIT-628: tools an approval policy denies or holds for approval (strict).
    denied_tools_set.update(policy_result.denied_tools)

    extra_env = build_subprocess_env(
        {},
        app_config,
        model_override,
        max_iterations,
        agent_id=agent_name,
        workflow_id=orchestration_id,
        denied_tools=sorted(denied_tools_set) if denied_tools_set else None,
        # CIT-641: strict-mode blocking selectors, matched in the child at call time.
        denied_tool_selectors=list(policy_result.selectors),
        eval_run_id=eval_run_id,
        # Approval-required tool gating (finding c947aa77). Forward the OPT-IN
        # set on the supervisor path too: this path carries no workflow
        # DEFINITION / node / execution context, so a gated tool has no
        # validatable (org, workflowDef, node, tool) grant and is fail-safe
        # REFUSED (a gated tool never runs unapproved). Approval gating's
        # supported, grantable path is the workflow-node dispatch.
        approval_required_tools=_approval_required_tools(),
        # CIT-826: the capability brokers the vender resolved for the agent's
        # declared integrations (no credential in them).
        capability_brokers=capability_brokers,
    )

    print("running agent in isolated subprocess...")
    usage_sink: list = []
    response = run_agent_in_subprocess(
        request, scoped_credentials, extra_env if extra_env else None,
        usage_sink=usage_sink, credential_mode=credential_mode,
        # CIT-866: the organisation the Supervisor stamped on the dispatch.
        tenant_org_id=org_id,
    )
    print(f"agent response: {response}")

    post_task_complete(
        response, agent_use_id, agent_name, orchestration_id, usage=usage_sink,
        org_id=_ledger_org_id(org_id, agent),
    )

def lambda_handler(event, context):
    print(f"processing event {event}")

    # Direct-invoke single-tool-run request (board task 10c3bf48, Slice 1):
    # the testTool resolver calls this function with InvocationType
    # 'RequestResponse' and no 'Records' envelope — return process_event's
    # result directly instead of draining an SQS batch. Checked by the
    # ABSENCE of 'Records' (every SQS-triggered invocation always carries
    # one, even an empty list) so a malformed/legacy SQS event can never be
    # misrouted here.
    if "Records" not in event and tool_run_handler.is_tool_run_message(event):
        return process_event(event, context)

    # Warm environment: nothing from an earlier invocation may still be
    # running or lying around when this one starts.
    sweep_stray_processes()
    _end_invocation_dir()

    batch_item_failures = []

    for record in event['Records']:
        try:
            message_body = json.loads(record['body'])
            print(f"Processing message: {record['messageId']}")
            # H3 trace-context propagation (architect task f4f4bab3-7a07-4acf-
            # ba43-ba43bb488444): thread the record's SQS messageAttributes
            # through so process_event can extract the AWSTraceHeader
            # attribute (SQS's native X-Ray-linked attribute). Additive —
            # absent on any record that predates this change (defaults to {}).
            process_event(message_body, context, message_attributes=record.get('messageAttributes'))
            print(f"Successfully processed message: {record['messageId']}")
        except InvalidAgentConfigError as e:
            # Never-retry disposition (failure_taxonomy.FailureClass.
            # INVALID_AGENT_CONFIG): a malformed stored config fails
            # identically on every redelivery, so this message is treated as
            # successfully processed for SQS purposes (acked, NOT added to
            # batchItemFailures) rather than retried. _parse_agent_config
            # already logged agentId/field/truncated value before raising;
            # this is the terminal, no-retry outcome for the legacy
            # (non-workflow-node) supervisor task path, mirroring how
            # _process_workflow_node's own except-block never re-raises for a
            # classified node failure.
            print(f"Invalid agent config for message {record['messageId']}: {e}")
        except CredentialRefusal as e:
            # PR-4 (owner decision 5750aeec: FAIL CLOSED, no grandfathering):
            # non-retryable, mirroring the InvalidAgentConfigError handling
            # immediately above — a credential refusal fails identically on
            # every redelivery (the agent's declared permissions don't
            # change), so the message is acked (NOT added to
            # batchItemFailures) rather than retried into a DLQ loop. The
            # workflow-node path's own except-block (inside
            # _process_workflow_node) already converts the SAME exception
            # into a structured STATUS_FAILED node result before this
            # handler ever sees it; this branch covers the supervisor
            # (legacy task) path, where process_event has no node-result
            # sink and the refusal propagates here instead.
            print(f"Credential refusal for message {record['messageId']}: {e}")
        except Exception as e:
            print(f"Error processing message {record['messageId']}: {e}")
            batch_item_failures.append({"itemIdentifier": record['messageId']})
        finally:
            _end_invocation_dir()

    return {"batchItemFailures": batch_item_failures}

if __name__ == "__main__":
    lambda_handler({'Records': []}, {})
