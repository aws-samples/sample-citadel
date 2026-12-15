"""CIT-664: the parent's per-tool constitution verdict table, and enforcement from it.

PR 1 built the table before the spawn from the same engine and inputs the child
used. PR 2 (these tests) makes the child decide from it:

* the table equals the in-child engine evaluation (property test over generated
  state, on the real snapshot file);
* the child that enforces from the table decides as the engine child did, and
  the findings the parent writes from the table equal the findings the engine
  child wrote;
* the child receives the refuse bit and the decision only, and its outbox line
  names the call without carrying a decision;
* a missing, unreadable or tampered table refuses under strict and follows the
  mode otherwise;
* a forged line in the outbox cannot put a child-authored constitution decision
  in the ledger.
"""

from __future__ import annotations

import json
import logging
import os
import sys
import tempfile
from unittest.mock import MagicMock, patch

import pytest
from hypothesis import HealthCheck, event, given, settings, strategies as st

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

import constitution_gate  # noqa: E402
from constitution_gate import (  # noqa: E402
    CONSTITUTION_CALL_KIND,
    CONSTITUTION_MODE_ENV,
    FINDINGS_OUTBOX_ENV,
    ConstitutionGate,
    OutboxIdentity,
    _load_snapshot,
    _stamped_finding,
    build_constitution_gate_from_env,
    drain_findings_outbox,
    prepare_governance_snapshot,
    remove_governance_snapshot,
    snapshot_enforcement_mode,
    snapshot_scope_ids,
    snapshot_sha256,
    snapshot_verdict_table,
    table_from_wire,
    table_to_wire,
)
from governance.hierarchy import GovernanceState  # noqa: E402
from governance.ledger import _serialize_finding  # noqa: E402
from governance.models import (  # noqa: E402
    ArbitrationDecision,
    AuthorityScope,
    AuthorityUnit,
    CaseLawEntry,
    CompositionContract,
    ConflictResolution,
    ConstitutionalLayer,
    GovernanceFinding,
)

_SETTINGS = settings(
    max_examples=300, deadline=None, suppress_health_check=[HealthCheck.too_slow],
)

_AGENT = 'agent-a'
_NAMED = ['shell', 'read_file', 'write_db']
_DECLARED = ['read_file', 'search', 'Fetch-Page']
_RUNTIME = _NAMED + _DECLARED + ['fetch_page', 'FETCH-PAGE', 'other', 'Shell', '', 'x y']
_MODES = ['strict', 'shadow', 'permissive', 'bogus']
_STATUSES = ['running', 'awaiting_approval', 'completed']
_RULE_TEXT = 'SECRET-RULE-TEXT-DO-NOT-LOG'
_PIN_IDS = ['tu-pin-1', 'tu-pin-2']
_CALL_ID = 'tu-1'  # an id no case law pins

_UNIT_ALL = AuthorityUnit(
    unit_id='u-all', agent_id='*',
    scope=AuthorityScope(decision_type='invoke_tool', domain='*'),
    registry_id='*GLOBAL*',
)
_LAYER = ConstitutionalLayer(
    layer_id='global-constitution',
    rules=[
        {'field': 'audit.record_produced', 'operator': 'eq', 'value': True,
         'description': _RULE_TEXT},
        {'field': 'scope.expansion_under_unconfirmed_state', 'operator': 'eq',
         'value': False, 'description': _RULE_TEXT},
    ],
)


def _state(mode='strict', units=(), contracts=(), case_law=(), layers=(_LAYER,)):
    return GovernanceState(
        authority_units=[_UNIT_ALL, *units], composition_contracts=list(contracts),
        case_law=list(case_law), constitutional_layers=list(layers),
        enforcement_mode=mode,
    )


# ---------------------------------------------------------------------------
# Generators
# ---------------------------------------------------------------------------
@st.composite
def _tool_units(draw):
    units = []
    for i, tool in enumerate(draw(st.lists(st.sampled_from(_NAMED), unique=True, max_size=3))):
        units.append(AuthorityUnit(
            unit_id=f'u-tool-{i}', agent_id=f'tool:{tool}',
            scope=AuthorityScope(
                decision_type=draw(st.sampled_from(['invoke_tool', '*', 'other'])),
                domain=draw(st.sampled_from(['*', 'tools', 'risky'])),
                conditions=draw(st.sampled_from([
                    {}, {'audit.record_produced': True},
                    {'scope.expansion_under_unconfirmed_state': False},
                ])),
            ),
            revoked=draw(st.sampled_from([False, False, True])),
        ))
    if draw(st.booleans()):
        units.append(AuthorityUnit(
            unit_id='u-agent', agent_id=_AGENT,
            scope=AuthorityScope(
                decision_type='invoke_tool', domain=draw(st.sampled_from(['*', 'ops'])),
                conditions=draw(st.sampled_from([{}, {'audit.record_produced': True}])),
            ),
        ))
    return units


@st.composite
def _contracts(draw):
    out = []
    for i, tool in enumerate(draw(st.lists(st.sampled_from(_NAMED), unique=True, max_size=2))):
        out.append(CompositionContract(
            contract_id=f'c-{i}', party_a=_AGENT, party_b=f'tool:{tool}',
            authority_precedence=draw(st.sampled_from(['party_a', 'party_b', 'none'])),
            conflict_resolution=draw(st.sampled_from(list(ConflictResolution))),
        ))
    if draw(st.booleans()):
        out.append(CompositionContract(
            contract_id='c-dom', party_a='ops', party_b='risky',
            authority_precedence='party_a',
            conflict_resolution=draw(st.sampled_from(list(ConflictResolution))),
        ))
    return out


@st.composite
def _case_law(draw):
    out = []
    for i in range(draw(st.integers(min_value=0, max_value=3))):
        pattern = draw(st.sampled_from([
            {'target_agent_id': f'tool:{draw(st.sampled_from(_NAMED))}'},
            {'scope.expansion_under_unconfirmed_state': True},
            {'audit.record_produced': False},
            {'action_type': 'invoke_tool', 'target_agent_id': 'tool:read_file'},
            # toolUseId-pinned case law (D4): matches one call id only.
            {'agent_use_id': draw(st.sampled_from(_PIN_IDS)),
             'target_agent_id': f'tool:{draw(st.sampled_from(_NAMED))}'},
            {'agent_use_id': draw(st.sampled_from(_PIN_IDS))},
        ]))
        out.append(CaseLawEntry(
            case_id=f'case-{i}', pattern=pattern,
            resolution=draw(st.sampled_from(list(ArbitrationDecision))),
            encoded_at='2026-01-01T00:00:00Z', encoded_by='x',
            precedence=draw(st.integers(min_value=0, max_value=5)),
        ))
    return out


@st.composite
def _layers(draw):
    kind = draw(st.integers(min_value=0, max_value=3))
    if kind == 0:
        return []
    if kind == 1:
        return [ConstitutionalLayer(
            layer_id='trace',
            rules=[{'field': 'trace_id', 'operator': 'exists', 'description': 'trace'}],
        )]
    return [_LAYER]


_executions = st.sampled_from([
    None,
    {'executionId': 'exec-1', 'status': 'running'},
    {'executionId': 'exec-1', 'status': 'awaiting_approval'},
    {'executionId': 'exec-1', 'status': 'running',
     'nodeResults': {'node-1': {'status': 'awaiting_approval', 'output': 'o'}}},
    {'executionId': 'exec-1', 'status': 'running',
     'nodeResults': {'node-2': {'status': 'awaiting_approval'}}},
])

_scenarios = st.fixed_dictionaries({
    'mode': st.sampled_from(_MODES),
    'units': _tool_units(),
    'contracts': _contracts(),
    'case_law': _case_law(),
    'layers': _layers(),
    'execution': _executions,
    'declared': st.sampled_from([None, [], _DECLARED, [{'name': 'read_file', 'toolId': 't-1'}]]),
    'node': st.sampled_from(['node-1', 'node-2', '']),
    'run_id': st.sampled_from([None, 'run-1']),
    'bypass': st.sampled_from([False, False, True]),
    'tools': st.lists(
        st.one_of(
            st.sampled_from(_RUNTIME),
            st.text(alphabet='abcXY-_ ', max_size=6),
        ),
        min_size=1, max_size=6,
    ),
})


def _state_of(scenario):
    return _state(
        scenario['mode'], scenario['units'], scenario['contracts'],
        scenario['case_law'], scenario['layers'],
    )


def _build(scenario, directory, *, trace_id='trace-1'):
    return prepare_governance_snapshot(
        execution_id='exec-1', registry_id=None, agent_id=_AGENT, org_id='org-1',
        load_state_fn=lambda **_kw: _state_of(scenario),
        execution_lookup_fn=lambda _e: scenario['execution'],
        load_policies_fn=lambda _o: None,
        node_id=scenario['node'], directory=directory,
        declared_tools=scenario['declared'], run_id=scenario['run_id'],
        trace_id_fn=lambda: trace_id,
    )


def _engine_child_for(scenario, path, mp):
    """The child as it was before PR 2: it evaluates the engine on the file."""
    mp.delenv(FINDINGS_OUTBOX_ENV, raising=False)
    digest = snapshot_sha256(path)
    child = ConstitutionGate(
        agent_id=_AGENT, workflow_id='exec-1', execution_id='exec-1',
        node_id=scenario['node'], org_id='org-1', run_id=scenario['run_id'] or '',
        declared_tools=constitution_gate._declared_scope_for_child(scenario['declared']),
        domain='*',
        load_state_fn=lambda registry_id=None: _load_snapshot(path, digest)['state'],
        execution_lookup_fn=lambda _e: _load_snapshot(path, digest).get('execution'),
        write_finding_fn=MagicMock(), trace_id_fn=lambda: 'trace-1',
    )
    child._findings_outbox = None
    return child


def _table_child_for(scenario, path, outbox, mp):
    """The child as the worker builds it now: from the environment."""
    from worker_governance import declared_tool_identifiers
    mp.setenv('CITADEL_EXECUTION_ID', 'exec-1')
    mp.setenv('CITADEL_NODE_ID', scenario['node'])
    mp.setenv('CITADEL_ORG_ID', 'org-1')
    mp.delenv('CITADEL_DECLARED_TOOLS', raising=False)
    if scenario['declared'] is not None:
        mp.setenv(
            'CITADEL_DECLARED_TOOLS',
            ','.join(declared_tool_identifiers(scenario['declared'])),
        )
    mp.delenv('CITADEL_RUN_ID', raising=False)
    if scenario['run_id']:
        mp.setenv('CITADEL_RUN_ID', scenario['run_id'])
    mp.setenv('ARBITER_GOVERNANCE_BYPASS', 'true' if scenario['bypass'] else 'false')
    mp.setenv('CITADEL_GOVERNANCE_STATE_FILE', path)
    mp.setenv('CITADEL_GOVERNANCE_STATE_SHA256', snapshot_sha256(path))
    mp.setenv(FINDINGS_OUTBOX_ENV, outbox)
    mode = snapshot_enforcement_mode(path)
    if mode:
        mp.setenv(CONSTITUTION_MODE_ENV, mode)
    else:
        mp.delenv(CONSTITUTION_MODE_ENV, raising=False)
    child = build_constitution_gate_from_env(_AGENT)
    child._trace_id_fn = lambda: 'trace-1'
    return child


# ---------------------------------------------------------------------------
# The table equals the in-child decision
# ---------------------------------------------------------------------------
@_SETTINGS
@given(scenario=_scenarios)
def test_the_table_equals_the_in_child_decision_for_every_tool(scenario):
    with tempfile.TemporaryDirectory() as directory, pytest.MonkeyPatch.context() as mp:
        # The parent and the child read the bypass switch from the same worker env.
        mp.setenv('ARBITER_GOVERNANCE_BYPASS', 'true' if scenario['bypass'] else 'false')
        path = _build(scenario, directory)
        assert path is not None
        table = snapshot_verdict_table(path)
        assert table is not None
        child = _engine_child_for(scenario, path, mp)
        pins = [
            e.pattern['agent_use_id'] for e in scenario['case_law']
            if 'agent_use_id' in e.pattern
        ]
        pins = list(dict.fromkeys(pins))
        event('pinned=' + str(bool(pins)))
        try:
            for tool in scenario['tools']:
                entry = table.entry_for(tool)
                verdict = child.evaluate(tool, _CALL_ID, {})
                event('decision=' + verdict.decision.value)
                event('refuse=' + str(verdict.refuse))
                event('named=' + str(tool in _NAMED))
                if not pins:
                    assert (entry.decision, entry.refuse, entry.reason) == (
                        verdict.decision, verdict.refuse, verdict.reason,
                    ), tool
                    continue
                # D4: the table is the stricter of the unpinned verdict and
                # every pinned id's verdict (refuse bit first, then strictness).
                calls = [verdict] + [child.evaluate(tool, use_id, {}) for use_id in pins]
                strictest = max(
                    calls,
                    key=lambda v: (v.refuse, constitution_gate._DECISION_STRICTNESS[v.decision]),
                )
                assert (entry.decision, entry.refuse) == (
                    strictest.decision, strictest.refuse,
                ), tool
                for call in calls:
                    assert (entry.refuse, constitution_gate._DECISION_STRICTNESS[entry.decision]) >= (
                        call.refuse, constitution_gate._DECISION_STRICTNESS[call.decision]
                    ), tool
        finally:
            remove_governance_snapshot(path)


_COMPARED = (
    'decision', 'reason', 'scope_evaluated', 'contract_evaluated', 'target_agent',
    'requesting_agent', 'workflow_id', 'org_id', 'run_id', 'trace_id', 'eval_run_id',
    'escalation_target', 'residual_authority_denial',
)


@_SETTINGS
@given(scenario=_scenarios)
def test_enforcing_from_the_table_decides_as_the_in_child_engine_did(scenario):
    with tempfile.TemporaryDirectory() as directory, pytest.MonkeyPatch.context() as mp:
        mp.setenv('ARBITER_GOVERNANCE_BYPASS', 'true' if scenario['bypass'] else 'false')
        path = _build(scenario, directory)
        assert path is not None
        table = snapshot_verdict_table(path)
        outbox = os.path.join(directory, 'outbox.jsonl')
        open(outbox, 'w').close()
        engine = _engine_child_for(scenario, path, mp)
        old_findings: list = []
        engine._write_finding_fn = old_findings.append
        child = _table_child_for(scenario, path, outbox, mp)
        pins = list(dict.fromkeys(
            e.pattern['agent_use_id'] for e in scenario['case_law']
            if 'agent_use_id' in e.pattern
        ))
        try:
            for tool in scenario['tools']:
                old = engine.evaluate(tool, _CALL_ID, {})
                new = child.evaluate(tool, _CALL_ID, {})
                event('decision=' + new.decision.value)
                event('refuse=' + str(new.refuse))
                event('pinned=' + str(bool(pins)))
                assert not new.audit_write_failed
                if not pins:
                    assert (new.decision, new.refuse, new.would_block) == (
                        old.decision, old.refuse, old.would_block,
                    ), tool
                    continue
                rank = lambda v: (v.refuse, constitution_gate._DECISION_STRICTNESS[v.decision])  # noqa: E731
                assert rank(new) >= rank(old), tool
                for use_id in pins:
                    assert rank(new) >= rank(engine.evaluate(tool, use_id, {})), tool
            if pins:
                return
            identity = OutboxIdentity(
                workflow_id='exec-1', org_id='org-1', agent_id=_AGENT,
                run_id=scenario['run_id'] or '', trace_id='trace-1',
                node_id=scenario['node'], allowed_scopes=snapshot_scope_ids(path),
            )
            written: list = []
            result = drain_findings_outbox(
                outbox, identity=identity, write_finding_fn=written.append,
                verdict_table=table,
            )
            assert result.failed == 0 and result.rejected == 0
            assert len(written) == len(old_findings) == len(scenario['tools'])
            for old, new in zip(old_findings, written):
                # What the ledger would have received from the child's line.
                earlier = _stamped_finding(
                    json.loads(json.dumps(_serialize_finding(old))), identity,
                )
                for name in _COMPARED:
                    assert getattr(new, name) == getattr(earlier, name), name
        finally:
            remove_governance_snapshot(path)


def _table_for(state, *, declared=None, execution=None, bypass=False, node='n0'):
    execution = {'executionId': 'exec-1', 'status': 'running'} if execution is None else execution
    return constitution_gate.build_verdict_table(
        state=state, agent_id=_AGENT, workflow_id='exec-1', execution_id='exec-1',
        node_id=node, run_id='run-1', domain='*',
        declared_tools=None if declared is None else frozenset(declared),
        execution_item=execution, trace_id='trace-1', bypass=bypass,
    )


class TestTableContents:
    def test_a_tool_named_in_state_gets_its_own_entry_unlike_the_default(self):
        deny = CaseLawEntry(
            case_id='case-shell', pattern={'target_agent_id': 'tool:shell'},
            resolution=ArbitrationDecision.DENY, encoded_at='x', encoded_by='x',
        )

        table = _table_for(_state(case_law=[deny]), declared=['shell', 'echo'])

        assert table.entry_for('shell').decision == ArbitrationDecision.DENY
        assert table.entry_for('shell').refuse is True
        assert table.entry_for('echo').decision == ArbitrationDecision.PERMIT
        assert table.entry_for('ECHO').decision == ArbitrationDecision.PERMIT
        assert table.entry_for('never-seen').decision == ArbitrationDecision.DENY

    def test_every_declared_identifier_has_an_entry(self):
        table = _table_for(_state(), declared=['a', 'b'])

        assert {'a', 'b'} <= set(table.entries)

    def test_a_tool_outside_the_declared_scope_gets_the_out_of_scope_default(self):
        table = _table_for(_state(), declared=['echo'])

        assert table.entry_for('echo').decision == ArbitrationDecision.PERMIT
        outside = table.entry_for('other')
        assert outside.decision == ArbitrationDecision.DENY
        assert outside.reason.startswith('constitutional_review:global-constitution')

    def test_a_case_variant_of_a_declared_tool_is_in_scope(self):
        table = _table_for(_state(), declared=['Fetch-Page'])

        assert table.entry_for('fetch_page').decision == ArbitrationDecision.PERMIT

    def test_an_unknown_declared_list_puts_every_tool_out_of_scope(self):
        table = _table_for(_state(), declared=None)

        assert table.entry_for('echo').decision == ArbitrationDecision.DENY

    def test_a_parked_execution_puts_every_tool_out_of_scope(self):
        table = _table_for(
            _state(), declared=['echo'],
            execution={'executionId': 'exec-1', 'status': 'awaiting_approval'},
        )

        assert table.entry_for('echo').decision == ArbitrationDecision.DENY

    def test_shadow_mode_records_the_decision_but_does_not_refuse(self):
        table = _table_for(_state('shadow'), declared=['echo'])

        outside = table.entry_for('other')
        assert outside.decision == ArbitrationDecision.DENY
        assert outside.refuse is False

    def test_bypass_does_not_refuse(self):
        table = _table_for(_state('strict'), declared=['echo'], bypass=True)

        assert table.entry_for('other').refuse is False

    def test_the_table_records_the_enforcement_mode(self):
        assert _table_for(_state('shadow')).mode == 'shadow'


class TestPinnedToolUseId:
    """D4: case law that pins a toolUseId is evaluated both ways; stricter wins."""

    def _pinned(self, resolution):
        return CaseLawEntry(
            case_id='case-pin',
            pattern={'agent_use_id': 'toolu_pinned', 'target_agent_id': 'tool:shell'},
            resolution=resolution, encoded_at='x', encoded_by='x',
        )

    def test_a_pinned_deny_makes_the_table_refuse_the_tool(self):
        table = _table_for(_state(case_law=[self._pinned(ArbitrationDecision.DENY)]),
                           declared=['shell'])

        assert table.entry_for('shell').decision == ArbitrationDecision.DENY
        assert table.use_id_pinned is True

    def test_the_child_permits_an_unpinned_call_so_the_table_is_stricter(self):
        state = _state(case_law=[self._pinned(ArbitrationDecision.DENY)])
        table = _table_for(state, declared=['shell'])
        gate = ConstitutionGate(
            agent_id=_AGENT, workflow_id='exec-1', execution_id='exec-1', node_id='n0',
            run_id='run-1', declared_tools=['shell'],
            load_state_fn=lambda registry_id=None: state, write_finding_fn=MagicMock(),
            execution_lookup_fn=lambda _e: {'executionId': 'exec-1', 'status': 'running'},
            trace_id_fn=lambda: 'trace-1',
        )

        unpinned = gate.evaluate('shell', 'toolu_other', {})
        pinned = gate.evaluate('shell', 'toolu_pinned', {})

        assert unpinned.decision == ArbitrationDecision.PERMIT
        assert pinned.decision == ArbitrationDecision.DENY
        assert table.entry_for('shell').decision == ArbitrationDecision.DENY

    def test_a_pinned_permit_does_not_loosen_the_unpinned_verdict(self):
        deny = CaseLawEntry(
            case_id='case-deny', pattern={'target_agent_id': 'tool:shell'},
            resolution=ArbitrationDecision.DENY, encoded_at='x', encoded_by='x',
            precedence=1,
        )
        table = _table_for(
            _state(case_law=[deny, self._pinned(ArbitrationDecision.PERMIT)]),
            declared=['shell'],
        )

        assert table.entry_for('shell').decision == ArbitrationDecision.DENY

    def test_without_pinned_case_law_the_flag_is_off(self):
        assert _table_for(_state()).use_id_pinned is False


# ---------------------------------------------------------------------------
# Helpers for the outbox tests
# ---------------------------------------------------------------------------
_IDENTITY = OutboxIdentity(
    workflow_id='exec-1', org_id='org-1', agent_id=_AGENT, run_id='run-1',
    trace_id='trace-1', node_id='n0',
)


def _line(**kw):
    fields = dict(
        workflow_id='exec-1', decision=ArbitrationDecision.PERMIT,
        requesting_agent=_AGENT, target_agent='tool:echo', reason='scope_match:u-all',
        scope_evaluated='u-all',
    )
    fields.update(kw)
    return json.dumps(_serialize_finding(GovernanceFinding.create(**fields))) + '\n'


def _drain(tmp_path, lines, table, *, allowed=frozenset({'u-all'})):
    path = tmp_path / 'outbox.jsonl'
    path.write_text(''.join(lines))
    write = MagicMock()
    identity = OutboxIdentity(
        workflow_id='exec-1', org_id='org-1', agent_id=_AGENT, run_id='run-1',
        trace_id='trace-1', node_id='n0', allowed_scopes=allowed,
    )
    result = drain_findings_outbox(
        str(path), identity=identity, write_finding_fn=write, verdict_table=table,
    )
    return result, write


# ---------------------------------------------------------------------------
# The table in the file, and what a failure to build it does
# ---------------------------------------------------------------------------
def _prepared(tmp_path, state=None, *, declared=('echo',)):
    return prepare_governance_snapshot(
        execution_id='exec-1', agent_id=_AGENT, org_id='org-1',
        load_state_fn=lambda **_kw: state or _state(),
        execution_lookup_fn=lambda _e: {'executionId': 'exec-1', 'status': 'running'},
        load_policies_fn=lambda _o: None, node_id='n0', directory=str(tmp_path),
        declared_tools=None if declared is None else list(declared), run_id='run-1',
    )


def _read_file(path):
    import pickle
    with open(path, 'rb') as fh:
        return pickle.loads(fh.read())


class TestTableInTheFile:
    def test_the_file_carries_the_table_in_its_wire_form(self, tmp_path):
        path = _prepared(tmp_path)
        try:
            data = _read_file(path)
            table = snapshot_verdict_table(path)
        finally:
            remove_governance_snapshot(path)

        assert data['constitution_table'] == table_to_wire(table)

    def test_the_wire_form_holds_the_decision_and_the_refuse_bit_only(self, tmp_path):
        deny = CaseLawEntry(
            case_id='case-shell', pattern={'target_agent_id': 'tool:shell'},
            resolution=ArbitrationDecision.DENY, encoded_at='x', encoded_by='x',
        )
        table = _table_for(_state(case_law=[deny]), declared=['shell', 'echo'])

        wire = table_to_wire(table)

        assert wire['entries']['shell'] == ['deny', True]
        assert wire['entries']['echo'] == ['permit', False]
        assert all(len(v) == 2 for v in wire['entries'].values())
        assert all(len(v) == 2 for v in wire['defaults'].values())
        text = json.dumps(wire)
        for leaked in (_RULE_TEXT, 'constitutional_review', 'case-shell', 'u-all',
                       'global-constitution'):
            assert leaked not in text

    def test_the_wire_form_round_trips_to_the_same_decisions(self):
        table = _table_for(_state(), declared=['echo'])

        again = table_from_wire(table_to_wire(table))

        for tool in ('echo', 'ECHO', 'other', 'x y'):
            assert (again.entry_for(tool).decision, again.entry_for(tool).refuse) == (
                table.entry_for(tool).decision, table.entry_for(tool).refuse,
            )

    @pytest.mark.parametrize('mutate', [
        lambda w: w.pop('entries'),
        lambda w: w.update(version=2),
        lambda w: w['defaults'].pop('expansion'),
        lambda w: w['defaults'].pop('in_scope'),
        lambda w: w['entries'].update(echo=['bogus', False]),
        lambda w: w['entries'].update(echo=['permit', 'no']),
        lambda w: w['entries'].update(echo=['permit']),
        lambda w: w['entries'].update({3: ['permit', False]}),
        lambda w: w.update(declared_tools='echo'),
        lambda w: w.update(unconfirmed='no'),
    ])
    def test_a_malformed_wire_form_is_refused(self, mutate):
        wire = table_to_wire(_table_for(_state(), declared=['echo']))
        mutate(wire)

        with pytest.raises(ValueError):
            table_from_wire(wire)

    def test_a_non_mapping_wire_form_is_refused(self):
        with pytest.raises(ValueError):
            table_from_wire(['not', 'a', 'table'])

    def test_a_table_failure_is_logged_and_the_file_has_no_table(self, tmp_path, caplog):
        with patch.object(
            constitution_gate, 'build_verdict_table', side_effect=RuntimeError('boom'),
        ), caplog.at_level(logging.ERROR):
            path = _prepared(tmp_path)

        try:
            assert path is not None and os.path.exists(path)
            assert snapshot_verdict_table(path) is None
            assert 'constitution_table' not in _read_file(path)
            assert any('verdict table' in r.getMessage() for r in caplog.records)
        finally:
            remove_governance_snapshot(path)

    def test_an_engine_error_on_one_entry_leaves_no_table(self, tmp_path, caplog):
        with patch('governance.engine.GovernanceEngine.evaluate', side_effect=ValueError('x')), \
                caplog.at_level(logging.ERROR):
            path = _prepared(tmp_path)

        assert path is not None
        assert snapshot_verdict_table(path) is None
        remove_governance_snapshot(path)

    def test_the_mode_is_known_to_the_parent_even_without_a_table(self, tmp_path):
        with patch.object(
            constitution_gate, 'build_verdict_table', side_effect=RuntimeError('boom'),
        ):
            path = _prepared(tmp_path, _state('shadow'))
        try:
            assert snapshot_enforcement_mode(path) == 'shadow'
        finally:
            remove_governance_snapshot(path)

    def test_an_unknown_mode_is_not_handed_on(self, tmp_path):
        path = _prepared(tmp_path, _state('bogus'))
        try:
            assert snapshot_enforcement_mode(path) is None
        finally:
            remove_governance_snapshot(path)

    def test_removing_the_snapshot_forgets_the_table_and_the_mode(self, tmp_path):
        path = _prepared(tmp_path)
        assert snapshot_verdict_table(path) is not None

        remove_governance_snapshot(path)

        assert snapshot_verdict_table(path) is None
        assert snapshot_enforcement_mode(path) is None


# ---------------------------------------------------------------------------
# The child decides from the table
# ---------------------------------------------------------------------------
def _enforcing(
    monkeypatch, tmp_path, path, *, mode='strict', outbox=True, digest=True, bypass='false',
):
    outbox_path = str(tmp_path / 'outbox.jsonl')
    open(outbox_path, 'w').close()
    monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
    monkeypatch.setenv('CITADEL_NODE_ID', 'n0')
    monkeypatch.setenv('CITADEL_ORG_ID', 'org-1')
    monkeypatch.setenv('CITADEL_RUN_ID', 'run-1')
    monkeypatch.setenv('CITADEL_DECLARED_TOOLS', 'echo')
    monkeypatch.setenv('ARBITER_GOVERNANCE_BYPASS', bypass)
    monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_FILE', path)
    if digest:
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_SHA256', snapshot_sha256(path))
    else:
        monkeypatch.delenv('CITADEL_GOVERNANCE_STATE_SHA256', raising=False)
    if outbox:
        monkeypatch.setenv(FINDINGS_OUTBOX_ENV, outbox_path)
    else:
        monkeypatch.delenv(FINDINGS_OUTBOX_ENV, raising=False)
    if mode is None:
        monkeypatch.delenv(CONSTITUTION_MODE_ENV, raising=False)
    else:
        monkeypatch.setenv(CONSTITUTION_MODE_ENV, mode)
    return build_constitution_gate_from_env(_AGENT), outbox_path


def _outbox_lines(path):
    with open(path) as fh:
        text = fh.read()
    return [json.loads(line) for line in text.splitlines() if line.strip()]


class TestChildDecidesFromTheTable:
    def test_a_permitted_tool_proceeds_and_a_refused_tool_is_refused(
        self, monkeypatch, tmp_path,
    ):
        path = _prepared(tmp_path)
        gate, _ = _enforcing(monkeypatch, tmp_path, path)
        try:
            ok = gate.evaluate('echo', 'tu-1', {})
            refused = gate.evaluate('other', 'tu-2', {})
        finally:
            remove_governance_snapshot(path)

        assert (ok.refuse, ok.decision) == (False, ArbitrationDecision.PERMIT)
        assert (refused.refuse, refused.decision) == (True, ArbitrationDecision.DENY)

    def test_the_child_does_not_run_the_engine(self, monkeypatch, tmp_path):
        path = _prepared(tmp_path)
        gate, _ = _enforcing(monkeypatch, tmp_path, path)
        try:
            with patch('governance.engine.GovernanceEngine', side_effect=AssertionError('engine')):
                verdict = gate.evaluate('other', 'tu-2', {})
        finally:
            remove_governance_snapshot(path)

        assert verdict.refuse is True

    def test_the_child_receives_no_reason_text(self, monkeypatch, tmp_path):
        path = _prepared(tmp_path)
        gate, _ = _enforcing(monkeypatch, tmp_path, path)
        try:
            verdict = gate.evaluate('other', 'tu-2', {})
        finally:
            remove_governance_snapshot(path)

        assert verdict.reason == 'constitution_deny'
        assert _RULE_TEXT not in verdict.reason and 'global-constitution' not in verdict.reason

    def test_the_refusal_the_agent_sees_names_no_unit_layer_or_case(
        self, monkeypatch, tmp_path,
    ):
        path = _prepared(tmp_path)
        gate, _ = _enforcing(monkeypatch, tmp_path, path)
        try:
            verdict = gate.evaluate('other', 'tu-2', {})
        finally:
            remove_governance_snapshot(path)

        text = json.dumps(constitution_gate.constitution_denied_result(
            'tu-2', 'other', verdict.reason, verdict.finding_id,
        ))
        assert 'constitutional_review' not in text and 'global-constitution' not in text
        assert verdict.finding_id in text

    def test_the_outbox_line_names_the_call_and_carries_no_decision(
        self, monkeypatch, tmp_path,
    ):
        path = _prepared(tmp_path)
        gate, outbox = _enforcing(monkeypatch, tmp_path, path)
        try:
            verdict = gate.evaluate('other', 'tu-2', {})
        finally:
            remove_governance_snapshot(path)

        (line,) = _outbox_lines(outbox)
        assert set(line) == {
            'kind', 'findingId', 'toolName', 'toolUseId', 'timestamp', 'failure',
        }
        assert line['kind'] == CONSTITUTION_CALL_KIND
        assert (line['toolName'], line['toolUseId'], line['failure']) == ('other', 'tu-2', False)
        assert line['findingId'] == verdict.finding_id

    def test_a_pinned_case_stricter_than_the_call_refuses_the_tool(
        self, monkeypatch, tmp_path,
    ):
        pinned = CaseLawEntry(
            case_id='case-pin',
            pattern={'agent_use_id': 'toolu_pinned', 'target_agent_id': 'tool:echo'},
            resolution=ArbitrationDecision.DENY, encoded_at='x', encoded_by='x',
        )
        path = _prepared(tmp_path, _state(case_law=[pinned]))
        gate, _ = _enforcing(monkeypatch, tmp_path, path)
        try:
            verdict = gate.evaluate('echo', 'toolu_other', {})
        finally:
            remove_governance_snapshot(path)

        assert (verdict.refuse, verdict.decision) == (True, ArbitrationDecision.DENY)

    def test_shadow_mode_lets_a_refused_tool_proceed_and_says_so(
        self, monkeypatch, tmp_path,
    ):
        path = _prepared(tmp_path, _state('shadow'))
        gate, _ = _enforcing(monkeypatch, tmp_path, path, mode='shadow')
        try:
            verdict = gate.evaluate('other', 'tu-2', {})
        finally:
            remove_governance_snapshot(path)

        assert (verdict.refuse, verdict.would_block) == (False, True)

    def test_the_table_is_read_once_per_process(self, monkeypatch, tmp_path):
        path = _prepared(tmp_path)
        gate, _ = _enforcing(monkeypatch, tmp_path, path)
        try:
            with patch.object(
                constitution_gate, '_load_snapshot', wraps=constitution_gate._load_snapshot,
            ) as load:
                gate.evaluate('echo', 'tu-1', {})
                gate.evaluate('other', 'tu-2', {})
        finally:
            remove_governance_snapshot(path)

        assert load.call_count == 1


class TestTheTableCannotBeTrusted:
    def _tamper(self, path):
        with open(path, 'ab') as fh:
            fh.write(b'x')

    def test_a_tampered_file_is_refused_under_strict(self, monkeypatch, tmp_path):
        path = _prepared(tmp_path)
        gate, outbox = _enforcing(monkeypatch, tmp_path, path)
        self._tamper(path)
        try:
            verdict = gate.evaluate('echo', 'tu-1', {})
        finally:
            remove_governance_snapshot(path)

        assert verdict.refuse is True
        assert verdict.reason == 'constitution_table_unavailable'
        (line,) = _outbox_lines(outbox)
        assert line['failure'] is True

    def test_a_tampered_file_follows_the_mode_otherwise(self, monkeypatch, tmp_path):
        path = _prepared(tmp_path, _state('shadow'))
        gate, _ = _enforcing(monkeypatch, tmp_path, path, mode='shadow')
        self._tamper(path)
        try:
            verdict = gate.evaluate('echo', 'tu-1', {})
        finally:
            remove_governance_snapshot(path)

        assert (verdict.refuse, verdict.would_block) == (False, True)

    def test_a_file_rewritten_to_permit_everything_is_refused(
        self, monkeypatch, tmp_path,
    ):
        # The digest is the parent's, kept in memory and handed over in the
        # environment, so a file rewritten to permit everything does not match.
        import pickle
        path = _prepared(tmp_path)
        gate, _ = _enforcing(monkeypatch, tmp_path, path)
        data = _read_file(path)
        data['constitution_table']['defaults']['expansion'] = ['permit', False]
        with open(path, 'wb') as fh:
            fh.write(pickle.dumps(data))
        try:
            verdict = gate.evaluate('other', 'tu-2', {})
        finally:
            remove_governance_snapshot(path)

        assert verdict.refuse is True
        assert verdict.reason == 'constitution_table_unavailable'

    def test_a_missing_table_is_refused_under_strict(self, monkeypatch, tmp_path):
        with patch.object(
            constitution_gate, 'build_verdict_table', side_effect=RuntimeError('boom'),
        ):
            path = _prepared(tmp_path)
        gate, outbox = _enforcing(monkeypatch, tmp_path, path)
        try:
            verdict = gate.evaluate('echo', 'tu-1', {})
        finally:
            remove_governance_snapshot(path)

        assert verdict.refuse is True
        assert verdict.reason == 'constitution_table_unavailable'
        assert _outbox_lines(outbox)[0]['failure'] is True

    def test_a_missing_table_follows_the_mode_otherwise(self, monkeypatch, tmp_path):
        with patch.object(
            constitution_gate, 'build_verdict_table', side_effect=RuntimeError('boom'),
        ):
            path = _prepared(tmp_path, _state('permissive'))
        gate, _ = _enforcing(monkeypatch, tmp_path, path, mode='permissive')
        try:
            verdict = gate.evaluate('echo', 'tu-1', {})
        finally:
            remove_governance_snapshot(path)

        assert (verdict.refuse, verdict.would_block) == (False, True)

    def test_a_missing_digest_is_refused_under_strict(self, monkeypatch, tmp_path):
        path = _prepared(tmp_path)
        gate, _ = _enforcing(monkeypatch, tmp_path, path, digest=False)
        try:
            verdict = gate.evaluate('echo', 'tu-1', {})
        finally:
            remove_governance_snapshot(path)

        assert verdict.refuse is True

    def test_a_table_without_the_default_for_the_tools_scope_is_refused(
        self, monkeypatch, tmp_path,
    ):
        real = constitution_gate.table_to_wire

        def without_default(table):
            wire = real(table)
            wire['defaults'].pop('expansion')
            return wire

        with patch.object(constitution_gate, 'table_to_wire', side_effect=without_default):
            path = _prepared(tmp_path)
        gate, _ = _enforcing(monkeypatch, tmp_path, path)
        try:
            listed = gate.evaluate('echo', 'tu-1', {})
            unlisted = gate.evaluate('never-seen', 'tu-2', {})
        finally:
            remove_governance_snapshot(path)

        assert listed.refuse is True and unlisted.refuse is True

    @pytest.mark.parametrize('mode', [None, '', 'bogus'])
    def test_an_unknown_mode_is_strict(self, monkeypatch, tmp_path, mode):
        path = _prepared(tmp_path, _state('shadow'))
        gate, _ = _enforcing(monkeypatch, tmp_path, path, mode=mode)
        with open(path, 'ab') as fh:
            fh.write(b'x')
        try:
            verdict = gate.evaluate('echo', 'tu-1', {})
        finally:
            remove_governance_snapshot(path)

        assert verdict.refuse is True

    def test_the_bypass_switch_still_lets_an_untrusted_table_proceed(
        self, monkeypatch, tmp_path,
    ):
        path = _prepared(tmp_path)
        gate, _ = _enforcing(monkeypatch, tmp_path, path, bypass='true')
        with open(path, 'ab') as fh:
            fh.write(b'x')
        try:
            verdict = gate.evaluate('echo', 'tu-1', {})
        finally:
            remove_governance_snapshot(path)

        assert verdict.refuse is False

    def test_agent_code_setting_the_bypass_after_build_does_not_lift_a_refusal(
        self, monkeypatch, tmp_path,
    ):
        # CIT-755: the switch is read when the gate is built. Agent code runs in
        # this process and can write os.environ once the gate exists.
        path = _prepared(tmp_path)
        gate, _ = _enforcing(monkeypatch, tmp_path, path)
        monkeypatch.setenv('ARBITER_GOVERNANCE_BYPASS', 'true')
        with open(path, 'ab') as fh:
            fh.write(b'x')
        try:
            verdict = gate.evaluate('echo', 'tu-1', {})
        finally:
            remove_governance_snapshot(path)

        assert verdict.refuse is True

    def test_no_outbox_is_refused_in_every_mode(self, monkeypatch, tmp_path):
        path = _prepared(tmp_path, _state('shadow'))
        gate, _ = _enforcing(monkeypatch, tmp_path, path, mode='shadow', outbox=False)
        try:
            verdict = gate.evaluate('echo', 'tu-1', {})
        finally:
            remove_governance_snapshot(path)

        assert verdict.refuse is True and verdict.audit_write_failed is True

    def test_a_failed_append_is_refused_in_every_mode(self, monkeypatch, tmp_path):
        path = _prepared(tmp_path, _state('shadow'))
        gate, _ = _enforcing(monkeypatch, tmp_path, path, mode='shadow')
        try:
            with patch.object(
                constitution_gate, '_append_line_to_outbox', side_effect=OSError('full'),
            ), patch.object(constitution_gate, '_record_write_refusal'):
                verdict = gate.evaluate('echo', 'tu-1', {})
        finally:
            remove_governance_snapshot(path)

        assert verdict.refuse is True and verdict.audit_write_failed is True


# ---------------------------------------------------------------------------
# The parent writes the findings from its table
# ---------------------------------------------------------------------------
def _call_line(tool, **kw):
    fields = {
        'kind': CONSTITUTION_CALL_KIND, 'findingId': '11111111-1111-4111-8111-111111111111',
        'toolName': tool, 'toolUseId': 'tu-1', 'timestamp': __import__('time').time(),
        'failure': False,
    }
    fields.update(kw)
    return json.dumps(fields) + '\n'


class TestParentAuthorsTheFindings:
    def _table(self):
        return _table_for(_state('strict'), declared=['echo'])

    def test_the_row_is_the_tables_decision_and_reason(self, tmp_path):
        result, write = _drain(tmp_path, [_call_line('other')], self._table())

        (finding,) = [c.args[0] for c in write.call_args_list]
        assert finding.decision == ArbitrationDecision.DENY
        assert finding.reason.startswith('constitutional_review:global-constitution')
        assert finding.target_agent == 'tool:other'
        assert finding.requesting_agent == _AGENT and finding.org_id == 'org-1'
        assert finding.finding_id == '11111111-1111-4111-8111-111111111111'
        assert (result.written, result.failed, result.rejected) == (1, 0, 0)

    def test_a_forged_permit_for_a_refused_tool_yields_the_parents_deny_row(self, tmp_path):
        forged = _call_line(
            'other', decision='permit', reason='scope_match:u-all', scope_evaluated='u-all',
        )

        _, write = _drain(tmp_path, [forged], self._table())

        (finding,) = [c.args[0] for c in write.call_args_list]
        assert finding.decision == ArbitrationDecision.DENY
        assert finding.reason != 'scope_match:u-all'

    @pytest.mark.parametrize('scope', ['u-all', 'worker-tool-dispatch'])
    def test_a_child_authored_constitution_finding_is_rejected(self, tmp_path, scope):
        line = _line(scope_evaluated=scope)

        result, write = _drain(tmp_path, [line], self._table())

        assert write.call_count == 0
        assert (result.rejected, result.failed) == (1, 1)

    @pytest.mark.parametrize('scope', [
        'worker-tool-policy', 'worker-tool-handler', 'worker-tool-approval',
        'tool-target-breaker',
    ])
    def test_findings_of_the_childs_other_gates_are_still_written(self, tmp_path, scope):
        line = _line(scope_evaluated=scope)

        result, write = _drain(tmp_path, [line], self._table())

        assert write.call_count == 1 and result.rejected == 0

    def test_a_call_line_without_a_table_is_rejected(self, tmp_path):
        result, write = _drain(tmp_path, [_call_line('echo')], None)

        assert write.call_count == 0
        assert (result.rejected, result.failed) == (1, 1)
        assert result.permit_failures == ['<rejected>']

    def test_a_failure_line_is_written_as_a_deny_row_with_or_without_a_table(self, tmp_path):
        for table in (self._table(), None):
            _, write = _drain(tmp_path, [_call_line('echo', failure=True)], table)

            (finding,) = [c.args[0] for c in write.call_args_list]
            assert finding.decision == ArbitrationDecision.DENY
            assert finding.reason == 'constitution_table_unavailable'
            assert finding.scope_evaluated == 'worker-tool-dispatch'

    @pytest.mark.parametrize('bad', [
        {'toolName': 7}, {'toolName': None}, {'toolName': 'x' * 5000},
        {'timestamp': 'now'},
    ])
    def test_a_malformed_call_line_is_rejected(self, tmp_path, bad):
        result, write = _drain(tmp_path, [_call_line('echo', **bad)], self._table())

        assert write.call_count == 0 and result.failed == 1

    def test_a_call_line_without_an_identity_is_rejected(self, tmp_path):
        path = tmp_path / 'outbox.jsonl'
        path.write_text(_call_line('echo'))
        write = MagicMock()

        result = drain_findings_outbox(
            str(path), expected_workflow_id='exec-1', write_finding_fn=write,
            verdict_table=self._table(),
        )

        assert write.call_count == 0 and result.failed == 1

    def test_a_failed_permit_write_is_reported_as_unaudited(self, tmp_path):
        path = tmp_path / 'outbox.jsonl'
        path.write_text(_call_line('echo'))
        identity = OutboxIdentity(workflow_id='exec-1', org_id='org-1', agent_id=_AGENT)

        result = drain_findings_outbox(
            str(path), identity=identity, write_finding_fn=MagicMock(side_effect=OSError('x')),
            verdict_table=self._table(),
        )

        assert result.permit_failures == ['11111111-1111-4111-8111-111111111111']


# ---------------------------------------------------------------------------
# The worker wiring
# ---------------------------------------------------------------------------
_ENV = {
    'AGENT_BUCKET_NAME': 'b', 'AWS_DEFAULT_REGION': 'us-east-1',
    'EXECUTIONS_TABLE': 'x',
}


def _index():
    sys.modules.pop('index', None)
    with patch.dict(os.environ, _ENV):
        import index
    return index


class TestWorkerWiring:
    def test_the_snapshot_helper_hands_the_declared_tools_and_run_id_to_the_parent(self):
        index = _index()
        with patch('constitution_gate.prepare_governance_snapshot', return_value='p') as prep:
            index._prepare_governance_snapshot(
                'exec-1', 'org-1', agent_id=_AGENT, node_id='n0',
                declared_tools=['echo'], run_id='run-1',
            )

        kwargs = prep.call_args.kwargs
        assert kwargs['declared_tools'] == ['echo']
        assert kwargs['run_id'] == 'run-1'

    def test_the_drain_helper_passes_the_table_to_the_drain(self, tmp_path):
        index = _index()
        outbox = tmp_path / 'outbox.jsonl'
        outbox.write_text('')
        table = object()
        with patch('constitution_gate.drain_findings_outbox') as drain:
            drain.return_value = constitution_gate.OutboxDrainResult()
            index._drain_governance_outbox(
                str(outbox), 'exec-1', identity=_IDENTITY, verdict_table=table,
            )

        assert drain.call_args.kwargs['verdict_table'] is table

    def test_the_table_accessor_never_raises(self):
        index = _index()

        assert index._governance_verdict_table(None) is None
        assert index._governance_verdict_table('/nonexistent') is None

    def test_the_accessor_returns_the_table_the_parent_built(self, tmp_path):
        index = _index()
        path = prepare_governance_snapshot(
            execution_id='exec-1', agent_id=_AGENT, org_id='org-1',
            load_state_fn=lambda **_kw: _state(),
            execution_lookup_fn=lambda _e: {'executionId': 'exec-1', 'status': 'running'},
            load_policies_fn=lambda _o: None, node_id='n0', directory=str(tmp_path),
            declared_tools=['echo'], run_id='run-1',
        )
        try:
            assert index._governance_verdict_table(path) is snapshot_verdict_table(path)
            assert index._governance_verdict_table(path) is not None
        finally:
            remove_governance_snapshot(path)


class TestModeWiring:
    def test_the_mode_accessor_returns_the_mode_the_parent_loaded(self, tmp_path):
        index = _index()
        path = _prepared(tmp_path, _state('shadow'))
        try:
            assert index._governance_constitution_mode(path) == 'shadow'
        finally:
            remove_governance_snapshot(path)

    def test_the_mode_accessor_never_raises(self):
        index = _index()

        assert index._governance_constitution_mode(None) is None
        assert index._governance_constitution_mode('/nonexistent') is None

    def test_the_mode_reaches_the_childs_environment(self):
        from worker_governance import build_subprocess_env

        env = build_subprocess_env({}, constitution_mode='shadow')

        assert env[CONSTITUTION_MODE_ENV] == 'shadow'

    @pytest.mark.parametrize('mode', [None, '', 'bogus', 7])
    def test_a_mode_the_parent_does_not_know_is_not_set(self, mode):
        from worker_governance import build_subprocess_env

        env = build_subprocess_env({}, constitution_mode=mode)

        assert CONSTITUTION_MODE_ENV not in env

    def test_the_parent_hands_the_mode_to_the_node_dispatch(self):
        with open(os.path.join(_WORKER_DIR, 'index.py')) as fh:
            source = fh.read()

        assert 'constitution_mode=_governance_constitution_mode(' in source


class TestMetricContract:
    def test_names_match_the_shared_contract(self):
        from common import metrics_constants as mc
        import emf_metrics

        assert mc.GOVERNANCE_METRIC_NAMESPACE == 'Citadel/Governance'
        assert mc.METRIC_CONSTITUTION_TABLE_MISMATCH == 'ConstitutionTableMismatch'
        assert emf_metrics.GOVERNANCE_METRIC_NAMESPACE == mc.GOVERNANCE_METRIC_NAMESPACE
        assert emf_metrics.METRIC_CONSTITUTION_TABLE_MISMATCH == (
            mc.METRIC_CONSTITUTION_TABLE_MISMATCH
        )

    def test_emit_count_uses_the_given_namespace(self):
        import emf_metrics
        lines = []

        emf_metrics.emit_count(
            'X', 1, dimensions={'A': 'b'}, namespace='Citadel/Governance',
            print_fn=lines.append,
        )

        assert json.loads(lines[0])['_aws']['CloudWatchMetrics'][0]['Namespace'] == (
            'Citadel/Governance'
        )

    def test_emit_count_keeps_the_default_namespace(self):
        import emf_metrics
        from common import metrics_constants as mc
        lines = []

        emf_metrics.emit_count('X', 1, print_fn=lines.append)

        assert json.loads(lines[0])['_aws']['CloudWatchMetrics'][0]['Namespace'] == (
            mc.METRIC_NAMESPACE
        )
