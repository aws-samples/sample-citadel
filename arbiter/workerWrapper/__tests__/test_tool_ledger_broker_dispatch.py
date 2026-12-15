"""CIT-834: the worker gives a workflow-node child the ledger broker.

The agent child holds no credential for the tool-execution ledger. The worker
passes it the broker's function URL (``CITADEL_LEDGER_BROKER_URL``) only when
the credential vender confirmed that the child's session can call it, and it
asks the vender for a ledger-only session for an agent that declares
``credentialMode: none``. The worker's own process never gets the switch.

All AWS (boto3, the vender, the subprocess) is mocked.
"""
import os as _o, sys as _s; _s.path.insert(0, _o.path.dirname(_o.path.abspath(__file__)))  # noqa: E702
import json
from unittest.mock import MagicMock, patch

import pytest

import worker_governance
from worker_governance import build_subprocess_env

URL = "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-west-2.on.aws/"
SWITCH = "CITADEL_LEDGER_BROKER_URL"
CODE = b"def handler(event, context):\n    return 'ok'\n"
CREDS = {"accessKeyId": "AKIA", "secretAccessKey": "SECRET", "sessionToken": "TOKEN"}
NODE_MESSAGE = {
    'message_type': 'workflow_node', 'execution_id': 'exec-1', 'node_id': 'n0',
    'workflow_id': 'wf-1', 'agent_id': 'agent-A',
    'input': {'taskDetails': 'x'}, 'configuration': {}, 'dispatch_generation': 4,
}
_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table', 'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test', 'CREDENTIAL_VENDER_FUNCTION': 'vender',
}


def _fresh_index(extra_env=None):
    import sys
    sys.modules.pop('index', None)
    with patch.dict('os.environ', {**_ENV, **(extra_env or {})}):
        import index
    return index


def _vender(**fields):
    client = MagicMock()
    client.invoke.return_value = {"Payload": MagicMock(read=lambda: json.dumps(fields).encode())}
    return client


class TestSubprocessEnv:
    def test_the_switch_is_set_for_the_child_when_a_url_is_given(self):
        assert build_subprocess_env({}, ledger_broker_url=URL)[SWITCH] == URL

    def test_the_switch_name_is_the_clients(self):
        from governance import tool_ledger_client
        assert worker_governance.LEDGER_BROKER_URL_ENV == tool_ledger_client.BROKER_URL_ENV == SWITCH

    @pytest.mark.parametrize("value", [None, "", 7])
    def test_nothing_is_set_without_a_url(self, value):
        assert SWITCH not in build_subprocess_env({}, ledger_broker_url=value)

    def test_the_default_is_unchanged(self):
        assert build_subprocess_env({"A": "1"}) == {"A": "1"}


class TestConfiguredUrl:
    @pytest.mark.parametrize("value,usable", [
        (URL, True),
        (None, False),
        ("", False),
        ("https://example.com/", False),
        (URL + "x", False),
        ("http://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-west-2.on.aws/", False),
    ])
    def test_only_a_function_url_is_used(self, value, usable):
        index = _fresh_index({'LEDGER_BROKER_URL': value} if value is not None else None)
        assert index._ledger_broker_url() == (value if usable else '')

    def test_the_worker_process_never_carries_the_switch(self):
        index = _fresh_index({'LEDGER_BROKER_URL': URL})
        assert SWITCH not in _o.environ
        assert index.LEDGER_BROKER_URL == URL


class TestVend:
    def test_the_flag_is_sent_and_a_confirmed_session_fills_the_sink(self):
        index = _fresh_index()
        client = _vender(credentials=CREDS, ledgerBroker=True)
        sink = []
        with patch.object(index, '_get_lambda_client', return_value=client), \
             patch.object(index, 'CREDENTIAL_VENDER_FUNCTION', 'vender'):
            out = index.get_scoped_credentials('agent-A', {'models': ['m']}, org_id='org',
                                               ledger_broker=True, ledger_sink=sink)
        assert out == CREDS and sink == [True]
        assert json.loads(client.invoke.call_args.kwargs['Payload'])['ledgerBroker'] is True

    def test_no_flag_is_sent_by_default(self):
        index = _fresh_index()
        client = _vender(credentials=CREDS)
        with patch.object(index, '_get_lambda_client', return_value=client), \
             patch.object(index, 'CREDENTIAL_VENDER_FUNCTION', 'vender'):
            index.get_scoped_credentials('agent-A', {'models': ['m']}, org_id='org')
        assert 'ledgerBroker' not in json.loads(client.invoke.call_args.kwargs['Payload'])

    @pytest.mark.parametrize("answer", [
        {"credentials": CREDS},
        {"credentials": CREDS, "ledgerBroker": "yes"},
        {"credentials": None, "ledgerBroker": True},
    ])
    def test_an_unconfirmed_session_leaves_the_sink_empty(self, answer):
        index = _fresh_index()
        sink = []
        with patch.object(index, '_get_lambda_client', return_value=_vender(**answer)), \
             patch.object(index, 'CREDENTIAL_VENDER_FUNCTION', 'vender'):
            index.get_scoped_credentials('agent-A', {}, org_id='org',
                                         ledger_broker=True, ledger_sink=sink)
        assert sink == []

    def test_a_none_mode_agent_asks_for_a_ledger_only_session(self):
        index = _fresh_index()
        client = _vender(credentials=CREDS, ledgerBroker=True)
        sink = []
        with patch.object(index, '_get_lambda_client', return_value=client), \
             patch.object(index, 'CREDENTIAL_VENDER_FUNCTION', 'vender'):
            out = index._vend_ledger_only_session('agent-A', 'org', URL, sink)
        sent = json.loads(client.invoke.call_args.kwargs['Payload'])
        assert out == CREDS and sink == [True]
        assert sent['requiredPermissions'] == {} and sent['ledgerBroker'] is True

    def test_no_broker_configured_means_no_vender_call(self):
        index = _fresh_index()
        with patch.object(index, 'get_scoped_credentials') as vend:
            assert index._vend_ledger_only_session('agent-A', 'org', '', []) is None
        vend.assert_not_called()

    def test_a_refused_ledger_session_is_not_a_node_failure(self):
        index = _fresh_index()
        with patch.object(index, '_get_lambda_client', return_value=_vender(error='no')), \
             patch.object(index, 'CREDENTIAL_VENDER_FUNCTION', 'vender'):
            assert index._vend_ledger_only_session('agent-A', 'org', URL, []) is None


class _S3:
    def download_file(self, bucket, key, path):
        with open(path, 'wb') as fh:
            fh.write(CODE)


def _run_node(index, agent_config, vend=None):
    seen = {}

    def run(request, scoped_credentials, extra_env=None, **kwargs):
        seen.update(request=request, creds=scoped_credentials, env=dict(extra_env or {}),
                    mode=kwargs.get('credential_mode'))
        return json.dumps({'response': 'done'})

    events = MagicMock()
    events.put_events.return_value = {'FailedEntryCount': 0}
    row = {'agentId': 'rec-1', 'orgId': 'org-a', 'config': agent_config}
    with patch.object(index, 'load_config_from_dynamodb', return_value=row), \
         patch.object(index, 'load_file_from_s3_into_tmp'), \
         patch.object(index, 'get_scoped_credentials', **(vend or {'return_value': None})) as vend_mock, \
         patch.object(index, 'run_agent_in_subprocess', side_effect=run), \
         patch.object(index, '_resolve_execution_org_id', return_value='org-a'), \
         patch.dict('os.environ', _ENV), \
         patch('index.boto3') as boto:
        boto.client.side_effect = lambda service, *a, **k: events
        index.process_event(dict(NODE_MESSAGE), {})
    return seen, vend_mock, events


def _detail_type(events):
    return events.put_events.call_args.kwargs['Entries'][0]['DetailType']


class TestNodePath:
    def test_a_none_mode_child_gets_a_ledger_only_session_and_the_switch(self):
        index = _fresh_index({'LEDGER_BROKER_URL': URL})

        def vend(agent_id, perms, **kwargs):
            assert perms == {} and kwargs['ledger_broker'] is True
            kwargs['ledger_sink'].append(True)
            return CREDS

        seen, _, events = _run_node(
            index, {'filename': 'agent.py', 'credentialMode': 'none'}, {'side_effect': vend})
        assert _detail_type(events) == 'workflow.node.completed'
        assert seen['creds'] == CREDS
        assert seen['mode'] == 'scoped'
        assert seen['env'][SWITCH] == URL

    def test_a_none_mode_child_whose_vend_fails_stays_credential_less(self):
        index = _fresh_index({'LEDGER_BROKER_URL': URL})
        seen, _, events = _run_node(
            index, {'filename': 'agent.py', 'credentialMode': 'none'}, {'return_value': None})
        assert _detail_type(events) == 'workflow.node.completed'
        assert seen['creds'] is None and seen['mode'] == 'none'
        assert SWITCH not in seen['env']

    def test_without_a_configured_broker_nothing_changes(self):
        index = _fresh_index()
        seen, vend, _ = _run_node(index, {'filename': 'agent.py', 'credentialMode': 'none'})
        vend.assert_not_called()
        assert seen['creds'] is None and seen['mode'] == 'none'
        assert SWITCH not in seen['env']

    def test_a_scoped_child_asks_for_the_broker_and_gets_the_switch_when_confirmed(self):
        index = _fresh_index({'LEDGER_BROKER_URL': URL})

        def vend(agent_id, perms, **kwargs):
            assert kwargs['ledger_broker'] is True
            kwargs['ledger_sink'].append(True)
            return CREDS

        config = {'filename': 'agent.py', 'requiredPermissions': {'models': ['m']}}
        seen, _, _ = _run_node(index, config, {'side_effect': vend})
        assert seen['mode'] == 'scoped' and seen['creds'] == CREDS
        assert seen['env'][SWITCH] == URL

    def test_a_scoped_child_whose_session_was_not_confirmed_gets_no_switch(self):
        index = _fresh_index({'LEDGER_BROKER_URL': URL})
        config = {'filename': 'agent.py', 'requiredPermissions': {'models': ['m']}}
        seen, _, _ = _run_node(index, config, {'return_value': CREDS})
        assert seen['creds'] == CREDS
        assert SWITCH not in seen['env']
