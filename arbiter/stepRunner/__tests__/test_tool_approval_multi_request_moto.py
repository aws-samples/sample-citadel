"""CIT-031 commit 1 — step-runner half of the parked tool approval flow (moto).

Real DynamoDB expressions, so an alias or path mistake fails here the way it
would in the table.

* ``approvalRequests[node]`` records EVERY pending call of the park, not one;
* approving the request stores each pending call under
  ``nodeResults.<node>.toolApprovals`` in the same fenced write that flips the
  node to pending, so the re-dispatch can pass the approved calls;
* two gated tools A and B in one node converge in two approvals with no
  ping-pong (A's approval survives B's park);
* a duplicate approve or a duplicate park event is a no-op;
* the awaiting event's ``calls`` are sanitised before they are persisted.
"""
from __future__ import annotations

import os
import sys
from unittest.mock import MagicMock

import boto3
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip('moto not installed', allow_module_level=True)

import executor  # noqa: E402
import index as step_runner_index  # noqa: E402
from common.approval_requests import AWAITING_APPROVAL  # noqa: E402

EXEC_TABLE = 'citadel-executions-tool-approvals-moto'
ORG = 'org-1'
DECIDER = 'alice'
EXEC_ID = 'exec-1'
KA = 'a' * 64
KB = 'b' * 64
HASH = 'c' * 64


def _call(key, name, tu='tu-1'):
    return {
        'callKey': key, 'toolName': name, 'argsHash': HASH,
        'idempotencyKey': f'{EXEC_ID}#n0#{name}#{tu}', 'toolUseId': tu,
    }


@pytest.fixture
def table(monkeypatch):
    with mock_aws():
        resource = boto3.Session(region_name='us-east-1').resource('dynamodb')
        t = resource.create_table(
            TableName=EXEC_TABLE,
            KeySchema=[{'AttributeName': 'executionId', 'KeyType': 'HASH'}],
            AttributeDefinitions=[{'AttributeName': 'executionId', 'AttributeType': 'S'}],
            BillingMode='PAY_PER_REQUEST',
        )
        monkeypatch.setattr(executor, '_executions_table', t)
        monkeypatch.setattr(executor, 'events', MagicMock())
        monkeypatch.setattr(executor, 'schedule_frontier', MagicMock())
        monkeypatch.setattr(executor, '_load_workflow_for_execution', lambda _e: {'nodes': []})
        t.put_item(Item={
            'executionId': EXEC_ID, 'workflowId': 'wf1', 'orgId': ORG, 'status': 'running',
            'nodeResults': {'n0': {'nodeId': 'n0', 'status': 'running', 'agentId': 'agentA'}},
        })
        yield t


def _row(t):
    return t.get_item(Key={'executionId': EXEC_ID}, ConsistentRead=True)['Item']


def _park(calls, **kw):
    executor.handle_node_awaiting_approval(
        execution_id=EXEC_ID, node_id='n0', request_type='tool_approval',
        tool_name=calls[0]['toolName'] if calls else '',
        reason='require_approval', idempotency_key=calls[0]['idempotencyKey'] if calls else '',
        calls=calls, **kw,
    )


def _approve(t, decider=DECIDER):
    token = _row(t)['approvalRequests']['n0']['resumeToken']
    return executor.approve_execution(EXEC_ID, 'n0', token, decider, ORG)


def _set_running(t):
    """Stand-in for invoke_node's conditional pending -> running flip."""
    t.update_item(
        Key={'executionId': EXEC_ID},
        UpdateExpression='SET nodeResults.n0.#s = :r',
        ExpressionAttributeNames={'#s': 'status'},
        ExpressionAttributeValues={':r': 'running'},
    )


class TestParkRecordsEveryPendingCall:
    def test_record_lists_all_pending_calls(self, table):
        _park([_call(KA, 'tool_a'), _call(KB, 'tool_b', 'tu-2')])
        record = _row(table)['approvalRequests']['n0']
        assert [c['callKey'] for c in record['metadata']['calls']] == [KA, KB]
        assert [c['toolName'] for c in record['metadata']['calls']] == ['tool_a', 'tool_b']

    def test_first_call_stays_in_the_legacy_metadata_fields(self, table):
        """The resolver and UI read metadata.toolName/idempotencyKey."""
        _park([_call(KA, 'tool_a'), _call(KB, 'tool_b', 'tu-2')])
        meta = _row(table)['approvalRequests']['n0']['metadata']
        assert meta['toolName'] == 'tool_a'
        assert meta['idempotencyKey'] == f'{EXEC_ID}#n0#tool_a#tu-1'

    def test_node_is_parked(self, table):
        _park([_call(KA, 'tool_a')])
        assert _row(table)['nodeResults']['n0']['status'] == AWAITING_APPROVAL

    def test_event_without_calls_still_parks_as_before(self, table):
        executor.handle_node_awaiting_approval(
            execution_id=EXEC_ID, node_id='n0', tool_name='legacy',
            idempotency_key='k',
        )
        record = _row(table)['approvalRequests']['n0']
        assert record['metadata']['toolName'] == 'legacy'
        assert record['metadata']['calls'] == []

    def test_malformed_calls_are_sanitised_before_persisting(self, table):
        bad = [_call(KA, 'tool_a'), {'callKey': 'zz', 'toolName': 'x'}, 'junk', None]
        _park(bad)
        calls = _row(table)['approvalRequests']['n0']['metadata']['calls']
        assert [c['callKey'] for c in calls] == [KA]

    def test_duplicate_park_event_is_a_noop(self, table):
        _park([_call(KA, 'tool_a')])
        first = _row(table)['approvalRequests']['n0']['resumeToken']
        _park([_call(KA, 'tool_a')])
        assert _row(table)['approvalRequests']['n0']['resumeToken'] == first


class TestFirstParkCreatesTheApprovalRequestsMap:
    """Nothing creates ``approvalRequests`` at execution start, so the first
    tool-approval park used to fail with a DynamoDB ValidationException."""

    def test_first_park_on_a_row_without_the_map_succeeds(self, table):
        assert 'approvalRequests' not in _row(table)
        _park([_call(KA, 'tool_a')])
        assert _row(table)['nodeResults']['n0']['status'] == AWAITING_APPROVAL

    def test_existing_requests_of_other_nodes_are_preserved(self, table):
        table.update_item(
            Key={'executionId': EXEC_ID},
            UpdateExpression='SET approvalRequests = :m, nodeResults.n1 = :n',
            ExpressionAttributeValues={
                ':m': {'n1': {'decision': None, 'resumeToken': 't1'}},
                ':n': {'nodeId': 'n1', 'status': AWAITING_APPROVAL},
            },
        )
        _park([_call(KA, 'tool_a')])
        requests = _row(table)['approvalRequests']
        assert requests['n1']['resumeToken'] == 't1'
        assert 'n0' in requests

    def test_map_present_costs_one_write(self, table, monkeypatch):
        table.update_item(
            Key={'executionId': EXEC_ID},
            UpdateExpression='SET approvalRequests = :m',
            ExpressionAttributeValues={':m': {}},
        )
        writes = []
        real = table.update_item
        monkeypatch.setattr(executor, '_executions_table', MagicMock(
            update_item=lambda **kw: (writes.append(1), real(**kw))[1],
            get_item=table.get_item,
        ))
        _park([_call(KA, 'tool_a')])
        assert len(writes) == 1


class TestApproveStoresToolApprovals:
    def test_every_pending_call_is_stored_under_the_node(self, table):
        _park([_call(KA, 'tool_a'), _call(KB, 'tool_b', 'tu-2')])
        assert _approve(table) is True
        row = _row(table)
        approvals = row['nodeResults']['n0']['toolApprovals']
        assert set(approvals) == {KA, KB}
        assert approvals[KA]['decidedBy'] == DECIDER
        assert approvals[KA]['toolName'] == 'tool_a'
        assert row['nodeResults']['n0']['status'] == 'pending'

    def test_storage_and_flip_are_one_write(self, table, monkeypatch):
        """A crash between two writes would resume without the approval (and
        re-park) or store an approval for a node still parked."""
        _park([_call(KA, 'tool_a')])
        calls = []
        real = table.update_item

        def spy(**kw):
            calls.append(kw['UpdateExpression'])
            return real(**kw)

        monkeypatch.setattr(executor, '_executions_table', MagicMock(
            update_item=spy, get_item=table.get_item,
        ))
        _approve(table)
        flips = [c for c in calls if 'toolApprovals' in c]
        assert len(flips) == 1
        assert 'pending' in flips[0] or ':pending' in flips[0]

    def test_second_approve_is_a_noop_and_keeps_the_stored_approvals(self, table):
        _park([_call(KA, 'tool_a')])
        token = _row(table)['approvalRequests']['n0']['resumeToken']
        assert executor.approve_execution(EXEC_ID, 'n0', token, DECIDER, ORG) is True
        before = _row(table)['nodeResults']['n0']['toolApprovals']
        assert executor.approve_execution(EXEC_ID, 'n0', token, DECIDER, ORG) is False
        assert _row(table)['nodeResults']['n0']['toolApprovals'] == before

    def test_wrong_token_stores_nothing(self, table):
        _park([_call(KA, 'tool_a')])
        assert executor.approve_execution(EXEC_ID, 'n0', 'wrong', DECIDER, ORG) is False
        assert 'toolApprovals' not in _row(table)['nodeResults']['n0']
        assert _row(table)['nodeResults']['n0']['status'] == AWAITING_APPROVAL

    def test_wrong_org_stores_nothing(self, table):
        _park([_call(KA, 'tool_a')])
        token = _row(table)['approvalRequests']['n0']['resumeToken']
        assert executor.approve_execution(EXEC_ID, 'n0', token, DECIDER, 'org-other') is False
        assert 'toolApprovals' not in _row(table)['nodeResults']['n0']

    def test_a_request_without_calls_approves_as_before(self, table):
        executor.handle_node_awaiting_approval(execution_id=EXEC_ID, node_id='n0')
        assert _approve(table) is True
        assert 'toolApprovals' not in _row(table)['nodeResults']['n0']

    def test_deny_stores_no_approvals(self, table):
        _park([_call(KA, 'tool_a')])
        token = _row(table)['approvalRequests']['n0']['resumeToken']
        executor.deny_execution(EXEC_ID, 'n0', token, DECIDER, ORG, 'no')
        assert 'toolApprovals' not in _row(table)['nodeResults']['n0']


class TestNoPingPongBetweenTwoGatedTools:
    def test_a_approval_survives_b_park_and_both_end_up_approved(self, table):
        # round 1: A parks, is approved, node re-dispatched
        _park([_call(KA, 'tool_a')])
        assert _approve(table)
        assert set(_row(table)['nodeResults']['n0']['toolApprovals']) == {KA}
        _set_running(table)

        # round 2: the re-run passes A (worker side) and parks B. The B park
        # replaces the single approvalRequests slot, but A's approval lives in
        # toolApprovals and must be untouched.
        _park([_call(KB, 'tool_b', 'tu-2')])
        row = _row(table)
        assert [c['callKey'] for c in row['approvalRequests']['n0']['metadata']['calls']] == [KB]
        assert set(row['nodeResults']['n0']['toolApprovals']) == {KA}
        assert row['nodeResults']['n0']['status'] == AWAITING_APPROVAL

        # approving B accumulates, never replaces
        assert _approve(table)
        approvals = _row(table)['nodeResults']['n0']['toolApprovals']
        assert set(approvals) == {KA, KB}

    def test_old_approval_metadata_is_not_rewritten_by_a_later_round(self, table):
        _park([_call(KA, 'tool_a')])
        _approve(table)
        decided_at_a = _row(table)['nodeResults']['n0']['toolApprovals'][KA]['decidedAt']
        _set_running(table)
        _park([_call(KB, 'tool_b', 'tu-2')])
        _approve(table)
        assert _row(table)['nodeResults']['n0']['toolApprovals'][KA]['decidedAt'] == decided_at_a


class TestEventRouting:
    def test_index_forwards_calls_from_the_event_detail(self, monkeypatch):
        seen = {}
        monkeypatch.setattr(
            step_runner_index, 'handle_node_awaiting_approval',
            lambda **kw: seen.update(kw),
        )
        event = {
            'detail-type': 'workflow.node.awaiting_approval',
            'detail': {
                'executionId': EXEC_ID, 'nodeId': 'n0', 'toolName': 'tool_a',
                'reason': 'r', 'idempotencyKey': 'k',
                'calls': [_call(KA, 'tool_a')],
            },
        }
        step_runner_index.handler(event, None)
        assert seen['calls'] == [_call(KA, 'tool_a')]
        assert seen['execution_id'] == EXEC_ID


class TestReApprovalClearsConsumption:
    """CIT-606 (Continuum 2026-12-04): an approved call is single-use, and a
    re-approval of the same call lets it run exactly once more."""

    def _consume(self, t, key):
        t.update_item(
            Key={'executionId': EXEC_ID},
            UpdateExpression='SET nodeResults.n0.toolApprovals.#k.consumedAt = :n',
            ExpressionAttributeNames={'#k': key},
            ExpressionAttributeValues={':n': '2026-12-04T10:30:00Z'},
        )

    def test_reapproving_a_consumed_call_removes_consumed_at(self, table):
        _park([_call(KA, 'tool_a')])
        assert _approve(table)
        self._consume(table, KA)
        _set_running(table)

        _park([_call(KA, 'tool_a', 'tu-2')])
        assert _approve(table)

        entry = _row(table)['nodeResults']['n0']['toolApprovals'][KA]
        assert 'consumedAt' not in entry

    def test_reapproval_records_the_new_decision(self, table):
        _park([_call(KA, 'tool_a')])
        assert _approve(table)
        first_decided_at = _row(table)['nodeResults']['n0']['toolApprovals'][KA]['decidedAt']
        self._consume(table, KA)
        _set_running(table)

        _park([_call(KA, 'tool_a', 'tu-2')])
        assert _approve(table)

        entry = _row(table)['nodeResults']['n0']['toolApprovals'][KA]
        assert entry['decidedAt'] >= first_decided_at
        assert entry['decidedBy'] == DECIDER

    def test_other_consumed_grants_are_rearmed_for_the_replayed_turn(self, table):
        _park([_call(KA, 'tool_a'), _call(KB, 'tool_b', 'tu-2')])
        assert _approve(table)
        self._consume(table, KA)
        self._consume(table, KB)
        _set_running(table)

        _park([_call(KA, 'tool_a', 'tu-3')])
        assert _approve(table)

        approvals = _row(table)['nodeResults']['n0']['toolApprovals']
        assert 'consumedAt' not in approvals[KA]
        assert 'consumedAt' not in approvals[KB]
        assert approvals[KB]['toolName'] == 'tool_b'
        # CIT-808: the sibling keeps its own decision; the re-arm is recorded
        # beside it, stamped with the approval that triggered it.
        assert approvals[KB]['rearmedAt'] == approvals[KA]['decidedAt']

    def test_approving_a_call_that_was_never_consumed_keeps_the_original_entry(self, table):
        _park([_call(KA, 'tool_a')])
        assert _approve(table)
        original = _row(table)['nodeResults']['n0']['toolApprovals'][KA]
        _set_running(table)

        _park([_call(KA, 'tool_a', 'tu-2')])
        assert _approve(table)

        assert _row(table)['nodeResults']['n0']['toolApprovals'][KA] == original


class TestRearmKeepsTheOriginalApproval:
    """CIT-808: approving one call re-arms the consumed siblings of the node, and
    the re-arm must not rewrite who approved them or hide that it happened."""

    def _two_rounds(self, t):
        """alice approves X(KA), it runs (consumed); Y(KB) parks; bob approves Y."""
        _park([_call(KA, 'tool_a')])
        assert _approve(t, 'alice')
        t.update_item(
            Key={'executionId': EXEC_ID},
            UpdateExpression='SET nodeResults.n0.toolApprovals.#k.consumedAt = :n',
            ExpressionAttributeNames={'#k': KA},
            ExpressionAttributeValues={':n': '2026-12-04T10:30:00Z'},
        )
        _set_running(t)
        _park([_call(KB, 'tool_b', 'tu-2')])
        assert _approve(t, 'bob')

    def test_a_rearmed_sibling_keeps_the_first_approver(self, table):
        self._two_rounds(table)
        entry = _row(table)['nodeResults']['n0']['toolApprovals'][KA]
        assert entry['decidedBy'] == 'alice'

    def test_a_rearmed_sibling_names_who_rearmed_it(self, table):
        self._two_rounds(table)
        approvals = _row(table)['nodeResults']['n0']['toolApprovals']
        assert approvals[KA]['rearmedBy'] == 'bob'
        assert approvals[KA]['rearmedAt'] == approvals[KB]['decidedAt']
        assert 'consumedAt' not in approvals[KA]

    def test_the_call_the_approver_decided_is_attributed_to_them(self, table):
        self._two_rounds(table)
        entry = _row(table)['nodeResults']['n0']['toolApprovals'][KB]
        assert entry['decidedBy'] == 'bob'
        assert 'rearmedBy' not in entry

    def test_the_request_lists_the_rearmed_call(self, table):
        self._two_rounds(table)
        record = _row(table)['approvalRequests']['n0']
        assert [c['callKey'] for c in record['rearmedCalls']] == [KA]
        assert record['rearmedCalls'][0]['toolName'] == 'tool_a'
        assert record['rearmedCalls'][0]['decidedBy'] == 'alice'

    def test_a_sibling_that_was_never_consumed_is_not_rearmed_or_listed(self, table):
        _park([_call(KA, 'tool_a')])
        assert _approve(table, 'alice')
        original = _row(table)['nodeResults']['n0']['toolApprovals'][KA]
        _set_running(table)
        _park([_call(KB, 'tool_b', 'tu-2')])
        assert _approve(table, 'bob')

        row = _row(table)
        assert row['nodeResults']['n0']['toolApprovals'][KA] == original
        assert 'rearmedCalls' not in row['approvalRequests']['n0']

    def test_a_call_re_approved_by_a_human_is_attributed_to_that_human(self, table):
        _park([_call(KA, 'tool_a')])
        assert _approve(table, 'alice')
        table.update_item(
            Key={'executionId': EXEC_ID},
            UpdateExpression='SET nodeResults.n0.toolApprovals.#k.consumedAt = :n',
            ExpressionAttributeNames={'#k': KA},
            ExpressionAttributeValues={':n': '2026-12-04T10:30:00Z'},
        )
        _set_running(table)
        _park([_call(KA, 'tool_a', 'tu-3')])
        assert _approve(table, 'bob')

        row = _row(table)
        entry = row['nodeResults']['n0']['toolApprovals'][KA]
        assert entry['decidedBy'] == 'bob'
        assert 'rearmedBy' not in entry
        assert 'rearmedCalls' not in row['approvalRequests']['n0']
