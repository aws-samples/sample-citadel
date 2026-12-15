"""Constitution gate: evaluates each worker tool dispatch against the
governance constitution.

The agent subprocess already runs the deny-list and approval gates in
``governance_tool_hook``. This module adds the third check: the real
``GovernanceEngine`` (the same engine and state loader the supervisor uses)
decides whether the dispatch is permitted, using evidence taken from
server-side facts only:

* ``audit.record_produced`` is True only when the execution record for
  ``CITADEL_EXECUTION_ID`` exists (one consistent ``GetItem`` on
  ``EXECUTIONS_TABLE``, cached per process).
* ``scope.expansion_under_unconfirmed_state`` is True when the tool is not in
  the agent's declared tools (``CITADEL_DECLARED_TOOLS``, absent means not
  confirmed) or the execution/node status is ``awaiting_approval``. A declared
  entry matches by ANY of its identifiers (``name`` or ``toolId``), compared
  with case and ``-``/``_`` folded. An EMPTY declared list means the agent
  declares no external tools and uses only built-in tools defined inline by
  its own module, so nothing can expand beyond it and every tool is in scope.
* ``run_id`` and ``trace_id`` ride along only when known.

Credentials: the agent subprocess runs with every ambient AWS credential
scrubbed (scoped STS credentials, or none for ``credentialMode: none``), so it
cannot read the governance tables or the executions table with the worker's
Lambda role. The parent loads that read-only evidence with its own credentials
before spawning (``prepare_governance_snapshot``) and passes it through a
private file named by ``CITADEL_GOVERNANCE_STATE_FILE``. Without the variable
the gate reads live (same ``boto3.resource('dynamodb')`` construction as the
ledger write) and fails closed if that read is refused.

Findings: the subprocess cannot write the governance ledger either. The parent
creates a private outbox file (``prepare_findings_outbox``) named by
``CITADEL_GOVERNANCE_FINDINGS_OUTBOX``; with it set the gate appends each
finding as one JSON line instead of calling ``write_finding`` and does not
refuse on that basis (the verdict is still enforced in the subprocess). After
the subprocess exits the parent writes every line with its own role
(``drain_findings_outbox``). Without the variable the gate writes directly and
fails closed.

Verdict table (CIT-664): before the spawn the parent runs the same engine on
the same inputs for every tool the agent may call (``build_verdict_table``). It
keeps the full table in memory and writes a reduced form, the decision and the
refuse bit per tool, into the snapshot file under ``constitution_table``; the
digest covers it. The agent child decides each call from that table and does not
run the engine. It appends one line per call (tool name, ``toolUseId``, finding
id, time) to the outbox, and the parent writes the ledger row from its own table
(``drain_findings_outbox``): decision, reason, scope and contract come from the
parent, so a line the child forges cannot put a decision in the ledger. A
missing, unreadable or tampered table, or a missing default, refuses under
``strict`` and follows the mode otherwise. The file still carries the rule data
(the state and the execution row); a later change removes it.

Enforcement mirrors the supervisor: ``strict`` refuses any non-PERMIT
decision, ``shadow``/``permissive`` log the would-block and proceed. A state
or engine failure, or a finding-write failure, refuses in every mode.

Bundle-sibling module (top-level importable, no ``arbiter.`` prefix); the
``governance`` package comes from the ArbiterCatalogLayer.
"""

from __future__ import annotations

import dataclasses
import hashlib
import hmac
import json
import logging
import os
import pickle
import tempfile
import time
import uuid
from dataclasses import dataclass
from typing import Any, Callable, Mapping

from governance.models import (  # noqa: E402
    ArbitrationDecision,
    DispatchRequest,
    GovernanceFinding,
)
from governance.ledger import LedgerWriteError, write_finding  # noqa: E402

logger = logging.getLogger(__name__)

SCOPE_WORKER_TOOL_DISPATCH = 'worker-tool-dispatch'
SCOPE_WORKER_TOOL_POLICY = 'worker-tool-policy'

# Scopes the agent subprocess may legitimately report besides the authority
# unit ids in the parent's own governance snapshot. Literals (not imports)
# because the sibling modules that define them import this module.
KNOWN_CHILD_SCOPES = frozenset({
    SCOPE_WORKER_TOOL_DISPATCH,
    SCOPE_WORKER_TOOL_POLICY,
    'worker-tool-handler',
    'worker-tool-approval',
    'tool-target-breaker',
})

FINDINGS_OUTBOX_ENV = 'CITADEL_GOVERNANCE_FINDINGS_OUTBOX'
# The enforcement mode the parent loaded, for the failures the table cannot
# answer (no table, a failed digest). Unset or unknown means ``strict``.
CONSTITUTION_MODE_ENV = 'CITADEL_CONSTITUTION_MODE'  # read by name in build_constitution_gate_from_env
# ``kind`` of the outbox line a table-enforcing child writes per tool call. The
# line carries no decision; the parent looks the call up in its own table.
CONSTITUTION_CALL_KIND = 'constitution_call'
# Key of the reduced table in the snapshot file.
SNAPSHOT_TABLE_KEY = 'constitution_table'
REASON_TABLE_UNAVAILABLE = 'constitution_table_unavailable'
_MAX_TOOL_NAME_CHARS = 1024
SNAPSHOT_SHA256_ENV = 'CITADEL_GOVERNANCE_STATE_SHA256'

# Upper bounds on what the parent will read back from a file the agent
# subprocess could also write to.
_OUTBOX_MAX_BYTES = 8 * 1024 * 1024
_OUTBOX_MAX_LINES = 10_000

# Execution/node statuses meaning the run is parked waiting for a human.
_UNCONFIRMED_STATUSES = frozenset({'awaiting_approval'})


@dataclass(frozen=True)
class ConstitutionVerdict:
    """Outcome of one constitution evaluation.

    ``refuse`` is what the hook enforces. ``would_block`` is True when the
    engine did not PERMIT but the mode let the call proceed.
    """

    refuse: bool
    decision: ArbitrationDecision
    reason: str
    finding_id: str | None = None
    would_block: bool = False
    audit_write_failed: bool = False


def constitution_denied_result(
    tool_use_id: str, tool_name: str, reason: str, finding_id: str | None,
) -> dict:
    """ToolResult-shaped error returned when the constitution refuses a call."""
    ref = f' (finding {finding_id})' if finding_id else ''
    return {
        'toolUseId': tool_use_id,
        'status': 'error',
        'content': [
            {'text': (
                f"Tool '{tool_name}' was refused by the governance "
                f"constitution: {reason}{ref}."
            )}
        ],
    }


def _default_load_state(registry_id: str | None = None, org_id: str | None = None):
    from governance.hierarchy import load_governance_state
    if org_id:
        return load_governance_state(registry_id=registry_id, org_id=org_id)
    return load_governance_state(registry_id=registry_id)


def _fold_tool_name(name: str) -> str:
    return name.strip().lower().replace('-', '_')


def _tool_in_declared_scope(tool_name: str, declared: frozenset[str] | None) -> bool:
    """None (unknown) is never in scope; an empty set is built-in tools only."""
    if declared is None:
        return False
    if not declared:
        return True
    folded = _fold_tool_name(tool_name)
    return tool_name in declared or any(_fold_tool_name(d) == folded for d in declared)


TOOL_TARGET_PREFIX = 'tool:'


def _governance_bypass() -> bool:
    return os.environ.get('ARBITER_GOVERNANCE_BYPASS', 'false').lower() == 'true'


def _execution_unconfirmed(item: dict | None, node_id: str) -> bool:
    """True when the execution or the dispatching node is parked for approval."""
    if item is None:
        return False
    try:
        if item.get('status') in _UNCONFIRMED_STATUSES:
            return True
        node = (item.get('nodeResults') or {}).get(node_id) or {}
        return node.get('status') in _UNCONFIRMED_STATUSES
    except Exception:  # noqa: BLE001 — unreadable status is not confirmed
        logger.debug('status lookup for tool dispatch failed', exc_info=True)
        return True


def _dispatch_context(
    *,
    expansion: bool,
    item: dict | None,
    execution_id: str,
    run_id: str,
    trace_id: str | None,
) -> dict:
    """The context the engine reads, for one tool dispatch.

    One builder for the in-child gate and the parent's verdict table, so the
    two cannot disagree on what the engine is shown.
    """
    produced = item is not None
    context: dict[str, Any] = {
        'audit.record_produced': produced,
        'scope.expansion_under_unconfirmed_state': bool(expansion),
    }
    if produced:
        context['audit_record_type'] = 'execution'
        context['audit_record_id'] = execution_id
    if run_id:
        context['run_id'] = run_id
    if trace_id:
        context['trace_id'] = trace_id
    return context


def _dispatch_request(
    *,
    agent_id: str,
    tool_name: str,
    domain: str,
    workflow_id: str,
    tool_use_id: str,
    context: dict,
    tool_input: Any,
) -> DispatchRequest:
    return DispatchRequest(
        requesting_agent_id=agent_id,
        target_agent_id=f'{TOOL_TARGET_PREFIX}{tool_name}',
        action_type='invoke_tool',
        domain=domain,
        workflow_id=workflow_id,
        agent_use_id=tool_use_id,
        context=context,
        agent_input=tool_input if isinstance(tool_input, dict) else {'raw': tool_input},
    )


def _refuses(
    decision: ArbitrationDecision, enforcement_mode: str, bypass: bool,
) -> bool:
    """Whether the hook refuses a call the engine decided as ``decision``.

    ``strict`` (and any unknown mode) refuses every non-PERMIT decision;
    ``shadow`` and ``permissive`` log the would-block and let the call proceed.
    """
    if decision == ArbitrationDecision.PERMIT:
        return False
    return not (bypass or enforcement_mode in ('permissive', 'shadow'))


# --- Parent-computed verdict table (CIT-664) ---------------------------------

# Only used to say which of two non-PERMIT decisions is stricter, when a
# toolUseId-pinned entry makes the table take the stricter of two evaluations.
# The refuse bit comes first.
_DECISION_STRICTNESS = {
    ArbitrationDecision.PERMIT: 0,
    ArbitrationDecision.REQUIRE_APPROVAL: 1,
    ArbitrationDecision.ESCALATE: 2,
    ArbitrationDecision.HALT: 3,
    ArbitrationDecision.DENY: 4,
}

_PROBE_TOOL = '__verdict_table_unnamed_tool__'
_UNPINNED_USE_ID = '__verdict_table_unpinned_use_id__'
_MAX_PINNED_USE_IDS = 64

# The scopes the agent child's other gates write. Every other scope on a
# finding is the constitution gate's: the default dispatch scope, or the id of
# the authority unit the engine matched.
_NON_CONSTITUTION_SCOPES = KNOWN_CHILD_SCOPES - {SCOPE_WORKER_TOOL_DISPATCH}

_KNOWN_ENFORCEMENT_MODES = frozenset({'strict', 'shadow', 'permissive'})
_TABLE_WIRE_VERSION = 1


@dataclass(frozen=True)
class VerdictEntry:
    """What the constitution decides for one tool.

    ``refuse`` is what the hook would enforce (mode and bypass applied).
    ``reason``, ``scope_evaluated`` and ``contract_evaluated`` stay in the
    parent: they are the content of the ledger row the parent writes, and the
    reduced form the child reads (``table_to_wire``) leaves them out.
    """

    decision: ArbitrationDecision
    refuse: bool
    reason: str
    scope_evaluated: str | None = None
    contract_evaluated: str | None = None


@dataclass(frozen=True)
class ConstitutionVerdictTable:
    """Per-tool constitution verdicts, computed by the parent before the spawn.

    ``entries`` holds every tool the state names plus every declared identifier,
    keyed by the exact name the child reports. Any other tool decides like the
    default for its scope flag: the engine reads the tool name only through
    exact-id lookups, so an unnamed tool differs from another only by whether it
    is in the declared scope (or the run is parked).

    ``use_id_pinned`` is True when case law pins a ``toolUseId``. Such an entry
    is evaluated both ways and the stricter verdict is kept, so the table can be
    stricter than the engine would be for a call whose id is not the pinned one.
    """

    mode: str
    bypass: bool
    declared_tools: frozenset | None
    unconfirmed: bool
    entries: Mapping[str, VerdictEntry]
    defaults: Mapping[bool, VerdictEntry]
    use_id_pinned: bool = False

    def entry_for(self, tool_name: str) -> VerdictEntry:
        entry = self.entries.get(tool_name)
        if entry is not None:
            return entry
        expansion = (
            not _tool_in_declared_scope(tool_name, self.declared_tools)
        ) or self.unconfirmed
        return self.defaults[bool(expansion)]


def _named_tools(state: Any) -> set[str]:
    """Tool names the state mentions, as the engine can reach them.

    A tool name reaches a decision only by being equal to a ``tool:<name>``
    target: a unit bound to it, a contract party, or a case-law value.
    """
    names: set[str] = set()

    def add(value: Any) -> None:
        if isinstance(value, str) and value.startswith(TOOL_TARGET_PREFIX):
            names.add(value[len(TOOL_TARGET_PREFIX):])

    for unit in state.authority_units:
        add(unit.agent_id)
    for contract in state.composition_contracts:
        add(contract.party_a)
        add(contract.party_b)
    for entry in state.case_law:
        for value in entry.pattern.values():
            add(value)
    return names


def _pinned_use_ids(state: Any) -> list[Any]:
    pins: list[Any] = []
    for entry in state.case_law:
        if 'agent_use_id' in entry.pattern:
            value = entry.pattern['agent_use_id']
            if value not in pins:
                pins.append(value)
    if len(pins) > _MAX_PINNED_USE_IDS:
        raise ValueError(f'{len(pins)} pinned toolUseIds exceed {_MAX_PINNED_USE_IDS}')
    return pins


def _is_stricter(a: VerdictEntry, b: VerdictEntry) -> bool:
    return (a.refuse, _DECISION_STRICTNESS[a.decision]) > (
        b.refuse, _DECISION_STRICTNESS[b.decision]
    )


def build_verdict_table(
    *,
    state: Any,
    agent_id: str,
    workflow_id: str,
    execution_id: str,
    node_id: str = '',
    run_id: str = '',
    domain: str = '*',
    declared_tools: frozenset | None,
    execution_item: dict | None,
    trace_id: str | None = None,
    bypass: bool = False,
) -> ConstitutionVerdictTable:
    """Run the engine the child runs, on the child's inputs, for every tool.

    Raises on any engine or input failure; the caller decides what that means
    (``prepare_governance_snapshot`` logs it and keeps no table).
    """
    from governance.engine import GovernanceEngine

    mode = getattr(state, 'enforcement_mode', 'strict')
    engine = GovernanceEngine(
        authority_units=state.authority_units,
        composition_contracts=state.composition_contracts,
        case_law=state.case_law,
        constitutional_layers=state.constitutional_layers,
    )
    unconfirmed = _execution_unconfirmed(execution_item, node_id)
    pins = _pinned_use_ids(state)
    use_ids: list[Any] = [_UNPINNED_USE_ID, *pins]

    def verdict(tool_name: str, expansion: bool) -> VerdictEntry:
        best: VerdictEntry | None = None
        for use_id in use_ids:
            finding = engine.evaluate(_dispatch_request(
                agent_id=agent_id, tool_name=tool_name, domain=domain,
                workflow_id=workflow_id, tool_use_id=use_id, tool_input={},
                context=_dispatch_context(
                    expansion=expansion, item=execution_item,
                    execution_id=execution_id, run_id=run_id, trace_id=trace_id,
                ),
            ))
            entry = VerdictEntry(
                decision=finding.decision,
                refuse=_refuses(finding.decision, mode, bypass),
                reason=finding.reason,
                scope_evaluated=finding.scope_evaluated or SCOPE_WORKER_TOOL_DISPATCH,
                contract_evaluated=(
                    finding.contract_evaluated
                    if isinstance(finding.contract_evaluated, str) else None
                ),
            )
            if best is None or _is_stricter(entry, best):
                best = entry
        assert best is not None
        return best

    candidates = _named_tools(state) | set(declared_tools or ())
    entries = {
        name: verdict(
            name,
            (not _tool_in_declared_scope(name, declared_tools)) or unconfirmed,
        )
        for name in candidates
    }
    probe = _PROBE_TOOL
    while probe in candidates:
        probe += '_'
    defaults = {flag: verdict(probe, flag) for flag in (False, True)}
    return ConstitutionVerdictTable(
        mode=mode if isinstance(mode, str) else 'unknown',
        bypass=bypass,
        declared_tools=declared_tools,
        unconfirmed=unconfirmed,
        entries=entries,
        defaults=defaults,
        use_id_pinned=bool(pins),
    )


def table_to_wire(table: ConstitutionVerdictTable) -> dict:
    """The reduced table the child reads: a decision and a refuse bit per tool.

    Reasons, the unit or case-law ids they name, scopes and contracts stay in
    the parent. Only plain values, so the file holds no class to unpickle.
    """
    def pair(entry: VerdictEntry) -> list:
        return [entry.decision.value, bool(entry.refuse)]

    return {
        'version': _TABLE_WIRE_VERSION,
        'mode': table.mode,
        'declared_tools': (
            None if table.declared_tools is None else sorted(table.declared_tools)
        ),
        'unconfirmed': bool(table.unconfirmed),
        'entries': {name: pair(entry) for name, entry in table.entries.items()},
        'defaults': {
            'in_scope': pair(table.defaults[False]),
            'expansion': pair(table.defaults[True]),
        },
    }


def _entry_from_wire(value: Any) -> VerdictEntry:
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise ValueError('verdict entry is not a [decision, refuse] pair')
    decision, refuse = value
    if not isinstance(refuse, bool):
        raise ValueError('verdict entry refuse bit is not a bool')
    try:
        parsed = ArbitrationDecision(decision)
    except ValueError as exc:
        raise ValueError('verdict entry decision is unknown') from exc
    return VerdictEntry(decision=parsed, refuse=refuse, reason='')


def table_from_wire(data: Any) -> ConstitutionVerdictTable:
    """Rebuild the table the child decides from. Raises ``ValueError`` when the
    data is not exactly the reduced form (including a missing default)."""
    if not isinstance(data, dict) or data.get('version') != _TABLE_WIRE_VERSION:
        raise ValueError('constitution table is missing or has an unknown version')
    entries = data.get('entries')
    defaults = data.get('defaults')
    declared = data.get('declared_tools')
    mode = data.get('mode')
    if not isinstance(entries, dict) or not isinstance(defaults, dict):
        raise ValueError('constitution table has no entries or defaults')
    if not all(isinstance(name, str) for name in entries):
        raise ValueError('constitution table names a tool that is not a string')
    if declared is not None and not (
        isinstance(declared, list) and all(isinstance(d, str) for d in declared)
    ):
        raise ValueError('constitution table declared tools are malformed')
    if not isinstance(data.get('unconfirmed'), bool) or not isinstance(mode, str):
        raise ValueError('constitution table flags are malformed')
    if 'in_scope' not in defaults or 'expansion' not in defaults:
        raise ValueError('constitution table lacks a default')
    return ConstitutionVerdictTable(
        mode=mode,
        bypass=False,
        declared_tools=None if declared is None else frozenset(declared),
        unconfirmed=data['unconfirmed'],
        entries={name: _entry_from_wire(v) for name, v in entries.items()},
        defaults={
            False: _entry_from_wire(defaults['in_scope']),
            True: _entry_from_wire(defaults['expansion']),
        },
    )


def _parse_declared_tools(raw: str | None) -> frozenset[str] | None:
    """The child's reading of ``CITADEL_DECLARED_TOOLS`` (None means unset)."""
    if raw is None:
        return None
    return frozenset(t.strip() for t in raw.split(',') if t.strip())


def _declared_scope_for_child(tools: Any) -> frozenset[str] | None:
    """The declared set the child will derive from the agent's ``tools`` list.

    The worker joins the identifiers with commas into the child's environment;
    this takes the same round trip so the parent and the child read one set.
    """
    if tools is None:
        return None
    from worker_governance import declared_tool_identifiers
    return _parse_declared_tools(','.join(declared_tool_identifiers(tools)))


def _parent_verdict_table(
    *,
    state: Any,
    item: dict | None,
    agent_id: str,
    execution_id: str,
    node_id: str | None,
    run_id: str | None,
    declared_tools: Any,
    trace_id_fn: Callable[[], str | None] | None,
) -> ConstitutionVerdictTable | None:
    """The verdict table for this dispatch, or None. Never raises.

    A failure here is logged and leaves the file without a table: the child
    cannot decide, and refuses under ``strict`` (see ``ConstitutionGate``).
    """
    try:
        return build_verdict_table(
            state=state,
            agent_id=agent_id or 'unknown-agent',
            workflow_id=execution_id or 'unknown-workflow',
            execution_id=execution_id or '',
            node_id=node_id or '',
            run_id=run_id or '',
            domain=os.environ.get('CITADEL_AGENT_DOMAIN') or '*',
            declared_tools=_declared_scope_for_child(declared_tools),
            execution_item=item,
            trace_id=(trace_id_fn or _default_trace_id)(),
            bypass=_governance_bypass(),
        )
    except Exception:  # noqa: BLE001 — no table means the child refuses under strict
        logger.error(
            'constitution verdict table unavailable for execution=%s; the '
            'child refuses under strict', execution_id, exc_info=True,
        )
        return None


def _default_load_policies(org_id: str | None) -> list | None:
    """The organisation's approval policies, or None when no table is set.

    The env check comes first so a deployment without the table never imports
    the store: the policy phase is skipped exactly as before the feature.
    """
    if not (os.environ.get('APPROVAL_POLICIES_TABLE') or '').strip():
        return None
    from governance.approval_policy_store import load_org_policies
    return load_org_policies(org_id)


def prepare_governance_snapshot(
    *,
    execution_id: str,
    agent_id: str,
    registry_id: str | None = None,
    org_id: str | None = None,
    load_state_fn: Callable[..., Any] | None = None,
    execution_lookup_fn: Callable[[str], dict | None] | None = None,
    load_policies_fn: Callable[[str | None], list | None] | None = None,
    node_id: str | None = None,
    directory: str | None = None,
    declared_tools: Any = None,
    run_id: str | None = None,
    trace_id_fn: Callable[[], str | None] | None = None,
) -> str | None:
    """Parent side: load the gate's read-only evidence with the worker's own
    credentials and write it to a private (0600) file for the subprocess.

    ``org_id`` is the execution's organisation, resolved by the parent before
    this call (CIT-217 slice 2). The state in the snapshot carries that org's
    effective enforcement mode (the stricter of the deployment mode and the
    org override) and cutoff, so the subprocess, which holds no credentials,
    never resolves either itself. An unresolved org (``None`` or empty) is
    loaded without an org and carries the deployment values.

    ``agent_id`` is the agent the child runs as (``CITADEL_AGENT_ID``). The
    state is projected onto that agent before it is written: another agent's
    or application's units, contracts and case law, and the adjudicator
    identities, never reach the child (CIT-642). The unit ids the outbox
    accepts as scopes come from the same projection.

    ``node_id`` is the dispatching node. The execution record is cut down to
    its ``status`` and that node's ``nodeResults`` status, the only parts the
    child's gates read, so no resume token, approver id or node output reaches
    the file (CIT-679). Without it every node's status is kept.

    ``load_policies_fn(org_id)`` supplies the organisation's approval policies
    (CIT-031): the rows that can cover ``agent_id``, without their free text, are
    stored under ``approval_policies``; ``None`` means no
    policy table is configured and the key is left out; an exception is
    recorded as ``approval_policies_error`` so the child can tell "unreadable"
    from "not configured", and does not fail the snapshot (the constitution
    gate needs its evidence regardless).

    ``declared_tools`` (the agent's ``config['tools']``) and ``run_id`` are the
    two inputs of the child's gate that the snapshot does not carry. With them
    the parent also computes the per-tool verdict table (CIT-664). The file
    carries its reduced form (``table_to_wire``: decision and refuse bit per
    tool) under ``constitution_table``, and the parent keeps the full table in
    memory beside the file's digest (``snapshot_verdict_table``) to write the
    ledger rows. A failure to build it is logged and leaves the key out: the
    child then refuses under ``strict``.

    Returns the file path, or None when any read fails (logged). None leaves
    the subprocess to read live, which fails closed if it lacks access.
    """
    try:
        load_state = load_state_fn or _default_load_state
        state_kwargs: dict[str, Any] = {'registry_id': registry_id}
        if org_id:
            state_kwargs['org_id'] = org_id
        # The agent's own code can read this file, so it carries only the rows
        # that agent's tool checks can reach (CIT-642).
        state = _project_for_agent(load_state(**state_kwargs), agent_id)
        item = narrow_execution_for_gates(
            (execution_lookup_fn or _default_execution_lookup)(execution_id), node_id,
        )
    except Exception:  # noqa: BLE001 — subprocess falls back to a live (fail-closed) read
        logger.error(
            'governance snapshot unavailable for execution=%s; the subprocess '
            'will read live', execution_id, exc_info=True,
        )
        return None
    table = _parent_verdict_table(
        state=state, item=item, agent_id=agent_id, execution_id=execution_id,
        node_id=node_id, run_id=run_id, declared_tools=declared_tools,
        trace_id_fn=trace_id_fn,
    )
    fd, path = tempfile.mkstemp(
        prefix='citadel-governance-', suffix='.pkl', dir=directory,
    )
    try:
        snapshot: dict[str, Any] = {
            'state': state, 'execution': item, 'org_id': org_id or None,
        }
        if table is not None:
            snapshot[SNAPSHOT_TABLE_KEY] = table_to_wire(table)
        try:
            policies = (load_policies_fn or _default_load_policies)(org_id or None)
            if policies is not None:
                snapshot['approval_policies'] = _narrow_policies(
                    policies, agent_id, org_id,
                )
        except Exception:  # noqa: BLE001 — recorded for the child, never fails the snapshot
            logger.error(
                'approval policies unavailable for execution=%s org=%s', execution_id, org_id,
                exc_info=True,
            )
            snapshot['approval_policies_error'] = True
        payload = pickle.dumps(snapshot)
        with os.fdopen(fd, 'wb') as fh:
            fh.write(payload)
    except Exception:  # noqa: BLE001
        logger.error('governance snapshot write failed', exc_info=True)
        remove_governance_snapshot(path)
        return None
    # Digest of the exact bytes written, kept in the parent. The child
    # refuses any file that does not hash to it (see ``_load_snapshot``).
    _SNAPSHOT_META[path] = _SnapshotMeta(
        sha256=hashlib.sha256(payload).hexdigest(),
        scope_ids=_authority_unit_ids(state),
        verdict_table=table,
        enforcement_mode=_known_mode(getattr(state, 'enforcement_mode', None)),
    )
    return path


# A truthy value that is not a mapping: ``.get`` on it raises, as it does on
# the stored value it stands in for.
_NOT_A_MAPPING = True


def _status_stand_in(value: Any) -> Any:
    """``value`` when a gate can compare it, else a neutral value of the same kind.

    The gate asks ``status in {'awaiting_approval'}``. A string or None is
    kept. Any other hashable value is never equal to that string; an unhashable
    value makes the test raise. Both outcomes are kept without keeping the
    value.
    """
    if value is None or isinstance(value, str):
        return value
    try:
        hash(value)
    except TypeError:
        return []
    return 0


def narrow_execution_for_gates(item: Any, node_id: str | None) -> dict | None:
    """The execution row cut down to what the in-child gates read (CIT-679).

    ``ConstitutionGate`` reads that the row exists, its ``status`` and
    ``nodeResults.<node>.status`` of the dispatching node (``_unconfirmed_state``,
    ``build_context``). Everything else in the row (approval resume tokens,
    approvers' ids, every node's output) is absent, not blanked. ``node_id``
    None means the node is unknown, so every node's status stays. A stored shape
    the gate reads in a particular way (a non-mapping, a missing status) is kept
    in a form that reads the same.
    """
    if not isinstance(item, dict):
        return None
    out: dict[str, Any] = {}
    if 'status' in item:
        out['status'] = _status_stand_in(item['status'])
    results = item.get('nodeResults')
    if not results:
        return out
    if not isinstance(results, dict):
        out['nodeResults'] = _NOT_A_MAPPING
        return out
    keep = list(results) if node_id is None else [node_id]
    kept: dict[str, Any] = {}
    for key in keep:
        entry = results.get(key)
        if not entry:
            continue
        if not isinstance(entry, dict):
            kept[key] = _NOT_A_MAPPING
        elif 'status' in entry:
            kept[key] = {'status': _status_stand_in(entry['status'])}
    if kept:
        out['nodeResults'] = kept
    return out


def _narrow_policies(rows: Any, agent_id: str, org_id: str | None) -> Any:
    from governance.approval_policy import narrow_rows_for_agent
    return narrow_rows_for_agent(rows, agent_id or 'unknown-agent', org_id or None)


def _project_for_agent(state: Any, agent_id: str) -> Any:
    from governance.hierarchy import project_for_requesting_agent
    return project_for_requesting_agent(state, agent_id)


@dataclass(frozen=True)
class _SnapshotMeta:
    sha256: str
    scope_ids: frozenset
    verdict_table: ConstitutionVerdictTable | None = None
    enforcement_mode: str | None = None


def _known_mode(mode: Any) -> str | None:
    return mode if isinstance(mode, str) and mode in _KNOWN_ENFORCEMENT_MODES else None


# Parent-process only: path -> what the parent knew when it wrote the file.
_SNAPSHOT_META: dict[str, _SnapshotMeta] = {}


def _authority_unit_ids(state: Any) -> frozenset:
    try:
        return frozenset(
            u.unit_id for u in (getattr(state, 'authority_units', None) or [])
            if isinstance(getattr(u, 'unit_id', None), str)
        )
    except Exception:  # noqa: BLE001 — no ids means only the fixed scopes pass
        logger.warning('could not read authority unit ids from snapshot', exc_info=True)
        return frozenset()


def snapshot_sha256(path: str | None) -> str | None:
    """SHA-256 of the snapshot bytes the parent wrote (None if unknown)."""
    meta = _SNAPSHOT_META.get(path or '')
    return meta.sha256 if meta else None


def snapshot_scope_ids(path: str | None) -> frozenset:
    """Authority unit ids the parent saw when it wrote the snapshot."""
    meta = _SNAPSHOT_META.get(path or '')
    return meta.scope_ids if meta else frozenset()


def snapshot_verdict_table(path: str | None) -> ConstitutionVerdictTable | None:
    """The verdict table the parent computed for this snapshot (None if none)."""
    meta = _SNAPSHOT_META.get(path or '')
    return meta.verdict_table if meta else None


def snapshot_enforcement_mode(path: str | None) -> str | None:
    """The enforcement mode the parent loaded for this snapshot.

    Handed to the child in the environment, so it can still follow the mode
    when the file cannot be trusted. None when the mode is unknown.
    """
    meta = _SNAPSHOT_META.get(path or '')
    return meta.enforcement_mode if meta else None


def remove_governance_snapshot(path: str | None) -> None:
    if not path:
        return
    _SNAPSHOT_META.pop(path, None)
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    except OSError:
        logger.warning('could not remove governance snapshot %s', path, exc_info=True)


def prepare_findings_outbox(*, directory: str | None = None) -> str | None:
    """Parent side: create the private (0600) empty file the subprocess
    appends its constitution findings to.

    Returns the path, or None when the file cannot be created (logged). None
    leaves the subprocess to write directly, which fails closed without
    ledger access.
    """
    try:
        fd, path = tempfile.mkstemp(
            prefix='citadel-findings-', suffix='.jsonl', dir=directory,
        )
        os.close(fd)
        return path
    except OSError:
        logger.error('governance findings outbox unavailable', exc_info=True)
        return None


def remove_findings_outbox(path: str | None) -> None:
    if not path:
        return
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    except OSError:
        logger.warning('could not remove findings outbox %s', path, exc_info=True)


@dataclass
class OutboxDrainResult:
    """Outcome of writing an outbox to the ledger from the parent.

    ``permit_failures`` lists the finding ids (``'<unreadable>'`` for a line
    that could not be parsed) of PERMIT findings that were not recorded: the
    tool ran, so that execution is unaudited.
    """

    written: int = 0
    failed: int = 0
    permit_failures: list[str] = dataclasses.field(default_factory=list)
    rejected: int = 0
    policy_would_block: int = 0


@dataclass(frozen=True)
class OutboxIdentity:
    """What the parent knows about this dispatch from its own context.

    The drain stamps these onto every ledger row and never copies them from
    the file, which the agent subprocess can write.
    """

    workflow_id: str
    org_id: str = ''
    agent_id: str = ''
    run_id: str = ''
    trace_id: str | None = None
    eval_run_id: str | None = None
    node_id: str = ''
    allowed_scopes: frozenset = frozenset()


class OutboxRejected(ValueError):
    """A line the parent refuses to write (identity mismatch, bad scope)."""


_RECENT_SECONDS = 24 * 3600


def _valid_uuid(value: Any) -> bool:
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value.lower()
    except ValueError:
        return False


def _stamped_finding(
    record: dict, identity: OutboxIdentity, *, reject_constitution: bool = False,
) -> GovernanceFinding:
    """Build the ledger row from the parent's own context.

    Only decision-specific fields come from the child: scope, decision,
    target, reason and the contract that was evaluated. With
    ``reject_constitution`` a line at a constitution scope is refused: the
    parent writes those from its verdict table.
    """
    if not isinstance(record, dict):
        raise OutboxRejected('line is not an object')
    if record.get('workflowId') != identity.workflow_id:
        raise OutboxRejected('workflowId disagrees with the dispatch')
    child_org = record.get('orgId')
    if child_org not in (None, '') and child_org != (identity.org_id or None):
        raise OutboxRejected('orgId disagrees with the dispatch')
    child_agent = record.get('requesting_agent')
    if identity.agent_id and child_agent not in (None, '', identity.agent_id):
        raise OutboxRejected('requesting_agent disagrees with the dispatch')
    child_run = record.get('run_id')
    if child_run not in (None, '') and child_run != (identity.run_id or None):
        raise OutboxRejected('run_id disagrees with the dispatch')
    scope = record.get('scope_evaluated')
    if not isinstance(scope, str) or not scope or (
        scope not in KNOWN_CHILD_SCOPES and scope not in identity.allowed_scopes
    ):
        raise OutboxRejected('unknown scope')
    try:
        decision = ArbitrationDecision(record['decision'])
    except (KeyError, ValueError) as exc:
        raise OutboxRejected('unknown decision') from exc
    target = record.get('target_agent')
    reason = record.get('reason')
    if not isinstance(target, str) or not isinstance(reason, str):
        raise OutboxRejected('target or reason missing')
    if reject_constitution and scope not in _NON_CONSTITUTION_SCOPES:
        raise OutboxRejected('constitution decisions are written by the parent')
    return _identity_finding(
        identity, record, decision=decision, target=target, reason=reason,
        scope=scope, contract=record.get('contract_evaluated'),
        requesting_agent=str(child_agent or 'unknown-agent'),
    )


def _identity_finding(
    identity: OutboxIdentity,
    record: dict,
    *,
    decision: ArbitrationDecision,
    target: str,
    reason: str,
    scope: str,
    contract: Any,
    requesting_agent: str = 'unknown-agent',
) -> GovernanceFinding:
    """The ledger row for one outbox line, stamped from the parent's identity.

    Time and finding id come from the line (a recent time and a valid UUID are
    kept; anything else is replaced). Everything else is the parent's.
    """
    now = time.time()
    ts = record.get('timestamp')
    if isinstance(ts, bool) or not isinstance(ts, (int, float)) or abs(now - float(ts)) > _RECENT_SECONDS:
        ts = now
    finding_id = record.get('findingId')
    return GovernanceFinding(
        workflow_id=identity.workflow_id,
        decision=decision,
        requesting_agent=identity.agent_id or requesting_agent,
        target_agent=target,
        reason=reason,
        finding_id=finding_id if _valid_uuid(finding_id) else str(uuid.uuid4()),
        timestamp=float(ts),
        scope_evaluated=scope,
        contract_evaluated=contract if isinstance(contract, str) else None,
        escalation_target=None,
        residual_authority_denial=False,
        trace_id=identity.trace_id,
        run_id=identity.run_id or None,
        eval_run_id=identity.eval_run_id,
        org_id=identity.org_id or None,
    )


def _table_finding(
    record: dict,
    identity: OutboxIdentity,
    table: ConstitutionVerdictTable | None,
) -> GovernanceFinding:
    """The ledger row for a child's ``constitution_call`` line, from the parent's table.

    Decision, reason, scope and contract come from the table. The line supplies
    the tool name, the time and the finding id, and says only whether the child
    could not use its table; a decision field in it is ignored.
    """
    tool_name = record.get('toolName')
    if not isinstance(tool_name, str) or len(tool_name) > _MAX_TOOL_NAME_CHARS:
        raise OutboxRejected('tool name missing or too long')
    ts = record.get('timestamp')
    if isinstance(ts, bool) or not isinstance(ts, (int, float)):
        raise OutboxRejected('timestamp missing')
    if record.get('failure') is True:
        return _identity_finding(
            identity, record, decision=ArbitrationDecision.DENY,
            target=f'{TOOL_TARGET_PREFIX}{tool_name}', reason=REASON_TABLE_UNAVAILABLE,
            scope=SCOPE_WORKER_TOOL_DISPATCH, contract=None,
        )
    if table is None:
        raise OutboxRejected('no verdict table to decide the call from')
    entry = table.entry_for(tool_name)
    return _identity_finding(
        identity, record, decision=entry.decision,
        target=f'{TOOL_TARGET_PREFIX}{tool_name}', reason=entry.reason,
        scope=entry.scope_evaluated or SCOPE_WORKER_TOOL_DISPATCH,
        contract=entry.contract_evaluated,
    )


def _finding_from_record(record: dict) -> GovernanceFinding:
    names = {f.name for f in dataclasses.fields(GovernanceFinding)}
    kwargs = {k: v for k, v in record.items() if k in names}
    kwargs['finding_id'] = record['findingId']
    kwargs['workflow_id'] = record['workflowId']
    kwargs['decision'] = ArbitrationDecision(record['decision'])
    return GovernanceFinding(**kwargs)


def drain_findings_outbox(
    path: str | None,
    *,
    expected_workflow_id: str | None = None,
    write_finding_fn: Callable[[Any], None] | None = None,
    identity: OutboxIdentity | None = None,
    verdict_table: ConstitutionVerdictTable | None = None,
) -> OutboxDrainResult:
    """Parent side: write every finding in the outbox to the ledger with the
    worker's own credentials. Never raises; failures are counted and logged.

    A line that is not a valid finding, or whose ``workflowId`` differs from
    ``expected_workflow_id`` (the file is writable by the agent subprocess),
    is rejected and counted as failed.

    With ``identity`` (the worker always passes it) the ledger row is built
    from the parent's own context: tenant and identity fields are never
    copied from the file, a line whose identity fields disagree is dropped
    and counted (``GovernanceOutboxRejected``), and scopes outside the known
    set are refused.

    With ``verdict_table`` (CIT-664) the constitution findings are the
    parent's: a ``constitution_call`` line names a tool and the row is written
    from the table, and a line of the child's own that claims a constitution
    scope is rejected, so the child cannot put a decision of its own in the
    ledger. A ``constitution_call`` line that says the child could not use its
    table is written as a DENY row, with or without a table.
    """
    result = OutboxDrainResult()
    if not path:
        return result
    try:
        size = os.path.getsize(path)
        if size > _OUTBOX_MAX_BYTES:
            logger.error('findings outbox %s too large (%d bytes); not drained', path, size)
            result.failed += 1
            result.permit_failures.append('<unreadable>')
            return result
        with open(path, 'r', encoding='utf-8') as fh:
            lines = fh.read().splitlines()
    except FileNotFoundError:
        return result
    except (OSError, UnicodeDecodeError):
        logger.error('findings outbox %s unreadable', path, exc_info=True)
        result.failed += 1
        result.permit_failures.append('<unreadable>')
        return result

    writer = write_finding_fn or write_finding
    for line in lines[:_OUTBOX_MAX_LINES]:
        if not line.strip():
            continue
        try:
            record = json.loads(line)
            if isinstance(record, dict) and record.get('kind') == CONSTITUTION_CALL_KIND:
                if identity is None:
                    raise OutboxRejected('constitution call line without an identity')
                finding = _table_finding(record, identity, verdict_table)
            elif identity is not None:
                finding = _stamped_finding(
                    record, identity, reject_constitution=verdict_table is not None,
                )
            else:
                if (
                    expected_workflow_id is not None
                    and record.get('workflowId') != expected_workflow_id
                ):
                    raise ValueError('finding belongs to another workflow')
                finding = _finding_from_record(record)
        except OutboxRejected as exc:
            logger.error('forged or invalid finding in outbox %s dropped: %s', path, exc)
            result.failed += 1
            result.rejected += 1
            result.permit_failures.append('<rejected>')
            continue
        except Exception:  # noqa: BLE001 — one bad line must not hide the rest
            logger.error('malformed finding in outbox %s; skipped', path, exc_info=True)
            result.failed += 1
            result.permit_failures.append('<unreadable>')
            continue
        try:
            writer(finding)
            result.written += 1
            if (
                finding.scope_evaluated == SCOPE_WORKER_TOOL_POLICY
                and isinstance(finding.reason, str)
                and finding.reason.startswith('would_')
            ):
                result.policy_would_block += 1
        except Exception as exc:  # noqa: BLE001 — keep draining the rest
            result.failed += 1
            logger.error(
                'parent ledger write FAILED finding_id=%s decision=%s: %s',
                finding.finding_id, finding.decision, exc,
            )
            if finding.decision == ArbitrationDecision.PERMIT:
                result.permit_failures.append(finding.finding_id)
    if len(lines) > _OUTBOX_MAX_LINES:
        logger.error('findings outbox %s truncated at %d lines', path, _OUTBOX_MAX_LINES)
        result.failed += len(lines) - _OUTBOX_MAX_LINES
        result.permit_failures.append('<unreadable>')
    if result.rejected:
        try:
            from emf_metrics import METRIC_GOVERNANCE_OUTBOX_REJECTED, emit_count
            emit_count(METRIC_GOVERNANCE_OUTBOX_REJECTED, result.rejected)
        except Exception:  # noqa: BLE001 — telemetry never alters the drain outcome
            logger.warning('GovernanceOutboxRejected metric emit failed', exc_info=True)
    if result.policy_would_block:
        try:
            from emf_metrics import METRIC_APPROVAL_POLICY_WOULD_BLOCK, emit_count
            emit_count(METRIC_APPROVAL_POLICY_WOULD_BLOCK, result.policy_would_block)
        except Exception:  # noqa: BLE001 — telemetry never alters the drain outcome
            logger.warning('ApprovalPolicyWouldBlock metric emit failed', exc_info=True)
    logger.info(
        'findings outbox drained written=%d failed=%d rejected=%d',
        result.written, result.failed, result.rejected,
    )
    return result


def _append_to_outbox(path: str, finding: GovernanceFinding) -> None:
    """Append one finding (the item ``write_finding`` would store) as a JSON line."""
    from governance.ledger import _serialize_finding
    _append_line_to_outbox(path, _serialize_finding(finding))


def _append_line_to_outbox(path: str, record: dict) -> None:
    """Append one record as a single JSON line (one ``O_APPEND`` write loop)."""
    data = (json.dumps(record, default=str) + '\n').encode('utf-8')
    fd = os.open(path, os.O_WRONLY | os.O_APPEND)
    try:
        view = memoryview(data)
        while view:
            view = view[os.write(fd, view):]
    finally:
        os.close(fd)


def deliver_finding(
    finding: GovernanceFinding,
    *,
    write_fn: Callable[[Any], None] | None = None,
) -> None:
    """Child side: hand one governance finding to the ledger.

    With ``CITADEL_GOVERNANCE_FINDINGS_OUTBOX`` set (the worker subprocess)
    the finding is appended as one JSON line for the parent to write with its
    own role, because the subprocess may hold no AWS credentials. Without it
    the finding is written directly (tests, supervisor paths); ``write_fn``
    overrides the default ``write_finding`` for callers that expose their own
    patchable writer.

    Raises ``LedgerWriteError`` when the finding could not be delivered:
    a failed append, or a failed direct write.
    """
    path = os.environ.get(FINDINGS_OUTBOX_ENV) or None
    if not path:
        (write_fn or write_finding)(finding)
        return
    try:
        _append_to_outbox(path, finding)
    except Exception as exc:  # noqa: BLE001 — queueing failed
        raise LedgerWriteError(f'findings outbox write failed: {exc}') from exc


class SnapshotIntegrityError(ValueError):
    """The snapshot file does not hash to the digest the parent computed."""


def _load_snapshot(path: str, expected_sha256: str | None = None) -> dict:
    # The digest is mandatory: unpickling a file the digest does not vouch
    # for would run whatever a same-uid process wrote there.
    if not expected_sha256:
        raise SnapshotIntegrityError('governance snapshot digest missing')
    with open(path, 'rb') as fh:
        raw = fh.read()
    if not hmac.compare_digest(hashlib.sha256(raw).hexdigest(), expected_sha256.lower()):
        raise SnapshotIntegrityError('governance snapshot digest mismatch')
    data = pickle.loads(raw)
    if not isinstance(data, dict) or 'state' not in data:
        raise ValueError('malformed governance snapshot')
    return data


def _default_trace_id() -> str | None:
    try:
        import common.tracing as tracing
        ctx = tracing.active_trace_context()
        if ctx and ctx.get('traceId'):
            return ctx['traceId']
    except Exception:  # noqa: BLE001 — trace id is best-effort evidence
        logger.debug('trace-id lookup for tool dispatch failed', exc_info=True)
    return None


def _default_execution_lookup(execution_id: str) -> dict | None:
    """One consistent GetItem on the executions table the worker already uses.

    Returns the item, or None when the table is unset or the row is absent.
    Raises on a read failure so the caller treats the evidence as missing
    without caching the failure.
    """
    table_name = os.environ.get('EXECUTIONS_TABLE')
    if not table_name or not execution_id:
        return None
    import boto3
    resp = boto3.resource('dynamodb').Table(table_name).get_item(
        Key={'executionId': execution_id}, ConsistentRead=True,
    )
    return resp.get('Item')


def _record_write_refusal(exc: Exception) -> None:
    from governed_tool_handler import _record_audit_write_refusal
    _record_audit_write_refusal(exc)


class ConstitutionGate:
    """Evaluate one tool dispatch against the constitution per call."""

    def __init__(
        self,
        *,
        agent_id: str,
        workflow_id: str,
        execution_id: str,
        node_id: str = '',
        org_id: str = '',
        run_id: str = '',
        eval_run_id: str | None = None,
        declared_tools: Any = None,
        domain: str = '*',
        registry_id: str | None = None,
        load_state_fn: Callable[..., Any] | None = None,
        write_finding_fn: Callable[[Any], None] | None = None,
        findings_outbox: str | None = None,
        execution_lookup_fn: Callable[[str], dict | None] | None = None,
        trace_id_fn: Callable[[], str | None] | None = None,
        load_table_fn: Callable[[], ConstitutionVerdictTable] | None = None,
        fallback_mode: str | None = None,
    ):
        self._agent_id = agent_id or 'unknown-agent'
        self._workflow_id = workflow_id or execution_id or 'unknown-workflow'
        self._execution_id = execution_id or ''
        self._node_id = node_id or ''
        self._org_id = org_id or ''
        self._run_id = run_id or ''
        self._eval_run_id = eval_run_id or None
        # ``None`` means the declared tool list is unknown: nothing can be
        # shown to be in scope, so every tool counts as an expansion.
        # An empty list is "built-in tools only" (see module docstring).
        self._declared_tools = (
            None if declared_tools is None else frozenset(declared_tools)
        )
        self._domain = domain or '*'
        self._registry_id = registry_id
        self._load_state_fn = load_state_fn or _default_load_state
        self._write_finding_fn = write_finding_fn or write_finding
        # Set in the agent subprocess (no ledger access): findings are queued
        # for the parent to write instead of written here.
        self._findings_outbox = (
            findings_outbox or os.environ.get(FINDINGS_OUTBOX_ENV) or None
        )
        self._execution_lookup_fn = execution_lookup_fn or _default_execution_lookup
        self._trace_id_fn = trace_id_fn or _default_trace_id
        # Per-process cache of the execution record (success only).
        self._execution_item: dict | None = None
        self._execution_cached = False
        # With ``load_table_fn`` (the worker child, CIT-664) the gate decides
        # from the parent's verdict table and does not run the engine.
        # ``fallback_mode`` is the mode the parent handed over for the calls
        # the table cannot answer; unknown means strict.
        self._load_table_fn = load_table_fn
        self._fallback_mode = fallback_mode or ''
        self._table: ConstitutionVerdictTable | None = None
        # Read once, here, before the agent module is imported: agent or tool
        # code in this process can write ``os.environ`` afterwards (CIT-755;
        # same reasoning as the deny selectors in governance_tool_hook.py).
        self._bypass = _governance_bypass()

    # -- evidence ---------------------------------------------------------

    def _execution_record(self) -> dict | None:
        if self._execution_cached:
            return self._execution_item
        try:
            item = self._execution_lookup_fn(self._execution_id)
        except Exception:  # noqa: BLE001 — unreadable record is missing evidence
            logger.error(
                'execution record lookup failed for execution=%s; audit '
                'evidence withheld', self._execution_id, exc_info=True,
            )
            return None
        self._execution_item = item if isinstance(item, dict) else None
        self._execution_cached = True
        return self._execution_item

    def _unconfirmed_state(self, item: dict | None) -> bool:
        return _execution_unconfirmed(item, self._node_id)

    def build_context(self, tool_name: str) -> dict:
        item = self._execution_record()
        in_scope = _tool_in_declared_scope(tool_name, self._declared_tools)
        return _dispatch_context(
            expansion=(not in_scope) or self._unconfirmed_state(item),
            item=item,
            execution_id=self._execution_id,
            run_id=self._run_id,
            trace_id=self._trace_id_fn(),
        )

    # -- decision ---------------------------------------------------------

    def _failure(self, reason: str, *, write_failed: bool = False) -> ConstitutionVerdict:
        return ConstitutionVerdict(
            refuse=True, decision=ArbitrationDecision.DENY, reason=reason,
            audit_write_failed=write_failed,
        )

    def _verdict_table(self) -> ConstitutionVerdictTable | None:
        """The parent's table, loaded once (a failure is not cached), or None."""
        if self._table is not None:
            return self._table
        try:
            self._table = self._load_table_fn()
        except Exception:  # noqa: BLE001 — an untrusted table is no table
            logger.error(
                'constitution verdict table unusable; deciding by mode', exc_info=True,
            )
            return None
        return self._table

    def _evaluate_from_table(
        self, tool_name: str, tool_use_id: str,
    ) -> ConstitutionVerdict:
        """Decide from the parent's table; queue a line the parent writes the row from."""
        table = self._verdict_table()
        finding_id = str(uuid.uuid4())
        if table is None:
            decision = ArbitrationDecision.DENY
            refuse = _refuses(decision, self._fallback_mode, self._bypass)
            reason = REASON_TABLE_UNAVAILABLE
        else:
            entry = table.entry_for(tool_name)
            decision, refuse = entry.decision, entry.refuse
            # The parent's reason names units, layers and cases; the child gets
            # the decision only.
            reason = f'constitution_{decision.value}'
        try:
            if not self._findings_outbox:
                raise LedgerWriteError('no findings outbox for a table decision')
            try:
                _append_line_to_outbox(self._findings_outbox, {
                    'kind': CONSTITUTION_CALL_KIND,
                    'findingId': finding_id,
                    'toolName': tool_name,
                    'toolUseId': tool_use_id,
                    'timestamp': time.time(),
                    'failure': table is None,
                })
            except Exception as exc:  # noqa: BLE001 — queueing failed
                raise LedgerWriteError(f'findings outbox write failed: {exc}') from exc
        except LedgerWriteError as exc:
            logger.error(
                'constitution call line NOT queued (fail-closed) finding_id=%s '
                'tool=%s: %s', finding_id, tool_name, exc,
            )
            try:
                _record_write_refusal(exc)
            except Exception:  # noqa: BLE001 — sink problems must not unblock
                logger.error('failed to record write refusal', exc_info=True)
            return ConstitutionVerdict(
                refuse=True, decision=decision,
                reason='constitution_finding_write_failed',
                finding_id=finding_id, audit_write_failed=True,
            )
        would_block = decision != ArbitrationDecision.PERMIT and not refuse
        if would_block:
            logger.warning(
                'constitution would block tool=%s decision=%s finding_id=%s '
                'reason=%s; proceeding', tool_name, decision, finding_id, reason,
            )
        return ConstitutionVerdict(
            refuse=refuse, decision=decision, reason=reason,
            finding_id=finding_id, would_block=would_block,
        )

    def evaluate(
        self, tool_name: str, tool_use_id: str, tool_input: Any,
    ) -> ConstitutionVerdict:
        if self._load_table_fn is not None:
            return self._evaluate_from_table(tool_name, tool_use_id)
        try:
            from governance.engine import GovernanceEngine
            state = self._load_state_fn(registry_id=self._registry_id)
            enforcement_mode = getattr(state, 'enforcement_mode', 'strict')
            engine = GovernanceEngine(
                authority_units=state.authority_units,
                composition_contracts=state.composition_contracts,
                case_law=state.case_law,
                constitutional_layers=state.constitutional_layers,
            )
        except Exception as exc:  # noqa: BLE001 — fail closed
            logger.error(
                'constitution state/engine load failed for tool=%s; refusing '
                '(fail-closed): %s', tool_name, exc, exc_info=True,
            )
            return self._failure('constitution_state_unavailable')

        request = _dispatch_request(
            agent_id=self._agent_id,
            tool_name=tool_name,
            domain=self._domain,
            workflow_id=self._workflow_id,
            tool_use_id=tool_use_id,
            context=self.build_context(tool_name),
            tool_input=tool_input,
        )
        try:
            finding = engine.evaluate(request)
        except Exception as exc:  # noqa: BLE001 — fail closed
            logger.error(
                'constitution engine failed for tool=%s; refusing '
                '(fail-closed): %s', tool_name, exc, exc_info=True,
            )
            return self._failure('constitution_engine_error')

        if not finding.scope_evaluated:
            finding.scope_evaluated = SCOPE_WORKER_TOOL_DISPATCH
        try:
            trace_id = request.context.get('trace_id')
            if trace_id:
                finding.trace_id = trace_id
            if self._run_id:
                finding.run_id = self._run_id
            if self._eval_run_id:
                finding.eval_run_id = self._eval_run_id
            if self._org_id:
                finding.org_id = self._org_id
        except Exception:  # noqa: BLE001 — stamps never alter the decision
            logger.debug('finding stamp failed; written unstamped', exc_info=True)

        # Fail closed: an unauditable dispatch is refused in every mode. With an
        # outbox the parent writes the ledger row, so only a failure to queue
        # the finding makes the dispatch unauditable.
        try:
            if self._findings_outbox:
                try:
                    _append_to_outbox(self._findings_outbox, finding)
                except Exception as exc:  # noqa: BLE001 — queueing failed
                    raise LedgerWriteError(
                        f'findings outbox write failed: {exc}'
                    ) from exc
            else:
                self._write_finding_fn(finding)
        except LedgerWriteError as exc:
            logger.error(
                'constitution finding write FAILED (fail-closed) '
                'finding_id=%s tool=%s: %s', finding.finding_id, tool_name, exc,
            )
            try:
                _record_write_refusal(exc)
            except Exception:  # noqa: BLE001 — sink problems must not unblock
                logger.error('failed to record write refusal', exc_info=True)
            return ConstitutionVerdict(
                refuse=True, decision=finding.decision,
                reason='constitution_finding_write_failed',
                finding_id=finding.finding_id, audit_write_failed=True,
            )

        permitted = finding.decision == ArbitrationDecision.PERMIT
        bypass = self._bypass
        if permitted:
            return ConstitutionVerdict(
                refuse=False, decision=finding.decision, reason=finding.reason,
                finding_id=finding.finding_id,
            )
        if bypass or enforcement_mode in ('permissive', 'shadow'):
            logger.warning(
                'constitution would block tool=%s decision=%s mode=%s '
                'finding_id=%s reason=%s; proceeding',
                tool_name, finding.decision, enforcement_mode,
                finding.finding_id, finding.reason,
            )
            return ConstitutionVerdict(
                refuse=False, decision=finding.decision, reason=finding.reason,
                finding_id=finding.finding_id, would_block=True,
            )
        return ConstitutionVerdict(
            refuse=True, decision=finding.decision, reason=finding.reason,
            finding_id=finding.finding_id,
        )


def _declared_tools_from_env() -> frozenset[str] | None:
    return _parse_declared_tools(os.environ.get('CITADEL_DECLARED_TOOLS'))


def build_constitution_gate_from_env(agent_id: str) -> ConstitutionGate | None:
    """Build the gate from the ``CITADEL_*`` subprocess env.

    Returns None when there is no execution context (the supervisor task
    path): there is no execution record to evidence the dispatch against.
    """
    execution_id = os.environ.get('CITADEL_EXECUTION_ID', '')
    if not execution_id:
        return None
    load_state_fn = None
    execution_lookup_fn = None
    load_table_fn = None
    snapshot_path = os.environ.get('CITADEL_GOVERNANCE_STATE_FILE')
    if snapshot_path:
        snapshot_digest = os.environ.get(SNAPSHOT_SHA256_ENV)

        def load_state_fn(registry_id=None, _p=snapshot_path, _d=snapshot_digest):  # noqa: F811
            return _load_snapshot(_p, _d)['state']

        def execution_lookup_fn(_eid, _p=snapshot_path, _d=snapshot_digest):  # noqa: F811
            return _load_snapshot(_p, _d).get('execution')

        def load_table_fn(_p=snapshot_path, _d=snapshot_digest):  # noqa: F811
            return table_from_wire(_load_snapshot(_p, _d).get(SNAPSHOT_TABLE_KEY))
    return ConstitutionGate(
        load_state_fn=load_state_fn,
        execution_lookup_fn=execution_lookup_fn,
        load_table_fn=load_table_fn,
        fallback_mode=os.environ.get('CITADEL_CONSTITUTION_MODE') or None,
        agent_id=agent_id,
        workflow_id=os.environ.get('CITADEL_WORKFLOW_ID', execution_id),
        execution_id=execution_id,
        node_id=os.environ.get('CITADEL_NODE_ID', ''),
        org_id=os.environ.get('CITADEL_ORG_ID', ''),
        run_id=os.environ.get('CITADEL_RUN_ID', ''),
        eval_run_id=os.environ.get('CITADEL_EVAL_RUN_ID') or None,
        declared_tools=_declared_tools_from_env(),
        domain=os.environ.get('CITADEL_AGENT_DOMAIN') or '*',
        registry_id=os.environ.get('CITADEL_APP_ID') or None,
    )
