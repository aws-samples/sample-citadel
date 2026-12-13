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

A glob, ``*`` or risk-class selector, or an exact name spelled differently
from the tool's runtime name, cannot be turned into a tool list here: the
runtime tool names belong to the agent's code.  The parent therefore also
returns every blocking selector that applies to the agent (``selectors``).
The caller delivers them to the child as ``DENIED_TOOL_SELECTORS`` and the
child matches each tool call against them with ``selector_matches``
(``governed_tool_handler.record_governance_decision``), after folding names on
both sides.  In shadow / permissive mode no selector is delivered; each
applicable policy that no declared tool already accounts for is counted as
``ApprovalPolicyWouldBlock`` instead.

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
    # Strict mode only: JSON-serialisable blocking selectors for the child,
    # strongest first.  Keys: policyId, agentId, toolName, riskClass.
    selectors: tuple[dict[str, str], ...] = ()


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


def _alias_set(agent_id: str, agent_ids: Iterable[Any] | None) -> frozenset[str]:
    """Every id this agent is known by: the dispatch name the child runs under
    (``agent_id``) plus its registry record ids.  Blank and non-string values
    and ``*`` are dropped, so an alias can never widen a policy."""
    aliases = {agent_id}
    for alias in agent_ids or ():
        if isinstance(alias, str) and alias.strip():
            aliases.add(alias)
    aliases.discard(WILDCARD)
    return frozenset(aliases)


def _under_dispatch_id(policy: Any, agent_id: str) -> Any:
    """The policy with an agent selector that names one of this agent's other
    ids rewritten to ``agent_id``, the id the child runs under (CIT-796).  The
    child compares each delivered selector with that id by equality, so a
    selector that kept the record id would never match there.  ``*`` and a
    selector already equal to ``agent_id`` come back unchanged."""
    if policy.selector.agent_id in (WILDCARD, agent_id):
        return policy
    return dataclasses.replace(
        policy,
        selector=dataclasses.replace(policy.selector, agent_id=agent_id),
    )


def _applicable_blocking(
    policies: list[Any],
    agent_id: str,
    org_id: str,
    aliases: frozenset[str] | None = None,
) -> list[Any]:
    """Enabled ``deny`` / ``require_approval`` policies of this organisation
    whose agent selector is ``*`` or one of the agent's ids (``aliases``;
    ``agent_id`` alone when none are given), strongest first.  A selector that
    names another id of the agent is returned under ``agent_id``."""
    from governance.approval_policy import specificity

    ids = aliases if aliases else frozenset({agent_id})
    found = [
        _under_dispatch_id(policy, agent_id)
        for policy in policies
        if policy.enabled
        and policy.action in _BLOCKING_ACTIONS
        and not (org_id and policy.org_id and policy.org_id != org_id)
        and (policy.selector.agent_id == WILDCARD or policy.selector.agent_id in ids)
    ]
    return sorted(
        found,
        key=lambda p: (
            tuple(-n for n in specificity(p.selector)),
            p.priority,
            0 if p.action == ACTION_DENY else 1,
            p.policy_id,
        ),
    )


def _strongest_blocking_match(
    policies: list[Any],
    agent_id: str,
    tool: str,
    org_id: str,
    aliases: frozenset[str] | None = None,
) -> Any | None:
    """The most specific enabled ``deny``/``require_approval`` policy that covers
    ``tool`` for this agent, with argument conditions treated as satisfied."""
    from governance.approval_policy import (
        PolicyContext,
        resolve_risk_class,
        selector_matches,
    )

    context = PolicyContext(
        agent_id=agent_id,
        tool_name=tool,
        risk_class=resolve_risk_class(tool),
        args=None,
        org_id=org_id,
    )
    for policy in _applicable_blocking(policies, agent_id, org_id, aliases):
        loosened = dataclasses.replace(policy.selector, arg_match=())
        if selector_matches(loosened, context):
            return policy
    return None


def _selector_entries(policies: list[Any]) -> tuple[dict[str, str], ...]:
    """The wire form of each policy's selector, argument conditions dropped."""
    return tuple(
        {
            'policyId': p.policy_id,
            'agentId': p.selector.agent_id,
            'toolName': p.selector.tool_name,
            'riskClass': p.selector.risk_class,
        }
        for p in policies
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
    declared_only: bool = False,
    agent_ids: Iterable[str] | None = None,
) -> SupervisorPolicyResult:
    """Apply the organisation's approval policies to one supervisor dispatch.

    ``agent_id`` is the id the child runs under (the dispatch name).
    ``agent_ids`` are the agent's other ids, normally its registry record id
    (CIT-796): a policy applies when its ``selector.agentId`` is ``*``,
    ``agent_id`` or one of them.  Policies are written by record id, and the
    selectors delivered to the child are rewritten to ``agent_id``.

    ``enabled`` is the caller's ``APPROVAL_POLICIES_TABLE`` check, the same
    condition the node path uses.  Raises :class:`SupervisorPolicyUnavailable`
    when the dispatch must be refused.

    ``declared_only`` is for a caller that runs exactly the declared tools and
    no others (the console tool run, CIT-741): only the declared names are
    matched, and a policy that names or could cover some other tool is neither
    counted, logged nor written as a finding.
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

    aliases = _alias_set(agent_id, agent_ids)
    matches: list[PolicyMatch] = []
    if declared_only:
        candidates = list(
            dict.fromkeys(
                t for t in declared_tools or () if isinstance(t, str) and t.strip()
            )
        )
    else:
        candidates = _candidate_tools(declared_tools, policies)
    for tool in candidates:
        winner = _strongest_blocking_match(policies, agent_id, tool, org, aliases)
        if winner is not None:
            matches.append(
                PolicyMatch(tool, winner.policy_id, winner.version, winner.action)
            )

    applicable = _applicable_blocking(policies, agent_id, org, aliases)
    matched_ids = {m.policy_id for m in matches}
    # Policies no declared or exactly named tool accounts for: they can only
    # bite at call time, in the child.
    unlisted = (
        []
        if declared_only
        else [p for p in applicable if p.policy_id not in matched_ids]
    )

    if not matches and not unlisted:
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

    for policy in unlisted:
        print(
            json.dumps(
                {
                    'level': 'INFO' if enforcing else 'WARN',
                    'component': 'WorkerWrapper',
                    'action': 'supervisor_path_policy',
                    'outcome': 'selector_passed' if enforcing else 'would_block',
                    'agentId': agent_id,
                    'tool': policy.selector.tool_name,
                    'policyId': policy.policy_id,
                    'policyAction': policy.action,
                    'mode': mode,
                    'workflowId': workflow_id,
                }
            )
        )

    if not enforcing:
        try:
            (emit_would_block_fn or _default_emit_would_block)(
                len(matches) + len(unlisted)
            )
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
        selectors=_selector_entries(applicable),
    )
