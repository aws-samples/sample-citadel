"""Approval policy gate for the worker tool-call seam (CIT-031).

Runs inside the agent subprocess, once per tool call, after the deny-list and
before the breaker, the legacy pre-grant gate, the constitution and the
idempotency reserve (see ``GovernanceEvaluator.evaluate_require_approval`` and
``tool_idempotency_hook.ComposedToolHook``).

What it does
------------
1. Reads the organisation's approval policies and the enforcement mode from the
   governance snapshot the parent wrote (the subprocess holds no AWS
   credentials, so it cannot read DynamoDB).
2. Asks the pure evaluator (``governance.approval_policy``) for a decision.
   No matching policy means "no opinion": no finding, today's behaviour.
3. Writes a ``worker-tool-policy`` finding for every matched policy.
4. Turns the decision into an outcome:

   * ``eval_run_id`` set: ``deny`` and ``require_approval`` record the finding
     and block the call (never park), in every mode.  The run continues.
   * ``state.enforcement_mode`` ``strict`` (or anything unrecognised): ``deny``
     refuses, ``require_approval`` parks, ``auto_approve`` proceeds.
   * ``shadow`` / ``permissive`` (or ``ARBITER_GOVERNANCE_BYPASS=true``): the
     finding says ``would_<action>`` and the call proceeds.  The parent counts
     those findings as the ``ApprovalPolicyWouldBlock`` metric.

Mode changes enforcement, never evaluation.  Failures close: a finding that
cannot be queued, a state or evaluator failure, or an unreadable policy set
under ``strict`` refuses the call.
"""

from __future__ import annotations

import logging
import os
import threading
from dataclasses import dataclass
from typing import Any, Callable

from governance.approval_policy import (  # noqa: E402
    PolicyContext,
    PolicyDecision,
    evaluate_approval_policy,
    parse_policies,
    resolve_risk_class,
)
from governance.ledger import LedgerWriteError, write_finding  # noqa: E402
from governance.models import ArbitrationDecision, GovernanceFinding  # noqa: E402
from common.approval_requests import tool_scope_key  # noqa: E402
from constitution_gate import (  # noqa: E402
    SCOPE_WORKER_TOOL_POLICY,
    SNAPSHOT_SHA256_ENV,
    _load_snapshot,
    deliver_finding,
)
from governance_tool_hook import tool_call_key  # noqa: E402

logger = logging.getLogger(__name__)

POLICIES_FLAG_ENV = 'CITADEL_APPROVAL_POLICIES'
"""Set to ``1`` by the parent when ``APPROVAL_POLICIES_TABLE`` is configured.
Unset means the whole phase is skipped (today's behaviour)."""

OUTCOME_PROCEED = 'proceed'
OUTCOME_PARK = 'park'
OUTCOME_REFUSE = 'refuse'

_NON_ENFORCING_MODES = frozenset({'shadow', 'permissive'})
_KNOWN_MODES = _NON_ENFORCING_MODES | {'strict'}

_FINDING_DECISION = {
    'deny': ArbitrationDecision.DENY,
    'require_approval': ArbitrationDecision.REQUIRE_APPROVAL,
    'auto_approve': ArbitrationDecision.PERMIT,
}


@dataclass(frozen=True)
class PolicySource:
    """What the gate reads per call: the mode and the organisation's rows.

    ``rows`` is ``None`` when the policy set is unavailable; ``error`` says the
    parent tried to load it and failed.  Both mean "unreadable".
    """

    mode: Any = 'strict'
    rows: list | None = None
    error: bool = False


@dataclass(frozen=True)
class PolicyVerdict:
    """Outcome of one policy evaluation.

    ``outcome`` is what the hook enforces: ``proceed``, ``park`` (hold for a
    human) or ``refuse`` (swap the tool for an error result).  ``action`` is
    the policy's own decision, which can differ from the outcome in a
    non-strict mode.  ``resumed`` marks a ``require_approval`` call a human
    already approved: it proceeds and the finding records the approval.
    """

    outcome: str
    action: str = 'none'
    reason: str = ''
    finding_id: str | None = None
    would_block: bool = False
    eval_blocked: bool = False
    resumed: bool = False
    audit_write_failed: bool = False
    unavailable: bool = False
    decision: PolicyDecision | None = None
    mode: str = ''


def _record_write_refusal(exc: Exception) -> None:
    try:
        from governed_tool_handler import _record_audit_write_refusal

        _record_audit_write_refusal(exc)
    except Exception:  # noqa: BLE001 — sink problems must not unblock the call
        logger.error('failed to record policy finding write refusal', exc_info=True)


def _normalise_mode(mode: Any) -> str:
    return mode if isinstance(mode, str) and mode in _KNOWN_MODES else 'strict'


class ApprovalPolicyGate:
    """Evaluate one tool dispatch against the organisation's approval policies."""

    def __init__(
        self,
        *,
        agent_id: str,
        workflow_id: str,
        load_fn: Callable[[], PolicySource],
        execution_id: str = '',
        node_id: str = '',
        org_id: str = '',
        run_id: str = '',
        eval_run_id: str | None = None,
        write_finding_fn: Callable[[Any], None] | None = None,
        approved_call_keys: Any = None,
    ):
        self._agent_id = agent_id or 'unknown-agent'
        self._workflow_id = workflow_id or execution_id or 'unknown-workflow'
        self._execution_id = execution_id or ''
        self._node_id = node_id or ''
        self._org_id = org_id or ''
        self._run_id = run_id or ''
        self._eval_run_id = eval_run_id or None
        self._load_fn = load_fn
        self._write_finding_fn = write_finding_fn or write_finding
        # Call keys (``tool_call_key``) and tool-scope keys (``tool_scope_key``)
        # a human approved earlier in this execution, read by the parent.
        self._approved_keys = frozenset(approved_call_keys or ())
        # CIT-606: a node-scope approval resumes ONE call per turn; the tool
        # scope key (``cache: execution``) stays reusable by design.
        self._consumed_call_keys: set = set()
        self._consume_lock = threading.Lock()
        # Read once, here, before the agent module is imported: agent or tool
        # code in this process can write ``os.environ`` afterwards (CIT-755).
        self._bypass = (
            os.environ.get('ARBITER_GOVERNANCE_BYPASS', 'false').lower() == 'true'
        )

    # -- helpers ----------------------------------------------------------

    @staticmethod
    def _refuse_unavailable(reason: str) -> PolicyVerdict:
        return PolicyVerdict(outcome=OUTCOME_REFUSE, reason=reason, unavailable=True)

    def _finding(
        self,
        tool_name: str,
        decision: PolicyDecision,
        reason: str,
        finding_decision: ArbitrationDecision,
    ) -> GovernanceFinding:
        finding = GovernanceFinding.create(
            workflow_id=self._workflow_id,
            decision=finding_decision,
            requesting_agent=self._agent_id,
            target_agent=f'tool:{tool_name}',
            reason=reason,
            scope_evaluated=SCOPE_WORKER_TOOL_POLICY,
            contract_evaluated=f'approval-policy:{decision.policy_id}@v{decision.policy_version}',
            eval_run_id=self._eval_run_id,
            org_id=self._org_id or None,
        )
        if self._run_id:
            finding.run_id = self._run_id
        return finding

    # -- decision ---------------------------------------------------------

    def evaluate(
        self, tool_name: str, tool_use_id: str, tool_input: Any
    ) -> PolicyVerdict:
        try:
            return self._evaluate(tool_name, tool_use_id, tool_input)
        except Exception:  # noqa: BLE001 — an evaluator crash is fail-closed
            logger.error(
                'approval policy evaluation crashed for tool=%s; refusing (fail-closed)',
                tool_name,
                exc_info=True,
            )
            return self._refuse_unavailable('approval_policy_error')

    def _evaluate(
        self, tool_name: str, tool_use_id: str, tool_input: Any
    ) -> PolicyVerdict:
        try:
            source = self._load_fn()
        except (
            Exception
        ):  # noqa: BLE001 — without state the mode is unknown: refuse in every mode
            logger.error(
                'approval policy state unavailable for tool=%s; refusing (fail-closed)',
                tool_name,
                exc_info=True,
            )
            return self._refuse_unavailable('approval_policy_state_unavailable')

        mode = _normalise_mode(source.mode)
        enforcing = mode not in _NON_ENFORCING_MODES and not self._bypass

        if source.error or source.rows is None:
            if enforcing:
                logger.error(
                    'approval policies unavailable for tool=%s mode=%s; refusing',
                    tool_name,
                    mode,
                )
                return self._refuse_unavailable('approval_policies_unavailable')
            logger.warning(
                'approval policies unavailable for tool=%s mode=%s; proceeding',
                tool_name,
                mode,
            )
            return PolicyVerdict(outcome=OUTCOME_PROCEED, mode=mode)

        policies, rejected = parse_policies(source.rows)
        if rejected:
            logger.error('approval policy rows rejected as malformed: %d', rejected)

        context = PolicyContext(
            agent_id=self._agent_id,
            tool_name=tool_name,
            risk_class=resolve_risk_class(tool_name),
            args=tool_input,
            org_id=self._org_id,
        )
        decision = evaluate_approval_policy(policies, context)
        if decision.action == 'none':
            return PolicyVerdict(outcome=OUTCOME_PROCEED, decision=decision, mode=mode)

        action = decision.action
        blocking = action in ('deny', 'require_approval')
        eval_blocked = bool(self._eval_run_id) and blocking
        would_block = blocking and not eval_blocked and not enforcing

        resumed = False
        if action == 'require_approval' and enforcing and not eval_blocked:
            try:
                call_key = tool_call_key(tool_name, tool_input)
            except (
                Exception
            ):  # noqa: BLE001 — an un-keyable call can be neither approved nor resumed
                logger.error(
                    'approval call key could not be derived for tool=%s; refusing '
                    '(fail-closed, not parked)',
                    tool_name,
                    exc_info=True,
                )
                return self._refuse_unavailable('approval_call_key_unavailable')
            with self._consume_lock:
                call_approved = (
                    call_key in self._approved_keys
                    and call_key not in self._consumed_call_keys
                )
                if call_approved:
                    self._consumed_call_keys.add(call_key)
            resumed = call_approved or (
                decision.cache == 'execution'
                and tool_scope_key(tool_name) in self._approved_keys
            )

        finding_decision = _FINDING_DECISION[action]
        if resumed:
            reason = f'policy_approved:{decision.policy_id}:{tool_name}'
            finding_decision = ArbitrationDecision.PERMIT
        elif eval_blocked or would_block:
            reason = f'would_{action}:{decision.policy_id}:{tool_name}'
        else:
            reason = f'policy_{action}:{decision.policy_id}:{tool_name}'

        finding = self._finding(tool_name, decision, reason, finding_decision)
        try:
            deliver_finding(finding, write_fn=self._write_finding_fn)
        except LedgerWriteError as exc:
            logger.error(
                'approval policy finding write FAILED (fail-closed) finding_id=%s tool=%s: %s',
                finding.finding_id,
                tool_name,
                exc,
            )
            _record_write_refusal(exc)
            return PolicyVerdict(
                outcome=OUTCOME_REFUSE,
                action=action,
                reason='approval_policy_finding_write_failed',
                finding_id=finding.finding_id,
                audit_write_failed=True,
                decision=decision,
                mode=mode,
            )

        if would_block:
            logger.warning(
                'approval policy would block tool=%s action=%s mode=%s policy=%s '
                'finding_id=%s; proceeding',
                tool_name,
                action,
                mode,
                decision.policy_id,
                finding.finding_id,
            )

        if eval_blocked:
            outcome = OUTCOME_REFUSE
        elif resumed or not blocking or would_block:
            outcome = OUTCOME_PROCEED
        elif action == 'deny':
            outcome = OUTCOME_REFUSE
        else:
            outcome = OUTCOME_PARK
        return PolicyVerdict(
            outcome=outcome,
            action=action,
            reason=reason,
            finding_id=finding.finding_id,
            would_block=would_block,
            eval_blocked=eval_blocked,
            resumed=resumed,
            decision=decision,
            mode=mode,
        )


def _snapshot_loader(path: str, digest: str | None) -> Callable[[], PolicySource]:
    def load() -> PolicySource:
        data = _load_snapshot(path, digest)
        state = data['state']
        rows = data.get('approval_policies')
        return PolicySource(
            mode=getattr(state, 'enforcement_mode', 'strict'),
            rows=rows if isinstance(rows, list) else None,
            error=bool(data.get('approval_policies_error')),
        )

    return load


def _no_snapshot() -> PolicySource:
    raise RuntimeError('governance snapshot not provided to the agent subprocess')


def build_approval_policy_gate_from_env(
    agent_id: str,
    approved_call_keys: Any = None,
) -> ApprovalPolicyGate | None:
    """Build the gate from the ``CITADEL_*`` subprocess env.

    ``None`` unless the parent set :data:`POLICIES_FLAG_ENV`: no policy table
    means the phase is skipped.  With the flag set but no snapshot the gate is
    still built, and refuses every call it evaluates, because the parent said
    policies exist and the child cannot read them.
    """
    if os.environ.get(POLICIES_FLAG_ENV) != '1':
        return None
    snapshot_path = os.environ.get('CITADEL_GOVERNANCE_STATE_FILE')
    load_fn = (
        _snapshot_loader(snapshot_path, os.environ.get(SNAPSHOT_SHA256_ENV))
        if snapshot_path
        else _no_snapshot
    )
    execution_id = os.environ.get('CITADEL_EXECUTION_ID', '')
    return ApprovalPolicyGate(
        agent_id=agent_id,
        workflow_id=os.environ.get('CITADEL_WORKFLOW_ID', execution_id),
        execution_id=execution_id,
        node_id=os.environ.get('CITADEL_NODE_ID', ''),
        org_id=os.environ.get('CITADEL_ORG_ID', ''),
        run_id=os.environ.get('CITADEL_RUN_ID', ''),
        eval_run_id=os.environ.get('CITADEL_EVAL_RUN_ID') or None,
        load_fn=load_fn,
        approved_call_keys=approved_call_keys,
    )
