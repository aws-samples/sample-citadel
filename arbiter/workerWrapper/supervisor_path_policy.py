"""Approval policies on the supervisor task path (CIT-628).

A workflow-node dispatch has an execution row, so the agent child gets a
governance snapshot and runs the approval policy gate on every tool call
(``approval_policy_gate``).  A supervisor task dispatch has neither, so the
child runs no gate.  This module covers that path from the parent: before the
child is spawned, the worker reads the organisation's approval policies and
turns every tool a ``deny`` or ``require_approval`` policy covers for this
agent into a denied tool.

What it does
------------
* Policy phase off (``APPROVAL_POLICIES_TABLE`` unset): nothing, as before.
* Policy table set but the policies or the organisation's enforcement mode
  cannot be read: :class:`SupervisorPolicyUnavailable`.  The caller refuses
  the dispatch, in every mode.
* ``strict`` (or any unrecognised mode): each covered tool is returned for the
  denied-tool set and one ``worker-tool-policy`` finding with reason
  ``supervisor_path_policy`` is written per match.  A finding that cannot be
  written also raises :class:`SupervisorPolicyUnavailable`.
* ``shadow`` / ``permissive`` (or ``ARBITER_GOVERNANCE_BYPASS=true``): the
  matches are logged and counted as ``ApprovalPolicyWouldBlock``; no tool is
  denied and no finding is written.

Argument conditions cannot be evaluated here, because the arguments of a
future call are unknown.  A selector with ``argMatch`` therefore matches as
if its conditions held, and a ``deny`` or ``require_approval`` match wins
over a more specific ``auto_approve``.  This over-blocks and never under-blocks.
``require_approval`` is refused, not parked: this path has no node to park.
"""

from __future__ import annotations

import dataclasses
import json
import logging
import os
from typing import Any, Callable, Iterable

# ``governance`` ships in the shared layer and is imported when a policy phase
# actually runs (inside ``evaluate_supervisor_path_policies``), never at import
# time: a deployment without the policy table must not depend on it.
ACTION_DENY = 'deny'
ACTION_REQUIRE_APPROVAL = 'require_approval'
WILDCARD = '*'

logger = logging.getLogger(__name__)

REASON = 'supervisor_path_policy'
_BLOCKING_ACTIONS = frozenset({ACTION_DENY, ACTION_REQUIRE_APPROVAL})
_NON_ENFORCING_MODES = frozenset({'shadow', 'permissive'})


class SupervisorPolicyUnavailable(RuntimeError):
    """The policies, the mode or a required finding could not be read or written."""


@dataclasses.dataclass(frozen=True)
class PolicyMatch:
    tool: str
    policy_id: str
    policy_version: int
    action: str


@dataclasses.dataclass(frozen=True)
class SupervisorPolicyResult:
    mode: str = ''
    enforcing: bool = False
    matches: tuple[PolicyMatch, ...] = ()
    denied_tools: tuple[str, ...] = ()


def _default_load_policies(org_id: str | None) -> list | None:
    from constitution_gate import _default_load_policies as load

    return load(org_id)


def _default_load_state(org_id: str | None) -> Any:
    from constitution_gate import _default_load_state as load

    return load(org_id=org_id) if org_id else load()


def _default_write_finding(finding: Any) -> None:
    from governance.ledger import write_finding

    write_finding(finding)


def _default_emit_would_block(count: int) -> None:
    import emf_metrics

    emf_metrics.emit_count(emf_metrics.METRIC_APPROVAL_POLICY_WOULD_BLOCK, count)


def _candidate_tools(declared: Iterable[Any], policies: Iterable[Any]) -> list[str]:
    """The agent's declared tools plus every exact tool name a blocking policy
    names, so a built-in tool the agent does not declare is still covered."""
    seen: dict[str, None] = {}
    for tool in declared or ():
        if isinstance(tool, str) and tool.strip():
            seen.setdefault(tool, None)
    for policy in policies:
        name = policy.selector.tool_name
        if (
            policy.enabled
            and policy.action in _BLOCKING_ACTIONS
            and name != WILDCARD
            and not name.endswith('*')
        ):
            seen.setdefault(name, None)
    return list(seen)


def _strongest_blocking_match(
    policies: list[Any], agent_id: str, tool: str, org_id: str
) -> Any | None:
    """The most specific enabled ``deny``/``require_approval`` policy that covers
    ``tool`` for this agent, with argument conditions treated as satisfied."""
    from governance.approval_policy import (
        PolicyContext,
        resolve_risk_class,
        selector_matches,
        specificity,
    )

    context = PolicyContext(
        agent_id=agent_id,
        tool_name=tool,
        risk_class=resolve_risk_class(tool),
        args=None,
        org_id=org_id,
    )
    found: list[Any] = []
    for policy in policies:
        if not policy.enabled or policy.action not in _BLOCKING_ACTIONS:
            continue
        if org_id and policy.org_id and policy.org_id != org_id:
            continue
        loosened = dataclasses.replace(policy.selector, arg_match=())
        if selector_matches(loosened, context):
            found.append(policy)
    if not found:
        return None
    return min(
        found,
        key=lambda p: (
            tuple(-n for n in specificity(p.selector)),
            p.priority,
            0 if p.action == ACTION_DENY else 1,
            p.policy_id,
        ),
    )


def _finding(
    *, agent_id: str, workflow_id: str, org_id: str, match: PolicyMatch
) -> Any:
    from governance.models import ArbitrationDecision, GovernanceFinding

    try:
        from constitution_gate import SCOPE_WORKER_TOOL_POLICY as scope
    except ImportError:  # pragma: no cover — co-bundled with this module
        scope = 'worker-tool-policy'
    decision = (
        ArbitrationDecision.DENY
        if match.action == ACTION_DENY
        else ArbitrationDecision.REQUIRE_APPROVAL
    )
    return GovernanceFinding.create(
        workflow_id=workflow_id or 'unknown-workflow',
        decision=decision,
        requesting_agent=agent_id or 'unknown-agent',
        target_agent=f'tool:{match.tool}',
        reason=f'{REASON}:{match.action}:{match.policy_id}:{match.tool}',
        scope_evaluated=scope,
        contract_evaluated=f'approval-policy:{match.policy_id}@v{match.policy_version}',
        org_id=org_id or None,
    )


def evaluate_supervisor_path_policies(
    *,
    agent_id: str,
    declared_tools: Iterable[Any],
    org_id: str | None,
    workflow_id: str,
    enabled: bool,
    load_policies_fn: Callable[[str | None], list | None] | None = None,
    load_state_fn: Callable[[str | None], Any] | None = None,
    write_finding_fn: Callable[[Any], None] | None = None,
    emit_would_block_fn: Callable[[int], None] | None = None,
) -> SupervisorPolicyResult:
    """Apply the organisation's approval policies to one supervisor dispatch.

    ``enabled`` is the caller's ``APPROVAL_POLICIES_TABLE`` check, the same
    condition the node path uses.  Raises :class:`SupervisorPolicyUnavailable`
    when the dispatch must be refused.
    """
    if not enabled:
        return SupervisorPolicyResult()
    org = (org_id or '').strip()
    try:
        from governance.approval_policy import parse_policies

        rows = (load_policies_fn or _default_load_policies)(org or None)
        state = (load_state_fn or _default_load_state)(org or None)
    except Exception as exc:  # noqa: BLE001 — an unreadable rule set must never permit
        logger.error(
            'supervisor-path approval policies unavailable agent=%s org=%s',
            agent_id,
            org,
            exc_info=True,
        )
        raise SupervisorPolicyUnavailable(
            f'approval policies or enforcement mode unreadable: {type(exc).__name__}'
        ) from exc
    if rows is None:
        # The loader says no table is configured, which contradicts ``enabled``.
        raise SupervisorPolicyUnavailable('approval policy table not readable')

    mode_raw = getattr(state, 'enforcement_mode', 'strict')
    mode = mode_raw if isinstance(mode_raw, str) else 'strict'
    bypass = os.environ.get('ARBITER_GOVERNANCE_BYPASS', 'false').lower() == 'true'
    enforcing = mode not in _NON_ENFORCING_MODES and not bypass

    try:
        policies, rejected = parse_policies(rows)
    except Exception as exc:  # noqa: BLE001 — an unparseable rule set must never permit
        raise SupervisorPolicyUnavailable(
            f'approval policies unparseable: {type(exc).__name__}'
        ) from exc
    if rejected:
        logger.error('approval policy rows rejected as malformed: %d', rejected)

    matches: list[PolicyMatch] = []
    for tool in _candidate_tools(declared_tools, policies):
        winner = _strongest_blocking_match(policies, agent_id, tool, org)
        if winner is not None:
            matches.append(
                PolicyMatch(tool, winner.policy_id, winner.version, winner.action)
            )

    if not matches:
        return SupervisorPolicyResult(mode=mode, enforcing=enforcing)

    for match in matches:
        print(
            json.dumps(
                {
                    'level': 'ERROR' if enforcing else 'WARN',
                    'component': 'WorkerWrapper',
                    'action': 'supervisor_path_policy',
                    'outcome': 'denied' if enforcing else 'would_block',
                    'agentId': agent_id,
                    'tool': match.tool,
                    'policyId': match.policy_id,
                    'policyAction': match.action,
                    'mode': mode,
                    'workflowId': workflow_id,
                }
            )
        )

    if not enforcing:
        try:
            (emit_would_block_fn or _default_emit_would_block)(len(matches))
        except Exception:  # noqa: BLE001 — telemetry must never change the outcome
            logger.warning('ApprovalPolicyWouldBlock metric emit failed', exc_info=True)
        return SupervisorPolicyResult(mode=mode, enforcing=False, matches=tuple(matches))

    write = write_finding_fn or _default_write_finding
    for match in matches:
        try:
            write(
                _finding(
                    agent_id=agent_id, workflow_id=workflow_id, org_id=org, match=match
                )
            )
        except Exception as exc:  # noqa: BLE001 — a denial without its finding is refused
            logger.error(
                'supervisor-path policy finding write failed agent=%s tool=%s',
                agent_id,
                match.tool,
                exc_info=True,
            )
            raise SupervisorPolicyUnavailable(
                f'policy finding could not be written: {type(exc).__name__}'
            ) from exc

    return SupervisorPolicyResult(
        mode=mode,
        enforcing=True,
        matches=tuple(matches),
        denied_tools=tuple(sorted({m.tool for m in matches})),
    )
