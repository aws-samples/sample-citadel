"""CIT-031 commit 1 — worker-parent half of the parked tool approval flow.

* the park signal in the subprocess envelope reaches the parent
  (``_interpret_agent_result`` / ``run_agent_in_subprocess`` ``awaiting_sink``)
  and is sanitised there (the child is model-influenced);
* a workflow-node dispatch whose child parked emits the awaiting-approval
  event carrying every pending call, and does NOT complete the node;
* the approved call keys the step runner stored for the node reach the
  child through ``CITADEL_APPROVED_TOOL_CALLS``.
"""
from __future__ import annotations

import os as _o
import sys as _s

_s.path.insert(0, _o.path.dirname(_o.path.abspath(__file__)))  # noqa: E402
from _popen_compat import patch_subprocess_run  # noqa: E402

import json  # noqa: E402
import sys  # noqa: E402
from unittest.mock import MagicMock, patch  # noqa: E402

import pytest  # noqa: E402

K1 = 'a' * 64
K2 = 'b' * 64
H1 = 'c' * 64


def _call(key=K1, name='write_db', **over):
    call = {
        'callKey': key, 'toolName': name, 'argsHash': H1,
        'idempotencyKey': f'exec-1#n0#{name}#tu-1', 'toolUseId': 'tu-1',
        'reason': f'require_approval:{name}', 'executionId': 'x', 'nodeId': 'y',
    }
    call.update(over)
    return call


def _fresh_index():
    sys.modules.pop('index', None)
    import index
    return index


NODE_MESSAGE = {
    'message_type': 'workflow_node',
    'execution_id': 'exec-1',
    'node_id': 'n0',
    'workflow_id': 'wf-1',
    'agent_id': 'agent-A',
    'input': {'taskDetails': 'do the thing'},
    'configuration': {},
}
_NODE_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
    'EXECUTIONS_TABLE': 'citadel-executions-test',
}


class TestInterpretAgentResultAwaitingSink:
    def test_sink_is_filled_from_the_envelope_and_response_still_returned(self):
        index = _fresh_index()
        sink: list = []
        stdout = json.dumps({'response': 'r', 'usage': [], 'awaitingApproval': [_call()]})
        out = index._interpret_agent_result(0, stdout, raise_on_error=True, awaiting_sink=sink)
        assert out == 'r'
        assert [c['callKey'] for c in sink] == [K1]

    def test_sink_entries_are_sanitised_to_known_fields(self):
        index = _fresh_index()
        sink: list = []
        raw = [_call(), {'callKey': 'nope', 'toolName': 'x'}, 'junk', _call(key=K2, name='b')]
        stdout = json.dumps({'response': 'r', 'awaitingApproval': raw})
        index._interpret_agent_result(0, stdout, awaiting_sink=sink)
        assert [c['callKey'] for c in sink] == [K1, K2]
        assert set(sink[0]) <= {'callKey', 'toolName', 'argsHash', 'idempotencyKey',
                                'toolUseId', 'reason', 'executionId', 'nodeId'}

    def test_absent_key_leaves_sink_empty(self):
        index = _fresh_index()
        sink: list = []
        index._interpret_agent_result(0, json.dumps({'response': 'r'}), awaiting_sink=sink)
        assert sink == []

    def test_failure_marked_envelope_never_fills_the_sink(self):
        index = _fresh_index()
        sink: list = []
        stdout = json.dumps({
            index.AGENT_EXECUTION_FAILURE_MARKER: True, 'errorClass': 'X', 'error': 'y',
            'awaitingApproval': [_call()],
        })
        with pytest.raises(index.AgentExecutionError):
            index._interpret_agent_result(1, stdout, raise_on_error=True, awaiting_sink=sink)
        assert sink == []

    def test_sink_is_optional(self):
        index = _fresh_index()
        stdout = json.dumps({'response': 'r', 'awaitingApproval': [_call()]})
        assert index._interpret_agent_result(0, stdout) == 'r'


def _run_node(index, *, stdout, table=None, events=None, capture_env=None):
    table = table or MagicMock()
    events = events or MagicMock()
    events.put_events.return_value = {'FailedEntryCount': 0}
    result = MagicMock(returncode=0, stdout=stdout, stderr='')
    resource = MagicMock()
    resource.Table.return_value = table
    with patch('boto3.resource', return_value=resource), \
         patch('boto3.client', return_value=events), \
         patch.object(index, 'load_config_from_dynamodb',
                      return_value={'config': {'filename': 'agent.py', 'credentialMode': 'none'}}), \
         patch.object(index, 'get_scoped_credentials', return_value=None), \
         patch.object(index, 'load_file_from_s3_into_tmp'), \
         patch_subprocess_run(return_value=result) as run:
        index.process_event(dict(NODE_MESSAGE), {})
    if capture_env is not None:
        capture_env.update(run.call_args.kwargs.get('env', {}))
    return table, events


class TestWorkflowNodeParksOnChildSignal:
    def test_awaiting_event_emitted_with_all_calls_and_node_not_completed(self):
        stdout = json.dumps({
            'response': 'partial', 'usage': [],
            'awaitingApproval': [_call(), _call(key=K2, name='drop_db')],
        })
        with patch.dict('os.environ', _NODE_ENV):
            index = _fresh_index()
            table, events = _run_node(index, stdout=stdout)

        entries = [c.kwargs['Entries'][0] for c in events.put_events.call_args_list]
        assert [e['DetailType'] for e in entries] == ['workflow.node.awaiting_approval']
        detail = json.loads(entries[0]['Detail'])
        assert detail['executionId'] == 'exec-1'
        assert detail['nodeId'] == 'n0'
        assert detail['toolName'] == 'write_db'  # first call, back-compat
        assert [c['callKey'] for c in detail['calls']] == [K1, K2]
        assert [c['toolName'] for c in detail['calls']] == ['write_db', 'drop_db']
        # the parked node's output is NOT persisted as a completion
        for call in table.update_item.call_args_list:
            assert call.kwargs['ExpressionAttributeValues'].get(':status') != 'completed'

    def test_scope_ids_come_from_the_dispatch_message_not_the_child(self):
        stdout = json.dumps({'response': 'r', 'awaitingApproval': [
            _call(executionId='evil-exec', nodeId='evil-node'),
        ]})
        with patch.dict('os.environ', _NODE_ENV):
            index = _fresh_index()
            _, events = _run_node(index, stdout=stdout)
        detail = json.loads(events.put_events.call_args.kwargs['Entries'][0]['Detail'])
        assert detail['executionId'] == 'exec-1'
        assert detail['nodeId'] == 'n0'
        assert all('executionId' not in c and 'nodeId' not in c for c in detail['calls'])

    def test_no_signal_still_completes_the_node(self):
        stdout = json.dumps({'response': 'done', 'usage': []})
        with patch.dict('os.environ', _NODE_ENV):
            index = _fresh_index()
            _, events = _run_node(index, stdout=stdout)
        entry = events.put_events.call_args.kwargs['Entries'][0]
        assert entry['DetailType'] == 'workflow.node.completed'


class TestApprovedCallsReachTheChild:
    def _table_with(self, item):
        table = MagicMock()
        table.get_item.return_value = {'Item': item}
        return table

    def test_stored_tool_approvals_are_passed_as_env(self):
        item = {
            'nodeResults': {'n0': {'toolApprovals': {
                K1: {'decidedBy': 'alice'}, K2: {'decidedBy': 'alice'},
            }}},
        }
        env: dict = {}
        with patch.dict('os.environ', _NODE_ENV):
            index = _fresh_index()
            _run_node(index, stdout=json.dumps({'response': 'r'}),
                      table=self._table_with(item), capture_env=env)
        assert sorted(json.loads(env['CITADEL_APPROVED_TOOL_CALLS'])) == [K1, K2]

    def test_read_is_strongly_consistent_and_projected_to_this_node(self):
        table = self._table_with({'nodeResults': {'n0': {'toolApprovals': {K1: {}}}}})
        with patch.dict('os.environ', _NODE_ENV):
            index = _fresh_index()
            with patch.object(index, '_get_dynamodb') as ddb:
                ddb.return_value.Table.return_value = table
                keys = index._read_approved_tool_calls('exec-1', 'n0')
        assert keys == [K1]
        kwargs = table.get_item.call_args.kwargs
        assert kwargs['ConsistentRead'] is True
        assert kwargs['Key'] == {'executionId': 'exec-1'}
        assert 'ProjectionExpression' in kwargs

    def test_no_approvals_means_env_var_absent(self):
        env: dict = {}
        with patch.dict('os.environ', _NODE_ENV):
            index = _fresh_index()
            _run_node(index, stdout=json.dumps({'response': 'r'}),
                      table=self._table_with({'nodeResults': {'n0': {}}}),
                      capture_env=env)
        assert 'CITADEL_APPROVED_TOOL_CALLS' not in env

    def test_read_failure_degrades_to_nothing_approved(self):
        table = MagicMock()
        table.get_item.side_effect = RuntimeError('ddb down')
        with patch.dict('os.environ', _NODE_ENV):
            index = _fresh_index()
            with patch.object(index, '_get_dynamodb') as ddb:
                ddb.return_value.Table.return_value = table
                assert index._read_approved_tool_calls('exec-1', 'n0') == []

    def test_malformed_stored_keys_are_dropped(self):
        table = self._table_with({'nodeResults': {'n0': {'toolApprovals': {
            K1: {}, 'not-a-key': {}, 'A' * 64: {},
        }}}})
        with patch.dict('os.environ', _NODE_ENV):
            index = _fresh_index()
            with patch.object(index, '_get_dynamodb') as ddb:
                ddb.return_value.Table.return_value = table
                assert index._read_approved_tool_calls('exec-1', 'n0') == [K1]

    def test_missing_table_binding_yields_nothing(self):
        with patch.dict('os.environ', _NODE_ENV):
            index = _fresh_index()
            with patch.dict('os.environ', {'EXECUTIONS_TABLE': ''}):
                assert index._read_approved_tool_calls('exec-1', 'n0') == []


class TestBuildSubprocessEnvApprovedCalls:
    def test_serialised_as_json_list(self):
        from worker_governance import build_subprocess_env
        env = build_subprocess_env({}, approved_tool_calls=[K1, K2])
        assert json.loads(env['CITADEL_APPROVED_TOOL_CALLS']) == [K1, K2]

    def test_omitted_when_none_or_empty(self):
        from worker_governance import build_subprocess_env
        assert 'CITADEL_APPROVED_TOOL_CALLS' not in build_subprocess_env({})
        assert 'CITADEL_APPROVED_TOOL_CALLS' not in build_subprocess_env(
            {}, approved_tool_calls=[],
        )
