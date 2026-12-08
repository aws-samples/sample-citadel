"""CIT-701: 'skipped' and 'unreachable' node-status writes are guarded.

``_evaluate_and_persist_skips`` used to write both statuses with an
unconditional ``SET nodeResults.<node>.status``. Every other execution write
carries ``_status_guard``. A skip evaluated after a cancel, or aimed at a node
another path already completed, therefore overwrote that row.

Each write now carries (a) the not-terminal execution guard and (b) a node
condition: the node's status is absent, ``pending``, or already the value being
written (so a re-run of edge evaluation stays idempotent). A refused write is a
logged no-op (``skip_write_dropped``), never an exception, and the local
``node_results`` view is not changed for it.

These tests run against moto, which evaluates real ConditionExpressions.
"""
import copy
import json
import os
import sys

import boto3
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip('moto not installed', allow_module_level=True)

import executor  # noqa: E402

EXEC_TABLE = 'citadel-executions-skip-guard-moto'
EXEC_ID = 'ex-skip'

# router -> (cond) a -> b -> c ; router -> keep. 'a' is the false branch, 'b'
# and 'c' are reachable only through 'a'.
NODES = [{'id': n} for n in ('router', 'a', 'b', 'c', 'keep')]
EDGES = [
    {
        'id': 'e-cond',
        'source': 'router',
        'target': 'a',
        'condition': {'field': 'route', 'operator': 'equals', 'value': 'never'},
    },
    {'id': 'e-ab', 'source': 'a', 'target': 'b'},
    {'id': 'e-bc', 'source': 'b', 'target': 'c'},
    {'id': 'e-keep', 'source': 'router', 'target': 'keep'},
]
OUTPUT = {'route': 'other'}


@pytest.fixture
def table(monkeypatch):
    with mock_aws():
        resource = boto3.Session(region_name='us-east-1').resource('dynamodb')
        tbl = resource.create_table(
            TableName=EXEC_TABLE,
            KeySchema=[{'AttributeName': 'executionId', 'KeyType': 'HASH'}],
            AttributeDefinitions=[{'AttributeName': 'executionId', 'AttributeType': 'S'}],
            BillingMode='PAY_PER_REQUEST',
        )
        monkeypatch.setattr(executor, '_executions_table', tbl)
        yield tbl


def _node_results(**overrides):
    base = {
        'router': {'status': 'completed', 'output': OUTPUT},
        'a': {'status': 'pending'},
        'b': {'status': 'pending'},
        'c': {'status': 'pending'},
        'keep': {'status': 'pending'},
    }
    base.update(overrides)
    return base


def _seed(table, *, status='running', node_results=None):
    table.put_item(Item={
        'executionId': EXEC_ID,
        'status': status,
        'nodeResults': node_results if node_results is not None else _node_results(),
    })


def _row(table):
    return table.get_item(Key={'executionId': EXEC_ID})['Item']


def _statuses(table):
    return {k: v['status'] for k, v in _row(table)['nodeResults'].items()}


def _run(table, node_results=None):
    """Run edge evaluation with the same local view the handler would hold."""
    local = copy.deepcopy(node_results if node_results is not None else _row(table)['nodeResults'])
    executor._evaluate_and_persist_skips(EXEC_ID, 'router', OUTPUT, EDGES, local, NODES)
    return local


def _events(capsys, action):
    out = capsys.readouterr().out
    found = []
    for line in out.splitlines():
        try:
            payload = json.loads(line)
        except ValueError:
            continue
        if payload.get('action') == action:
            found.append(payload)
    return found


class TestHappyPathKeepsWorking:
    def test_running_execution_skips_target_and_marks_downstream_unreachable(self, table):
        _seed(table)
        local = _run(table)
        assert _statuses(table) == {
            'router': 'completed', 'a': 'skipped', 'b': 'unreachable',
            'c': 'unreachable', 'keep': 'pending',
        }
        assert local['a']['status'] == 'skipped'
        assert local['b']['status'] == 'unreachable'

    def test_rerun_after_skip_is_idempotent_and_repairs_missing_unreachable(self, table):
        # A crash after the skip write but before the unreachable writes.
        _seed(table, node_results=_node_results(a={'status': 'skipped'}))
        _run(table)
        assert _statuses(table)['a'] == 'skipped'
        assert _statuses(table)['b'] == 'unreachable'
        assert _statuses(table)['c'] == 'unreachable'

    def test_target_with_no_status_attribute_is_skipped(self, table):
        _seed(table, node_results=_node_results(a={'agentId': 'x'}))
        _run(table)
        assert _statuses(table)['a'] == 'skipped'
        assert _row(table)['nodeResults']['a']['agentId'] == 'x'


class TestSkipOnTerminalExecution:
    @pytest.mark.parametrize('terminal', ['cancelled', 'completed', 'failed'])
    def test_skip_on_terminal_execution_leaves_the_row_unchanged(self, table, terminal):
        _seed(table, status=terminal)
        before = _row(table)
        _run(table)
        assert _row(table) == before

    def test_unreachable_write_refused_when_execution_cancelled_after_skip(self, table, monkeypatch):
        # The cancel lands between the skip write and the unreachable writes.
        _seed(table)
        real_update = table.update_item
        calls = {'n': 0}

        def cancel_after_first(**kwargs):
            result = real_update(**kwargs)
            calls['n'] += 1
            if calls['n'] == 1:
                real_update(
                    Key={'executionId': EXEC_ID},
                    UpdateExpression='SET #s = :c',
                    ExpressionAttributeNames={'#s': 'status'},
                    ExpressionAttributeValues={':c': 'cancelled'},
                )
            return result

        monkeypatch.setattr(table, 'update_item', cancel_after_first)
        _run(table)
        row = _row(table)
        assert row['status'] == 'cancelled'
        assert row['nodeResults']['a']['status'] == 'skipped'
        assert row['nodeResults']['b']['status'] == 'pending'
        assert row['nodeResults']['c']['status'] == 'pending'

    def test_refused_write_is_logged_and_does_not_raise(self, table, capsys):
        _seed(table, status='cancelled')
        _run(table)
        dropped = _events(capsys, 'skip_write_dropped')
        assert dropped
        assert dropped[0]['executionId'] == EXEC_ID
        assert dropped[0]['nodeId'] == 'a'
        assert dropped[0]['status'] == 'skipped'

    def test_local_view_is_not_changed_for_a_refused_write(self, table):
        _seed(table, status='cancelled')
        local = _run(table)
        assert local['a']['status'] == 'pending'
        assert local['b']['status'] == 'pending'


class TestSkipOnNonPendingTarget:
    @pytest.mark.parametrize('node_status', ['completed', 'failed', 'running', 'awaiting_approval'])
    def test_skip_does_not_overwrite_a_target_another_path_advanced(self, table, node_status):
        _seed(table, node_results=_node_results(a={'status': node_status, 'output': {'k': 'v'}}))
        _run(table)
        assert _row(table)['nodeResults']['a'] == {'status': node_status, 'output': {'k': 'v'}}

    def test_completed_target_row_is_unchanged_end_to_end(self, table):
        _seed(table, node_results=_node_results(a={'status': 'completed', 'output': {'k': 'v'}}))
        before = _row(table)
        _run(table)
        after = _row(table)
        assert after['nodeResults']['a'] == before['nodeResults']['a']
        assert after['status'] == 'running'

    def test_refused_target_does_not_start_unreachable_propagation(self, table):
        # 'a' stays completed, so 'b' and 'c' must not be marked unreachable.
        _seed(table, node_results=_node_results(a={'status': 'completed'}))
        _run(table)
        assert _statuses(table)['b'] == 'pending'
        assert _statuses(table)['c'] == 'pending'

    def test_unreachable_does_not_overwrite_a_completed_downstream_node(self, table):
        _seed(table, node_results=_node_results(b={'status': 'completed', 'output': {'x': 1}}))
        _run(table)
        row = _row(table)['nodeResults']
        assert row['a']['status'] == 'skipped'
        assert row['b'] == {'status': 'completed', 'output': {'x': 1}}
        assert row['c']['status'] == 'unreachable'

    def test_refused_unreachable_write_is_logged_with_its_status(self, table, capsys):
        _seed(table, node_results=_node_results(b={'status': 'completed'}))
        _run(table)
        dropped = _events(capsys, 'skip_write_dropped')
        assert [(e['nodeId'], e['status']) for e in dropped] == [('b', 'unreachable')]
