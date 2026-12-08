"""CIT-664 PR 1: the parent computes a per-tool constitution verdict table and
compares each in-child constitution decision with it, in shadow.

The table is built before the spawn from the same engine and inputs the child
uses. The child's decision still governs; the drain compares the child's
findings with the table and reports a difference as one metric and one log
line. These tests pin three things:

* the table equals the in-child decision (property test over generated state,
  on the real snapshot file, with the child built the way the worker builds it);
* a forced difference emits exactly one metric and one log line that carry no
  rule text and no arguments;
* a failure while computing the table is logged and changes nothing else.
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
    ConstitutionGate,
    OutboxIdentity,
    build_constitution_gate_from_env,
    drain_findings_outbox,
    prepare_governance_snapshot,
    remove_governance_snapshot,
    snapshot_sha256,
    snapshot_verdict_table,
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
    layer_id='global-constitution', layer_type='global',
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
            layer_id='trace', layer_type='global',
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


def _child_for(scenario, path, mp):
    from worker_governance import declared_tool_identifiers
    mp.setenv('CITADEL_EXECUTION_ID', 'exec-1')
    mp.setenv('CITADEL_NODE_ID', scenario['node'])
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
    child = build_constitution_gate_from_env(_AGENT)
    child._write_finding_fn = MagicMock()
    child._findings_outbox = None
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
        child = _child_for(scenario, path, mp)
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
# The comparison, in the drain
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


def _emf(capsys):
    return [
        json.loads(line) for line in capsys.readouterr().out.splitlines()
        if '"_aws"' in line and 'ConstitutionTableMismatch' in line
    ]


class TestShadowComparison:
    def _table(self):
        return _table_for(_state('strict'), declared=['echo', 'shell'])

    def test_agreeing_decisions_emit_nothing(self, tmp_path, capsys, caplog):
        with caplog.at_level(logging.DEBUG):
            result, write = _drain(tmp_path, [_line()], self._table())

        assert result.written == 1
        assert _emf(capsys) == []
        assert not [r for r in caplog.records if 'verdict table' in r.getMessage()]

    def test_a_forced_mismatch_emits_exactly_one_metric_and_one_log_line(
        self, tmp_path, capsys, caplog,
    ):
        child_denies = _line(
            decision=ArbitrationDecision.DENY, reason=f'constitutional_review:{_RULE_TEXT}',
        )

        with caplog.at_level(logging.DEBUG):
            result, write = _drain(tmp_path, [child_denies], self._table())

        emf = _emf(capsys)
        assert len(emf) == 1
        doc = emf[0]
        metric = doc['_aws']['CloudWatchMetrics'][0]
        assert metric['Namespace'] == 'Citadel/Governance'
        assert metric['Metrics'] == [{'Name': 'ConstitutionTableMismatch', 'Unit': 'Count'}]
        assert doc['ConstitutionTableMismatch'] == 1
        assert sorted(metric['Dimensions'][0]) == ['Direction', 'Mode']
        assert doc['Mode'] == 'strict'
        assert doc['Direction'] == 'child_stricter'
        lines = [r for r in caplog.records if 'verdict table' in r.getMessage()]
        assert len(lines) == 1
        message = lines[0].getMessage()
        assert 'echo' in message
        assert 'permit' in message and 'deny' in message

    def test_the_log_line_and_the_metric_carry_no_rule_text_or_arguments(
        self, tmp_path, capsys, caplog,
    ):
        child_denies = _line(
            decision=ArbitrationDecision.DENY, reason=f'constitutional_review:{_RULE_TEXT}',
        )

        with caplog.at_level(logging.DEBUG):
            _drain(tmp_path, [child_denies], self._table())

        out = capsys.readouterr().out
        logged = ' '.join(r.getMessage() for r in caplog.records)
        assert _RULE_TEXT not in out
        assert _RULE_TEXT not in logged
        assert 'u-all' not in logged

    def test_the_table_being_stricter_is_labelled(self, tmp_path, capsys):
        # The tool is out of the declared scope for the table; the child says permit.
        child_permits = _line(target_agent='tool:other')

        _drain(tmp_path, [child_permits], self._table())

        assert _emf(capsys)[0]['Direction'] == 'table_stricter'

    def test_each_mismatching_line_counts_once(self, tmp_path, capsys):
        lines = [
            _line(decision=ArbitrationDecision.DENY),
            _line(decision=ArbitrationDecision.DENY, target_agent='tool:shell'),
            _line(),
        ]

        _drain(tmp_path, lines, self._table())

        assert len(_emf(capsys)) == 2

    @pytest.mark.parametrize('scope', [
        'worker-tool-policy', 'worker-tool-handler', 'worker-tool-approval',
        'tool-target-breaker',
    ])
    def test_findings_from_other_gates_are_not_compared(self, tmp_path, capsys, scope):
        line = _line(decision=ArbitrationDecision.DENY, scope_evaluated=scope)

        result, _ = _drain(tmp_path, [line], self._table())

        assert result.written == 1
        assert _emf(capsys) == []

    def test_the_default_dispatch_scope_is_compared(self, tmp_path, capsys):
        line = _line(
            decision=ArbitrationDecision.DENY, scope_evaluated='worker-tool-dispatch',
        )

        _drain(tmp_path, [line], self._table())

        assert len(_emf(capsys)) == 1

    def test_a_finding_whose_target_is_not_a_tool_is_not_compared(self, tmp_path, capsys):
        line = _line(decision=ArbitrationDecision.DENY, target_agent='agent-b')

        _drain(tmp_path, [line], self._table())

        assert _emf(capsys) == []

    def test_a_forged_line_that_the_drain_rejects_is_not_compared(self, tmp_path, capsys):
        line = _line(decision=ArbitrationDecision.DENY, org_id='org-victim')

        result, _ = _drain(tmp_path, [line], self._table())

        assert result.rejected == 1
        assert _emf(capsys) == []

    def test_without_a_table_the_drain_is_unchanged(self, tmp_path, capsys):
        result, write = _drain(
            tmp_path, [_line(decision=ArbitrationDecision.DENY)], None,
        )

        assert result.written == 1
        assert write.call_count == 1
        assert _emf(capsys) == []

    def test_a_mismatch_does_not_change_what_is_written_or_counted(self, tmp_path):
        with_table, write_a = _drain(
            tmp_path, [_line(decision=ArbitrationDecision.DENY)], self._table(),
        )
        without, write_b = _drain(
            tmp_path, [_line(decision=ArbitrationDecision.DENY)], None,
        )

        assert (with_table.written, with_table.failed, with_table.permit_failures) == (
            without.written, without.failed, without.permit_failures,
        )

    def test_a_telemetry_failure_never_alters_the_drain(self, tmp_path):
        with patch('emf_metrics.emit_count', side_effect=RuntimeError('emf down')):
            result, write = _drain(
                tmp_path, [_line(decision=ArbitrationDecision.DENY)], self._table(),
            )

        assert result.written == 1
        assert result.failed == 0

    def test_a_comparison_failure_never_alters_the_drain(self, tmp_path):
        broken = MagicMock()
        broken.entry_for.side_effect = RuntimeError('bad table')

        result, write = _drain(tmp_path, [_line()], broken)

        assert result.written == 1
        assert result.failed == 0

    def test_an_unknown_mode_is_a_bounded_dimension_value(self, tmp_path, capsys):
        table = _table_for(_state('weird-mode'), declared=['echo'])

        _drain(tmp_path, [_line(decision=ArbitrationDecision.DENY)], table)

        assert _emf(capsys)[0]['Mode'] == 'unknown'

    def test_a_forged_tool_name_cannot_split_the_log_line(self, tmp_path, caplog):
        line = _line(target_agent='tool:echo\nFORGED-LINE')

        with caplog.at_level(logging.DEBUG):
            _drain(tmp_path, [line], self._table())

        messages = [r.getMessage() for r in caplog.records if 'verdict table' in r.getMessage()]
        assert len(messages) == 1
        assert '\n' not in messages[0]


# ---------------------------------------------------------------------------
# Failure leaves today's behaviour unchanged
# ---------------------------------------------------------------------------
class TestShadowNeverBlocks:
    def _prepare(self, tmp_path):
        return prepare_governance_snapshot(
            execution_id='exec-1', agent_id=_AGENT, org_id='org-1',
            load_state_fn=lambda **_kw: _state(),
            execution_lookup_fn=lambda _e: {'executionId': 'exec-1', 'status': 'running'},
            load_policies_fn=lambda _o: None, node_id='n0', directory=str(tmp_path),
            declared_tools=['echo'], run_id='run-1',
        )

    def test_a_table_failure_is_logged_and_the_snapshot_is_still_written(
        self, tmp_path, caplog,
    ):
        with patch.object(
            constitution_gate, 'build_verdict_table', side_effect=RuntimeError('boom'),
        ), caplog.at_level(logging.ERROR):
            path = self._prepare(tmp_path)

        assert path is not None and os.path.exists(path)
        assert snapshot_verdict_table(path) is None
        assert snapshot_sha256(path)
        assert any('verdict table' in r.getMessage() for r in caplog.records)
        remove_governance_snapshot(path)

    def test_the_snapshot_digest_is_the_same_with_and_without_the_table(self, tmp_path):
        with patch.object(
            constitution_gate, 'build_verdict_table', side_effect=RuntimeError('boom'),
        ):
            without = self._prepare(tmp_path)
        digest_without = snapshot_sha256(without)
        remove_governance_snapshot(without)
        with_table = self._prepare(tmp_path)
        try:
            assert snapshot_verdict_table(with_table) is not None
            assert snapshot_sha256(with_table) == digest_without
        finally:
            remove_governance_snapshot(with_table)

    def test_an_engine_error_on_one_entry_leaves_no_table(self, tmp_path, caplog):
        with patch('governance.engine.GovernanceEngine.evaluate', side_effect=ValueError('x')), \
                caplog.at_level(logging.ERROR):
            path = self._prepare(tmp_path)

        assert path is not None
        assert snapshot_verdict_table(path) is None
        remove_governance_snapshot(path)

    def test_removing_the_snapshot_forgets_the_table(self, tmp_path):
        path = self._prepare(tmp_path)
        assert snapshot_verdict_table(path) is not None

        remove_governance_snapshot(path)

        assert snapshot_verdict_table(path) is None

    def test_the_file_the_child_reads_does_not_carry_the_table(self, tmp_path):
        import pickle
        path = self._prepare(tmp_path)
        try:
            data = pickle.loads(open(path, 'rb').read())
        finally:
            remove_governance_snapshot(path)

        assert set(data) == {'state', 'execution', 'org_id'}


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
