"""GovernedToolHandler — worker-side tool-call governance hook (US-ARB-012).

Provides a Strands AgentToolHandler subclass whose preprocess() method:
  1. Looks up the tool's name against a denied-tool list (agent-config or
     env var DENIED_TOOLS).
  2. Writes an independent GovernanceFinding with scope_evaluated set to
     SCOPE_WORKER_TOOL_HANDLER ('worker-tool-handler'). Per QD-5, this
     finding is distinct from the pre-filter layer's 'worker-pre-filter'
     finding — both layers fire independently; never merged.
  3. On DENY returns a ToolResult containing an error message; execution
     halts for that tool.
  4. On PERMIT returns None; execution proceeds through the default
     Strands handler.

Fail-closed ledger semantics (decision gov-write-fail-closed): if
``GOVERNANCE_LEDGER_TABLE`` is unset (e.g. local test env) or the write
otherwise fails, ``write_finding`` raises ``LedgerWriteError``. Both the
legacy ``preprocess`` path and the hooks-based path route that failure
through ``record_governance_decision``, which refuses the tool call (an
unauditable PERMIT/DENY record is never allowed to reach an unprotected
execution) and records the failure into the shared node-failure sink so the
node fails post-turn. This REPLACES the former best-effort WARN+continue
(AC 9.4) and applies at the per-tool preprocess/hook scope itself, not only
at the supervisor dispatch level.

Import path note
----------------
``governance/ledger.py`` uses a relative import (``from .models import
GovernanceFinding``), so ``ledger`` MUST be loaded as a submodule of the
``governance`` *package* — never as a bare top-level ``ledger`` module. In
the DEPLOYED worker Lambda the shared ``ArbiterCatalogLayer`` stages the
whole ``governance`` package (with its ``__init__.py``) at
``/opt/python/governance``, so ``from governance.ledger import ...`` resolves
and its relative ``.models`` import works. We import via the top-level
``governance`` package — NOT ``arbiter.governance`` — because no ``arbiter``
package exists in the deployed bundle or the layer (importing via
``arbiter.*`` is exactly what raised "No module named arbiter" in the first
real smoke run). The same names resolve under pytest via
``arbiter/conftest.py`` (which puts the arbiter root on sys.path).

Wiring status
-------------
The ``strands.Agent(tool_handler=...)`` seam this class was written for was
REMOVED in ``strands-agents==1.30.0`` (``Agent.__init__`` accepts neither
``tool_handler`` nor ``**kwargs``), which left layer-2 governance INERT at
runtime (finding 027c4a89). Governance was re-ported onto the live hooks seam:
``arbiter/workerWrapper/governance_tool_hook.py`` (``GovernanceEvaluator`` /
``GovernanceToolHook``), composed with tool-call idempotency behind ONE
``BeforeToolCallEvent`` callback (``tool_idempotency_hook.ComposedToolHook``),
installed by ``agent_runner._install_tool_call_hooks``.

The DECISION itself (deny-list lookup + audit finding) lives in the shared
``record_governance_decision`` / ``build_governance_finding`` helpers in this
module — the SINGLE source of truth both the (now legacy) ``preprocess`` path
and the live hooks path call, so the two can never diverge again. This
``GovernedToolHandler`` class is retained for the legacy ``AgentToolHandler``
interface but is no longer installed on strands 1.30.0.

Spec: arbiter-governance-engine/requirements.md Requirement 9.1–9.5.
"""

from __future__ import annotations

import dataclasses
import json
import logging
import os
import unicodedata
from typing import Any

# Import convention (DEPLOYED layout): the shared ``ArbiterCatalogLayer``
# stages the ``governance`` package at ``/opt/python/governance`` and the
# worker bundle roots this file's directory on sys.path. Import via the
# top-level ``governance`` package — NEVER ``arbiter.governance`` (no
# ``arbiter`` package exists in the deployed bundle or the layer). Under
# pytest, ``arbiter/conftest.py`` puts the arbiter root on sys.path so
# ``governance`` resolves there too.
from governance.approval_policy import (  # noqa: E402
    PolicyContext,
    Selector,
    fold_name,
    resolve_risk_class,
    selector_matches,
)
from governance.models import ArbitrationDecision, GovernanceFinding  # noqa: E402
from governance.ledger import write_finding, LedgerWriteError  # noqa: E402
from constitution_gate import deliver_finding  # noqa: E402

# Strands imports — these live in the Lambda runtime image but may be
# absent (or differently namespaced) in local test envs. Fall back to a
# no-op stub so the module is importable without strands-agents.
try:
    from strands.handlers.tool_handler import AgentToolHandler  # type: ignore
    from strands.types.tools import ToolResult  # type: ignore  # noqa: F401
    _STRANDS_AVAILABLE = True
except ImportError:  # pragma: no cover — dev-env only
    _STRANDS_AVAILABLE = False

    class AgentToolHandler:  # type: ignore[no-redef]
        """Stub base class used when strands-agents is not installed.

        The real Strands ``AgentToolHandler`` provides default
        ``preprocess`` / ``postprocess`` hooks plus tool-registry plumbing;
        we only need a class object to subclass so this module is
        importable in dev / CI environments that lack the SDK.
        """

        def preprocess(self, tool, tool_config, **kwargs):  # noqa: D401
            return None

    ToolResult = dict  # type: ignore[misc,assignment]


logger = logging.getLogger(__name__)

# Per QD-5 this scope value MUST be distinct from 'worker-pre-filter'
# (governance.py layer). Exported so US-ARB-015's header comment can
# reference it symmetrically.
SCOPE_WORKER_TOOL_HANDLER = 'worker-tool-handler'

# Approval-required tool gating (finding c947aa77) writes its always-visible
# audit finding at a DISTINCT scope so an approval decision is never conflated
# with the deny-list decision when querying findings by scope.
SCOPE_WORKER_TOOL_APPROVAL = 'worker-tool-approval'


def _parse_denied_tools_env() -> set[str]:
    """Parse the ``DENIED_TOOLS`` env var.

    Comma-separated, whitespace-tolerant. Empty tokens are skipped so a
    trailing comma (``'a,b,'``) doesn't produce an empty-string entry.
    Returns an empty set if the var is unset or entirely whitespace.
    """
    raw = os.environ.get('DENIED_TOOLS', '')
    return {t.strip() for t in raw.split(',') if t.strip()}


@dataclasses.dataclass(frozen=True)
class DeniedSelectors:
    """The supervisor path's blocking approval-policy selectors (CIT-641).

    ``entries`` are ``(policy_id, Selector)`` pairs in the parent's order,
    strongest first.  ``unreadable`` is set when the value could not be
    parsed: the parent only sets the variable when policies exist, so every
    tool call is refused (fail closed).
    """

    entries: tuple[tuple[str, Selector], ...] = ()
    unreadable: bool = False


def _parse_denied_selectors_env() -> DeniedSelectors:
    """Parse the ``DENIED_TOOL_SELECTORS`` env var.

    A JSON list of ``{policyId, agentId, toolName, riskClass}`` objects,
    server-assembled in ``worker_governance.build_subprocess_env`` like
    ``TOOL_BREAKER_TARGETS``.  Unset or empty means no selectors.  Anything
    that is not exactly that shape is unreadable, and the whole value is
    refused rather than partly honoured.
    """
    raw = os.environ.get('DENIED_TOOL_SELECTORS')
    if raw is None or not raw.strip():
        return DeniedSelectors()
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return DeniedSelectors(unreadable=True)
    if not isinstance(data, list):
        return DeniedSelectors(unreadable=True)
    entries = []
    for item in data:
        if not isinstance(item, dict):
            return DeniedSelectors(unreadable=True)
        fields = [item.get(k) for k in ('policyId', 'agentId', 'toolName', 'riskClass')]
        if not all(isinstance(f, str) and f for f in fields):
            return DeniedSelectors(unreadable=True)
        policy_id, agent_id, tool_name, risk_class = fields
        entries.append(
            (
                policy_id,
                Selector(
                    agent_id=agent_id,
                    tool_name=tool_name,
                    risk_class=risk_class,
                    arg_match=(),
                ),
            )
        )
    return DeniedSelectors(entries=tuple(entries))


def _name_cannot_be_a_tool_name(tool_name: Any) -> bool:
    """CIT-763: whether ``tool_name`` cannot be a tool name.

    True for a non-string, a name that is empty once folded, and a name with
    a white-space, control, format (zero-width), separator, private-use or
    unassigned character in it. ``fold_name`` strips only the white space at
    either end, so ``'bash\\x00'`` would otherwise differ from the denied
    ``'bash'`` and be permitted. Such a name is refused, never matched.
    """
    folded = fold_name(tool_name)
    if not folded:
        return True
    return any(
        ch.isspace() or unicodedata.category(ch)[0] in ('C', 'Z')
        for ch in folded
    )


def _tool_is_denied(tool_name: str, denied_tools: set[str]) -> bool:
    """Whether ``tool_name`` is refused: on the deny list, ignoring case, the
    hyphen / underscore difference and surrounding white space on both sides
    (``fold_name``), or not usable as a tool name at all (fail closed)."""
    if tool_name in denied_tools:
        return True
    if _name_cannot_be_a_tool_name(tool_name):
        return True
    folded = fold_name(tool_name)
    return any(fold_name(t) == folded for t in denied_tools)


def _selector_policy(
    tool_name: str, agent_id: str, selectors: DeniedSelectors
) -> str | None:
    """The id of the first selector that covers this call, else ``None``."""
    if not selectors.entries:
        return None
    context = PolicyContext(
        agent_id=agent_id,
        tool_name=tool_name,
        risk_class=resolve_risk_class(tool_name),
        args=None,
    )
    for policy_id, selector in selectors.entries:
        if selector_matches(selector, context):
            return policy_id
    return None


def _parse_approval_required_tools_env() -> set[str]:
    """Parse the ``APPROVAL_REQUIRED_TOOLS`` env var — the OPT-IN explicit set
    of tools that require a pre-granted approval (finding c947aa77).

    Delivered exactly like ``DENIED_TOOLS``: comma-separated, server-assembled
    on the worker dispatch path (index.py → build_subprocess_env), NEVER via
    the S3-hosted tool module (finding 588c7fb8, which runs stale). Empty by
    default (opt-in): a tool is gated iff it appears here."""
    raw = os.environ.get('APPROVAL_REQUIRED_TOOLS', '')
    return {t.strip() for t in raw.split(',') if t.strip()}


def build_approval_finding(
    tool_name: str,
    permitted: bool,
    reason_code: str,
    *,
    agent_id: str,
    workflow_id: str,
    eval_run_id: str | None = None,
    org_id: str | None = None,
) -> GovernanceFinding:
    """Build the ALWAYS-visible ``worker-tool-approval``-scope finding for an
    approval decision (decision c0ca4576: an APPROVAL_REQUIRED record is written
    either way — on a consumed approval AND on a refusal). ``permitted`` maps to
    PERMIT (approval consumed) vs DENY (approval absent/expired/consumed).

    ``org_id`` (Governance ledger SLICE 2) is optional and additive, same
    discipline as ``eval_run_id``: the caller is the ``GovernanceToolHook``/
    ``GovernedToolHandler`` seam, which already receives ``org_id`` server
    -resolved from the execution row (``_resolve_execution_org_id`` via
    ``CITADEL_ORG_ID``) for approval-scope gating — this just threads the
    same value onto the finding. ``None`` when no org context exists at the
    call site (platform-internal invocation); never a placeholder."""
    decision = ArbitrationDecision.PERMIT if permitted else ArbitrationDecision.DENY
    return GovernanceFinding.create(
        workflow_id=workflow_id,
        decision=decision,
        requesting_agent=agent_id,
        target_agent=f'tool:{tool_name}',
        reason=f'{reason_code}:{tool_name}',
        scope_evaluated=SCOPE_WORKER_TOOL_APPROVAL,
        contract_evaluated=None,
        eval_run_id=eval_run_id,
        org_id=org_id,
    )


def _approval_required_result(tool_use_id: str, tool_name: str) -> dict:
    """ToolResult-shaped error dict for a POLICY approval refusal (absent /
    expired / already-consumed). Mirrors ``_deny_error_result`` — strands
    converts it to an error-status ToolResult; the tool never runs (finding
    ee38af53: never a raise)."""
    return {
        'toolUseId': tool_use_id,
        'status': 'error',
        'content': [
            {'text': (
                f"Tool '{tool_name}' requires a pre-granted approval and none "
                "is valid for this call (approval-required tool gating). "
                "In-flight approval is unsupported — grant an approval and "
                "re-run."
            )}
        ],
    }


def _approval_unavailable_result(tool_use_id: str, tool_name: str) -> dict:
    """ToolResult-shaped error dict for an INFRASTRUCTURE approval refusal (the
    gated set or the approval record could not be read/written). Distinct
    message from a policy refusal — the node fails loud (infra-refusal path)."""
    return {
        'toolUseId': tool_use_id,
        'status': 'error',
        'content': [
            {'text': (
                f"Tool '{tool_name}' execution refused: its approval record "
                "could not be read/written (fail-loud — a gated tool never runs "
                "unapproved)."
            )}
        ],
    }


def _deny_error_result(tool_use_id: str, tool_name: str) -> dict:
    """The ToolResult-shaped error dict returned when a tool is denied.

    Strands accepts duck-typed dicts; the same shape is used whether the
    decision fires from the legacy ``preprocess`` path or the hooks-based
    ``GovernanceToolHook`` path — a single source of truth for the message
    the model sees on a denial.
    """
    return {
        'toolUseId': tool_use_id,
        'status': 'error',
        'content': [
            {'text': f"Tool '{tool_name}' is not authorised for this agent."}
        ],
    }


def _awaiting_approval_result(tool_use_id: str, tool_name: str) -> dict:
    """ToolResult-shaped error dict returned when a tool call requires approval
    and the APPROVAL_GATE_ENABLED feature flag is active. The tool is NOT
    executed; the node is parked ``awaiting_approval`` by the step runner when
    it receives the corresponding ``workflow.node.awaiting_approval`` event.
    The message is informational — the model never sees it (the node exits
    before the model turn completes)."""
    return {
        'toolUseId': tool_use_id,
        'status': 'error',
        'content': [
            {'text': (
                f"Tool '{tool_name}' requires approval before execution. "
                "The node has been parked awaiting approval."
            )}
        ],
    }


def _policy_denied_result(tool_use_id: str, tool_name: str, policy_id: str) -> dict:
    """ToolResult-shaped error dict for a call an approval policy denies.

    Names the policy, never the arguments: the model reads this text.
    """
    return {
        'toolUseId': tool_use_id,
        'status': 'error',
        'content': [
            {'text': (
                f"Tool '{tool_name}' was refused by an approval policy "
                f"(policy {policy_id})."
            )}
        ],
    }


def _policy_eval_blocked_result(tool_use_id: str, tool_name: str, policy_id: str) -> dict:
    """ToolResult-shaped error dict for a call blocked in an eval run: the
    policy decision was recorded as a finding, the tool did not run, and the
    run continues."""
    return {
        'toolUseId': tool_use_id,
        'status': 'error',
        'content': [
            {'text': (
                f"Tool '{tool_name}' was not run: approval policy {policy_id} "
                "would not let it proceed, and this eval run records the "
                "decision instead of executing the tool."
            )}
        ],
    }


def _policy_unavailable_result(tool_use_id: str, tool_name: str) -> dict:
    """ToolResult-shaped error dict when the approval policies could not be
    read or evaluated (fail-closed: a call is never run on an unknown policy
    state)."""
    return {
        'toolUseId': tool_use_id,
        'status': 'error',
        'content': [
            {'text': (
                f"Tool '{tool_name}' execution refused: the approval policies "
                "could not be read (fail-closed)."
            )}
        ],
    }


def _audit_unavailable_result(tool_use_id: str, tool_name: str) -> dict:
    """ToolResult-shaped error dict returned when the governance legibility
    write FAILED (fail-closed, decision gov-write-fail-closed).

    Distinct message from a policy denial: the tool was not *denied by policy*,
    it was blocked because its PERMIT/DENY audit record could not be written and
    an unauditable tool execution is not permitted (see
    ``record_governance_decision``)."""
    return {
        'toolUseId': tool_use_id,
        'status': 'error',
        'content': [
            {'text': (
                f"Tool '{tool_name}' execution refused: its governance audit "
                "record could not be written (fail-closed — an unauditable "
                "tool execution is not permitted)."
            )}
        ],
    }


def _record_audit_write_refusal(exc: Exception) -> None:
    """Record a governance-finding-WRITE failure into the shared node-failure
    refusal sink so the node FAILS post-turn (decision gov-write-fail-closed).

    Uses the SAME structural sink (``tool_idempotency_hook._GOVERNANCE_REFUSALS``)
    that a tool-execution-ledger infra refusal uses, so a governance-write
    failure and a ledger infra failure fail the node through ONE mechanism
    (three-way discriminator, finding 4595b730). Lazily imported: the sink lives
    in the worker bundle, always present in the deployed worker and under
    pytest; a genuinely-absent sink still leaves the tool blocked (the caller's
    error ToolResult), it just can't additionally fail the node."""
    try:
        from tool_idempotency_hook import _record_governance_refusal
    except ImportError:  # pragma: no cover — worker-bundle sibling; always present
        return
    try:
        _record_governance_refusal(exc)
    except Exception as sink_exc:  # noqa: BLE001 — recording must never itself crash
        logger.error('failed to record governance-write refusal: %s', sink_exc)


def build_governance_finding(
    tool_name: str,
    denied: bool,
    *,
    agent_id: str,
    workflow_id: str,
    eval_run_id: str | None = None,
    org_id: str | None = None,
    deny_reason: str | None = None,
) -> GovernanceFinding:
    """Build the worker-tool-handler-scope ``GovernanceFinding`` for one tool
    call. Shared by the legacy ``GovernedToolHandler.preprocess`` and the
    hooks-based ``GovernanceToolHook`` so both layers emit byte-identical
    findings (QD-5: scope ``worker-tool-handler``, distinct from
    ``worker-pre-filter``). PERMIT and DENY both produce a finding.

    ``org_id`` (Governance ledger SLICE 2) is optional and additive — see
    ``build_approval_finding``'s doc comment for the sourcing discipline
    and the admin-only-when-absent rationale."""
    decision = ArbitrationDecision.DENY if denied else ArbitrationDecision.PERMIT
    return GovernanceFinding.create(
        workflow_id=workflow_id,
        decision=decision,
        requesting_agent=agent_id,
        target_agent=f'tool:{tool_name}',
        reason=(
            f'tool_denied:{deny_reason or "explicit_deny_list"}:{tool_name}'
            if denied
            else f'tool_permitted:not_on_deny_list:{tool_name}'
        ),
        scope_evaluated=SCOPE_WORKER_TOOL_HANDLER,
        contract_evaluated=None,
        eval_run_id=eval_run_id,
        org_id=org_id,
    )


def record_governance_decision(
    tool_name: str,
    tool_use_id: str,
    *,
    agent_id: str,
    workflow_id: str,
    denied_tools: set[str],
    eval_run_id: str | None = None,
    org_id: str | None = None,
    denied_selectors: DeniedSelectors | None = None,
) -> tuple[bool, dict | None]:
    """Evaluate the deny-list decision, write the audit finding, and return
    ``(denied_or_blocked, error_result_or_None)``.

    THE single source of truth for the layer-2 tool-call governance decision.
    Both the legacy ``GovernedToolHandler.preprocess`` (strands ``tool_handler``
    seam, dead on 1.30.0) and the live ``GovernanceToolHook`` (BeforeToolCallEvent
    seam) call this — so the two can never diverge (the exact root cause of
    finding 027c4a89 was two decision surfaces, one live and one dead).

    A finding is written on BOTH permit and deny (full audit trail).

    GOVERNANCE-WRITE POLICY — FAIL-CLOSED (decision gov-write-fail-closed,
    settling the run-3/run-4 inconsistency of finding 4595b730). A governance
    legibility write failure is NOT best-effort here: it is treated as an
    infrastructure refusal. A PERMIT/DENY audit record that cannot be persisted
    means an UNAUDITABLE tool execution, which is exactly what Citadel's
    governance guarantee (and Article 3's fail-closed constitutional rule)
    forbids — the platform's whole value is that every governed action leaves a
    defensible record. On a ``LedgerWriteError`` we therefore:
      1. record the failure into the shared node-failure refusal sink so the
         node FAILS post-turn (same structural mechanism a tool-execution-ledger
         infra refusal uses — three-way discriminator), and
      2. return ``(True, audit_unavailable_result)`` so the caller BLOCKS the
         tool (it never runs unaudited — a DENY is preserved a fortiori).
    The availability cost (a governance-ledger blip fails the tool call) is the
    intended tradeoff for an audit platform, and is bounded: the recorded class
    (``LedgerWriteError``) is a retry.py classification key a node's retry policy
    can retry, and the single marshalling boundary (finding 96d24639) removes the
    most common historical cause of these write failures (a native-float item).

    This REPLACES the former best-effort WARN+continue (AC 9.4). The DENY
    short-circuit is still independent of the write: a denial is never weakened
    by a ledger outage, and now an unauditable PERMIT is blocked too.
    """
    # CIT-641: names are folded on both sides, and the supervisor path's
    # approval-policy selectors (glob, ``*``, risk class) are matched against
    # the runtime tool name.  ``None`` reads DENIED_TOOL_SELECTORS from env.
    selectors = (
        denied_selectors if denied_selectors is not None
        else _parse_denied_selectors_env()
    )
    deny_reason: str | None = None
    policy_id: str | None = None
    if _tool_is_denied(tool_name, denied_tools):
        denied = True
    elif selectors.unreadable:
        denied = True
        deny_reason = 'denied_tool_selectors_unreadable'
    else:
        policy_id = _selector_policy(tool_name, agent_id, selectors)
        denied = policy_id is not None
        if denied:
            deny_reason = f'approval_policy:{policy_id}'
    finding = build_governance_finding(
        tool_name, denied,
        agent_id=agent_id, workflow_id=workflow_id, eval_run_id=eval_run_id,
        org_id=org_id, deny_reason=deny_reason,
    )
    try:
        # Outbox in the worker subprocess (no ledger credentials there), the
        # module-local ``write_finding`` elsewhere.
        deliver_finding(finding, write_fn=write_finding)
    except LedgerWriteError as exc:
        # FAIL-CLOSED: unauditable execution is not permitted. Fail the node
        # (refusal sink) AND block the tool (audit-unavailable error result).
        logger.error(
            'governance ledger write FAILED at worker-tool-handler (fail-closed) '
            'finding_id=%s tool=%s: %s',
            finding.finding_id, tool_name, exc,
        )
        _record_audit_write_refusal(exc)
        return True, _audit_unavailable_result(tool_use_id, tool_name)
    if denied:
        if policy_id is not None:
            return True, _policy_denied_result(tool_use_id, tool_name, policy_id)
        if selectors.unreadable and deny_reason is not None:
            return True, _policy_unavailable_result(tool_use_id, tool_name)
        return True, _deny_error_result(tool_use_id, tool_name)
    return False, None


def record_approval_finding(
    tool_name: str,
    permitted: bool,
    reason_code: str,
    *,
    agent_id: str,
    workflow_id: str,
    eval_run_id: str | None = None,
    org_id: str | None = None,
) -> None:
    """Write the ALWAYS-visible ``worker-tool-approval`` audit finding for an
    approval decision (decision c0ca4576). Uses the module-local ``write_finding``
    (so the same fail-closed policy + test monkeypatch conventions apply as the
    deny-list decision). Raises ``LedgerWriteError`` on delivery failure (outbox
    append or direct write) — the caller treats that as an infrastructure refusal (fail-loud)."""
    deliver_finding(build_approval_finding(
        tool_name, permitted, reason_code,
        agent_id=agent_id, workflow_id=workflow_id, eval_run_id=eval_run_id,
        org_id=org_id,
    ), write_fn=write_finding)


# ---------------------------------------------------------------------------
# REQUIRE_APPROVAL signal — per-process accumulator (CIT-030/CIT-031).
#
# When the governance engine returns REQUIRE_APPROVAL for a tool call and
# APPROVAL_GATE_ENABLED is active, the evaluator records the pending call
# here. The hook runs inside the ``agent_runner`` SUBPROCESS, so this list
# lives and dies with that process: ``agent_runner.main`` drains it after the
# turn and writes it into the stdout envelope (``awaitingApproval``), the
# worker parent reads it back from the envelope (``index._interpret_agent_result``)
# and emits the ``workflow.node.awaiting_approval`` event so the step runner
# parks the node. Same child-to-parent shape as the governance refusal sink in
# ``tool_idempotency_hook``.
#
# A non-empty list is also the PARK LATCH: once a call has parked the node,
# every later call in the same turn is refused (see
# ``GovernanceEvaluator.evaluate_require_approval``) because the node will be
# re-run after the decision and must not run side effects out of order.
# ---------------------------------------------------------------------------
_AWAITING_APPROVAL: list[dict[str, Any]] = []


def record_awaiting_approval(
    tool_name: str,
    reason: str,
    idempotency_key: str,
    *,
    execution_id: str = '',
    node_id: str = '',
    call_key: str = '',
    args_hash: str = '',
    tool_use_id: str = '',
    policy_id: str = '',
    policy_version: int = 0,
    risk_class: str | None = None,
    cache_scope: str = '',
    approver_role: str = '',
    timeout_seconds: int | None = None,
) -> bool:
    """Record a tool call that was held for approval (REQUIRE_APPROVAL decision).

    ``call_key`` identifies "the same call" across the park and its re-dispatch
    (``governance_tool_hook.tool_call_key``); a call already recorded under the
    same key is not recorded twice. Returns True when a new entry was added.
    """
    if call_key and any(s.get('callKey') == call_key for s in _AWAITING_APPROVAL):
        return False
    entry: dict[str, Any] = {
        'toolName': tool_name,
        'reason': reason,
        'idempotencyKey': idempotency_key,
        'executionId': execution_id,
        'nodeId': node_id,
        'callKey': call_key,
        'argsHash': args_hash,
        'toolUseId': tool_use_id,
    }
    # Approval policy data (CIT-031 commit 2), only for a call a policy held.
    if policy_id:
        entry['policyId'] = policy_id
        entry['policyVersion'] = policy_version
    if risk_class:
        entry['riskClass'] = risk_class
    if cache_scope:
        entry['cacheScope'] = cache_scope
    if approver_role:
        entry['approverRole'] = approver_role
    if timeout_seconds:
        entry['timeoutSeconds'] = timeout_seconds
    _AWAITING_APPROVAL.append(entry)
    return True


def has_awaiting_approval() -> bool:
    """True once a call in this process has parked the node (the park latch)."""
    return bool(_AWAITING_APPROVAL)


def drain_awaiting_approval() -> list[dict[str, Any]]:
    """Drain and return all pending awaiting-approval signals."""
    drained = list(_AWAITING_APPROVAL)
    _AWAITING_APPROVAL.clear()
    return drained


def _node_parked_result(tool_use_id: str, tool_name: str) -> dict:
    """ToolResult-shaped error dict for a call refused because ANOTHER call
    already parked the node. The tool is not executed; the node is re-run once
    the approval decision lands."""
    return {
        'toolUseId': tool_use_id,
        'status': 'error',
        'content': [
            {'text': (
                f"Tool '{tool_name}' was not run: this node is parked awaiting "
                "approval of another tool call and will be re-run after the "
                "decision."
            )}
        ],
    }


class GovernedToolHandler(AgentToolHandler):  # type: ignore[misc]
    """Strands ``AgentToolHandler`` that enforces a denied-tool allowlist
    and emits an independent ``GovernanceFinding`` per tool invocation.

    A finding is written to the ledger on every preprocess call — both
    PERMIT and DENY — so the ledger carries a complete audit trail of
    worker-level tool decisions, not just the blocked ones.
    """

    def __init__(
        self,
        tool_registry: Any = None,
        agent_id: str = 'unknown-agent',
        workflow_id: str = 'unknown-workflow',
        denied_tools: set[str] | None = None,
        eval_run_id: str | None = None,
        org_id: str | None = None,
        denied_selectors: DeniedSelectors | None = None,
    ):
        # Strands ``AgentToolHandler.__init__`` may require specific kwargs
        # and the signature has drifted across SDK releases. Fall back
        # gracefully if the base ``__init__`` rejects our positional arg
        # (e.g. the dev stub above takes no args).
        try:
            super().__init__(tool_registry)  # type: ignore[arg-type]
        except TypeError:
            try:
                super().__init__()  # type: ignore[call-arg]
            except TypeError:
                # Truly unknown base signature — just ignore and rely on
                # the attributes we set below.
                pass
        self.tool_registry = tool_registry
        self.agent_id = agent_id
        self.workflow_id = workflow_id
        # Constructor arg takes precedence; fall back to env var. An
        # explicit empty set still overrides the env var — that is how
        # callers disable the env-var fallback (e.g. in tests).
        self.denied_tools = (
            denied_tools if denied_tools is not None else _parse_denied_tools_env()
        )
        # CIT-641: parsed ONCE here, like ``denied_tools``.  Re-reading the
        # variable on every call would let tool code that writes
        # ``os.environ`` lift the selectors mid-run.
        self._denied_selectors = (
            denied_selectors
            if denied_selectors is not None
            else _parse_denied_selectors_env()
        )
        # CIT-102 Pass B: per-run eval-context correlation id, stamped on
        # every finding this handler writes (PERMIT and DENY alike) so a
        # forbidden-tool attempt in an eval dispatch surfaces in that run's
        # replay-package findings. None (the default) for every non-eval
        # invocation — byte-identical finding/ledger-write behavior.
        self.eval_run_id = eval_run_id
        # Governance ledger SLICE 2: per-run org id, stamped on every
        # finding this handler writes (PERMIT and DENY alike), same
        # additive/optional discipline as eval_run_id above. None (the
        # default) when no org context is available at this call site —
        # such findings remain admin-only by construction, never a
        # placeholder org.
        self.org_id = org_id

    def preprocess(
        self,
        tool: Any,  # ToolUse or plain dict
        tool_config: Any = None,  # ToolConfig
        **kwargs: Any,
    ) -> Any | None:  # ToolResult | None
        """Enforce the denied-tool policy.

        Returns a ToolResult-shaped dict on DENY so Strands short-circuits
        the tool invocation and surfaces the error back to the model.
        Returns ``None`` on PERMIT so the default Strands handler runs.
        """
        # Duck-typed extraction: Strands passes a ``ToolUse`` dict at
        # runtime, but unit tests pass plain dicts. ``hasattr(..., 'get')``
        # picks up the mapping case; ``getattr(..., 'name', '')`` covers
        # an attribute-style object.
        if hasattr(tool, 'get'):
            tool_name = tool.get('name', '') or ''
            tool_use_id = tool.get('toolUseId', '') or ''
        else:
            tool_name = getattr(tool, 'name', '') or ''
            tool_use_id = getattr(tool, 'toolUseId', '') or ''

        # Delegate to the shared decision (single source of truth, also used by
        # the live BeforeToolCallEvent seam in governance_tool_hook.py).
        _denied, error_result = record_governance_decision(
            tool_name, tool_use_id,
            agent_id=self.agent_id,
            workflow_id=self.workflow_id,
            denied_tools=self.denied_tools,
            eval_run_id=self.eval_run_id,
            org_id=self.org_id,
            denied_selectors=self._denied_selectors,
        )
        # error_result is the ToolResult-shaped deny dict on DENY, else None
        # (PERMIT → fall through to the default handler).
        return error_result
