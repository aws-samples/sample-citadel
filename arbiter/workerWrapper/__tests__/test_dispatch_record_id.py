"""CIT-868: the worker refuses to run an agent record other than the one the
Supervisor gated.

The Supervisor dispatch carries ``agentRecordId`` (the ``agentId`` of the entry
whose release and approval gates it evaluated). ``process_event`` loads the
record by ``node`` (the agent's name) and refuses when the loaded record's
``agentId`` differs, before the tenant guard, the approval gate, any credential
vend or any agent code. A dispatch with no ``agentRecordId`` (a Supervisor from
before this change, during a mixed deploy) still runs and is logged.

All AWS (boto3, subprocess) is mocked; no real network or credentials.
"""

import os as _o, sys as _s; _s.path.insert(0, _o.path.dirname(_o.path.abspath(__file__)))  # noqa: E702
import json
import sys
from unittest.mock import MagicMock, patch

import pytest


_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
}

ORG = 'org-a'


def _message(node, record_id=None, **extra):
    message = {
        'orchestration_id': 'orch-1',
        'agent_use_id': 'use-1',
        'agent_input': {'taskDetails': 'do the thing'},
        'node': node,
        'orgId': ORG,
    }
    if record_id is not None:
        message['agentRecordId'] = record_id
    message.update(extra)
    return message


def _record(agent_id, **extra):
    record = {
        'agentId': agent_id,
        'orgId': ORG,
        'config': {'filename': 'agent.py', 'tools': [], 'credentialMode': 'none'},
        'registryStatus': 'APPROVED',
    }
    record.update(extra)
    return record


def _state():
    state = MagicMock()
    state.enforcement_mode = 'strict'
    state.effective_at = None
    return state


def _fresh_index():
    sys.modules.pop('index', None)
    import index
    return index


class _FakeTable:
    def __init__(self, rows):
        self._rows = rows

    def get_item(self, Key):
        row = self._rows.get(Key['agentId'])
        return {'Item': dict(row)} if row else {}


class _FakeDynamo:
    def __init__(self, rows):
        self._rows = rows

    def Table(self, _name):
        return _FakeTable(self._rows)


def _run(event, rows):
    """Drive process_event with the real loader over ``rows``; return
    (index, run_agent mock, credentials mock, printed lines) or raise."""
    printed = []
    with patch.dict('os.environ', _ENV):
        with patch('boto3.resource'), patch('boto3.client'):
            index = _fresh_index()
            with patch.object(index, '_get_dynamodb', return_value=_FakeDynamo(rows)), \
                 patch.object(index, 'load_governance_state', return_value=_state()), \
                 patch.object(index, 'get_scoped_credentials', return_value=None) as creds, \
                 patch.object(index, 'load_file_from_s3_into_tmp'), \
                 patch.object(index, 'run_agent_in_subprocess', return_value='ok') as run, \
                 patch.object(index, 'post_task_complete'), \
                 patch('builtins.print', side_effect=lambda *a, **k: printed.append(a[0] if a else '')):
                try:
                    index.process_event(event, {})
                    error = None
                except Exception as exc:  # noqa: BLE001 - the test inspects it
                    error = exc
    return index, run, creds, printed, error


def _log_lines(printed, action):
    out = []
    for line in printed:
        if not isinstance(line, str) or not line.startswith('{'):
            continue
        try:
            doc = json.loads(line)
        except ValueError:
            continue
        if doc.get('action') == action:
            out.append(doc)
    return out


class TestTheAttack:
    """Record A is named like record B's id; the Supervisor gated A."""

    ROWS = {
        'rec-b': _record('rec-b'),
    }

    def test_a_dispatch_gated_on_another_record_is_refused(self):
        event = _message(node='rec-b', record_id='rec-a')

        index, run, creds, _printed, error = _run(event, self.ROWS)

        assert isinstance(error, index.AgentRecordMismatchError)
        run.assert_not_called()
        creds.assert_not_called()

    def test_the_refusal_is_logged_with_both_ids_and_no_agent_content(self):
        event = _message(node='rec-b', record_id='rec-a')

        _index, _run_mock, _creds, printed, _error = _run(event, self.ROWS)

        lines = _log_lines(printed, 'agent_record_mismatch')
        assert len(lines) == 1
        assert lines[0]['level'] == 'ERROR'
        assert lines[0]['gatedRecordId'] == 'rec-a'
        assert lines[0]['loadedRecordId'] == 'rec-b'
        assert 'config' not in lines[0]

    def test_the_refusal_comes_before_the_approval_and_tenant_checks(self):
        # The loaded record is not approved and belongs to another
        # organisation: the mismatch is still what is reported.
        rows = {'rec-b': _record('rec-b', orgId='org-other', registryStatus='REJECTED')}
        event = _message(node='rec-b', record_id='rec-a')

        index, run, _creds, _printed, error = _run(event, rows)

        assert isinstance(error, index.AgentRecordMismatchError)
        run.assert_not_called()


class TestAMatchingDispatchRuns:
    def test_the_gated_record_is_the_loaded_record(self):
        rows = {'rec-a': _record('rec-a')}

        _index, run, _creds, _printed, error = _run(
            _message(node='rec-a', record_id='rec-a'), rows
        )

        assert error is None
        run.assert_called_once()

    def test_a_name_keyed_pointer_resolves_to_the_gated_record(self):
        rows = {
            'my-agent': {
                'agentId': 'my-agent',
                'orgId': ORG,
                '_canonicalRecordId': 'rec-a',
                'config': {},
                'registryStatus': 'APPROVED',
            },
            'rec-a': _record('rec-a'),
        }

        _index, run, _creds, _printed, error = _run(
            _message(node='my-agent', record_id='rec-a'), rows
        )

        assert error is None
        run.assert_called_once()

    def test_a_name_keyed_pointer_to_another_record_is_refused(self):
        rows = {
            'my-agent': {
                'agentId': 'my-agent',
                'orgId': ORG,
                '_canonicalRecordId': 'rec-other',
                'config': {},
                'registryStatus': 'APPROVED',
            },
            'rec-other': _record('rec-other'),
        }

        index, run, _creds, _printed, error = _run(
            _message(node='my-agent', record_id='rec-a'), rows
        )

        assert isinstance(error, index.AgentRecordMismatchError)
        run.assert_not_called()


class TestAnIdThatCannotMatch:
    def test_a_loaded_record_with_no_agent_id_is_refused(self):
        rows = {'rec-a': _record('rec-a')}
        del rows['rec-a']['agentId']

        index, run, _creds, _printed, error = _run(
            _message(node='rec-a', record_id='rec-a'), rows
        )

        assert isinstance(error, index.AgentRecordMismatchError)
        run.assert_not_called()

    @pytest.mark.parametrize('bad', ['', 7, ['rec-a'], {'id': 'rec-a'}])
    def test_a_malformed_id_is_refused_not_ignored(self, bad):
        rows = {'rec-a': _record('rec-a')}
        event = _message(node='rec-a')
        event['agentRecordId'] = bad

        index, run, _creds, _printed, error = _run(event, rows)

        assert isinstance(error, index.AgentRecordMismatchError)
        run.assert_not_called()

    def test_an_id_that_differs_only_in_case_is_refused(self):
        rows = {'rec-a': _record('rec-a')}

        index, run, _creds, _printed, error = _run(
            _message(node='rec-a', record_id='REC-A'), rows
        )

        assert isinstance(error, index.AgentRecordMismatchError)
        run.assert_not_called()


class TestMixedDeploy:
    def test_a_dispatch_with_no_id_still_runs(self):
        rows = {'rec-a': _record('rec-a')}

        _index, run, _creds, _printed, error = _run(_message(node='rec-a'), rows)

        assert error is None
        run.assert_called_once()

    def test_a_dispatch_with_no_id_is_logged_with_the_loaded_record(self):
        rows = {'rec-a': _record('rec-a')}

        _index, _run_mock, _creds, printed, _error = _run(_message(node='rec-a'), rows)

        lines = _log_lines(printed, 'dispatch_without_record_id')
        assert len(lines) == 1
        assert lines[0]['level'] == 'WARN'
        assert lines[0]['loadedRecordId'] == 'rec-a'

    def test_a_dispatch_with_an_id_logs_no_missing_id_line(self):
        rows = {'rec-a': _record('rec-a')}

        _index, _run_mock, _creds, printed, _error = _run(
            _message(node='rec-a', record_id='rec-a'), rows
        )

        assert _log_lines(printed, 'dispatch_without_record_id') == []

    def test_the_other_gates_still_apply_to_a_dispatch_with_no_id(self):
        rows = {'rec-a': _record('rec-a', registryStatus='REJECTED')}

        index, run, _creds, _printed, error = _run(_message(node='rec-a'), rows)

        assert isinstance(error, index.RecordNotApprovedError)
        run.assert_not_called()


def test_the_refusal_class_is_never_auto_retried_by_the_failure_taxonomy():
    from common import failure_taxonomy

    assert failure_taxonomy.classify('AgentRecordMismatchError') == failure_taxonomy.FailureClass.UNKNOWN
