"""Layer-2 tool-call governance on the live Strands hooks seam (finding 027c4a89).

Background
----------
The original layer-2 governance surface (``governed_tool_handler.GovernedToolHandler``)
was injected as ``Agent(tool_handler=...)``. ``strands-agents==1.30.0`` REMOVED
that seam: ``Agent.__init__`` accepts neither ``tool_handler`` nor ``**kwargs``,
and ``strands.handlers.tool_handler`` is gone. So the injector
(``agent_runner._install_governed_tool_handler``) detected the missing kwarg and
merely WARNED — layer-2 allow/deny was INERT at runtime on every workflow-node
agent execution, while the sibling idempotency concern HAD been re-ported to the
hooks API. This module re-ports governance onto the SAME seam the idempotency
hook uses (``BeforeToolCallEvent`` + writable ``selected_tool``), so the two are
composed at one seam and can never diverge again (see ``tool_idempotency_hook.ComposedToolHook``).

Decision (single source of truth)
----------------------------------
The allow/deny + audit-finding decision itself lives in
``governed_tool_handler.record_governance_decision`` — this module only binds
that decision to the real tool-call event. On DENY it REPLACES ``selected_tool``
with a :class:`_GovernanceDeniedTool` whose ``stream()`` yields the deny error
ToolResult and NEVER touches the real tool (mirroring the idempotency hook's
``_KeyDerivationFailedTool``). On PERMIT it leaves ``selected_tool`` unchanged
(the composing hook then applies idempotency).

Degrades to a no-op import when ``strands`` is unavailable (dev/CI), mirroring
``tool_idempotency_hook.py`` / ``governed_tool_handler.py``.
"""

from __future__ import annotations

import hashlib
import logging
import os
import threading
import sys
from dataclasses import dataclass
from typing import Any

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from tool_idempotency import args_hash  # noqa: E402
from governed_tool_handler import (  # noqa: E402
    SCOPE_WORKER_TOOL_HANDLER,  # re-exported for symmetric reference
    DeniedSelectors,
    LedgerWriteError,
    _approval_required_result,
    _approval_unavailable_result,
    _audit_unavailable_result,
    _awaiting_approval_result,
    _node_parked_result,
    _parse_approval_required_tools_env,
    _parse_denied_selectors_env,
    _parse_denied_tools_env,
    _policy_denied_result,
    _policy_eval_blocked_result,
    _policy_unavailable_result,
    has_awaiting_approval,
    record_approval_finding,
    record_awaiting_approval,
    record_governance_decision,
)

logger = logging.getLogger(__name__)


def tool_call_key(tool_name: str, tool_input: Any) -> str:
    """Identity of "the same tool call" across a park and its re-dispatch.

    SHA-256 hex of the tool name and the canonical-input hash (the same
    canonicalisation the idempotency ledger uses, ``tool_idempotency.args_hash``,
    so the approval and the ledger agree on what a call is). It deliberately
    excludes ``toolUseId`` (the model mints a new one on every re-run) and the
    per-attempt call index (a re-run may order its calls differently).

    Raises ``tool_idempotency.CanonicalizationError`` for an input that cannot
    be canonicalised; callers must refuse such a call (fail-closed).
    """
    digest = hashlib.sha256()
    digest.update(tool_name.encode('utf-8'))
    digest.update(b'\x00')
    digest.update(args_hash(tool_input).encode('ascii'))
    return digest.hexdigest()


# --- D2 SECURITY CONDITION: token-gated denylist→approval split --------------
# Splitting a security control's entry point creates a bypass class where a
# future caller invokes the approval phase WITHOUT the deny-list phase, silently
# defeating the deny-list. To make that STRUCTURALLY IMPOSSIBLE, the deny-list
# phase mints an opaque ``DenylistPassed`` token that the approval phase
# REQUIRES. The token is not constructible by callers (its ``__init__`` demands
# a module-private mint key), so ``evaluate_approval`` can only ever run after
# ``evaluate_denylist`` produced a permit. A regex/naming convention would not
# be enough; this is a type-level gate.
_DENYLIST_MINT_KEY = object()


class DenylistPassed:
    """Opaque proof that the deny-list phase PERMITTED a specific tool call.

    Minted ONLY by :meth:`GovernanceEvaluator.evaluate_denylist` (via the
    module-private mint key). :meth:`GovernanceEvaluator.evaluate_approval`
    requires an instance, so the approval phase cannot be reached without a
    deny-list pass having produced one — invoking approval standalone is
    structurally impossible."""

    __slots__ = ("tool_name", "tool_use_id", "selected")

    def __init__(self, _mint_key: Any, *, tool_name: str, tool_use_id: str, selected: Any):
        if _mint_key is not _DENYLIST_MINT_KEY:
            raise TypeError(
                "DenylistPassed is not constructible by callers; it is minted "
                "only by GovernanceEvaluator.evaluate_denylist (deny-list phase)"
            )
        self.tool_name = tool_name
        self.tool_use_id = tool_use_id
        self.selected = selected


@dataclass
class DenylistOutcome:
    """Result of the deny-list phase. ``refused`` ⇒ the tool was swapped for a
    deny/audit-unavailable tool and the caller must stop. Otherwise ``token`` is
    the :class:`DenylistPassed` proof required by the approval phase — or
    ``None`` when there was no real tool to gate (a no-op passthrough)."""

    refused: bool
    token: DenylistPassed | None = None

try:
    from strands.hooks import BeforeToolCallEvent  # type: ignore
    from strands.types.tools import AgentTool  # type: ignore

    _STRANDS_AVAILABLE = True
except ImportError:  # pragma: no cover — dev/CI without strands-agents
    _STRANDS_AVAILABLE = False
    BeforeToolCallEvent = object  # type: ignore[assignment,misc]
    AgentTool = object  # type: ignore[assignment,misc]


class _GovernanceDeniedTool(AgentTool):  # type: ignore[misc]
    """Replacement tool installed when governance DENYs a call. Its ``stream()``
    yields the deny error ToolResult and never delegates to the real tool — so a
    denied tool performs no side effect and never reaches the idempotency
    reserve. Mirrors ``tool_idempotency_hook._KeyDerivationFailedTool``."""

    def __init__(self, inner: Any, error_result: dict[str, Any]):
        try:
            super().__init__()
        except TypeError:  # pragma: no cover — base signature drift
            pass
        self._inner = inner
        self._error_result = error_result

    @property
    def tool_name(self) -> str:  # pragma: no cover — thin delegation
        return self._inner.tool_name

    @property
    def tool_spec(self) -> Any:  # pragma: no cover — thin delegation
        return self._inner.tool_spec

    @property
    def tool_type(self) -> str:  # pragma: no cover — thin delegation
        return self._inner.tool_type

    def get_display_properties(self) -> dict[str, str]:  # pragma: no cover
        return self._inner.get_display_properties()

    async def stream(self, tool_use: Any, invocation_state: dict[str, Any], **kwargs: Any):  # pragma: no cover — requires strands runtime
        from strands_compat import ToolResultEvent  # local import; strands-only

        yield ToolResultEvent(self._error_result)


class GovernanceEvaluator:
    """Applies the layer-2 allow/deny decision to a ``BeforeToolCallEvent``.

    ``evaluate(event)`` writes the audit finding (PERMIT or DENY) via the shared
    ``record_governance_decision`` and, on DENY, swaps ``event.selected_tool``
    for a :class:`_GovernanceDeniedTool` and returns ``True``. On PERMIT it
    returns ``False`` and leaves the event untouched. This is deliberately a
    plain object (not a HookProvider) so it can be COMPOSED into the single
    idempotency callback (``ComposedToolHook``) rather than registering a second,
    independently-ordered callback.
    """

    def __init__(
        self,
        *,
        agent_id: str,
        workflow_id: str,
        denied_tools: set[str] | None = None,
        eval_run_id: str | None = None,
        approval_required_tools: set[str] | None = None,
        org_id: str = "",
        workflow_definition_id: str = "",
        execution_id: str = "",
        node_id: str = "",
        governance_engine_decision_fn: Any | None = None,
        constitution_gate: Any | None = None,
        approved_call_keys: set[str] | None = None,
        approval_policy_gate: Any | None = None,
        denied_selectors: DeniedSelectors | None = None,
    ):
        self._agent_id = agent_id or 'unknown-agent'
        self._workflow_id = workflow_id or 'unknown-workflow'
        # ``None`` → read DENIED_TOOLS from env (single env-parsing source of
        # truth). An explicit (possibly empty) set overrides the env fallback.
        self._denied_tools = (
            denied_tools if denied_tools is not None else _parse_denied_tools_env()
        )
        # CIT-641: the supervisor path's blocking selectors, parsed ONCE here
        # like ``denied_tools``.  Re-reading DENIED_TOOL_SELECTORS on every
        # call would let tool code that writes ``os.environ`` lift them.
        self._denied_selectors = (
            denied_selectors
            if denied_selectors is not None
            else _parse_denied_selectors_env()
        )
        self._eval_run_id = eval_run_id
        # Approval-required tool gating (finding c947aa77). ``None`` → read the
        # OPT-IN APPROVAL_REQUIRED_TOOLS set from env (mirrors DENIED_TOOLS);
        # an explicit (possibly empty) set overrides the env fallback. The
        # scope tuple for a grant is (org, workflow DEFINITION, node, tool).
        self._approval_required_tools = (
            approval_required_tools
            if approval_required_tools is not None
            else _parse_approval_required_tools_env()
        )
        self._org_id = org_id or ""
        self._workflow_definition_id = workflow_definition_id or ""
        self._execution_id = execution_id or ""
        self._node_id = node_id or ""
        # CIT-031 hook: optional callback ``(tool_name) -> ArbitrationDecision``
        # that returns the governance engine's decision for a tool call.
        # ``None`` (the default) means the engine is not connected yet —
        # all tool calls are implicitly PERMIT at this layer. CIT-031 wires
        # the actual governance engine routing rules here.
        self._governance_engine_decision_fn = governance_engine_decision_fn
        # Calls (``tool_call_key``) a human already approved for THIS node, read
        # server-side by the worker parent at dispatch time and handed over via
        # ``CITADEL_APPROVED_TOOL_CALLS``. A REQUIRE_APPROVAL call whose key is
        # in this set resumes instead of parking again.
        self._approved_call_keys = frozenset(approved_call_keys or ())
        # CIT-606: an approved call key resumes ONE call per turn; a second
        # identical call parks (in-process, alongside the parent's durable
        # consumption).
        self._consumed_call_keys: set = set()
        self._consume_lock = threading.Lock()
        # Constitution gate (``constitution_gate.ConstitutionGate``): evaluates
        # each tool dispatch against the governance constitution AFTER the
        # deny-list and approval gates. ``None`` leaves the layer inert.
        self._constitution_gate = constitution_gate
        # Approval policy gate (``approval_policy_gate.ApprovalPolicyGate``,
        # CIT-031 commit 2): decides, from the organisation's policies, whether
        # a call proceeds, parks for a human or is refused. ``None`` (no policy
        # table configured) leaves this phase to the decision function above.
        self._approval_policy_gate = approval_policy_gate

    @property
    def denied_tools(self) -> set[str]:  # pragma: no cover — trivial accessor
        return self._denied_tools

    @property
    def approval_required_tools(self) -> set[str]:  # pragma: no cover — accessor
        return self._approval_required_tools

    def evaluate(self, event: Any) -> bool:
        """Return True if the call was REFUSED (and ``selected_tool`` swapped) —
        by the deny-list decision, the REQUIRE_APPROVAL gate, OR the approval
        gate. On PERMIT (not denied AND, for a gated tool, a valid approval was
        consumed) returns False and leaves the event untouched so idempotency
        wrapping proceeds.

        ADDITIVE SPLIT (D2, 47b6abac): this keeps its EXACT current
        denylist-then-approval behaviour — it is the live contract for the
        standalone supervisor-path ``GovernanceToolHook`` and the existing tests
        (which must not change). It is now implemented on top of the two public
        phase methods (:meth:`evaluate_denylist` / :meth:`evaluate_approval`) so
        the ``ComposedToolHook`` can insert the breaker BETWEEN them; the token
        gate makes calling approval without the deny-list structurally
        impossible."""
        outcome = self.evaluate_denylist(event)
        if outcome.refused:
            return True
        if outcome.token is None:
            return False  # nothing to gate (no real tool on the event)

        # CIT-031 insertion point: REQUIRE_APPROVAL check AFTER deny-list pass,
        # BEFORE approval-consume. If the governance engine returns
        # REQUIRE_APPROVAL the tool is NOT executed; the node is parked.
        if self.evaluate_require_approval(
            event, outcome.token.tool_name, outcome.token.tool_use_id,
            outcome.token.selected,
        ):
            return True

        if self.evaluate_approval(event, outcome.token):
            return True
        return self.evaluate_constitution(event, outcome.token)

    def evaluate_denylist(self, event: Any) -> DenylistOutcome:
        """Deny-list phase ONLY. Writes the PERMIT/DENY audit finding and, on
        DENY (or an audit-write failure), swaps ``selected_tool`` for a
        deny/audit-unavailable tool. Returns a :class:`DenylistOutcome`: on
        PERMIT its ``token`` is the opaque proof the approval phase requires."""
        tool_use = getattr(event, "tool_use", None)
        selected = getattr(event, "selected_tool", None)
        if tool_use is None or selected is None:
            return DenylistOutcome(refused=False, token=None)
        if hasattr(tool_use, "get"):
            tool_name = tool_use.get("name", "") or ""
            tool_use_id = tool_use.get("toolUseId", "") or ""
        else:
            tool_name = getattr(tool_use, "name", "") or ""
            tool_use_id = getattr(tool_use, "toolUseId", "") or ""

        denied, error_result = record_governance_decision(
            tool_name, tool_use_id,
            agent_id=self._agent_id,
            workflow_id=self._workflow_id,
            denied_tools=self._denied_tools,
            denied_selectors=self._denied_selectors,
            eval_run_id=self._eval_run_id,
            # Governance ledger SLICE 2: self._org_id defaults to "" (see
            # __init__) as a valid "disabled" sentinel for approval-scope
            # gating; normalise the empty string to None here so an
            # unconfigured org never writes a placeholder value onto the
            # finding — only a genuinely non-empty org id is stamped.
            org_id=self._org_id or None,
        )
        if denied and error_result is not None:
            event.selected_tool = _GovernanceDeniedTool(selected, error_result)
            return DenylistOutcome(refused=True, token=None)
        # PERMITTED by the deny-list — mint the opaque proof the approval phase
        # requires (structurally impossible to reach approval without it).
        token = DenylistPassed(
            _DENYLIST_MINT_KEY,
            tool_name=tool_name, tool_use_id=tool_use_id, selected=selected,
        )
        return DenylistOutcome(refused=False, token=token)

    def evaluate_require_approval(
        self, event: Any, tool_name: str, tool_use_id: str, selected: Any,
    ) -> bool:
        """REQUIRE_APPROVAL phase (CIT-030 substrate, CIT-031 policies).

        The decision comes from the approval policy gate when one is configured
        (:meth:`_evaluate_policy`), else from the optional
        ``governance_engine_decision_fn`` callback.  When the decision is
        ``REQUIRE_APPROVAL`` AND the ``APPROVAL_GATE_ENABLED`` feature flag is
        active:

        * a call a human already approved for this node (its
          :func:`tool_call_key` is in ``approved_call_keys``) is PERMITTED here
          and flows on to the remaining gates, so a re-dispatched node does not
          park on the call it was just approved to make;
        * any other call is recorded in the awaiting-approval signal list, its
          ``selected_tool`` is swapped for a non-executing tool, and the call is
          refused (parked).

        Park latch: once a call has parked the node, every later call of the
        turn is refused without running (a gated one is still recorded, so one
        decision can cover every pending call). The node is re-run after the
        decision, so a side effect executed now would run out of order.

        When APPROVAL_GATE_ENABLED is off, REQUIRE_APPROVAL is treated as DENY
        (fail-closed fallback). With neither a policy gate nor a decision
        callback this method is a no-op and returns False.

        Called from BOTH composed paths: :meth:`evaluate` (no breaker) and
        ``ComposedToolHook`` (breaker enabled, before the breaker pre-check).
        """
        if self._governance_engine_decision_fn is None and self._approval_policy_gate is None:
            return False

        from governance.models import ArbitrationDecision  # noqa: E402 — avoid import cycle

        # Read the latch BEFORE this call can record its own signal.
        latched = has_awaiting_approval()
        policy_verdict = None

        if self._approval_policy_gate is not None:
            refused, policy_verdict = self._evaluate_policy(
                event, tool_name, tool_use_id, selected, latched,
            )
            if refused:
                return True
            decision = (
                ArbitrationDecision.REQUIRE_APPROVAL
                if policy_verdict.outcome == 'park' else ArbitrationDecision.PERMIT
            )
        else:
            try:
                decision = self._governance_engine_decision_fn(tool_name)
            except Exception:  # noqa: BLE001 — engine failure is fail-closed
                logger.error(
                    'governance engine decision callback failed for tool=%s; '
                    'treating as DENY (fail-closed)', tool_name,
                )
                result = _awaiting_approval_result(tool_use_id, tool_name)
                event.selected_tool = _GovernanceDeniedTool(selected, result)
                return True

        if decision != ArbitrationDecision.REQUIRE_APPROVAL:
            if latched:
                return self._refuse_parked(event, selected, tool_use_id, tool_name)
            return False

        approval_gate_enabled = os.environ.get('APPROVAL_GATE_ENABLED', '') == 'true'

        if not approval_gate_enabled:
            # Flag off: REQUIRE_APPROVAL is treated as DENY (fail-closed).
            from governed_tool_handler import _deny_error_result
            result = _deny_error_result(tool_use_id, tool_name)
            event.selected_tool = _GovernanceDeniedTool(selected, result)
            return True

        tool_input = self._event_input(event)
        try:
            call_key = tool_call_key(tool_name, tool_input)
            input_hash = args_hash(tool_input)
        except Exception:  # noqa: BLE001 — an un-keyable call can be neither approved nor resumed
            logger.error(
                'approval call key could not be derived for tool=%s; refusing '
                '(fail-closed, not parked)', tool_name, exc_info=True,
            )
            from governed_tool_handler import _deny_error_result
            result = _deny_error_result(tool_use_id, tool_name)
            event.selected_tool = _GovernanceDeniedTool(selected, result)
            return True

        if self._approval_policy_gate is not None:
            # CIT-719: the policy gate is the only place an approved call key is
            # spent when one is configured.  It already spent (or refused to
            # spend) this key in _evaluate_policy, and 'park' here means it holds
            # the call.  A second consumed-key set here would resume the same
            # approval again on the next identical call.
            approved = False
        else:
            with self._consume_lock:
                approved = (
                    call_key in self._approved_call_keys
                    and call_key not in self._consumed_call_keys
                )
                if approved and not latched:
                    self._consumed_call_keys.add(call_key)
        if approved:
            if latched:
                return self._refuse_parked(event, selected, tool_use_id, tool_name)
            logger.info(
                'tool-governance approval resumed tool=%s callKey=%s',
                tool_name, call_key,
            )
            return False

        # Gate active + unapproved REQUIRE_APPROVAL: park the tool call.
        # The idempotency key is built from the execution/node context; the
        # signal reaches the worker parent through the subprocess envelope.
        idempotency_key = f'{self._execution_id}#{self._node_id}#{tool_name}#{tool_use_id}'

        policy_fields: dict[str, Any] = {}
        policy_decision = getattr(policy_verdict, 'decision', None)
        if policy_decision is not None:
            policy_fields = dict(
                policy_id=policy_decision.policy_id,
                policy_version=policy_decision.policy_version,
                risk_class=policy_decision.risk_class,
                cache_scope=policy_decision.cache,
                approver_role=policy_decision.approver_role,
                timeout_seconds=policy_decision.timeout_seconds,
            )
        record_awaiting_approval(
            tool_name,
            reason=f'require_approval:{tool_name}',
            idempotency_key=idempotency_key,
            execution_id=self._execution_id,
            node_id=self._node_id,
            call_key=call_key,
            args_hash=input_hash,
            tool_use_id=tool_use_id,
            **policy_fields,
        )

        result = _awaiting_approval_result(tool_use_id, tool_name)
        event.selected_tool = _GovernanceDeniedTool(selected, result)
        return True

    @staticmethod
    def _event_input(event: Any) -> Any:
        tool_use = getattr(event, 'tool_use', None)
        if tool_use is None:
            return {}
        return (
            tool_use.get('input', {}) if hasattr(tool_use, 'get')
            else getattr(tool_use, 'input', {})
        )

    def _evaluate_policy(
        self, event: Any, tool_name: str, tool_use_id: str, selected: Any, latched: bool,
    ) -> tuple[bool, Any]:
        """Consult the approval policy gate.

        Returns ``(refused, verdict)``.  ``refused`` is True when the gate
        refused the call (deny, eval block, unreadable policies or an
        unwritable finding): ``selected_tool`` is already swapped and nothing
        parks.  Otherwise ``verdict.outcome`` is ``proceed`` or ``park`` and the
        caller applies the park latch and the park itself.
        """
        verdict = self._approval_policy_gate.evaluate(
            tool_name, tool_use_id, self._event_input(event),
        )
        if verdict.outcome != 'refuse':
            return False, verdict
        policy_id = verdict.decision.policy_id if verdict.decision else ''
        if verdict.audit_write_failed:
            result = _audit_unavailable_result(tool_use_id, tool_name)
        elif verdict.unavailable:
            result = _policy_unavailable_result(tool_use_id, tool_name)
        elif verdict.eval_blocked:
            result = _policy_eval_blocked_result(tool_use_id, tool_name, policy_id)
        else:
            result = _policy_denied_result(tool_use_id, tool_name, policy_id)
        event.selected_tool = _GovernanceDeniedTool(selected, result)
        return True, verdict

    @staticmethod
    def _refuse_parked(
        event: Any, selected: Any, tool_use_id: str, tool_name: str,
    ) -> bool:
        """Refuse a call because another call already parked the node."""
        event.selected_tool = _GovernanceDeniedTool(
            selected, _node_parked_result(tool_use_id, tool_name),
        )
        return True

    def evaluate_approval(self, event: Any, token: DenylistPassed) -> bool:
        """Approval phase ONLY. REQUIRES the :class:`DenylistPassed` token the
        deny-list phase minted — passing anything else raises ``TypeError``, so
        this phase can never run without a deny-list pass (D2 security
        condition). Returns True if the call was REFUSED by the approval gate."""
        if not isinstance(token, DenylistPassed):
            raise TypeError(
                "evaluate_approval requires the opaque DenylistPassed token from "
                "evaluate_denylist — the approval phase must never run without "
                "the deny-list phase (D2 security condition)"
            )
        return self._evaluate_approval(
            event, token.selected, token.tool_name, token.tool_use_id,
        )

    def evaluate_constitution(self, event: Any, token: DenylistPassed) -> bool:
        """Constitution phase ONLY, after the deny-list and approval gates.
        Requires the :class:`DenylistPassed` token (same structural guarantee as
        :meth:`evaluate_approval`). Returns True if the call was REFUSED and
        ``selected_tool`` swapped; a no-op returning False without a gate.

        The verdict carries the enforcement mode: ``strict`` refuses, shadow
        and permissive let the call proceed (the gate logs the would-block)."""
        if not isinstance(token, DenylistPassed):
            raise TypeError(
                "evaluate_constitution requires the opaque DenylistPassed token "
                "from evaluate_denylist"
            )
        if self._constitution_gate is None:
            return False
        tool_use = getattr(event, "tool_use", None)
        tool_input: Any = {}
        if tool_use is not None:
            tool_input = (
                tool_use.get("input", {}) if hasattr(tool_use, "get")
                else getattr(tool_use, "input", {})
            )
        try:
            verdict = self._constitution_gate.evaluate(
                token.tool_name, token.tool_use_id, tool_input,
            )
        except Exception:  # noqa: BLE001 — a gate crash is fail-closed
            logger.error(
                'constitution gate crashed for tool=%s; refusing (fail-closed)',
                token.tool_name, exc_info=True,
            )
            from constitution_gate import constitution_denied_result
            event.selected_tool = _GovernanceDeniedTool(
                token.selected,
                constitution_denied_result(
                    token.tool_use_id, token.tool_name,
                    'constitution_gate_error', None,
                ),
            )
            return True
        if not verdict.refuse:
            return False
        if verdict.audit_write_failed:
            result = _audit_unavailable_result(token.tool_use_id, token.tool_name)
        else:
            from constitution_gate import constitution_denied_result
            result = constitution_denied_result(
                token.tool_use_id, token.tool_name,
                verdict.reason, verdict.finding_id,
            )
        event.selected_tool = _GovernanceDeniedTool(token.selected, result)
        return True

    def _evaluate_approval(
        self, event: Any, selected: Any, tool_name: str, tool_use_id: str,
    ) -> bool:
        """Approval-required gate (finding c947aa77). Returns True if REFUSED
        (tool swapped + refusal recorded so the node FAILS), False on PERMIT.

        A tool is gated iff it is in the OPT-IN approval-required set. For a
        gated tool a valid, unconsumed, pre-granted approval for
        (org, workflowDef, node, tool) is atomically consumed against this
        execution; absent/expired/already-consumed ⇒ POLICY refusal (node
        FAILS, decision c0ca4576); an unreadable set/record ⇒ INFRA refusal
        (fail-loud). An always-visible APPROVAL finding is written either way."""
        if tool_name not in self._approval_required_tools:
            return False  # not gated → permit passthrough

        # Lazy import (avoids a governance_tool_hook ↔ tool_idempotency_hook
        # import cycle; the refusal sink lives with the idempotency seam).
        try:
            from tool_idempotency_hook import _record_governance_refusal
        except ImportError:  # pragma: no cover — worker-bundle sibling
            _record_governance_refusal = None  # type: ignore[assignment]

        try:
            from governance import tool_approval
        except ImportError:  # pragma: no cover — layer-staged package
            from arbiter.governance import tool_approval  # type: ignore

        def _refuse(exc: Exception, reason_code: str, infra: bool) -> bool:
            # Write the always-visible APPROVAL finding (fail-closed). If the
            # finding write itself fails, that is an infra refusal a fortiori.
            try:
                record_approval_finding(
                    tool_name, permitted=False, reason_code=reason_code,
                    agent_id=self._agent_id, workflow_id=self._workflow_id,
                    eval_run_id=self._eval_run_id,
                    org_id=self._org_id or None,
                )
            except LedgerWriteError as write_exc:
                if _record_governance_refusal is not None:
                    _record_governance_refusal(write_exc)
            result = (
                _approval_unavailable_result(tool_use_id, tool_name)
                if infra
                else _approval_required_result(tool_use_id, tool_name)
            )
            event.selected_tool = _GovernanceDeniedTool(selected, result)
            if _record_governance_refusal is not None:
                _record_governance_refusal(exc)
            return True

        # Fail-safe: a gated tool with an incomplete scope context cannot be
        # validated against a (org, workflowDef, node, tool) grant ⇒ require
        # approval (refuse), never run unapproved.
        if not (self._org_id and self._workflow_definition_id and self._node_id and self._execution_id):
            return _refuse(
                tool_approval.ApprovalRequiredError(
                    f"approval-required tool {tool_name!r} invoked without a "
                    "complete (org, workflowDef, node, execution) context"
                ),
                "approval_required_context_incomplete", infra=False,
            )

        try:
            grant = tool_approval.read_grant(
                self._org_id, self._workflow_definition_id, self._node_id, tool_name,
            )
        except tool_approval.ApprovalReadError as exc:
            return _refuse(exc, "approval_unreadable", infra=True)

        if not tool_approval.grant_is_valid(
            grant, self._org_id, self._workflow_definition_id, self._node_id, tool_name,
        ):
            return _refuse(
                tool_approval.ApprovalRequiredError(
                    f"no valid approval for tool {tool_name!r} "
                    "(absent, expired, or malformed)"
                ),
                "approval_required_absent", infra=False,
            )

        try:
            won = tool_approval.consume(
                self._org_id, self._workflow_definition_id, self._node_id, tool_name,
                self._execution_id,
            )
        except tool_approval.ApprovalReadError as exc:
            return _refuse(exc, "approval_unreadable", infra=True)

        if not won:
            return _refuse(
                tool_approval.ApprovalRequiredError(
                    f"approval for tool {tool_name!r} already consumed "
                    "(single-use exhausted)"
                ),
                "approval_required_already_consumed", infra=False,
            )

        # PERMIT: valid approval consumed by this execution. Write the visible
        # PERMIT finding (fail-closed — a failed write is an infra refusal).
        try:
            record_approval_finding(
                tool_name, permitted=True, reason_code="approval_consumed",
                agent_id=self._agent_id, workflow_id=self._workflow_id,
                eval_run_id=self._eval_run_id,
                org_id=self._org_id or None,
            )
        except LedgerWriteError as exc:
            return _refuse(exc, "approval_permit_finding_unwritable", infra=True)
        return False


class GovernanceToolHook:
    """A standalone Strands ``HookProvider`` for layer-2 governance.

    Used on the supervisor-task path (governance active, no idempotency
    envelope). On the workflow-node path governance is instead COMPOSED with
    idempotency into a single callback (``ComposedToolHook``) so ordering is
    guaranteed and the two seams cannot diverge.
    """

    def __init__(
        self,
        *,
        agent_id: str,
        workflow_id: str,
        denied_tools: set[str] | None = None,
        eval_run_id: str | None = None,
        org_id: str | None = None,
    ):
        self._evaluator = GovernanceEvaluator(
            agent_id=agent_id, workflow_id=workflow_id,
            denied_tools=denied_tools, eval_run_id=eval_run_id,
            org_id=org_id or "",
        )

    @property
    def evaluator(self) -> GovernanceEvaluator:  # pragma: no cover — accessor
        return self._evaluator

    def register_hooks(self, registry: Any, **_kwargs: Any) -> None:
        if not _STRANDS_AVAILABLE:  # pragma: no cover — dev/CI guard
            logger.warning("governance hook skipped — strands unavailable")
            return
        registry.add_callback(BeforeToolCallEvent, self._on_before_tool_call)

    def _on_before_tool_call(self, event: Any) -> None:  # pragma: no cover — requires strands runtime
        self._evaluator.evaluate(event)
