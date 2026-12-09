"""CIT-739: condition evaluation never raises on node output.

``json.loads`` raises ``ValueError`` (not ``JSONDecodeError``) for an integer
literal over 4,300 digits and ``RecursionError`` for deeply nested input.
Both must count as an unresolvable field, like any other unparseable output,
so the edge settles (condition false, branch skipped) instead of the
step runner and the watchdog failing on the same stored output every time.
"""

import json
import os
import sys
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

import executor
from condition import (
    diagnose_resolution_failure,
    evaluate_condition,
    resolve_field_path,
)

BIG_INT = '9' * 4301          # one digit over the interpreter limit
LIMIT_INT = '9' * 4300        # exactly at the limit: still parses

EQ = {'field': 'response.a', 'operator': 'equals', 'value': 1}
EXISTS = {'field': 'response.a', 'operator': 'exists', 'value': None}


def _raise_recursion(*_a, **_k):
    raise RecursionError('maximum recursion depth exceeded')


# Each case is (name, node output, path). All of them make json.loads raise
# ValueError (integer digit limit) while the path walk needs the parse.
OVERSIZED_INT_OUTPUTS = [
    ('bare_digits_response', {'response': BIG_INT}, 'response.a'),
    ('digits_inside_object', {'response': '{"a": ' + BIG_INT + '}'}, 'response.a'),
    ('digits_inside_object_result_prefix',
     {'response': '{"a": ' + BIG_INT + '}'}, 'result.a'),
    ('intermediate_string_non_envelope',
     {'result': BIG_INT, 'extra': 1}, 'result.a'),
    ('intermediate_string_envelope_extra_usage',
     {'response': BIG_INT, 'usage': []}, 'response.a'),
]


class TestOversizedIntegerLiteral:
    @pytest.mark.parametrize('name,output,path', OVERSIZED_INT_OUTPUTS,
                             ids=[c[0] for c in OVERSIZED_INT_OUTPUTS])
    def test_resolve_field_path_returns_none(self, name, output, path):
        assert resolve_field_path(output, path) is None

    @pytest.mark.parametrize('name,output,path', OVERSIZED_INT_OUTPUTS,
                             ids=[c[0] for c in OVERSIZED_INT_OUTPUTS])
    def test_evaluate_condition_returns_false(self, name, output, path):
        for op in ('equals', 'contains', 'greaterThan', 'lessThan', 'exists'):
            cond = {'field': path, 'operator': op, 'value': 1}
            assert evaluate_condition(cond, output) is False

    def test_not_equals_is_true_for_unresolvable_field(self):
        # Same as any unparseable output: actual is None, so notEquals holds.
        cond = {'field': 'response.a', 'operator': 'notEquals', 'value': 1}
        assert evaluate_condition(cond, {'response': BIG_INT}) is True

    def test_equals_null_is_true_for_unresolvable_field(self):
        # None == None, the same as for a missing field.
        cond = {'field': 'response.a', 'operator': 'equals', 'value': None}
        assert evaluate_condition(cond, {'response': BIG_INT}) is True
        assert evaluate_condition(cond, {'other': 1}) is True

    @pytest.mark.parametrize('name,output,path', OVERSIZED_INT_OUTPUTS,
                             ids=[c[0] for c in OVERSIZED_INT_OUTPUTS])
    def test_diagnose_reports_output_not_json_or_field_missing(self, name, output, path):
        assert diagnose_resolution_failure(output, path) in (
            'output_not_json', 'field_missing')

    def test_diagnose_reports_output_not_json_for_bare_digits(self):
        assert diagnose_resolution_failure(
            {'response': BIG_INT}, 'response.a') == 'output_not_json'

    def test_diagnose_reports_output_not_json_for_intermediate_string(self):
        assert diagnose_resolution_failure(
            {'result': BIG_INT, 'extra': 1}, 'result.a') == 'output_not_json'

    def test_limit_boundary_still_parses_as_before(self):
        # 4,300 digits still parses to an int, so the field resolves to it and
        # the operators see the value.
        output = {'response': '{"a": ' + LIMIT_INT + '}'}
        assert resolve_field_path(output, 'response.a') == int(LIMIT_INT)
        cond = {'field': 'response.a', 'operator': 'greaterThan', 'value': 1}
        assert evaluate_condition(cond, output) is True
        assert evaluate_condition(EXISTS, output) is True


class TestRecursionError:
    """Deep nesting raises RecursionError on some stacks; mocked so the test
    does not depend on the interpreter's C-stack size."""

    OUTPUT = {'response': '[' * 70000 + ']' * 70000}

    def test_resolve_field_path_returns_none(self):
        with patch('json.loads', side_effect=_raise_recursion):
            assert resolve_field_path(self.OUTPUT, 'response.a') is None

    def test_evaluate_condition_returns_false(self):
        with patch('json.loads', side_effect=_raise_recursion):
            assert evaluate_condition(EQ, self.OUTPUT) is False

    def test_diagnose_reports_output_not_json(self):
        with patch('json.loads', side_effect=_raise_recursion):
            assert diagnose_resolution_failure(
                self.OUTPUT, 'response.a') == 'output_not_json'

    def test_recursion_error_on_intermediate_string_in_non_envelope(self):
        output = {'result': '[[[', 'extra': 1}
        with patch('json.loads', side_effect=_raise_recursion):
            assert resolve_field_path(output, 'result.a') is None
            assert diagnose_resolution_failure(output, 'result.a') == 'output_not_json'


class TestExistingFailuresUnchanged:
    def test_malformed_json_still_unresolvable(self):
        assert resolve_field_path({'response': '{not json'}, 'response.a') is None

    def test_valid_json_still_resolves(self):
        out = {'response': json.dumps({'a': 1})}
        assert evaluate_condition(EQ, out) is True


def _table():
    return MagicMock()


def _events(capsys):
    events = []
    for line in capsys.readouterr().out.splitlines():
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            # Intentional: stdout also carries plain-text lines (prints, tracebacks)
            # that are not structured log events; only JSON lines are collected.
            continue
    return events


def _edge(field='response.a'):
    return [{
        'id': 'e1', 'source': 'r', 'target': 'a',
        'condition': {'field': field, 'operator': 'equals', 'value': 1},
    }]


class TestExecutorEdgeEvaluation:
    def test_oversized_int_output_skips_false_branch_and_logs_reason(self, capsys):
        node_results = {'r': {'status': 'completed'}, 'a': {'status': 'pending'}}
        with patch.object(executor, '_executions_table', _table()):
            executor._evaluate_and_persist_skips(
                'exec-1', 'r', {'response': BIG_INT}, _edge(), node_results)
        ce = [e for e in _events(capsys) if e.get('action') == 'condition_evaluated']
        assert len(ce) == 1
        assert ce[0]['matched'] is False
        assert ce[0]['reason'] == 'output_not_json'
        assert node_results['a']['status'] == 'skipped'

    def test_recursion_error_output_skips_false_branch(self, capsys):
        node_results = {'r': {'status': 'completed'}, 'a': {'status': 'pending'}}
        with patch.object(executor, '_executions_table', _table()), \
                patch('json.loads', side_effect=_raise_recursion):
            executor._evaluate_and_persist_skips(
                'exec-1', 'r', {'response': '[' * 70000}, _edge(), node_results)
        ce = [e for e in _events(capsys) if e.get('action') == 'condition_evaluated']
        assert ce[0]['reason'] == 'output_not_json'
        assert node_results['a']['status'] == 'skipped'

    def test_reconcile_completed_edges_does_not_raise(self, capsys):
        workflow = {'definition': {
            'nodes': [{'id': 'r'}, {'id': 'a'}],
            'edges': _edge(),
        }}
        execution = {
            'executionId': 'exec-1',
            'nodeResults': {
                'r': {'status': 'completed', 'output': {'response': BIG_INT}},
                'a': {'status': 'pending'},
            },
        }
        with patch.object(executor, '_executions_table', _table()):
            executor._reconcile_completed_edges(execution, workflow)
        assert execution['nodeResults']['a']['status'] == 'skipped'
        ce = [e for e in _events(capsys) if e.get('action') == 'condition_evaluated']
        assert ce and ce[0]['reason'] == 'output_not_json'


_REAL_DUMPS = json.dumps


def _dumps_overflowing_on_lists(obj, *args, **kwargs):
    """Stand-in for json.dumps that overflows the stack on a nested list.

    The real overflow needs about 58,000 nesting levels and depends on the
    stack size, so the test simulates it: any payload value that is a list
    raises RecursionError, as the C encoder does for a deep one.
    """
    if isinstance(obj, dict) and any(isinstance(v, list) for v in obj.values()):
        raise RecursionError('Stack overflow while encoding a JSON object')
    return _REAL_DUMPS(obj, *args, **kwargs)


NESTED_LIST_OUTPUT = {'response': '{"a": [[1]]}'}


class TestLogEventSurvivesDeepValue:
    """json.loads accepts a deep list that json.dumps then cannot encode."""

    def test_log_event_bounds_a_value_json_dumps_cannot_encode(self, capsys):
        with patch('json.dumps', side_effect=_dumps_overflowing_on_lists):
            executor._log_event('condition_evaluated', executionId='x', actual=[[1]])
        events = _events(capsys)
        assert len(events) == 1
        assert events[0]['action'] == 'condition_evaluated'
        assert events[0]['executionId'] == 'x'
        assert events[0]['actual'] == '<list>'

    def test_evaluate_and_persist_skips_skips_target_and_logs(self, capsys):
        node_results = {'r': {'status': 'completed'}, 'a': {'status': 'pending'}}
        with patch.object(executor, '_executions_table', _table()), \
                patch('json.dumps', side_effect=_dumps_overflowing_on_lists):
            executor._evaluate_and_persist_skips(
                'exec-1', 'r', NESTED_LIST_OUTPUT, _edge(), node_results)
        ce = [e for e in _events(capsys) if e.get('action') == 'condition_evaluated']
        assert len(ce) == 1
        assert ce[0]['matched'] is False
        assert node_results['a']['status'] == 'skipped'

    def test_reconcile_completed_edges_skips_target_and_logs(self, capsys):
        workflow = {'definition': {
            'nodes': [{'id': 'r'}, {'id': 'a'}],
            'edges': _edge(),
        }}
        execution = {
            'executionId': 'exec-1',
            'nodeResults': {
                'r': {'status': 'completed', 'output': NESTED_LIST_OUTPUT},
                'a': {'status': 'pending'},
            },
        }
        with patch.object(executor, '_executions_table', _table()), \
                patch('json.dumps', side_effect=_dumps_overflowing_on_lists):
            executor._reconcile_completed_edges(execution, workflow)
        assert execution['nodeResults']['a']['status'] == 'skipped'
        ce = [e for e in _events(capsys) if e.get('action') == 'condition_evaluated']
        assert len(ce) == 1


digit_bracket_runs = st.one_of(
    st.text(max_size=50),
    st.integers(min_value=4290, max_value=4320).map(lambda n: '9' * n),
    st.integers(min_value=4290, max_value=4320).map(
        lambda n: '{"a": ' + '9' * n + '}'),
    st.integers(min_value=1, max_value=3000).map(lambda n: '[' * n + ']' * n),
)


class TestNeverRaises:
    @given(response=digit_bracket_runs,
           operator=st.sampled_from(
               ['equals', 'notEquals', 'contains', 'greaterThan', 'lessThan', 'exists']))
    @settings(max_examples=100, deadline=None)
    def test_evaluate_condition_returns_bool_for_any_response(self, response, operator):
        cond = {'field': 'response.a', 'operator': operator, 'value': 1}
        output = {'response': response}
        assert isinstance(evaluate_condition(cond, output), bool)
        resolve_field_path(output, 'result.a')
        assert diagnose_resolution_failure(output, 'result.a') in (
            'output_not_json', 'field_missing')
