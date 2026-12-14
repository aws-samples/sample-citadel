"""CIT-606 (Continuum 2026-12-04) — a parked tool approval is single-use (moto).

The worker parent consumes each node-scope approval with a conditional
``UpdateItem`` BEFORE the agent child may run the approved call:

* the first read consumes the grant and hands the key to the child;
* a second read of the same grant returns nothing, so the call parks again;
* a re-approval (``consumedAt`` removed, fresh ``decidedAt``) allows one more use;
* a lost race or any write error fails closed (the call is not approved);
* execution-scope grants keep their reusable semantics.
"""
from __future__ import annotations

import json
import os
import sys

import boto3
import pytest
from botocore.exceptions import ClientError

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip('moto not installed', allow_module_level=True)

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

from common.approval_requests import tool_scope_key  # noqa: E402

TABLE = 'citadel-executions-single-use-moto'
EXEC_ID = 'exec-1'
NODE = 'n0'
KA = 'a' * 64
KB = 'b' * 64


def _entry(decided_at='2026-12-04T10:00:00Z', **extra):
    return {
        'decidedBy': 'alice', 'decidedAt': decided_at,
        'toolName': 'write_db', 'argsHash': 'c' * 64, **extra,
    }


@pytest.fixture
def env(monkeypatch):
    monkeypatch.setenv('EXECUTIONS_TABLE', TABLE)
    monkeypatch.setenv('AWS_DEFAULT_REGION', 'us-east-1')
    with mock_aws():
        resource = boto3.Session(region_name='us-east-1').resource('dynamodb')
        table = resource.create_table(
            TableName=TABLE,
            KeySchema=[{'AttributeName': 'executionId', 'KeyType': 'HASH'}],
            AttributeDefinitions=[{'AttributeName': 'executionId', 'AttributeType': 'S'}],
            BillingMode='PAY_PER_REQUEST',
        )
        table.put_item(Item={
            'executionId': EXEC_ID, 'status': 'running',
            'nodeResults': {NODE: {
                'nodeId': NODE, 'status': 'running',
                'toolApprovals': {KA: _entry()},
            }},
        })
        sys.modules.pop('index', None)
        import index

        index._CONSUMED_TOOL_APPROVALS.clear()
        monkeypatch.setattr(index, '_get_dynamodb', lambda: resource)
        yield index, table
        index._CONSUMED_TOOL_APPROVALS.clear()


def _approvals(table):
    row = table.get_item(Key={'executionId': EXEC_ID}, ConsistentRead=True)['Item']
    return row['nodeResults'][NODE]['toolApprovals']


class TestFirstUseConsumes:
    def test_first_read_returns_the_key_and_stamps_consumed_at(self, env):
        index, table = env

        assert index._read_approved_tool_calls(EXEC_ID, NODE) == [KA]
        assert _approvals(table)[KA]['consumedAt']

    def test_consume_keeps_the_original_decision_metadata(self, env):
        index, table = env
        index._read_approved_tool_calls(EXEC_ID, NODE)

        assert _approvals(table)[KA]['decidedBy'] == 'alice'
        assert _approvals(table)[KA]['decidedAt'] == '2026-12-04T10:00:00Z'


class TestSecondUseParksAgain:
    def test_second_read_returns_nothing_so_the_call_parks(self, env):
        index, _ = env
        assert index._read_approved_tool_calls(EXEC_ID, NODE) == [KA]

        assert index._read_approved_tool_calls(EXEC_ID, NODE) == []

    def test_other_unconsumed_grants_are_still_returned(self, env):
        index, table = env
        table.update_item(
            Key={'executionId': EXEC_ID},
            UpdateExpression='SET nodeResults.n0.toolApprovals.#k = :e',
            ExpressionAttributeNames={'#k': KB},
            ExpressionAttributeValues={':e': _entry('2026-12-04T11:00:00Z')},
        )
        assert set(index._read_approved_tool_calls(EXEC_ID, NODE)) == {KA, KB}

        assert index._read_approved_tool_calls(EXEC_ID, NODE) == []


class TestReApprovalAllowsOneMoreUse:
    def _reapprove(self, table, decided_at):
        table.update_item(
            Key={'executionId': EXEC_ID},
            UpdateExpression='SET nodeResults.n0.toolApprovals.#k = :e',
            ExpressionAttributeNames={'#k': KA},
            ExpressionAttributeValues={':e': _entry(decided_at)},
        )

    def test_reapproved_grant_runs_exactly_once_more(self, env):
        index, table = env
        assert index._read_approved_tool_calls(EXEC_ID, NODE) == [KA]
        assert index._read_approved_tool_calls(EXEC_ID, NODE) == []

        self._reapprove(table, '2026-12-04T12:00:00Z')

        assert index._read_approved_tool_calls(EXEC_ID, NODE) == [KA]
        assert index._read_approved_tool_calls(EXEC_ID, NODE) == []

    def test_in_process_memo_blocks_a_grant_whose_decision_did_not_change(self, env):
        index, table = env
        assert index._read_approved_tool_calls(EXEC_ID, NODE) == [KA]
        # consumedAt wiped without a new decision (same decidedAt): still refused
        self._reapprove(table, '2026-12-04T10:00:00Z')

        assert index._read_approved_tool_calls(EXEC_ID, NODE) == []


class TestFailsClosed:
    def test_a_write_error_leaves_the_call_unapproved(self, env, monkeypatch):
        index, table = env
        real_resource = index._get_dynamodb()

        class _FailingTable:
            def __init__(self, inner):
                self._inner = inner

            def get_item(self, **kw):
                return self._inner.get_item(**kw)

            def update_item(self, **kw):
                raise ClientError(
                    {'Error': {'Code': 'ProvisionedThroughputExceededException', 'Message': 'x'}},
                    'UpdateItem',
                )

        class _Resource:
            def Table(self, name):  # noqa: N802 — boto3 API shape
                return _FailingTable(real_resource.Table(name))

        monkeypatch.setattr(index, '_get_dynamodb', lambda: _Resource())

        assert index._read_approved_tool_calls(EXEC_ID, NODE) == []
        assert 'consumedAt' not in _approvals(table)[KA]

    def test_losing_the_race_to_another_dispatch_leaves_the_call_unapproved(self, env, monkeypatch):
        index, table = env
        real_resource = index._get_dynamodb()

        class _RacingTable:
            def __init__(self, inner):
                self._inner = inner

            def get_item(self, **kw):
                item = self._inner.get_item(**kw)
                # Another dispatch consumes the grant after our read.
                self._inner.update_item(
                    Key={'executionId': EXEC_ID},
                    UpdateExpression='SET nodeResults.n0.toolApprovals.#k.consumedAt = :n',
                    ExpressionAttributeNames={'#k': KA},
                    ExpressionAttributeValues={':n': '2026-12-04T10:30:00Z'},
                )
                return item

            def update_item(self, **kw):
                return self._inner.update_item(**kw)

        class _Resource:
            def Table(self, name):  # noqa: N802 — boto3 API shape
                return _RacingTable(real_resource.Table(name))

        monkeypatch.setattr(index, '_get_dynamodb', lambda: _Resource())

        assert index._read_approved_tool_calls(EXEC_ID, NODE) == []
        assert _approvals(table)[KA]['consumedAt'] == '2026-12-04T10:30:00Z'

    def test_a_refusal_is_logged_with_its_reason(self, env, capsys):
        index, _ = env
        index._read_approved_tool_calls(EXEC_ID, NODE)
        capsys.readouterr()

        index._read_approved_tool_calls(EXEC_ID, NODE)

        logged = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith('{')]
        refusals = [e for e in logged if e.get('action') == 'tool_approval_not_granted']
        assert refusals and refusals[0]['reason'] == 'already_consumed'
        assert refusals[0]['callKey'] == KA


class TestExecutionScopeGrantsStayReusable:
    def test_the_tool_scope_key_is_returned_on_every_read(self, env):
        index, table = env
        scope_key = tool_scope_key('write_db')
        table.update_item(
            Key={'executionId': EXEC_ID},
            UpdateExpression='SET toolApprovalsExecution = :m',
            ExpressionAttributeValues={':m': {scope_key: {'decidedBy': 'alice', 'toolName': 'write_db'}}},
        )

        first = index._read_approved_tool_calls(EXEC_ID, NODE)
        second = index._read_approved_tool_calls(EXEC_ID, NODE)

        assert scope_key in first and scope_key in second
        assert KA in first and KA not in second


class TestTwoGatedCallsInOneTurn:
    def test_rearming_a_consumed_sibling_lets_the_replayed_turn_finish(self, env):
        index, table = env
        # Round 2: A is consumed and runs, then B parks.
        assert index._read_approved_tool_calls(EXEC_ID, NODE) == [KA]
        # Approving B re-arms the consumed sibling A (executor.approve_execution)
        # and writes B. CIT-808: A keeps its first decision and gains the
        # rearmedBy / rearmedAt of the approval that re-armed it.
        entries = {
            KA: _entry(rearmedBy='bob', rearmedAt='2026-12-04T12:00:00Z'),
            KB: _entry('2026-12-04T12:00:00Z', decidedBy='bob'),
        }
        for key, entry in entries.items():
            table.update_item(
                Key={'executionId': EXEC_ID},
                UpdateExpression='SET nodeResults.n0.toolApprovals.#k = :e',
                ExpressionAttributeNames={'#k': key},
                ExpressionAttributeValues={':e': entry},
            )

        # Round 3 replays the turn: both gated calls pass.
        assert set(index._read_approved_tool_calls(EXEC_ID, NODE)) == {KA, KB}
        # A later re-run of the node still parks.
        assert index._read_approved_tool_calls(EXEC_ID, NODE) == []
