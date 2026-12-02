"""Terminal execution states are absorbing, and decision writes are conditioned.

Continuum findings 01a22962c92271, 01a22962c94f73, 01a22962c9607b,
01a22e89531372 and 01a22e8952fb75.

* ``completed``, ``failed`` and ``cancelled`` never change again. A late node
  completion (or a duplicate delivery) for a terminal execution is dropped with
  one structured log line and dispatches nothing. Every execution-level status
  write carries a ConditionExpression, so a stale read cannot resurrect a
  terminal execution either.
* The execution-scoped approve, deny and pause writes, and the cancel write,
  decided on an earlier read and wrote with no condition. Each now carries a
  ConditionExpression on the undecided or non-terminal state, and a lost race is
  a refusal (``False`` / no-op plus a log line), never an exception.
* An author's ``retryableErrors`` cannot re-dispatch a node an approver denied.

These tests run against moto, which evaluates real ConditionExpressions, so a
condition that is missing, malformed, or uses an unused alias fails here. The
FakeTable stand-ins used elsewhere do not validate expressions.
"""
import copy
import json
import os
import sys
from unittest.mock import MagicMock, patch

import boto3
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip('moto not installed', allow_module_level=True)

import executor  # noqa: E402
from common.approval_requests import (  # noqa: E402
    AWAITING_APPROVAL,
    EXECUTION_SENTINEL,
    build_approval_request,
)

EXEC_TABLE = 'citadel-executions-terminal-moto'
TERMINAL = ('completed', 'failed', 'cancelled')
TOKEN = 'tok-123'
ORG = 'org-1'

DEFINITION = {
    'nodes': [
        {'id': 'a', 'agentId': 'agent-a', 'data': {}},
        {'id': 'b', 'agentId': 'agent-b', 'data': {}},
    ],
    'edges': [{'id': 'e1', 'source': 'a', 'target': 'b'}],
}


@pytest.fixture(autouse=True)
def _clean_env():
    saved = {
        k: os.environ.pop(k, None)
        for k in ('WORKER_QUEUE_URL', 'AGENT_CONFIG_TABLE', 'RELEASE_DISPATCH_ENVIRONMENT')
    }
    os.environ['WORKER_QUEUE_URL'] = 'https://sqs.fake/q'
    yield
    for key, value in saved.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value


@pytest.fixture
def env(monkeypatch):
    """moto executions table + mocked collaborators (events, SQS, gates)."""
    with mock_aws():
        resource = boto3.Session(region_name='us-east-1').resource('dynamodb')
        table = resource.create_table(
            TableName=EXEC_TABLE,
            KeySchema=[{'AttributeName': 'executionId', 'KeyType': 'HASH'}],
            AttributeDefinitions=[{'AttributeName': 'executionId', 'AttributeType': 'S'}],
            BillingMode='PAY_PER_REQUEST',
        )
        sqs, ev = MagicMock(), MagicMock()
        monkeypatch.setattr(executor, '_executions_table', table)
        monkeypatch.setattr(executor, 'events', ev)
        monkeypatch.setattr(executor, '_get_sqs_client', lambda: sqs)
        monkeypatch.setattr(executor, '_get_cloudwatch_client', lambda: MagicMock())
        monkeypatch.setattr(executor, '_check_release_gate', lambda *a, **k: (False, None))
        monkeypatch.setattr(executor, '_check_approval_gate', lambda *a, **k: (False, None))
        monkeypatch.setattr(executor, 'APPROVAL_GATE_ENABLED', True)
        yield {'table': table, 'sqs': sqs, 'events': ev}


def _seed(table, *, status='running', nodes=None, definition=None, **extra):
    node_results = nodes if nodes is not None else {
        'a': {'status': 'completed', 'agentId': 'agent-a', 'output': {}},
        'b': {'status': 'pending', 'agentId': 'agent-b'},
    }
    item = {
        'executionId': 'ex1',
        'workflowId': 'wf1',
        'orgId': ORG,
        'status': status,
        'nodeResults': node_results,
        'workflowDefinitionSnapshot': json.dumps(definition or DEFINITION),
        'workflowConfigurationSnapshot': '{}',
    }
    item.update(extra)
    table.put_item(Item=item)


def _row(table):
    return table.get_item(Key={'executionId': 'ex1'})['Item']


def _set_status(table, status):
    table.update_item(
        Key={'executionId': 'ex1'},
        UpdateExpression='SET #s = :s',
        ExpressionAttributeNames={'#s': 'status'},
        ExpressionAttributeValues={':s': status},
    )


def _race_after_first_load(monkeypatch, mutate):
    """Make the FIRST ``_load_execution`` return the pre-race row, then run
    ``mutate`` so the table moves on before the handler's write. This is the
    "decide on an earlier read, write later" window the findings describe."""
    real = executor._load_execution
    state = {'n': 0}

    def _load(execution_id):
        item = copy.deepcopy(real(execution_id))
        state['n'] += 1
        if state['n'] == 1:
            mutate()
        return item

    monkeypatch.setattr(executor, '_load_execution', _load)


def _log_actions(capsys):
    actions = []
    for line in capsys.readouterr().out.splitlines():
        try:
            payload = json.loads(line)
        except ValueError:
            continue
        if payload.get('component') == 'StepRunner':
            actions.append(payload)
    return actions


def _parked_request(node_ids=('b',), **overrides):
    record = build_approval_request(
        request_type='execution_pause',
        reason='pause',
        requested_by='tester',
        org_id=ORG,
        scope='execution',
        node_ids=list(node_ids),
    )
    record['resumeToken'] = TOKEN
    record.update(overrides)
    return record


def _seed_parked(table, *, status='awaiting_approval', request=None, **extra):
    _seed(
        table,
        status=status,
        nodes={
            'a': {'status': 'completed', 'agentId': 'agent-a', 'output': {}},
            'b': {'status': AWAITING_APPROVAL, 'agentId': 'agent-b'},
        },
        approvalRequests={EXECUTION_SENTINEL: request or _parked_request()},
        pendingApproval='Y',
        **extra,
    )


# ---------------------------------------------------------------------------
# (1) Terminal states are absorbing against late node completions
# ---------------------------------------------------------------------------


class TestLateCompletionDropped:
    @pytest.mark.parametrize('status', TERMINAL)
    def test_late_completion_leaves_terminal_status_unchanged(self, env, status):
        _seed(env['table'], status=status)

        executor.handle_node_completion('ex1', 'a', {'ok': True})

        assert _row(env['table'])['status'] == status

    @pytest.mark.parametrize('status', TERMINAL)
    def test_late_completion_dispatches_no_agent(self, env, status):
        _seed(env['table'], status=status)

        executor.handle_node_completion('ex1', 'a', {'ok': True})

        env['sqs'].send_message.assert_not_called()
        assert _row(env['table'])['nodeResults']['b']['status'] == 'pending'

    @pytest.mark.parametrize('status', TERMINAL)
    def test_late_completion_logs_exactly_one_structured_line(self, env, capsys, status):
        _seed(env['table'], status=status)

        executor.handle_node_completion('ex1', 'a', {'ok': True})

        dropped = [
            p for p in _log_actions(capsys)
            if p['action'] == 'node_completion_dropped_terminal_execution'
        ]
        assert len(dropped) == 1
        assert dropped[0]['executionId'] == 'ex1'
        assert dropped[0]['nodeId'] == 'a'
        assert dropped[0]['status'] == status

    @pytest.mark.parametrize('status', TERMINAL)
    def test_late_completion_emits_no_terminal_event(self, env, status):
        _seed(env['table'], status=status)

        executor.handle_node_completion('ex1', 'a', {'ok': True})

        env['events'].publish_workflow_completed.assert_not_called()
        env['events'].publish_workflow_failed.assert_not_called()

    def test_running_execution_still_advances(self, env):
        # Regression guard: the drop must not touch a live execution.
        _seed(env['table'], status='running')

        executor.handle_node_completion('ex1', 'a', {'ok': True})

        assert _row(env['table'])['nodeResults']['b']['status'] == 'running'
        assert _row(env['table'])['status'] == 'running'
        assert env['sqs'].send_message.call_count == 1


class TestScheduleFrontierAbsorbing:
    @pytest.mark.parametrize('status', TERMINAL)
    def test_terminal_row_dispatches_nothing(self, env, status):
        _seed(env['table'], status=status)
        row = _row(env['table'])

        dispatched = executor.schedule_frontier(row, {'definition': json.dumps(DEFINITION)})

        assert dispatched == []
        env['sqs'].send_message.assert_not_called()
        assert _row(env['table'])['status'] == status

    @pytest.mark.parametrize('status', TERMINAL)
    def test_stale_running_row_cannot_resurrect_terminal_execution(self, env, status):
        # The caller's row says 'running' but the table has already moved on:
        # the conditioned writes must refuse, not overwrite.
        _seed(env['table'], status='running')
        stale = _row(env['table'])
        _set_status(env['table'], status)

        executor.schedule_frontier(stale, {'definition': json.dumps(DEFINITION)})

        row = _row(env['table'])
        assert row['status'] == status
        assert row['nodeResults']['b']['status'] == 'pending'
        env['sqs'].send_message.assert_not_called()

    def test_running_write_is_conditioned_against_terminal_states(self, env):
        # Direct check of the finding: ``status <> running`` alone matched
        # failed/cancelled rows. Capture the write the executor issues.
        _seed(env['table'], status='running')
        real = executor._executions_table
        seen = []
        wrapped = MagicMock(wraps=real)

        def _spy(**kwargs):
            seen.append(kwargs)
            return real.update_item(**kwargs)

        wrapped.update_item.side_effect = _spy
        with patch.object(executor, '_executions_table', wrapped):
            executor.schedule_frontier(_row(real), {'definition': json.dumps(DEFINITION)})

        running_writes = [
            w for w in seen
            if w.get('UpdateExpression') == 'SET #status = :running'
        ]
        # The row is already running, so the write is refused by its condition;
        # it must still be issued, and must exclude every terminal status.
        assert running_writes
        for w in running_writes:
            cond = w['ConditionExpression']
            vals = set(w['ExpressionAttributeValues'].values())
            assert {'completed', 'failed', 'cancelled'} <= vals, cond

    def test_pending_execution_is_started_by_frontier_write(self, env):
        # A non-terminal, non-running row is still moved to running.
        _seed(env['table'], status='pending',
              nodes={'a': {'status': 'pending'}, 'b': {'status': 'pending'}})

        executor.schedule_frontier(_row(env['table']), {'definition': json.dumps(DEFINITION)})

        assert _row(env['table'])['status'] == 'running'


# ---------------------------------------------------------------------------
# Other execution-level status writes
# ---------------------------------------------------------------------------


class TestOtherStatusWritesAbsorbing:
    def test_node_failure_cannot_turn_cancelled_execution_failed(self, env, capsys):
        _seed(env['table'], status='cancelled',
              nodes={'a': {'status': 'running', 'agentId': 'agent-a'},
                     'b': {'status': 'pending'}})

        executor.handle_node_failure('ex1', 'a', 'BoomError')

        row = _row(env['table'])
        assert row['status'] == 'cancelled'
        assert row['nodeResults']['a']['status'] == 'running'
        env['events'].publish_workflow_failed.assert_not_called()
        assert any(
            p['action'] == 'node_failure_dropped_terminal_execution'
            for p in _log_actions(capsys)
        )

    def test_node_failure_cannot_turn_completed_execution_failed(self, env):
        _seed(env['table'], status='completed')

        executor.handle_node_failure('ex1', 'b', 'BoomError')

        assert _row(env['table'])['status'] == 'completed'
        env['events'].publish_workflow_failed.assert_not_called()

    def test_node_failure_race_after_read_is_refused(self, env, monkeypatch):
        _seed(env['table'], status='running',
              nodes={'a': {'status': 'running', 'agentId': 'agent-a'},
                     'b': {'status': 'pending'}})
        _race_after_first_load(monkeypatch, lambda: _set_status(env['table'], 'cancelled'))

        executor.handle_node_failure('ex1', 'a', 'BoomError')

        assert _row(env['table'])['status'] == 'cancelled'
        env['events'].publish_workflow_failed.assert_not_called()

    def test_node_retry_is_not_scheduled_on_terminal_execution(self, env, monkeypatch):
        definition = {
            'nodes': [{'id': 'a', 'agentId': 'x', 'data': {'retryPolicy': {
                'maxRetries': 3, 'retryableErrors': ['ThrottlingException']}}}],
            'edges': [],
        }
        _seed(env['table'], status='running',
              nodes={'a': {'status': 'running', 'agentId': 'x'}}, definition=definition)
        _race_after_first_load(monkeypatch, lambda: _set_status(env['table'], 'cancelled'))

        executor.handle_node_failure('ex1', 'a', 'ThrottlingException')

        assert _row(env['table'])['nodeResults']['a']['status'] == 'running'
        env['events'].publish_node_retrying.assert_not_called()

    def test_start_execution_race_cannot_overwrite_cancelled(self, env, monkeypatch):
        _seed(env['table'], status='pending',
              nodes={'a': {'status': 'pending'}, 'b': {'status': 'pending'}})
        monkeypatch.setattr(
            executor, '_load_workflow',
            lambda wid: {'workflowId': wid, 'definition': json.dumps(DEFINITION),
                         'configuration': '{}'},
        )
        _race_after_first_load(monkeypatch, lambda: _set_status(env['table'], 'cancelled'))

        executor.start_execution('ex1', 'wf1')

        assert _row(env['table'])['status'] == 'cancelled'
        env['sqs'].send_message.assert_not_called()
        env['events'].publish_workflow_started.assert_not_called()


# ---------------------------------------------------------------------------
# (2) approval_denied cannot be re-dispatched through retryableErrors
# ---------------------------------------------------------------------------


class TestApprovalDeniedNotRetried:
    @pytest.mark.parametrize('error', ['approval_denied', 'approval_denied:too risky'])
    def test_denied_node_is_failed_not_retried(self, env, error):
        definition = {
            'nodes': [{'id': 'a', 'agentId': 'x', 'data': {'retryPolicy': {
                'maxRetries': 3,
                'retryableErrors': ['approval_denied', 'approval_denied:too risky'],
            }}}],
            'edges': [],
        }
        _seed(env['table'], status='running',
              nodes={'a': {'status': 'running', 'agentId': 'x'}}, definition=definition)

        executor.handle_node_failure('ex1', 'a', error)

        row = _row(env['table'])
        assert row['nodeResults']['a']['status'] == 'failed'
        assert row['status'] == 'failed'
        env['events'].publish_node_retrying.assert_not_called()

    def test_denied_node_in_retry_list_is_reported_as_governance_smell(self, env, capsys):
        definition = {
            'nodes': [{'id': 'a', 'agentId': 'x', 'data': {'retryPolicy': {
                'maxRetries': 3, 'retryableErrors': ['approval_denied']}}}],
            'edges': [],
        }
        _seed(env['table'], status='running',
              nodes={'a': {'status': 'running', 'agentId': 'x'}}, definition=definition)

        executor.handle_node_failure('ex1', 'a', 'approval_denied')

        smells = [p for p in _log_actions(capsys) if p['action'] == 'retry_governance_smell']
        assert len(smells) == 1
        assert smells[0]['failureClass'] == 'policy-denied'


# ---------------------------------------------------------------------------
# (3) approve / deny / pause / cancel writes are conditioned
# ---------------------------------------------------------------------------


class TestApproveScopedConditioned:
    def test_approve_still_resumes_an_undecided_request(self, env):
        _seed_parked(env['table'])

        assert executor.approve_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'alice', ORG) is True

        row = _row(env['table'])
        assert row['approvalRequests'][EXECUTION_SENTINEL]['decision'] == 'approved'
        assert row['nodeResults']['b']['status'] == 'running'  # re-dispatched
        assert row['status'] == 'running'

    @pytest.mark.parametrize('status', TERMINAL)
    def test_approve_refused_on_terminal_execution(self, env, status):
        _seed_parked(env['table'], status=status)

        result = executor.approve_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'alice', ORG)

        assert result is False
        row = _row(env['table'])
        assert row['status'] == status
        assert row['nodeResults']['b']['status'] == AWAITING_APPROVAL
        env['sqs'].send_message.assert_not_called()

    def test_approve_refused_when_cancelled_between_read_and_write(self, env, monkeypatch):
        _seed_parked(env['table'])
        _race_after_first_load(monkeypatch, lambda: _set_status(env['table'], 'cancelled'))

        result = executor.approve_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'alice', ORG)

        assert result is False
        assert _row(env['table'])['status'] == 'cancelled'
        env['sqs'].send_message.assert_not_called()

    def test_approve_refused_when_denied_between_read_and_write(self, env, monkeypatch):
        _seed_parked(env['table'])

        def _deny_meanwhile():
            env['table'].update_item(
                Key={'executionId': 'ex1'},
                UpdateExpression='SET approvalRequests.#s.#d = :d',
                ExpressionAttributeNames={'#s': EXECUTION_SENTINEL, '#d': 'decision'},
                ExpressionAttributeValues={':d': 'denied'},
            )

        _race_after_first_load(monkeypatch, _deny_meanwhile)

        result = executor.approve_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'alice', ORG)

        assert result is False
        row = _row(env['table'])
        assert row['approvalRequests'][EXECUTION_SENTINEL]['decision'] == 'denied'
        assert row['nodeResults']['b']['status'] == AWAITING_APPROVAL

    def test_approve_refused_when_node_left_awaiting_between_read_and_write(
        self, env, monkeypatch,
    ):
        _seed_parked(env['table'])

        def _node_moves_on():
            env['table'].update_item(
                Key={'executionId': 'ex1'},
                UpdateExpression='SET nodeResults.b.#s = :s',
                ExpressionAttributeNames={'#s': 'status'},
                ExpressionAttributeValues={':s': 'failed'},
            )

        _race_after_first_load(monkeypatch, _node_moves_on)

        assert executor.approve_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'alice', ORG) is False
        assert _row(env['table'])['nodeResults']['b']['status'] == 'failed'

    def test_second_approve_is_a_noop(self, env):
        _seed_parked(env['table'])
        executor.approve_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'alice', ORG)

        assert executor.approve_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'alice', ORG) is False


class TestApprovePerNodeTerminal:
    def _seed_node_request(self, env, status):
        record = build_approval_request(
            request_type='tool_approval', reason='r', requested_by='worker')
        record['resumeToken'] = TOKEN
        _seed(
            env['table'], status=status,
            nodes={'a': {'status': 'completed', 'agentId': 'agent-a', 'output': {}},
                   'b': {'status': AWAITING_APPROVAL, 'agentId': 'agent-b'}},
            approvalRequests={'b': record}, pendingApproval='Y',
        )

    @pytest.mark.parametrize('status', TERMINAL)
    def test_per_node_approve_cannot_revive_terminal_execution(self, env, status):
        self._seed_node_request(env, status)

        assert executor.approve_execution('ex1', 'b', TOKEN, 'alice', ORG) is False

        assert _row(env['table'])['status'] == status
        env['sqs'].send_message.assert_not_called()

    def test_per_node_approve_still_works_while_awaiting(self, env):
        self._seed_node_request(env, 'awaiting_approval')

        assert executor.approve_execution('ex1', 'b', TOKEN, 'alice', ORG) is True

        assert _row(env['table'])['status'] == 'running'


class TestDenyConditioned:
    def test_scoped_deny_still_fails_parked_nodes(self, env):
        _seed_parked(env['table'])

        assert executor.deny_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'bob', ORG, 'no') is True

        row = _row(env['table'])
        assert row['approvalRequests'][EXECUTION_SENTINEL]['decision'] == 'denied'
        assert row['nodeResults']['b']['status'] == 'failed'
        assert row['status'] == 'failed'

    def test_scoped_deny_race_with_approve_is_a_refusal_not_a_crash(self, env, monkeypatch):
        _seed_parked(env['table'])

        def _approve_meanwhile():
            env['table'].update_item(
                Key={'executionId': 'ex1'},
                UpdateExpression='SET approvalRequests.#s.#d = :d',
                ExpressionAttributeNames={'#s': EXECUTION_SENTINEL, '#d': 'decision'},
                ExpressionAttributeValues={':d': 'approved'},
            )

        _race_after_first_load(monkeypatch, _approve_meanwhile)

        result = executor.deny_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'bob', ORG, 'no')

        assert result is False
        row = _row(env['table'])
        assert row['approvalRequests'][EXECUTION_SENTINEL]['decision'] == 'approved'
        assert row['nodeResults']['b']['status'] == AWAITING_APPROVAL
        assert row['status'] == 'awaiting_approval'
        env['events'].publish_event.assert_not_called()

    def test_scoped_deny_refused_when_execution_cancelled_between_read_and_write(
        self, env, monkeypatch,
    ):
        _seed_parked(env['table'])
        _race_after_first_load(monkeypatch, lambda: _set_status(env['table'], 'cancelled'))

        assert executor.deny_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'bob', ORG) is False

        row = _row(env['table'])
        assert row['status'] == 'cancelled'
        assert row['nodeResults']['b']['status'] == AWAITING_APPROVAL

    @pytest.mark.parametrize('status', TERMINAL)
    def test_scoped_deny_refused_on_terminal_execution(self, env, status):
        _seed_parked(env['table'], status=status)

        assert executor.deny_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'bob', ORG) is False

        assert _row(env['table'])['status'] == status

    def test_scoped_deny_refuses_wrong_token_after_read(self, env, monkeypatch):
        _seed_parked(env['table'])

        def _rotate_token():
            env['table'].update_item(
                Key={'executionId': 'ex1'},
                UpdateExpression='SET approvalRequests.#s.#t = :t',
                ExpressionAttributeNames={'#s': EXECUTION_SENTINEL, '#t': 'resumeToken'},
                ExpressionAttributeValues={':t': 'rotated'},
            )

        _race_after_first_load(monkeypatch, _rotate_token)

        assert executor.deny_execution('ex1', EXECUTION_SENTINEL, TOKEN, 'bob', ORG) is False
        assert _row(env['table'])['nodeResults']['b']['status'] == AWAITING_APPROVAL

    @pytest.mark.parametrize('status', TERMINAL)
    def test_per_node_deny_refused_on_terminal_execution(self, env, status):
        record = build_approval_request(
            request_type='tool_approval', reason='r', requested_by='worker')
        record['resumeToken'] = TOKEN
        _seed(
            env['table'], status=status,
            nodes={'a': {'status': 'completed', 'agentId': 'agent-a', 'output': {}},
                   'b': {'status': AWAITING_APPROVAL, 'agentId': 'agent-b'}},
            approvalRequests={'b': record}, pendingApproval='Y',
        )

        assert executor.deny_execution('ex1', 'b', TOKEN, 'bob', ORG) is False

        row = _row(env['table'])
        assert row['status'] == status
        assert row['nodeResults']['b']['status'] == AWAITING_APPROVAL


class TestPauseConditioned:
    def _pending_exec(self, env, **extra):
        _seed(env['table'], status='running',
              nodes={'a': {'status': 'pending'}, 'b': {'status': 'pending'}}, **extra)

    def test_pause_still_parks_pending_nodes(self, env):
        self._pending_exec(env)

        executor.handle_pause_requested('ex1', reason='r', requested_by='u')

        row = _row(env['table'])
        assert row['nodeResults']['a']['status'] == AWAITING_APPROVAL
        assert row['nodeResults']['b']['status'] == AWAITING_APPROVAL
        assert EXECUTION_SENTINEL in row['approvalRequests']

    @pytest.mark.parametrize('status', TERMINAL)
    def test_pause_does_not_park_nodes_of_terminal_execution(self, env, status):
        _seed(env['table'], status=status,
              nodes={'a': {'status': 'pending'}, 'b': {'status': 'pending'}})

        executor.handle_pause_requested('ex1')

        row = _row(env['table'])
        assert row['nodeResults']['b']['status'] == 'pending'
        assert 'approvalRequests' not in row or EXECUTION_SENTINEL not in row['approvalRequests']

    def test_pause_refused_when_cancelled_between_read_and_write(
        self, env, monkeypatch, capsys,
    ):
        self._pending_exec(env)
        _race_after_first_load(monkeypatch, lambda: _set_status(env['table'], 'cancelled'))

        executor.handle_pause_requested('ex1')  # must not raise

        row = _row(env['table'])
        assert row['status'] == 'cancelled'
        assert row['nodeResults']['a']['status'] == 'pending'
        env['events'].publish_event.assert_not_called()
        assert any(p['action'] == 'pause_requested_refused' for p in _log_actions(capsys))

    def test_pause_does_not_park_a_node_dispatched_between_read_and_write(
        self, env, monkeypatch,
    ):
        self._pending_exec(env)

        def _dispatch_b():
            env['table'].update_item(
                Key={'executionId': 'ex1'},
                UpdateExpression='SET nodeResults.b.#s = :s',
                ExpressionAttributeNames={'#s': 'status'},
                ExpressionAttributeValues={':s': 'running'},
            )

        _race_after_first_load(monkeypatch, _dispatch_b)

        executor.handle_pause_requested('ex1')  # must not raise

        assert _row(env['table'])['nodeResults']['b']['status'] == 'running'
        env['events'].publish_event.assert_not_called()

    def test_pause_append_refused_when_request_decided_between_read_and_write(
        self, env, monkeypatch,
    ):
        _seed(
            env['table'], status='running',
            nodes={'a': {'status': AWAITING_APPROVAL}, 'b': {'status': 'pending'}},
            approvalRequests={EXECUTION_SENTINEL: _parked_request(('a',))},
            pendingApproval='Y',
        )

        def _decide():
            env['table'].update_item(
                Key={'executionId': 'ex1'},
                UpdateExpression='SET approvalRequests.#s.#d = :d',
                ExpressionAttributeNames={'#s': EXECUTION_SENTINEL, '#d': 'decision'},
                ExpressionAttributeValues={':d': 'approved'},
            )

        _race_after_first_load(monkeypatch, _decide)

        executor.handle_pause_requested('ex1')  # must not raise

        row = _row(env['table'])
        assert row['nodeResults']['b']['status'] == 'pending'
        assert row['approvalRequests'][EXECUTION_SENTINEL]['nodeIds'] == ['a']

    def test_pause_appends_to_an_undecided_request(self, env):
        _seed(
            env['table'], status='running',
            nodes={'a': {'status': AWAITING_APPROVAL}, 'b': {'status': 'pending'}},
            approvalRequests={EXECUTION_SENTINEL: _parked_request(('a',))},
            pendingApproval='Y',
        )

        executor.handle_pause_requested('ex1')

        row = _row(env['table'])
        assert row['nodeResults']['b']['status'] == AWAITING_APPROVAL
        assert row['approvalRequests'][EXECUTION_SENTINEL]['nodeIds'] == ['a', 'b']


class TestCancelConditioned:
    def test_cancel_running_execution_still_works(self, env):
        _seed(env['table'], status='running',
              nodes={'a': {'status': 'running'}, 'b': {'status': 'pending'}})

        executor.cancel_execution('ex1')

        row = _row(env['table'])
        assert row['status'] == 'cancelled'
        assert row['nodeResults']['a']['status'] == 'cancelled'
        assert row['nodeResults']['b']['status'] == 'cancelled'
        assert 'completedAt' in row
        env['events'].publish_workflow_failed.assert_called_once()

    @pytest.mark.parametrize('status', ['completed', 'failed'])
    def test_cancel_refused_on_other_terminal_execution(self, env, status, capsys):
        _seed(env['table'], status=status,
              nodes={'a': {'status': 'completed'}, 'b': {'status': 'pending'}})

        executor.cancel_execution('ex1')  # must not raise

        row = _row(env['table'])
        assert row['status'] == status
        assert row['nodeResults']['b']['status'] == 'pending'
        env['events'].publish_workflow_failed.assert_not_called()
        assert any(p['action'] == 'cancel_execution_refused' for p in _log_actions(capsys))

    def test_cancel_of_cancelled_execution_is_idempotent(self, env):
        _seed(env['table'], status='cancelled', completedAt='2026-01-01T00:00:00+00:00')

        executor.cancel_execution('ex1')

        assert _row(env['table'])['completedAt'] == '2026-01-01T00:00:00+00:00'
        env['events'].publish_workflow_failed.assert_not_called()

    def test_cancel_refused_when_execution_completes_between_read_and_write(
        self, env, monkeypatch,
    ):
        _seed(env['table'], status='running',
              nodes={'a': {'status': 'completed'}, 'b': {'status': 'running'}})
        _race_after_first_load(monkeypatch, lambda: _set_status(env['table'], 'completed'))

        executor.cancel_execution('ex1')  # must not raise

        row = _row(env['table'])
        assert row['status'] == 'completed'
        assert row['nodeResults']['b']['status'] == 'running'
        env['events'].publish_workflow_failed.assert_not_called()

    def test_cancel_does_not_overwrite_a_node_that_completed_after_the_read(
        self, env, monkeypatch,
    ):
        _seed(env['table'], status='running',
              nodes={'a': {'status': 'running'}, 'b': {'status': 'pending'}})

        def _a_completes():
            env['table'].update_item(
                Key={'executionId': 'ex1'},
                UpdateExpression='SET nodeResults.a.#s = :s',
                ExpressionAttributeNames={'#s': 'status'},
                ExpressionAttributeValues={':s': 'completed'},
            )

        _race_after_first_load(monkeypatch, _a_completes)

        executor.cancel_execution('ex1')  # must not raise

        row = _row(env['table'])
        assert row['status'] == 'cancelled'
        assert row['nodeResults']['a']['status'] == 'completed'
        assert row['nodeResults']['b']['status'] == 'cancelled'
