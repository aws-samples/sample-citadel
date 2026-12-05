"""
CIT-582 / CIT-594: the step runner must actually wait for a node's retry
backoff, and must stop retrying at the platform cap.

Before this change ``handle_node_failure`` computed a backoff, published it on
``workflow.node.retrying`` and then did nothing: the node waited in ``pending``
for the next frontier evaluation (up to the 5-minute watchdog sweep), whatever
the backoff said, and ``retryPolicy.maxRetries`` was only as large as the
author wrote it.

Now:

* the retry is dispatched at once with the backoff applied as the SQS
  ``DelaySeconds`` of the worker-queue message (no sleep in a Lambda);
* ``nodeResults.<node>.retryNotBefore`` records when the retry may start, and
  ``schedule_frontier`` leaves a pending node alone until then, so a racing
  frontier evaluation (another node completing, the watchdog) cannot skip the
  wait;
* ``maxRetries`` is capped at ``retry.MAX_RETRIES_PLATFORM_CAP``.

DynamoDB is moto-backed so the conditional writes really apply. SQS is a mock.
"""

import json
import os
import sys
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import boto3
import pytest
from moto import mock_aws

import executor
import retry

EXEC_TABLE = 'citadel-executions-backoff-moto'
WF_TABLE = 'citadel-workflows-backoff-moto'
QUEUE_URL = 'https://sqs.example/worker-queue'

RETRYABLE = 'ThrottlingException'


@pytest.fixture
def env(monkeypatch):
    with mock_aws():
        resource = boto3.Session(region_name='us-east-1').resource('dynamodb')
        exec_table = resource.create_table(
            TableName=EXEC_TABLE,
            KeySchema=[{'AttributeName': 'executionId', 'KeyType': 'HASH'}],
            AttributeDefinitions=[{'AttributeName': 'executionId', 'AttributeType': 'S'}],
            BillingMode='PAY_PER_REQUEST',
        )
        wf_table = resource.create_table(
            TableName=WF_TABLE,
            KeySchema=[{'AttributeName': 'workflowId', 'KeyType': 'HASH'}],
            AttributeDefinitions=[{'AttributeName': 'workflowId', 'AttributeType': 'S'}],
            BillingMode='PAY_PER_REQUEST',
        )
        sqs = MagicMock()
        retrying = []
        monkeypatch.setenv('WORKER_QUEUE_URL', QUEUE_URL)
        monkeypatch.setattr(executor, '_executions_table', exec_table)
        monkeypatch.setattr(executor, '_workflows_table', wf_table)
        monkeypatch.setattr(executor, '_get_sqs_client', lambda: sqs)
        monkeypatch.setattr(executor, '_emit_metric', lambda *a, **k: None)
        monkeypatch.setattr(executor.events, 'publish_node_started', lambda **k: None)
        monkeypatch.setattr(executor.events, 'publish_supervisor_chatter', lambda **k: 'corr')
        monkeypatch.setattr(executor.events, 'publish_workflow_failed', MagicMock())
        monkeypatch.setattr(executor.events, 'publish_node_retrying', lambda **k: retrying.append(k))
        yield {
            'exec_table': exec_table, 'wf_table': wf_table, 'sqs': sqs,
            'retrying': retrying,
        }


def _seed(env, *, retry_policy, retry_count=0, node_status='running', extra_node=None):
    env['wf_table'].put_item(Item={
        'workflowId': 'wf1',
        'definition': json.dumps({
            'nodes': [{'id': 'n0', 'agentId': 'agent-A', 'data': {'retryPolicy': retry_policy}}],
            'edges': [],
        }),
        'configuration': '{}',
    })
    node = {'status': node_status, 'agentId': 'agent-A', 'retryCount': retry_count}
    node.update(extra_node or {})
    env['exec_table'].put_item(Item={
        'executionId': 'exec1', 'workflowId': 'wf1', 'status': 'running',
        'runId': 'run1', 'nodeResults': {'n0': node},
    })


def _row(env):
    return env['exec_table'].get_item(Key={'executionId': 'exec1'})['Item']


def _policy(max_retries=3, base=1.0, ceiling=60.0):
    return {
        'maxRetries': max_retries, 'backoffBase': base, 'backoffMax': ceiling,
        'retryableErrors': [RETRYABLE],
    }


def _sent(env):
    return [c.kwargs for c in env['sqs'].send_message.call_args_list]


class TestBackoffIsAppliedAsQueueDelay:
    def test_retry_is_dispatched_with_the_computed_backoff_as_sqs_delay(self, env, monkeypatch):
        _seed(env, retry_policy=_policy())
        monkeypatch.setattr(executor, 'calculate_backoff', lambda attempt, base, ceiling: 12.3)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        sent = _sent(env)
        assert len(sent) == 1
        assert sent[0]['QueueUrl'] == QUEUE_URL
        assert sent[0]['DelaySeconds'] == 13  # ceil(12.3): never shorter than computed

    def test_the_event_reports_the_same_backoff_that_is_applied(self, env, monkeypatch):
        _seed(env, retry_policy=_policy())
        monkeypatch.setattr(executor, 'calculate_backoff', lambda attempt, base, ceiling: 12.3)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        assert env['retrying'][0]['backoff'] == 12.3
        assert env['retrying'][0]['retry_count'] == 1

    def test_a_zero_backoff_sends_no_delay_parameter(self, env, monkeypatch):
        _seed(env, retry_policy=_policy())
        monkeypatch.setattr(executor, 'calculate_backoff', lambda attempt, base, ceiling: 0.0)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        sent = _sent(env)
        assert len(sent) == 1
        assert 'DelaySeconds' not in sent[0]

    def test_backoff_settings_beyond_the_sqs_ceiling_are_clamped(self, env, monkeypatch):
        _seed(env, retry_policy=_policy(base=10**6, ceiling=10**6))
        # Worst case jitter: the full ceiling.
        monkeypatch.setattr(retry.random, 'uniform', lambda low, high: high)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        assert _sent(env)[0]['DelaySeconds'] == retry.MAX_BACKOFF_SECONDS_PLATFORM_CAP

    def test_the_queue_wait_clock_starts_when_the_delay_ends(self, env, monkeypatch):
        """``dispatchedAt`` feeds the queue-wait metric; a deliberate delay must
        not show up there as queue wait."""
        _seed(env, retry_policy=_policy())
        monkeypatch.setattr(executor, 'calculate_backoff', lambda attempt, base, ceiling: 30.0)
        before = datetime.now(timezone.utc)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        body = json.loads(_sent(env)[0]['MessageBody'])
        dispatched_at = datetime.fromisoformat(body['dispatchedAt'])
        assert dispatched_at >= before + timedelta(seconds=30)
        assert dispatched_at <= datetime.now(timezone.utc) + timedelta(seconds=30)

    def test_the_node_is_running_and_retry_counted_after_the_delayed_dispatch(self, env, monkeypatch):
        _seed(env, retry_policy=_policy())
        monkeypatch.setattr(executor, 'calculate_backoff', lambda attempt, base, ceiling: 5.0)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        node = _row(env)['nodeResults']['n0']
        assert node['status'] == 'running'
        assert int(node['retryCount']) == 1
        assert int(node['dispatchGeneration']) == 1

    def test_the_retry_not_before_timestamp_is_recorded(self, env, monkeypatch):
        _seed(env, retry_policy=_policy())
        monkeypatch.setattr(executor, 'calculate_backoff', lambda attempt, base, ceiling: 30.0)
        before = datetime.now(timezone.utc)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        not_before = datetime.fromisoformat(_row(env)['nodeResults']['n0']['retryNotBefore'])
        assert before + timedelta(seconds=30) <= not_before <= datetime.now(timezone.utc) + timedelta(seconds=30)

    def test_each_attempt_uses_its_own_attempt_number_for_the_backoff(self, env, monkeypatch):
        _seed(env, retry_policy=_policy(), retry_count=2)
        seen = []

        def fake(attempt, base, ceiling):
            seen.append(attempt)
            return 1.0

        monkeypatch.setattr(executor, 'calculate_backoff', fake)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        assert seen == [2]


class TestRetryCap:
    def test_max_retries_above_the_cap_stops_at_the_cap(self, env):
        cap = retry.MAX_RETRIES_PLATFORM_CAP
        _seed(env, retry_policy=_policy(max_retries=1000), retry_count=cap)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        row = _row(env)
        assert row['nodeResults']['n0']['status'] == 'failed'
        assert row['status'] == 'failed'
        env['sqs'].send_message.assert_not_called()
        executor.events.publish_workflow_failed.assert_called_once()
        assert env['retrying'] == []

    def test_the_last_retry_below_the_cap_is_still_taken(self, env):
        cap = retry.MAX_RETRIES_PLATFORM_CAP
        _seed(env, retry_policy=_policy(max_retries=1000), retry_count=cap - 1)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        assert int(_row(env)['nodeResults']['n0']['retryCount']) == cap
        assert len(env['retrying']) == 1

    def test_a_malformed_max_retries_means_no_retry_instead_of_a_crash(self, env):
        _seed(env, retry_policy=_policy(max_retries='lots'))

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        assert _row(env)['nodeResults']['n0']['status'] == 'failed'

    def test_a_policy_limit_below_the_cap_still_applies(self, env):
        _seed(env, retry_policy=_policy(max_retries=1), retry_count=1)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)

        assert _row(env)['nodeResults']['n0']['status'] == 'failed'


class TestFrontierHonoursTheBackoff:
    @staticmethod
    def _workflow(env):
        return env['wf_table'].get_item(Key={'workflowId': 'wf1'})['Item']

    def test_a_pending_node_still_in_backoff_is_not_dispatched(self, env):
        future = (datetime.now(timezone.utc) + timedelta(seconds=300)).isoformat()
        _seed(env, retry_policy=_policy(), retry_count=1, node_status='pending',
              extra_node={'retryNotBefore': future})

        dispatched = executor.schedule_frontier(_row(env), self._workflow(env))

        assert dispatched == []
        env['sqs'].send_message.assert_not_called()
        assert _row(env)['nodeResults']['n0']['status'] == 'pending'

    def test_a_pending_node_whose_backoff_elapsed_is_dispatched(self, env):
        past = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        _seed(env, retry_policy=_policy(), retry_count=1, node_status='pending',
              extra_node={'retryNotBefore': past})

        dispatched = executor.schedule_frontier(_row(env), self._workflow(env))

        assert dispatched == ['n0']
        assert len(_sent(env)) == 1
        assert 'DelaySeconds' not in _sent(env)[0]

    def test_a_pending_node_without_a_retry_marker_is_dispatched_as_before(self, env):
        _seed(env, retry_policy=_policy(), node_status='pending')

        assert executor.schedule_frontier(_row(env), self._workflow(env)) == ['n0']

    @pytest.mark.parametrize('garbage', ['', 'not-a-date', None, 12345, ['x']])
    def test_an_unreadable_retry_marker_does_not_hold_the_node_back(self, env, garbage):
        _seed(env, retry_policy=_policy(), node_status='pending',
              extra_node={'retryNotBefore': garbage})

        assert executor.schedule_frontier(_row(env), self._workflow(env)) == ['n0']

    def test_a_node_in_backoff_does_not_block_finalizing_or_status_derivation(self, env):
        future = (datetime.now(timezone.utc) + timedelta(seconds=300)).isoformat()
        _seed(env, retry_policy=_policy(), retry_count=1, node_status='pending',
              extra_node={'retryNotBefore': future})

        executor.schedule_frontier(_row(env), self._workflow(env))

        assert _row(env)['status'] == 'running'


class TestRetryBackoffPendingHelper:
    NOW = datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc)

    def test_future_marker_is_pending(self):
        node = {'retryNotBefore': (self.NOW + timedelta(seconds=1)).isoformat()}
        assert executor.retry_backoff_pending(node, self.NOW) is True

    def test_past_or_equal_marker_is_not_pending(self):
        assert executor.retry_backoff_pending({'retryNotBefore': self.NOW.isoformat()}, self.NOW) is False
        past = (self.NOW - timedelta(seconds=1)).isoformat()
        assert executor.retry_backoff_pending({'retryNotBefore': past}, self.NOW) is False

    def test_missing_marker_or_missing_node_is_not_pending(self):
        assert executor.retry_backoff_pending({}, self.NOW) is False
        assert executor.retry_backoff_pending(None, self.NOW) is False

    def test_naive_timestamp_is_read_as_utc(self):
        naive = (self.NOW + timedelta(seconds=5)).replace(tzinfo=None).isoformat()
        assert executor.retry_backoff_pending({'retryNotBefore': naive}, self.NOW) is True


class TestRedriveFailureDoesNotDoubleCountTheRetry:
    def test_a_failing_redrive_is_logged_and_left_to_the_watchdog(self, env, monkeypatch):
        """If the dispatch after the retry write raises, re-raising would make
        EventBridge redeliver the failure event and burn a second retry for the
        same failure. The node stays pending with its retry marker and the
        watchdog re-drives it once the backoff has elapsed."""
        _seed(env, retry_policy=_policy())

        def boom(*args, **kwargs):
            raise RuntimeError('sqs down')

        monkeypatch.setattr(executor, 'schedule_frontier', boom)

        executor.handle_node_failure('exec1', 'n0', RETRYABLE)  # must not raise

        node = _row(env)['nodeResults']['n0']
        assert node['status'] == 'pending'
        assert int(node['retryCount']) == 1
        assert 'retryNotBefore' in node
