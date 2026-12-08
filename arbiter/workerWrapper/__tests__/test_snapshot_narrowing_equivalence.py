"""CIT-679: narrowing the child's snapshot changes no gate decision.

The parent writes the execution row cut down to ``status`` and
``nodeResults.<node>.status``, and the approval policies cut down to the rows
that can cover the dispatching agent, without their ``description``. These
properties run the two gates that read the file (``ApprovalPolicyGate`` and
``ConstitutionGate``, built the way the child builds them) once on the full
evidence and once on the real snapshot file, over generated policies, agents,
tools, arguments, modes and executions (including malformed ones), and require
identical decisions.
"""

from __future__ import annotations

import os
import sys
import tempfile
from unittest.mock import MagicMock

import pytest
from hypothesis import HealthCheck, event, given, settings, strategies as st

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

import approval_policy_gate as gate_mod  # noqa: E402
from constitution_gate import (  # noqa: E402
    ConstitutionGate,
    _load_snapshot,
    build_constitution_gate_from_env,
    prepare_governance_snapshot,
    remove_governance_snapshot,
    snapshot_sha256,
)
from governance.hierarchy import GovernanceState  # noqa: E402
from governance.models import (  # noqa: E402
    AuthorityScope,
    AuthorityUnit,
    ConstitutionalLayer,
)

_SETTINGS = settings(
    max_examples=400, deadline=None, suppress_health_check=[HealthCheck.too_slow],
)

_ORG = 'org-1'
_AGENTS = ['agent-a', 'agent-b', 'unknown-agent']
_NODES = ['node-1', 'node-2', '']
_TOOLS = ['shell', 'shell_exec', 'read_file', 'write_db', 'search']
_MODES = ['strict', 'shadow', 'permissive', 'bogus']
_STATUSES = ['running', 'awaiting_approval', 'completed', 'failed']

_UNIT = AuthorityUnit(
    unit_id='u-all', agent_id='*',
    scope=AuthorityScope(decision_type='invoke_tool', domain='*', conditions={}, limits={}),
    risk_rating='low', registry_id='*GLOBAL*', revoked=False,
)
_LAYER = ConstitutionalLayer(
    layer_id='global-constitution', layer_type='global', applies_to=[],
    rules=[
        {'field': 'audit.record_produced', 'operator': 'eq', 'value': True,
         'description': 'audit'},
        {'field': 'scope.expansion_under_unconfirmed_state', 'operator': 'eq',
         'value': False, 'description': 'scope'},
    ],
)


def _state(mode):
    return GovernanceState(
        authority_units=[_UNIT], composition_contracts=[], case_law=[],
        constitutional_layers=[_LAYER], enforcement_mode=mode,
    )


# ---------------------------------------------------------------------------
# Generators
# ---------------------------------------------------------------------------
@st.composite
def _selectors(draw):
    selector = {
        'agentId': draw(st.sampled_from(_AGENTS[:2] + ['*'])),
        'toolName': draw(st.sampled_from(_TOOLS + ['*', '*', '*', 'shell*', 'Shell-Exec'])),
        'riskClass': draw(st.sampled_from(['*', '*', '*', '*', 'low', 'medium', 'high', 'critical'])),
    }
    if draw(st.integers(min_value=0, max_value=3)) == 0:
        selector['argMatch'] = [draw(st.sampled_from([
            {'path': 'mode', 'op': 'eq', 'value': 'fast'},
            {'path': 'path', 'op': 'prefix', 'value': '/etc'},
            {'path': 'mode', 'op': 'in', 'value': ['fast', 'slow']},
            {'path': 'force', 'op': 'exists', 'value': True},
        ]))]
    return selector


@st.composite
def _policy_rows(draw, index):
    row = {
        'orgId': draw(st.sampled_from([_ORG] * 6 + ['org-2', ''])),
        'policyId': f'pol-{index}',
        'version': draw(st.integers(min_value=1, max_value=3)),
        'enabled': draw(st.sampled_from([True, True, True, False])),
        'priority': draw(st.integers(min_value=0, max_value=1000)),
        'selector': draw(_selectors()),
        'action': draw(st.sampled_from(['deny', 'require_approval', 'auto_approve'])),
        'cache': draw(st.sampled_from(['call', 'execution'])),
        'approverRole': draw(st.sampled_from(['architect', 'admin'])),
        'description': draw(st.text(max_size=40)),
    }
    if draw(st.booleans()):
        row['timeoutSeconds'] = draw(st.sampled_from([60, 3600]))
    if draw(st.integers(min_value=0, max_value=19)) == 0:
        # A malformed row: the child rejects it, with or without narrowing.
        row[draw(st.sampled_from(['action', 'cache', 'selector']))] = 'bad'
    return row


@st.composite
def _policy_sets(draw):
    count = draw(st.integers(min_value=1, max_value=8))
    return [draw(_policy_rows(i)) for i in range(count)]


_ODD_STATUS = st.sampled_from([5, 0, True, ['awaiting_approval'], {'s': 1}, None])
_STATUS = st.one_of(st.sampled_from(_STATUSES), st.sampled_from(_STATUSES), _ODD_STATUS)


@st.composite
def _node_entries(draw):
    kind = draw(st.integers(min_value=0, max_value=5))
    if kind == 0:
        return draw(st.sampled_from(['oops', ['x'], 7, None, {}, '']))
    entry = {'output': draw(st.text(max_size=20)), 'attempts': 2}
    if kind != 1:
        entry['status'] = draw(_STATUS)
    return entry


@st.composite
def _executions(draw):
    kind = draw(st.integers(min_value=0, max_value=11))
    if kind == 0:
        return None
    if kind == 1:
        return draw(st.sampled_from(['not-a-dict', ['x']]))
    item = {
        'executionId': 'exec-1', 'orgId': _ORG,
        'approvalRequests': {'node-2': {'resumeToken': 'tok', 'decidedBy': 'u-1'}},
    }
    if draw(st.booleans()):
        item['status'] = draw(_STATUS)
    shape = draw(st.integers(min_value=0, max_value=9))
    if shape == 0:
        item['nodeResults'] = draw(st.sampled_from(['oops', ['n'], 3, [], {}, None]))
    elif shape > 1:
        names = draw(st.lists(st.sampled_from(_NODES + ['node-3']), unique=True, max_size=4))
        item['nodeResults'] = {name: draw(_node_entries()) for name in names}
    return item


@st.composite
def _calls(draw):
    args = {}
    if draw(st.booleans()):
        args['mode'] = draw(st.sampled_from(['fast', 'slow', 'other']))
    if draw(st.booleans()):
        args['path'] = draw(st.sampled_from(['/etc/passwd', '/tmp/x']))
    if draw(st.booleans()):
        args['force'] = True
    return draw(st.sampled_from(_TOOLS + ['Shell-Exec'])), args


_scenarios = st.fixed_dictionaries({
    'policies': _policy_sets(),
    'agent': st.sampled_from(_AGENTS[:2]),
    'node': st.sampled_from(_NODES),
    'execution': _executions(),
    'mode': st.sampled_from(_MODES),
    'call': _calls(),
    'eval_run': st.sampled_from([None, 'eval-1']),
    'org_known': st.sampled_from([True, True, True, False]),
})


def _snapshot(scenario, directory):
    org = _ORG if scenario['org_known'] else None
    path = prepare_governance_snapshot(
        execution_id='exec-1', registry_id=None, agent_id=scenario['agent'],
        org_id=org,
        load_state_fn=lambda **_kw: _state(scenario['mode']),
        execution_lookup_fn=lambda _e: scenario['execution'],
        load_policies_fn=lambda _o: scenario['policies'],
        node_id=scenario['node'], directory=directory,
        declared_tools=_TOOLS, run_id='run-1', trace_id_fn=lambda: 'trace-1',
    )
    assert path is not None
    return path


def _policy_verdict(scenario, load_fn):
    gate = gate_mod.ApprovalPolicyGate(
        agent_id=scenario['agent'], workflow_id='exec-1', execution_id='exec-1',
        node_id=scenario['node'], org_id=_ORG if scenario['org_known'] else '',
        eval_run_id=scenario['eval_run'], load_fn=load_fn,
        write_finding_fn=lambda _f: None,
    )
    tool, args = scenario['call']
    v = gate.evaluate(tool, 'tu-1', args)
    return (
        v.outcome, v.action, v.reason.split(':')[0:2], v.would_block,
        v.eval_blocked, v.resumed, v.unavailable, v.mode, v.decision,
    )


@_SETTINGS
@given(scenario=_scenarios)
def test_approval_policy_gate_decides_the_same_on_the_narrowed_file(scenario):
    with tempfile.TemporaryDirectory() as directory:
        path = _snapshot(scenario, directory)
        try:
            loaded = _load_snapshot(path, snapshot_sha256(path))
        finally:
            remove_governance_snapshot(path)

    rows = loaded.get('approval_policies')
    full = lambda: gate_mod.PolicySource(  # noqa: E731
        mode=_state(scenario['mode']).enforcement_mode, rows=scenario['policies'],
    )
    narrowed = lambda: gate_mod.PolicySource(  # noqa: E731
        mode=loaded['state'].enforcement_mode, rows=rows,
        error=bool(loaded.get('approval_policies_error')),
    )
    expected = _policy_verdict(scenario, full)
    event('action=' + expected[1])
    event('outcome=' + expected[0])
    event('rows_kept=' + str(min(len(rows), 3)))

    assert _policy_verdict(scenario, narrowed) == expected


def _constitution_view(gate, scenario):
    tool = scenario['call'][0]
    context = gate.build_context(tool)
    verdict = gate.evaluate(tool, 'tu-1', scenario['call'][1])
    # The child decides from the parent's table and holds no reason text, so
    # the decision is what both sides share.
    return context, (verdict.refuse, verdict.decision, verdict.would_block)


@_SETTINGS
@given(scenario=_scenarios)
def test_constitution_gate_decides_the_same_on_the_narrowed_file(scenario):
    full = ConstitutionGate(
        agent_id=scenario['agent'], workflow_id='exec-1', execution_id='exec-1',
        node_id=scenario['node'], org_id=_ORG, run_id='run-1',
        declared_tools=_TOOLS,
        load_state_fn=lambda registry_id=None: _state(scenario['mode']),
        write_finding_fn=MagicMock(),
        execution_lookup_fn=lambda _e: scenario['execution'],
        trace_id_fn=lambda: 'trace-1',
    )
    expected = _constitution_view(full, scenario)
    event('produced=' + str(expected[0]['audit.record_produced']))
    event('unconfirmed=' + str(expected[0]['scope.expansion_under_unconfirmed_state']))

    with tempfile.TemporaryDirectory() as directory, pytest.MonkeyPatch.context() as mp:
        path = _snapshot(scenario, directory)
        mp.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        mp.setenv('CITADEL_NODE_ID', scenario['node'])
        mp.setenv('CITADEL_DECLARED_TOOLS', ','.join(_TOOLS))
        mp.setenv('CITADEL_RUN_ID', 'run-1')
        mp.setenv('CITADEL_GOVERNANCE_STATE_FILE', path)
        mp.setenv('CITADEL_GOVERNANCE_STATE_SHA256', snapshot_sha256(path))
        mp.setenv('CITADEL_GOVERNANCE_FINDINGS_OUTBOX', os.path.join(directory, 'outbox.jsonl'))
        open(os.path.join(directory, 'outbox.jsonl'), 'w').close()
        try:
            child = build_constitution_gate_from_env(scenario['agent'])
            child._trace_id_fn = lambda: 'trace-1'
            actual = _constitution_view(child, scenario)
        finally:
            remove_governance_snapshot(path)

    assert actual == expected
