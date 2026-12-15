"""A workflow run started with an input hands that input to the root node's agent handler.

The chain, from the execution row to the agent's entry function:

  executor.start_execution   reads the execution row's ``input`` (an AWSJSON string
                             written by the startExecution resolver) and sends it as
                             ``input`` in the root node's SQS dispatch message;
  index.process_event        passes that ``input`` to ``run_agent_in_subprocess`` as
                             the request;
  agent_runner               calls the agent's entry function with the request keys as
                             keyword arguments.

docs/WORKFLOW_USER_GUIDE.md states this behaviour. The test pins it end to end with
no AWS call: boto3 is mocked and the subprocess is replaced by a direct call of the
runner's own invoker.
"""

import copy
import json
import os as _o
import sys as _s
from unittest.mock import MagicMock, patch

_HERE = _o.path.dirname(_o.path.abspath(__file__))
_s.path.insert(0, _o.path.join(_HERE, '..', '..', 'stepRunner'))
_s.path.insert(0, _o.path.join(_HERE, '..'))

RUN_INPUT = {'source': 's3://bucket/key.pdf', 'n': 3}

WORKFLOW = {
    'workflowId': 'wf-1',
    'orgId': 'org-1',
    'name': 'w',
    'status': 'PUBLISHED',
    'definition': json.dumps({
        'nodes': [
            {'id': 'n0', 'type': 'agent', 'agentId': 'agent-A', 'data': {}},
            {'id': 'n1', 'type': 'agent', 'agentId': 'agent-B', 'data': {}},
        ],
        'edges': [{'id': 'e0', 'source': 'n0', 'target': 'n1'}],
    }),
    'configuration': json.dumps({}),
}

WORKER_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
}


def _start_run_and_capture_root_message(monkeypatch):
    import executor

    monkeypatch.setenv('WORKER_QUEUE_URL', 'https://sqs.fake/q')
    workflows, executions, sqs = MagicMock(), MagicMock(), MagicMock()
    workflows.get_item.return_value = {'Item': copy.deepcopy(WORKFLOW)}
    executions.get_item.return_value = {'Item': {
        'executionId': 'exec-1', 'workflowId': 'wf-1', 'orgId': 'org-1',
        'status': 'pending',
        'nodeResults': {n: {'nodeId': n, 'status': 'pending', 'retryCount': 0} for n in ('n0', 'n1')},
        'startedAt': '2025-01-01T00:00:00Z',
        'input': json.dumps(RUN_INPUT),
    }}
    with patch.object(executor, '_check_authority_gate', return_value=(False, None)), \
         patch.object(executor, '_workflows_table', workflows), \
         patch.object(executor, '_executions_table', executions), \
         patch.object(executor, 'events', MagicMock()), \
         patch.object(executor, '_get_sqs_client', return_value=sqs):
        executor.start_execution('exec-1', 'wf-1')
    assert sqs.send_message.call_count == 1, 'only the root node is dispatched'
    return json.loads(sqs.send_message.call_args.kwargs['MessageBody'])


def _run_message_in_worker(body):
    """Process the dispatch message in the worker; return the request it hands to the agent runner."""
    events = MagicMock()
    events.put_events.return_value = {'FailedEntryCount': 0}
    with patch.dict('os.environ', WORKER_ENV), patch('boto3.resource'), patch('boto3.client', return_value=events):
        _s.modules.pop('index', None)
        import index
        assert 'workerWrapper' in index.__file__, index.__file__
        with patch.object(index, 'load_config_from_dynamodb',
                          return_value={'registryStatus': 'APPROVED',
                                        'config': {'filename': 'agent.py', 'credentialMode': 'none'}}), \
             patch.object(index, 'get_scoped_credentials', return_value=None), \
             patch.object(index, 'load_file_from_s3_into_tmp'), \
             patch.object(index, 'run_agent_in_subprocess', return_value='done') as run:
            index.process_event(body, {})
    assert run.call_count == 1
    return run.call_args.args[0]


def test_run_input_reaches_the_root_node_agent_handler(monkeypatch):
    body = _start_run_and_capture_root_message(monkeypatch)
    assert body['node_id'] == 'n0'

    request = _run_message_in_worker(body)

    import agent_runner
    seen = {}

    def handler(**kwargs):
        seen.update(kwargs)
        return {}

    agent_runner._invoke_entry_function(handler, request)
    assert seen == RUN_INPUT
