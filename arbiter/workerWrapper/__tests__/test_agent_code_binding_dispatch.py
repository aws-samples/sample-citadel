"""CIT-625, CIT-750: the worker loads an agent only from the key its record names.

Drives ``process_event`` with the real ``load_file_from_s3_into_tmp`` against a
fake S3 and checks, for both dispatch paths (workflow node, supervisor task):
- a record carrying ``codeSha256`` + ``codeKey`` is read from
  ``agents/{recordId}/{basename}`` only, with the digest verified, and no flat
  ``agents/{basename}`` read is made;
- a digest mismatch fails the dispatch;
- a record without a code key and digest (also with only one of the two) fails
  the dispatch before any S3 read, although a flat object holds code under the
  record's file name.

All AWS (boto3, subprocess) is mocked; no real network or credentials.
"""

import os as _o, sys as _s; _s.path.insert(0, _o.path.dirname(_o.path.abspath(__file__)))  # noqa: E702
from _popen_compat import patch_subprocess_run  # noqa: E402
import hashlib
import json
from unittest.mock import patch, MagicMock

from botocore.exceptions import ClientError

CODE = b"def handler(event, context):\n    return 'ok'\n"
SHA = hashlib.sha256(CODE).hexdigest()
RECORD_ID = 'rec-fab-1'
SCOPED_KEY = f'agents/{RECORD_ID}/agent.py'
FLAT_KEY = 'agents/agent.py'

NODE_MESSAGE = {
    'message_type': 'workflow_node',
    'execution_id': 'exec-1',
    'node_id': 'n0',
    'workflow_id': 'wf-1',
    'agent_id': 'agent-A',
    'input': {'taskDetails': 'do the thing'},
    'configuration': {},
}
SUPERVISOR_MESSAGE = {
    'orchestration_id': 'orch-1',
    'agent_use_id': 'use-1',
    'agent_input': {'taskDetails': 'do the thing'},
    'node': 'agent-A',
}
_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
}


def _fresh_index():
    import sys
    sys.modules.pop('index', None)
    import index
    return index


class FakeS3:
    """download_file serves only the keys it holds and records every request."""

    def __init__(self, objects):
        self.objects = objects
        self.requested = []

    def download_file(self, bucket, key, path):
        self.requested.append(key)
        if key not in self.objects:
            raise ClientError(
                {'Error': {'Code': 'NoSuchKey', 'Message': 'missing'}}, 'GetObject',
            )
        with open(path, 'wb') as fh:
            fh.write(self.objects[key])


def _agent_row(**extra):
    row = {
        'agentId': RECORD_ID,
        'config': {'filename': 'agent.py', 'credentialMode': 'none'},
    }
    row.update(extra)
    return row


def _client_factory(s3, events):
    def factory(service, *args, **kwargs):
        return s3 if service == 's3' else events
    return factory


def _run_node(index, agent_row, s3, events):
    with patch.object(index, 'load_config_from_dynamodb', return_value=agent_row), \
         patch.object(index, 'get_scoped_credentials', return_value=None), \
         patch_subprocess_run(return_value=MagicMock(
             returncode=0, stdout=json.dumps({'response': 'done'}), stderr='')), \
         patch('index.boto3') as mock_boto3:
        mock_boto3.client.side_effect = _client_factory(s3, events)
        index.process_event(dict(NODE_MESSAGE), {})


def _node_detail(events):
    entry = events.put_events.call_args.kwargs['Entries'][0]
    return entry['DetailType'], json.loads(entry['Detail'])


def _events():
    events = MagicMock()
    events.put_events.return_value = {'FailedEntryCount': 0}
    return events


class TestWorkflowNodePath:

    def test_bound_record_reads_only_its_own_key_and_completes(self):
        s3 = FakeS3({SCOPED_KEY: CODE, FLAT_KEY: b'# someone else\n'})
        events = _events()

        with patch.dict('os.environ', _ENV):
            index = _fresh_index()
            _run_node(index, _agent_row(codeSha256=SHA, codeKey=SCOPED_KEY), s3, events)

        assert s3.requested == [SCOPED_KEY]
        detail_type, detail = _node_detail(events)
        assert detail_type == 'workflow.node.completed'
        assert detail['output']['response'] == 'done'

    def test_digest_mismatch_fails_the_node(self):
        s3 = FakeS3({SCOPED_KEY: CODE})
        events = _events()

        with patch.dict('os.environ', _ENV):
            index = _fresh_index()
            _run_node(index, _agent_row(codeSha256='0' * 64, codeKey=SCOPED_KEY), s3, events)

        detail_type, detail = _node_detail(events)
        assert detail_type == 'workflow.node.failed'
        assert s3.requested == [SCOPED_KEY]

    def test_bound_record_with_no_scoped_object_fails_without_a_flat_read(self):
        s3 = FakeS3({FLAT_KEY: b'# another tenant\n'})
        events = _events()

        with patch.dict('os.environ', _ENV):
            index = _fresh_index()
            _run_node(index, _agent_row(codeSha256=SHA, codeKey=SCOPED_KEY), s3, events)

        assert _node_detail(events)[0] == 'workflow.node.failed'
        assert s3.requested == [SCOPED_KEY]

    def test_code_key_naming_another_records_object_fails_the_node(self):
        s3 = FakeS3({'agents/rec-other/agent.py': CODE, SCOPED_KEY: CODE})
        events = _events()

        with patch.dict('os.environ', _ENV):
            index = _fresh_index()
            _run_node(
                index,
                _agent_row(codeSha256=SHA, codeKey='agents/rec-other/agent.py'),
                s3, events,
            )

        assert _node_detail(events)[0] == 'workflow.node.failed'
        assert s3.requested == []

    def test_unbound_record_fails_the_node_without_any_s3_read(self, capsys):
        s3 = FakeS3({FLAT_KEY: b'# another tenant\n', SCOPED_KEY: CODE})
        events = _events()

        with patch.dict('os.environ', _ENV):
            index = _fresh_index()
            _run_node(index, _agent_row(), s3, events)

        assert _node_detail(events)[0] == 'workflow.node.failed'
        assert s3.requested == []
        metrics = [
            json.loads(l) for l in capsys.readouterr().out.splitlines()
            if l.startswith('{') and 'UnboundAgentCodeRefused' in l and '_aws' in l
        ]
        assert len(metrics) == 1

    def test_record_with_only_one_binding_field_fails_the_node(self):
        for extra in ({'codeSha256': SHA}, {'codeKey': SCOPED_KEY}):
            s3 = FakeS3({FLAT_KEY: b'# another tenant\n', SCOPED_KEY: CODE})
            events = _events()

            with patch.dict('os.environ', _ENV):
                index = _fresh_index()
                _run_node(index, _agent_row(**extra), s3, events)

            assert _node_detail(events)[0] == 'workflow.node.failed'
            assert s3.requested == []


class TestSupervisorTaskPath:

    def _run(self, index, agent_row, s3):
        events = _events()
        with patch.object(index, 'load_config_from_dynamodb', return_value=agent_row), \
             patch.object(index, 'get_scoped_credentials', return_value=None), \
             patch.object(index, 'build_subprocess_env', return_value={}), \
             patch.object(index, 'run_agent_in_subprocess', return_value='resp'), \
             patch.object(index, 'post_task_complete') as post_complete, \
             patch('index.boto3') as mock_boto3:
            mock_boto3.client.side_effect = _client_factory(s3, events)
            try:
                index.process_event(dict(SUPERVISOR_MESSAGE), {})
                error = None
            except Exception as exc:  # noqa: BLE001
                error = exc
        return error, post_complete

    def test_bound_record_reads_only_its_own_key(self):
        s3 = FakeS3({SCOPED_KEY: CODE, FLAT_KEY: b'# someone else\n'})

        with patch.dict('os.environ', _ENV):
            index = _fresh_index()
            error, _ = self._run(
                index, _agent_row(codeSha256=SHA, codeKey=SCOPED_KEY), s3,
            )

        assert error is None
        assert s3.requested == [SCOPED_KEY]

    def test_digest_mismatch_refuses_the_dispatch(self):
        s3 = FakeS3({SCOPED_KEY: CODE})

        with patch.dict('os.environ', _ENV):
            index = _fresh_index()
            error, post_complete = self._run(
                index, _agent_row(codeSha256='0' * 64, codeKey=SCOPED_KEY), s3,
            )

        assert isinstance(error, ValueError)
        assert 'digest mismatch' in str(error)
        post_complete.assert_not_called()

    def test_unbound_record_refuses_the_dispatch_without_any_s3_read(self):
        s3 = FakeS3({FLAT_KEY: b'# another tenant\n', SCOPED_KEY: CODE})

        with patch.dict('os.environ', _ENV):
            index = _fresh_index()
            error, post_complete = self._run(index, _agent_row(), s3)

        assert isinstance(error, index.AgentCodeNotBoundError)
        assert s3.requested == []
        post_complete.assert_not_called()
