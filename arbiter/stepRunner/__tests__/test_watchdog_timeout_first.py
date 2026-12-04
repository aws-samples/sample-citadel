"""
CIT-582 / CIT-594: the workflow timeout watchdog checks the timeout BEFORE it
re-drives a node, and honours the workflow's own ``timeout`` field.

Before this change the watchdog reconciled a ready frontier and re-dispatched
stalled nodes first and looked at the execution timeout last, so a run that was
long past its timeout kept being re-driven on every sweep. It also ignored the
``timeout`` (seconds) stored on the workflow item and used one deployment-wide
value for every workflow.

DynamoDB is moto-backed; SQS and EventBridge are mocks.
"""

import json
import os
import sys
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import boto3
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st
from moto import mock_aws

import executor
import retry
import timeout_watchdog as watchdog

EXEC_TABLE = 'citadel-executions-wdtimeout-moto'
WF_TABLE = 'citadel-workflows-wdtimeout-moto'


def _ago(seconds):
    return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).isoformat()


def _ahead(seconds):
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat()


@pytest.fixture
def env(monkeypatch):
    monkeypatch.setenv('WORKFLOW_TIMEOUT_SECONDS', '3600')
    monkeypatch.setenv('NODE_STALL_TIMEOUT_SECONDS', '10')
    monkeypatch.setenv('NODE_STALL_FACTOR', '1')
    monkeypatch.setenv('WORKER_QUEUE_URL', 'https://sqs.fake/q')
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
        sqs, ev, cw = MagicMock(), MagicMock(), MagicMock()
        for mod in (watchdog, executor):
            monkeypatch.setattr(mod, '_executions_table', exec_table)
            monkeypatch.setattr(mod, '_workflows_table', wf_table)
            monkeypatch.setattr(mod, 'events', ev)
        monkeypatch.setattr(watchdog, '_get_cw_client', lambda: cw)
        monkeypatch.setattr(executor, '_get_cloudwatch_client', lambda: cw)
        monkeypatch.setattr(executor, '_get_sqs_client', lambda: sqs)
        monkeypatch.setattr(executor, '_emit_metric', lambda *a, **k: None)
        yield {'exec_table': exec_table, 'wf_table': wf_table, 'sqs': sqs, 'events': ev}


def _seed(env, *, node_statuses, started_ago, timeout=None, retry_policy=None,
          retry_counts=None, node_started_ago=60, extra_exec=None, extra_nodes=None):
    """Chain n0 -> n1 -> ... with the given statuses."""
    ids = list(node_statuses)
    nodes = [{'id': nid, 'agentId': f'a-{nid}', 'data': ({'retryPolicy': retry_policy} if retry_policy else {})}
             for nid in ids]
    edges = [{'id': f'e{i}', 'source': ids[i], 'target': ids[i + 1]} for i in range(len(ids) - 1)]
    wf = {'workflowId': 'wf', 'definition': json.dumps({'nodes': nodes, 'edges': edges}),
          'configuration': '{}'}
    if timeout is not None:
        wf['timeout'] = timeout
    env['wf_table'].put_item(Item=wf)
    node_results = {}
    for nid, status in node_statuses.items():
        entry = {'nodeId': nid, 'agentId': f'a-{nid}', 'status': status,
                 'retryCount': (retry_counts or {}).get(nid, 0)}
        if status == 'running':
            entry['startedAt'] = _ago(node_started_ago)
        entry.update((extra_nodes or {}).get(nid, {}))
        node_results[nid] = entry
    item = {'executionId': 'exec', 'workflowId': 'wf', 'status': 'running',
            'startedAt': _ago(started_ago), 'runId': 'run', 'nodeResults': node_results}
    item.update(extra_exec or {})
    env['exec_table'].put_item(Item=item)


def _row(env):
    return env['exec_table'].get_item(Key={'executionId': 'exec'})['Item']


def _failed_error(env):
    return _row(env).get('error', '')


class TestTimeoutIsCheckedBeforeRedriving:
    def test_a_timed_out_run_with_a_ready_node_is_failed_not_redriven(self, env):
        # n0 done, n1 pending (its dispatch signal was lost): normally reconciled.
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'pending'}, started_ago=7200)

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 1
        assert result['reconciled'] == 0
        assert _row(env)['status'] == 'failed'
        env['sqs'].send_message.assert_not_called()

    def test_a_timed_out_run_with_a_stalled_node_is_failed_even_when_retries_remain(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'running'}, started_ago=7200,
              retry_policy={'maxRetries': 3})

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 1
        assert result['reDispatched'] == 0
        assert _row(env)['status'] == 'failed'
        env['sqs'].send_message.assert_not_called()
        assert int(_row(env)['nodeResults']['n1']['retryCount']) == 0

    def test_a_run_inside_its_timeout_is_still_reconciled(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'pending'}, started_ago=30)

        result = watchdog.handler({}, None)

        assert result['reconciled'] == 1
        assert result['timedOut'] == 0
        assert len(env['sqs'].send_message.call_args_list) == 1

    def test_a_run_inside_its_timeout_still_gets_its_stalled_node_redispatched(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'running'}, started_ago=30,
              retry_policy={'maxRetries': 3})

        result = watchdog.handler({}, None)

        assert result['reDispatched'] == 1
        assert result['timedOut'] == 0

    def test_a_timed_out_run_whose_nodes_are_all_terminal_is_still_finalized(self, env):
        """A lost finalize is not a node re-drive: finalizing records what the
        nodes already did, so an old run with every node done completes instead
        of being reported as timed out."""
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'completed'}, started_ago=7200)

        result = watchdog.handler({}, None)

        assert result['reconciled'] == 1
        assert result['timedOut'] == 0
        assert _row(env)['status'] == 'completed'

    def test_time_spent_paused_does_not_count_towards_the_timeout(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'pending'}, started_ago=7200,
              extra_exec={'pausedSeconds': 7000})

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 0
        assert result['reconciled'] == 1

    def test_the_timeout_error_names_the_effective_timeout(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'pending'}, started_ago=7200)

        watchdog.handler({}, None)

        assert '3600s' in _failed_error(env)


class TestWorkflowTimeoutField:
    def test_a_workflow_timeout_shorter_than_the_default_fails_the_run_sooner(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'running'}, started_ago=300,
              timeout=120, node_started_ago=2)

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 1
        assert '120s' in _failed_error(env)

    def test_a_workflow_timeout_longer_than_the_default_keeps_the_run_alive(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'running'}, started_ago=5000,
              timeout=7200, node_started_ago=2)

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 0
        assert _row(env)['status'] == 'running'

    def test_without_a_workflow_timeout_the_deployment_default_applies(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'running'}, started_ago=5000,
              node_started_ago=2)

        assert watchdog.handler({}, None)['timedOut'] == 1

    def test_a_workflow_timeout_is_clamped_to_the_platform_maximum(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'running'},
              started_ago=watchdog.MAX_WORKFLOW_TIMEOUT_SECONDS + 600,
              timeout=10**9, node_started_ago=2)

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 1

    @pytest.mark.parametrize('bad', [0, -30, 'soon', True])
    def test_an_unusable_workflow_timeout_falls_back_to_the_default(self, env, bad):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'running'}, started_ago=5000,
              timeout=bad, node_started_ago=2)

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 1  # default 3600s < 5000s
        assert '3600s' in _failed_error(env)

    def test_a_missing_workflow_row_falls_back_to_the_default(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'running'}, started_ago=5000,
              node_started_ago=2)
        env['wf_table'].delete_item(Key={'workflowId': 'wf'})

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 1


class TestResolveWorkflowTimeout:
    DEFAULT = 3600

    @given(raw=st.one_of(
        st.integers(min_value=-(10**12), max_value=10**12),
        st.floats(allow_nan=True, allow_infinity=True),
        st.decimals(allow_nan=True, allow_infinity=True),
        st.none(), st.booleans(), st.text(max_size=10), st.lists(st.integers(), max_size=2),
    ))
    @settings(max_examples=300, deadline=None)
    def test_result_is_always_a_positive_int_within_the_platform_maximum(self, raw):
        result = watchdog.resolve_workflow_timeout(raw, self.DEFAULT)
        assert isinstance(result, int)
        assert 1 <= result <= watchdog.MAX_WORKFLOW_TIMEOUT_SECONDS

    @given(raw=st.integers(min_value=1, max_value=watchdog.MAX_WORKFLOW_TIMEOUT_SECONDS))
    @settings(max_examples=100, deadline=None)
    def test_valid_values_pass_through(self, raw):
        assert watchdog.resolve_workflow_timeout(raw, self.DEFAULT) == raw

    @given(raw=st.integers(min_value=watchdog.MAX_WORKFLOW_TIMEOUT_SECONDS + 1, max_value=10**12))
    @settings(max_examples=50, deadline=None)
    def test_values_above_the_maximum_are_clamped(self, raw):
        assert watchdog.resolve_workflow_timeout(raw, self.DEFAULT) == watchdog.MAX_WORKFLOW_TIMEOUT_SECONDS

    @pytest.mark.parametrize('raw', [None, 0, -1, 'x', True, False, float('nan'), [], {}])
    def test_unusable_values_fall_back_to_the_default(self, raw):
        assert watchdog.resolve_workflow_timeout(raw, self.DEFAULT) == self.DEFAULT

    def test_decimal_from_dynamodb_is_accepted(self):
        from decimal import Decimal
        assert watchdog.resolve_workflow_timeout(Decimal('900'), self.DEFAULT) == 900

    def test_the_maximum_is_documented_and_bounded(self):
        assert watchdog.MAX_WORKFLOW_TIMEOUT_SECONDS == 86400
        assert 'MAX_WORKFLOW_TIMEOUT_SECONDS' in (watchdog.__doc__ or '')


class TestRetryCapOnStalledNodes:
    def test_a_stalled_node_is_not_redispatched_past_the_platform_cap(self, env):
        cap = retry.MAX_RETRIES_PLATFORM_CAP
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'running'}, started_ago=60,
              retry_policy={'maxRetries': 1000}, retry_counts={'n1': cap})

        result = watchdog.handler({}, None)

        assert result['nodeFailed'] == 1
        assert result['reDispatched'] == 0
        assert _row(env)['status'] == 'failed'
        env['sqs'].send_message.assert_not_called()

    def test_a_stalled_node_below_the_cap_is_still_redispatched(self, env):
        cap = retry.MAX_RETRIES_PLATFORM_CAP
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'running'}, started_ago=60,
              retry_policy={'maxRetries': 1000}, retry_counts={'n1': cap - 1})

        assert watchdog.handler({}, None)['reDispatched'] == 1


class TestBackoffPendingNodesAreNotRedriven:
    def test_a_retry_in_backoff_is_not_reconciled_by_the_sweep(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'pending'}, started_ago=60,
              retry_policy={'maxRetries': 3}, retry_counts={'n1': 1},
              extra_nodes={'n1': {'retryNotBefore': _ahead(300)}})

        result = watchdog.handler({}, None)

        assert result['reconciled'] == 0
        env['sqs'].send_message.assert_not_called()
        assert _row(env)['nodeResults']['n1']['status'] == 'pending'

    def test_a_retry_in_backoff_does_not_hide_another_stalled_node(self, env):
        wf_nodes = [{'id': 'a', 'agentId': 'a', 'data': {'retryPolicy': {'maxRetries': 3}}},
                    {'id': 'b', 'agentId': 'b', 'data': {'retryPolicy': {'maxRetries': 3}}}]
        env['wf_table'].put_item(Item={
            'workflowId': 'wf', 'definition': json.dumps({'nodes': wf_nodes, 'edges': []}),
            'configuration': '{}',
        })
        env['exec_table'].put_item(Item={
            'executionId': 'exec', 'workflowId': 'wf', 'status': 'running',
            'startedAt': _ago(60), 'runId': 'run',
            'nodeResults': {
                'a': {'status': 'pending', 'retryCount': 1, 'retryNotBefore': _ahead(300)},
                'b': {'status': 'running', 'retryCount': 0, 'startedAt': _ago(60)},
            },
        })

        result = watchdog.handler({}, None)

        assert result['reDispatched'] == 1

    def test_a_retry_whose_backoff_has_elapsed_is_reconciled(self, env):
        _seed(env, node_statuses={'n0': 'completed', 'n1': 'pending'}, started_ago=60,
              retry_policy={'maxRetries': 3}, retry_counts={'n1': 1},
              extra_nodes={'n1': {'retryNotBefore': _ago(5)}})

        result = watchdog.handler({}, None)

        assert result['reconciled'] == 1
        assert len(env['sqs'].send_message.call_args_list) == 1
