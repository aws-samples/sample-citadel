"""CIT-031 commit 2 — policy metadata on the park record and execution-scope
approvals (moto, real DynamoDB expressions).

* the park record carries the policy id, risk class and the strictest
  ``approverRole`` of the held calls, and ``expiresAt`` from the shortest
  ``timeoutSeconds`` (the timeout watchdog already expires on it);
* approving a call whose policy has ``cache: execution`` also stores
  ``toolApprovalsExecution.<tool scope key>`` on the execution row, in the
  same fenced write that flips the node, so a later node's call to that tool
  does not park again;
* a ``cache: call`` approval writes no execution-level entry.
"""

from __future__ import annotations

import os
import sys
from datetime import datetime, timezone
from unittest.mock import MagicMock

import boto3
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip('moto not installed', allow_module_level=True)

import executor  # noqa: E402
from common import approval_requests as ar  # noqa: E402

EXEC_TABLE = 'citadel-executions-policy-moto'
ORG = 'org-1'
DECIDER = 'alice'
EXEC_ID = 'exec-1'
KA = 'a' * 64
KB = 'b' * 64
HASH = 'c' * 64


def _call(key, name, tu='tu-1', **policy):
    return {
        'callKey': key,
        'toolName': name,
        'argsHash': HASH,
        'idempotencyKey': f'{EXEC_ID}#n0#{name}#{tu}',
        'toolUseId': tu,
        **policy,
    }


@pytest.fixture
def table(monkeypatch):
    with mock_aws():
        resource = boto3.Session(region_name='us-east-1').resource('dynamodb')
        t = resource.create_table(
            TableName=EXEC_TABLE,
            KeySchema=[{'AttributeName': 'executionId', 'KeyType': 'HASH'}],
            AttributeDefinitions=[
                {'AttributeName': 'executionId', 'AttributeType': 'S'}
            ],
            BillingMode='PAY_PER_REQUEST',
        )
        monkeypatch.setattr(executor, '_executions_table', t)
        monkeypatch.setattr(executor, 'events', MagicMock())
        monkeypatch.setattr(executor, 'schedule_frontier', MagicMock())
        monkeypatch.setattr(
            executor, '_load_workflow_for_execution', lambda _e: {'nodes': []}
        )
        t.put_item(
            Item={
                'executionId': EXEC_ID,
                'workflowId': 'wf1',
                'orgId': ORG,
                'status': 'running',
                'nodeResults': {
                    'n0': {'nodeId': 'n0', 'status': 'running', 'agentId': 'agentA'},
                    'n1': {'nodeId': 'n1', 'status': 'pending', 'agentId': 'agentB'},
                },
            }
        )
        yield t


def _row(t):
    return t.get_item(Key={'executionId': EXEC_ID}, ConsistentRead=True)['Item']


def _park(calls, node='n0'):
    executor.handle_node_awaiting_approval(
        execution_id=EXEC_ID,
        node_id=node,
        request_type='tool_approval',
        tool_name=calls[0]['toolName'],
        reason='require_approval',
        idempotency_key=calls[0]['idempotencyKey'],
        calls=calls,
    )


def _approve(t, node='n0'):
    token = _row(t)['approvalRequests'][node]['resumeToken']
    return executor.approve_execution(EXEC_ID, node, token, DECIDER, ORG)


class TestParkRecordCarriesThePolicy:
    def test_metadata_has_policy_id_risk_class_and_role(self, table):
        _park(
            [
                _call(
                    KA,
                    'shell',
                    policyId='p-9',
                    policyVersion=2,
                    riskClass='critical',
                    approverRole='admin',
                    cacheScope='call',
                )
            ]
        )
        meta = _row(table)['approvalRequests']['n0']['metadata']
        assert meta['policyId'] == 'p-9'
        assert meta['riskClass'] == 'critical'
        assert meta['approverRole'] == 'admin'

    def test_the_strictest_role_of_the_held_calls_is_stamped(self, table):
        _park(
            [
                _call(KA, 'a', approverRole='architect'),
                _call(KB, 'b', 'tu-2', approverRole='admin'),
            ]
        )
        assert (
            _row(table)['approvalRequests']['n0']['metadata']['approverRole'] == 'admin'
        )

    def test_a_call_without_policy_data_gets_the_default_role_and_no_expiry(
        self, table
    ):
        _park([_call(KA, 'a')])
        record = _row(table)['approvalRequests']['n0']
        assert record['metadata']['approverRole'] == 'architect'
        assert record['expiresAt'] is None
        assert 'policyId' not in record['metadata']

    def test_expires_at_is_requested_at_plus_the_shortest_timeout(self, table):
        _park(
            [
                _call(KA, 'a', timeoutSeconds=900),
                _call(KB, 'b', 'tu-2', timeoutSeconds=120),
            ]
        )
        record = _row(table)['approvalRequests']['n0']
        requested = datetime.fromisoformat(record['requestedAt'])
        expires = datetime.fromisoformat(record['expiresAt'])
        assert (expires - requested).total_seconds() == pytest.approx(120, abs=2)
        assert expires.tzinfo is not None and expires > datetime.now(timezone.utc)


class TestExecutionScopeApproval:
    def test_execution_scope_writes_the_tool_key_on_the_execution_row(self, table):
        _park([_call(KA, 'write_db', cacheScope='execution', policyId='p-1')])
        assert _approve(table) is True
        row = _row(table)
        entry = row[ar.EXECUTION_TOOL_APPROVALS_ATTR][ar.tool_scope_key('write_db')]
        assert entry['decidedBy'] == DECIDER
        assert entry['toolName'] == 'write_db'
        assert entry['policyId'] == 'p-1'
        assert (
            KA in row['nodeResults']['n0']['toolApprovals']
        )  # the call itself, as before

    def test_call_scope_writes_no_execution_entry(self, table):
        _park([_call(KA, 'write_db', cacheScope='call')])
        _approve(table)
        assert ar.EXECUTION_TOOL_APPROVALS_ATTR not in _row(table)

    def test_a_call_without_a_scope_is_call_scope(self, table):
        _park([_call(KA, 'write_db')])
        _approve(table)
        assert ar.EXECUTION_TOOL_APPROVALS_ATTR not in _row(table)

    def test_the_execution_entry_and_the_flip_are_one_write(self, table, monkeypatch):
        _park([_call(KA, 'write_db', cacheScope='execution')])
        writes = []
        real = table.update_item

        def spy(**kw):
            writes.append(kw['UpdateExpression'])
            return real(**kw)

        monkeypatch.setattr(
            executor,
            '_executions_table',
            MagicMock(
                update_item=spy,
                get_item=table.get_item,
            ),
        )
        _approve(table)
        assert (
            len(
                [
                    w
                    for w in writes
                    if ar.EXECUTION_TOOL_APPROVALS_ATTR in w
                    or '#toolApprovalsExec' in w
                ]
            )
            == 1
        )

    def test_a_second_node_keeps_the_first_nodes_execution_entry(self, table):
        _park([_call(KA, 'tool_a', cacheScope='execution')], node='n0')
        _approve(table, node='n0')
        table.update_item(
            Key={'executionId': EXEC_ID},
            UpdateExpression='SET nodeResults.n1.#s = :r',
            ExpressionAttributeNames={'#s': 'status'},
            ExpressionAttributeValues={':r': 'running'},
        )
        _park([_call(KB, 'tool_b', 'tu-2', cacheScope='execution')], node='n1')
        _approve(table, node='n1')
        keys = set(_row(table)[ar.EXECUTION_TOOL_APPROVALS_ATTR])
        assert keys == {ar.tool_scope_key('tool_a'), ar.tool_scope_key('tool_b')}

    def test_a_wrong_token_stores_nothing(self, table):
        _park([_call(KA, 'write_db', cacheScope='execution')])
        assert executor.approve_execution(EXEC_ID, 'n0', 'wrong', DECIDER, ORG) is False
        assert ar.EXECUTION_TOOL_APPROVALS_ATTR not in _row(table)

    def test_deny_stores_nothing(self, table):
        _park([_call(KA, 'write_db', cacheScope='execution')])
        token = _row(table)['approvalRequests']['n0']['resumeToken']
        executor.deny_execution(EXEC_ID, 'n0', token, DECIDER, ORG, 'no')
        assert ar.EXECUTION_TOOL_APPROVALS_ATTR not in _row(table)

    def test_a_repeat_approve_is_a_noop(self, table):
        _park([_call(KA, 'write_db', cacheScope='execution')])
        token = _row(table)['approvalRequests']['n0']['resumeToken']
        assert executor.approve_execution(EXEC_ID, 'n0', token, DECIDER, ORG) is True
        before = _row(table)[ar.EXECUTION_TOOL_APPROVALS_ATTR]
        assert executor.approve_execution(EXEC_ID, 'n0', token, DECIDER, ORG) is False
        assert _row(table)[ar.EXECUTION_TOOL_APPROVALS_ATTR] == before
