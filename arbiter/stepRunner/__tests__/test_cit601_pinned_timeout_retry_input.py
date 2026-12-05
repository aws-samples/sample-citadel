"""
CIT-601 (follow-ups to PR #833):

1. ``start_execution`` pins the workflow timeout on the execution row
   (``workflowTimeoutSnapshot``); the watchdog uses the pin and reads the live
   workflow row only for an execution that lacks it, logging and emitting
   ``TimeoutSourceFallback``.
2. A retry re-dispatch carries the input of the first dispatch, not ``{}``; the
   watchdog's lost-event re-drive is unchanged.

DynamoDB is moto-backed; SQS, EventBridge and CloudWatch are mocks.
"""

import json
import logging
import os
import sys
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from unittest.mock import MagicMock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import boto3
import pytest
from moto import mock_aws

import executor
import timeout_watchdog as watchdog

EXEC_TABLE = 'citadel-executions-cit601-moto'
WF_TABLE = 'citadel-workflows-cit601-moto'
PIN = 'workflowTimeoutSnapshot'


def _ago(seconds):
    return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).isoformat()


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
        yield {'exec_table': exec_table, 'wf_table': wf_table, 'sqs': sqs, 'cw': cw}


def _put_workflow(env, *, nodes, edges, timeout=None):
    wf = {'workflowId': 'wf', 'definition': json.dumps({'nodes': nodes, 'edges': edges}),
          'configuration': '{}'}
    if timeout is not None:
        wf['timeout'] = timeout
    env['wf_table'].put_item(Item=wf)


def _put_execution(env, node_results, *, started_ago=300, extra=None):
    item = {'executionId': 'exec', 'workflowId': 'wf', 'status': 'running',
            'startedAt': _ago(started_ago), 'runId': 'run', 'nodeResults': node_results}
    item.update(extra or {})
    env['exec_table'].put_item(Item=item)


def _row(env):
    return env['exec_table'].get_item(Key={'executionId': 'exec'})['Item']


def _chain_workflow(env, *, timeout=None):
    _put_workflow(
        env,
        nodes=[{'id': 'n0', 'agentId': 'a0'}, {'id': 'n1', 'agentId': 'a1'}],
        edges=[{'id': 'e0', 'source': 'n0', 'target': 'n1'}],
        timeout=timeout,
    )


def _running_chain(env, *, started_ago, extra=None, workflow_timeout=None):
    _chain_workflow(env, timeout=workflow_timeout)
    _put_execution(env, {
        'n0': {'nodeId': 'n0', 'agentId': 'a0', 'status': 'completed', 'retryCount': 0},
        'n1': {'nodeId': 'n1', 'agentId': 'a1', 'status': 'running', 'retryCount': 0,
               'startedAt': _ago(2)},
    }, started_ago=started_ago, extra=extra)


def _metric_names(env):
    return [
        d['MetricName']
        for call in env['cw'].put_metric_data.call_args_list
        for d in call.kwargs.get('MetricData', [])
    ]


class TestStartExecutionPinsTheTimeout:
    def _start(self, env, workflow_timeout):
        _put_workflow(env, nodes=[{'id': 'n0', 'agentId': 'a0'}], edges=[],
                      timeout=workflow_timeout)
        env['exec_table'].put_item(Item={
            'executionId': 'exec', 'workflowId': 'wf', 'status': 'pending',
            'runId': 'run', 'nodeResults': {'n0': {'nodeId': 'n0', 'status': 'pending'}},
        })
        executor.start_execution('exec', 'wf')
        return _row(env)

    def test_the_workflow_timeout_is_pinned_on_the_execution_row(self, env):
        assert int(self._start(env, 900)[PIN]) == 900

    def test_a_timeout_above_the_maximum_is_pinned_clamped(self, env):
        row = self._start(env, 10**9)
        assert int(row[PIN]) == watchdog.MAX_WORKFLOW_TIMEOUT_SECONDS

    @pytest.mark.parametrize('raw', [None, 0, -5, 'soon', True])
    def test_no_usable_timeout_is_pinned_as_zero(self, env, raw):
        assert int(self._start(env, raw)[PIN]) == 0

    def test_the_run_is_started_by_the_same_write(self, env):
        row = self._start(env, 900)
        assert row['status'] == 'running'


class TestWatchdogPrefersThePinnedTimeout:
    def test_the_pinned_value_wins_when_the_blueprint_timeout_was_lowered(self, env):
        # Pinned 7200 s; the blueprint now says 120 s. Running for 300 s.
        _running_chain(env, started_ago=300, extra={PIN: 7200}, workflow_timeout=120)

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 0
        assert _row(env)['status'] == 'running'

    def test_the_pinned_value_wins_when_the_blueprint_timeout_was_raised(self, env):
        _running_chain(env, started_ago=300, extra={PIN: 120}, workflow_timeout=7200)

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 1
        assert '120s' in _row(env)['error']

    def test_a_pinned_zero_means_the_deployment_default(self, env):
        _running_chain(env, started_ago=5000, extra={PIN: 0}, workflow_timeout=7200)

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 1
        assert '3600s' in _row(env)['error']

    def test_a_pinned_value_reads_no_workflow_row_and_emits_no_fallback_metric(self, env, caplog):
        _running_chain(env, started_ago=300, extra={PIN: 7200}, workflow_timeout=120)

        with caplog.at_level(logging.WARNING):
            watchdog._execution_timeout_seconds(_row(env), 3600, cache={})

        assert 'TimeoutSourceFallback' not in _metric_names(env)
        assert 'no pinned timeout' not in caplog.text


class TestWatchdogFallbackForUnpinnedExecutions:
    def test_an_unpinned_execution_uses_the_live_workflow_timeout(self, env):
        _running_chain(env, started_ago=300, workflow_timeout=120)

        result = watchdog.handler({}, None)

        assert result['timedOut'] == 1
        assert '120s' in _row(env)['error']

    def test_the_fallback_logs_one_line_for_the_execution(self, env, caplog):
        _running_chain(env, started_ago=300, workflow_timeout=120)

        with caplog.at_level(logging.WARNING, logger=watchdog._logger.name):
            watchdog._execution_timeout_seconds(_row(env), 3600, cache={})

        lines = [r for r in caplog.records if 'no pinned timeout' in r.getMessage()]
        assert len(lines) == 1
        assert 'exec' in lines[0].getMessage() and 'wf' in lines[0].getMessage()

    def test_the_fallback_emits_the_timeout_source_metric_once(self, env):
        _running_chain(env, started_ago=300, workflow_timeout=120)

        watchdog._execution_timeout_seconds(_row(env), 3600, cache={})

        assert _metric_names(env).count('TimeoutSourceFallback') == 1
        call = env['cw'].put_metric_data.call_args_list[-1]
        assert call.kwargs['Namespace'] == 'Citadel/StepRunner'

    def test_a_metric_failure_does_not_break_the_fallback(self, env):
        _running_chain(env, started_ago=300, workflow_timeout=120)
        env['cw'].put_metric_data.side_effect = RuntimeError('throttled')

        assert watchdog._execution_timeout_seconds(_row(env), 3600, cache={}) == 120

    def test_the_fallback_names_its_sunset_in_the_source(self):
        doc = watchdog._execution_timeout_seconds.__doc__
        assert 'SUNSET' in doc and 'MAX_WORKFLOW_TIMEOUT_SECONDS' in doc


def _sent_inputs(env):
    return [json.loads(c.kwargs['MessageBody'])['input']
            for c in env['sqs'].send_message.call_args_list]


RETRY_POLICY = {'maxRetries': 3, 'backoffBase': 1.0, 'backoffMax': 60.0,
                'retryableErrors': ['ThrottlingException']}


def _retry_node(nid, agent):
    return {'id': nid, 'agentId': agent, 'data': {'retryPolicy': RETRY_POLICY}}


class TestRetryRedispatchCarriesTheFirstDispatchInput:
    def test_a_retried_root_node_gets_the_execution_input(self, env):
        _put_workflow(env, nodes=[_retry_node('n0', 'a0')], edges=[])
        _put_execution(env, {'n0': {'nodeId': 'n0', 'agentId': 'a0', 'status': 'running',
                                    'retryCount': 0}},
                       extra={'input': json.dumps({'ticket': 'T-1', 'n': 3})})

        executor.handle_node_failure('exec', 'n0', 'ThrottlingException')

        assert _sent_inputs(env) == [{'ticket': 'T-1', 'n': 3}]

    def test_a_retried_downstream_node_gets_the_predecessor_output(self, env):
        _put_workflow(env, nodes=[{'id': 'n0', 'agentId': 'a0'}, _retry_node('n1', 'a1')],
                      edges=[{'id': 'e0', 'source': 'n0', 'target': 'n1'}])
        _put_execution(env, {
            'n0': {'nodeId': 'n0', 'status': 'completed', 'completedAt': _ago(30),
                   'output': {'summary': 'ok', 'score': Decimal('0.5'), 'count': Decimal('4')}},
            'n1': {'nodeId': 'n1', 'agentId': 'a1', 'status': 'running', 'retryCount': 0},
        })

        executor.handle_node_failure('exec', 'n1', 'ThrottlingException')

        assert _sent_inputs(env) == [{'summary': 'ok', 'score': 0.5, 'count': 4}]

    def test_a_fan_in_node_gets_the_output_of_the_last_completed_predecessor(self, env):
        _put_workflow(
            env,
            nodes=[{'id': 'a', 'agentId': 'xa'}, {'id': 'b', 'agentId': 'xb'},
                   _retry_node('c', 'xc')],
            edges=[{'id': 'e1', 'source': 'a', 'target': 'c'},
                   {'id': 'e2', 'source': 'b', 'target': 'c'}],
        )
        _put_execution(env, {
            'a': {'nodeId': 'a', 'status': 'completed', 'completedAt': _ago(10),
                  'output': {'from': 'a'}},
            'b': {'nodeId': 'b', 'status': 'completed', 'completedAt': _ago(50),
                  'output': {'from': 'b'}},
            'c': {'nodeId': 'c', 'agentId': 'xc', 'status': 'running', 'retryCount': 0},
        })

        executor.handle_node_failure('exec', 'c', 'ThrottlingException')

        assert _sent_inputs(env) == [{'from': 'a'}]

    def test_a_missing_execution_input_still_retries_with_an_empty_object(self, env):
        _put_workflow(env, nodes=[_retry_node('n0', 'a0')], edges=[])
        _put_execution(env, {'n0': {'nodeId': 'n0', 'agentId': 'a0', 'status': 'running',
                                    'retryCount': 0}})

        executor.handle_node_failure('exec', 'n0', 'ThrottlingException')

        assert _sent_inputs(env) == [{}]

    def test_an_unparseable_execution_input_retries_with_an_empty_object(self, env):
        assert executor._rebuild_node_input(
            {'input': '{not json'}, [{'id': 'n0'}], [], 'n0') == {}

    def test_a_non_object_execution_input_yields_an_empty_object(self, env):
        assert executor._rebuild_node_input(
            {'input': '[1, 2]'}, [{'id': 'n0'}], [], 'n0') == {}


class TestWatchdogRedriveIsUnchanged:
    def test_a_lost_event_redrive_still_dispatches_with_an_empty_input(self, env):
        _chain_workflow(env)
        _put_execution(env, {
            'n0': {'nodeId': 'n0', 'status': 'completed', 'completedAt': _ago(30),
                   'output': {'summary': 'ok'}},
            'n1': {'nodeId': 'n1', 'agentId': 'a1', 'status': 'pending', 'retryCount': 0},
        }, started_ago=30, extra={'input': json.dumps({'ticket': 'T-1'})})

        result = watchdog.handler({}, None)

        assert result['reconciled'] == 1
        assert _sent_inputs(env) == [{}]
