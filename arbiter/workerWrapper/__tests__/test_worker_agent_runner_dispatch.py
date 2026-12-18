"""The worker hands every agent run to the agent runner function (CIT-812).

The worker holds the broad execution role. It runs no agent code: it sends the
request, the vended scoped credentials and the files the child needs to the
runner function (``agent_runner_host``) and interprets the answer exactly as it
interpreted the child's output before.

Pinned here:

* routing: no child process is ever spawned in the worker, and a missing runner
  name refuses the run instead of falling back to running the code in-process;
* what crosses the boundary: the scoped credentials, never one of the worker's
  own ambient credentials, and the three files (module, snapshot, outbox);
* the result envelope is the one ``run_agent_in_subprocess`` always returned;
* failure mapping and the invoke client settings;
* end to end across a real process boundary: the process that runs agent code
  never holds the worker's credentials.
"""
from __future__ import annotations

import base64
import io
import json
import os
import subprocess
import sys
import textwrap
from unittest.mock import MagicMock, patch

import pytest

_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
    'EXECUTIONS_TABLE': 'citadel-executions-test',
    'AGENT_RUNNER_FUNCTION': 'citadel-agent-runner-tenant-test',
}

_SCOPED = {
    'accessKeyId': 'ASIASCOPEDKEY',
    'secretAccessKey': 'scoped-secret-value',
    'sessionToken': 'scoped-token-value',
}

_WORKER_CREDENTIALS = {
    'AWS_ACCESS_KEY_ID': 'WORKERSECRET-akid',
    'AWS_SECRET_ACCESS_KEY': 'WORKERSECRET-secret',
    'AWS_SESSION_TOKEN': 'WORKERSECRET-session',
    'AWS_SECURITY_TOKEN': 'WORKERSECRET-security',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI': 'http://WORKERSECRET-container',
    'AWS_CONTAINER_AUTHORIZATION_TOKEN': 'WORKERSECRET-container-auth',
    'AWS_WEB_IDENTITY_TOKEN_FILE': '/WORKERSECRET/token',
    'AWS_LAMBDA_RUNTIME_API': 'WORKERSECRET-runtime:9001',
}


def _b64(data: bytes | str) -> str:
    raw = data.encode() if isinstance(data, str) else data
    return base64.b64encode(raw).decode()


@pytest.fixture(autouse=True)
def _no_lambda_env(monkeypatch):
    monkeypatch.delenv('AWS_LAMBDA_FUNCTION_NAME', raising=False)
    monkeypatch.delenv('LAMBDA_TASK_ROOT', raising=False)


@pytest.fixture
def index(tmp_path, monkeypatch):
    sys.modules.pop('index', None)
    sys.modules.pop('agent_runner_host', None)
    with patch.dict(os.environ, _ENV):
        import index as idx
    for key, value in _ENV.items():
        monkeypatch.setenv(key, value)
    root = tmp_path / 'tmp'
    root.mkdir()
    monkeypatch.setattr(idx, 'INVOCATION_TMP_ROOT', str(root))
    yield idx
    idx._end_invocation_dir()
    sys.modules.pop('index', None)
    sys.modules.pop('agent_runner_host', None)


_CHILD = textwrap.dedent(
    """
    import json, os, sys
    payload = json.load(sys.stdin)
    outbox = os.environ.get('CITADEL_GOVERNANCE_FINDINGS_OUTBOX')
    if outbox:
        with open(outbox, 'a') as fh:
            fh.write(json.dumps({'finding': 'from-child'}) + '\\n')
    mode = payload['request'].get('mode')
    if mode == 'fail':
        sys.exit(7)
    if mode == 'marker':
        print(json.dumps({'agentExecutionFailed': True, 'errorClass': 'ValueError', 'error': 'bad'}))
        sys.exit(0)
    print(json.dumps({'response': 'answer', 'usage': [], 'seen_env': sorted(os.environ)}))
    """
)


@pytest.fixture
def runner(index, tmp_path):
    """Route the worker's invoke into the real runner handler and a real child."""
    import agent_runner_host as host

    script = tmp_path / 'child.py'
    script.write_text(_CHILD)
    calls: list[dict] = []

    def invoke(payload: bytes, tenant_id=None) -> dict:
        event = json.loads(payload)
        calls.append(event)
        return host.handle_event(event, None)

    with patch.object(host, 'AGENT_RUNNER_PATH', str(script)), \
         patch.object(index, '_invoke_agent_runner', side_effect=invoke):
        yield calls


def _run(index, request=None, creds=None, mode='none', **kw):
    return index.run_agent_in_subprocess(
        request if request is not None else {'prompt': 'hi'},
        creds, kw.pop('extra_env', None), credential_mode=mode,
        tenant_org_id=kw.pop('tenant_org_id', 'org-test'), **kw)


# ---------------------------------------------------------------------------
# Routing
# ---------------------------------------------------------------------------

class TestRouting:
    def test_the_worker_never_spawns_a_process_for_agent_code(self, index, runner):
        with patch('subprocess.Popen', side_effect=AssertionError('worker spawned a child')) as popen:
            # the runner handler spawns the child; only the worker side must not
            with patch.object(index, '_invoke_agent_runner',
                              return_value={'version': 1, 'returncode': 0, 'timedOut': False,
                                            'stdout': json.dumps({'response': 'x', 'usage': []}),
                                            'stderr': '', 'outbox': None}):
                assert _run(index) == 'x'
        popen.assert_not_called()

    def test_worker_module_has_no_spawn_or_hardening_code(self, index):
        for name in ('_spawn_agent_child', '_kill_process_group', 'harden_parent_process'):
            assert not hasattr(index, name), name

    def test_a_missing_runner_name_refuses_the_run(self, index, monkeypatch):
        monkeypatch.delenv('AGENT_RUNNER_FUNCTION')
        with patch('subprocess.Popen') as popen, patch.object(index, '_get_agent_runner_client') as client:
            with pytest.raises(index.AgentExecutionError) as ei:
                _run(index)
        popen.assert_not_called()
        client.assert_not_called()
        assert ei.value.error_class == 'AgentRunnerNotConfigured'

    def test_scoped_mode_without_credentials_is_refused_before_anything_is_sent(self, index, runner):
        from credential_guard import CredentialRefusal
        with pytest.raises(CredentialRefusal):
            _run(index, mode='scoped', creds=None)
        assert runner == []

    def test_unknown_credential_mode_is_refused_before_anything_is_sent(self, index, runner):
        from credential_guard import CredentialRefusal
        with pytest.raises(CredentialRefusal):
            _run(index, mode='ambient')
        assert runner == []


# ---------------------------------------------------------------------------
# What crosses the boundary
# ---------------------------------------------------------------------------

class TestPayload:
    def test_none_of_the_workers_own_credentials_are_sent(self, index, runner, monkeypatch):
        for key, value in _WORKER_CREDENTIALS.items():
            monkeypatch.setenv(key, value)
        _run(index, creds=_SCOPED, mode='scoped')
        wire = json.dumps(runner[0])
        assert 'WORKERSECRET' not in wire

    def test_scoped_credentials_are_sent_and_nothing_else_of_the_vend_response(self, index, runner):
        creds = dict(_SCOPED, expiration='2026-12-14T00:00:00Z', roleArn='arn:aws:iam::1:role/x')
        _run(index, creds=creds, mode='scoped')
        assert runner[0]['credentialMode'] == 'scoped'
        assert runner[0]['scopedCredentials'] == _SCOPED

    def test_credential_less_mode_sends_no_credentials(self, index, runner):
        _run(index, mode='none')
        assert runner[0]['credentialMode'] == 'none'
        assert runner[0]['scopedCredentials'] is None

    def test_application_configuration_is_forwarded(self, index, runner, monkeypatch):
        monkeypatch.setenv('TOOL_EXECUTION_LEDGER_TABLE', 'ledger-table')
        _run(index)
        assert runner[0]['baseEnv']['TOOL_EXECUTION_LEDGER_TABLE'] == 'ledger-table'

    def test_extra_env_and_request_are_forwarded(self, index, runner):
        _run(index, request={'prompt': 'p'}, extra_env={'CITADEL_AGENT_ID': 'a1'})
        assert runner[0]['extraEnv']['CITADEL_AGENT_ID'] == 'a1'
        assert runner[0]['request'] == {'prompt': 'p'}
        assert runner[0]['version'] == 1
        assert runner[0]['timeoutSeconds'] == 840

    def test_the_loaded_agent_module_is_sent_as_source(self, index, runner):
        with open(index.loaded_module_path(), 'w') as fh:
            fh.write('def run():\n    return 1\n')
        _run(index)
        assert base64.b64decode(runner[0]['moduleSource']).decode() == 'def run():\n    return 1\n'

    def test_no_loaded_module_sends_none(self, index, runner):
        _run(index)
        assert runner[0]['moduleSource'] is None

    def test_the_governance_snapshot_file_is_sent_by_content(self, index, runner, tmp_path):
        snap = tmp_path / 'snap.pkl'
        snap.write_bytes(b'\x80\x04pickled')
        _run(index, extra_env={'CITADEL_GOVERNANCE_STATE_FILE': str(snap),
                               'CITADEL_GOVERNANCE_STATE_SHA256': 'deadbeef'})
        assert base64.b64decode(runner[0]['governanceSnapshot']) == b'\x80\x04pickled'
        assert runner[0]['extraEnv']['CITADEL_GOVERNANCE_STATE_SHA256'] == 'deadbeef'

    def test_an_unreadable_snapshot_is_sent_as_none_and_logged(self, index, runner, capsys):
        _run(index, extra_env={'CITADEL_GOVERNANCE_STATE_FILE': '/nonexistent/snap.pkl'})
        assert runner[0]['governanceSnapshot'] is None
        assert 'governance_snapshot_unreadable' in capsys.readouterr().out

    def test_an_outbox_is_requested_only_when_the_worker_prepared_one(self, index, runner, tmp_path):
        _run(index)
        assert runner[0]['wantOutbox'] is False
        outbox = tmp_path / 'outbox.jsonl'
        outbox.write_text('')
        _run(index, extra_env={'CITADEL_GOVERNANCE_FINDINGS_OUTBOX': str(outbox)})
        assert runner[1]['wantOutbox'] is True

    def test_a_request_too_large_for_a_synchronous_invoke_is_refused_unsent(self, index, runner):
        with pytest.raises(index.AgentExecutionError) as ei:
            _run(index, request={'blob': 'x' * 6_000_000})
        assert ei.value.error_class == 'AgentRunnerPayloadTooLarge'
        assert runner == []
        assert 'xxxx' not in str(ei.value)

    def test_wire_constants_match_the_modules_that_produce_and_consume_them(self, index):
        import agent_runner_host as host
        import constitution_gate
        from worker_governance import build_subprocess_env
        env = build_subprocess_env(
            {}, governance_snapshot_path='/x', governance_findings_outbox_path='/y',
            governance_snapshot_sha256='z')
        assert host.SNAPSHOT_FILE_ENV in env
        assert host.FINDINGS_OUTBOX_ENV == constitution_gate.FINDINGS_OUTBOX_ENV
        assert host.FINDINGS_OUTBOX_ENV in env


# ---------------------------------------------------------------------------
# Results
# ---------------------------------------------------------------------------

class TestResult:
    def test_the_answer_comes_back_as_the_child_envelope_response(self, index, runner):
        assert _run(index) == 'answer'

    def test_usage_still_reaches_the_sink(self, index):
        usage = [{'model': 'm', 'inputTokens': 1, 'outputTokens': 2}]
        out = {'version': 1, 'returncode': 0, 'timedOut': False, 'stderr': '', 'outbox': None,
               'stdout': json.dumps({'response': 'r', 'usage': usage})}
        sink: list = []
        with patch.object(index, '_invoke_agent_runner', return_value=out):
            assert _run(index, usage_sink=sink) == 'r'
        assert sink and sink[0]['inputTokens'] == 1

    def test_a_failure_marked_envelope_raises_with_the_agent_error_class(self, index, runner):
        with pytest.raises(index.AgentExecutionError) as ei:
            _run(index, request={'mode': 'marker'})
        assert ei.value.error_class == 'ValueError'

    def test_non_zero_exit_raises_on_the_node_path(self, index, runner):
        with pytest.raises(index.AgentExecutionError) as ei:
            _run(index, request={'mode': 'fail'}, raise_on_error=True)
        assert ei.value.error_class == 'AgentSubprocessError'

    def test_non_zero_exit_degrades_on_the_supervisor_path(self, index, runner):
        assert _run(index, request={'mode': 'fail'}) == index._SUBPROCESS_FALLBACK_RESPONSE

    def test_child_stderr_is_logged(self, index, capsys):
        out = {'version': 1, 'returncode': 0, 'timedOut': False, 'outbox': None,
               'stdout': json.dumps({'response': 'r'}), 'stderr': 'agent said hello'}
        with patch.object(index, '_invoke_agent_runner', return_value=out):
            _run(index)
        assert '[agent stderr] agent said hello' in capsys.readouterr().out

    def test_findings_the_child_queued_land_in_the_workers_outbox_file(self, index, runner, tmp_path):
        outbox = tmp_path / 'outbox.jsonl'
        outbox.write_text('')
        _run(index, extra_env={'CITADEL_GOVERNANCE_FINDINGS_OUTBOX': str(outbox)})
        assert json.loads(outbox.read_text().splitlines()[0]) == {'finding': 'from-child'}

    def test_findings_reach_the_workers_outbox_as_exact_bytes(self, index, tmp_path):
        outbox = tmp_path / 'outbox.jsonl'
        outbox.write_text('')
        out = {'version': 1, 'returncode': 0, 'timedOut': False, 'stderr': '',
               'stdout': json.dumps({'response': 'r'}), 'outbox': _b64(b'\xff\xfe not utf-8\n')}
        with patch.object(index, '_invoke_agent_runner', return_value=out):
            _run(index, extra_env={'CITADEL_GOVERNANCE_FINDINGS_OUTBOX': str(outbox)})
        assert outbox.read_bytes() == b'\xff\xfe not utf-8\n'

    def test_an_outbox_that_is_not_base64_fails_the_run(self, index, tmp_path):
        outbox = tmp_path / 'outbox.jsonl'
        outbox.write_text('')
        out = {'version': 1, 'returncode': 0, 'timedOut': False, 'stderr': '',
               'stdout': json.dumps({'response': 'r'}), 'outbox': '***'}
        with patch.object(index, '_invoke_agent_runner', return_value=out):
            with pytest.raises(index.AgentExecutionError) as ei:
                _run(index, extra_env={'CITADEL_GOVERNANCE_FINDINGS_OUTBOX': str(outbox)})
        assert ei.value.error_class == 'AgentRunnerBadResponse'

    def test_findings_are_delivered_even_when_the_run_fails(self, index, runner, tmp_path):
        outbox = tmp_path / 'outbox.jsonl'
        outbox.write_text('')
        with pytest.raises(index.AgentExecutionError):
            _run(index, request={'mode': 'fail'}, raise_on_error=True,
                 extra_env={'CITADEL_GOVERNANCE_FINDINGS_OUTBOX': str(outbox)})
        assert 'from-child' in outbox.read_text()

    def test_a_timeout_in_the_runner_raises_timeout_expired_and_still_delivers_findings(
        self, index, tmp_path,
    ):
        outbox = tmp_path / 'outbox.jsonl'
        outbox.write_text('')
        out = {'version': 1, 'returncode': -9, 'timedOut': True, 'stdout': 'partial', 'stderr': '',
               'outbox': _b64('{"finding": "before-timeout"}\n')}
        with patch.object(index, '_invoke_agent_runner', return_value=out):
            with pytest.raises(subprocess.TimeoutExpired):
                _run(index, extra_env={'CITADEL_GOVERNANCE_FINDINGS_OUTBOX': str(outbox)})
        assert 'before-timeout' in outbox.read_text()

    @pytest.mark.parametrize('bad', [
        None, 'text', {}, {'version': 2},
        {'version': 1, 'returncode': 'x', 'timedOut': False, 'stdout': '', 'stderr': '', 'outbox': None},
        {'version': 1, 'returncode': 0, 'timedOut': False, 'stdout': 5, 'stderr': '', 'outbox': None},
        {'version': 1, 'returncode': 0, 'timedOut': False, 'stdout': '', 'stderr': '', 'outbox': 5},
    ])
    def test_a_malformed_runner_response_fails_the_run(self, index, bad):
        with patch.object(index, '_invoke_agent_runner', return_value=bad):
            with pytest.raises(index.AgentExecutionError) as ei:
                _run(index)
        assert ei.value.error_class == 'AgentRunnerBadResponse'


# ---------------------------------------------------------------------------
# The Lambda invoke itself
# ---------------------------------------------------------------------------

def _invoke_response(body: dict, function_error: str | None = None) -> dict:
    resp = {'StatusCode': 200, 'Payload': io.BytesIO(json.dumps(body).encode())}
    if function_error:
        resp['FunctionError'] = function_error
    return resp


class TestInvoke:
    def test_invokes_the_named_function_synchronously_with_the_payload(self, index):
        client = MagicMock()
        result = {'version': 1, 'returncode': 0, 'timedOut': False, 'stdout': '{}', 'stderr': '', 'outbox': None}
        client.invoke.return_value = _invoke_response(result)
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            assert index._invoke_agent_runner(b'{"version": 1}', 'org-test') == result
        kwargs = client.invoke.call_args.kwargs
        assert kwargs['FunctionName'] == 'citadel-agent-runner-tenant-test'
        assert kwargs['InvocationType'] == 'RequestResponse'
        assert kwargs['Payload'] == b'{"version": 1}'
        assert kwargs['TenantId'] == 'org-test'  # CIT-866: the function has tenant isolation

    def test_client_waits_for_a_full_agent_run_and_never_retries(self):
        sys.modules.pop('index', None)
        with patch.dict(os.environ, _ENV):
            import index as idx
        idx._agent_runner_client = None
        with patch('boto3.client') as make:
            idx._get_agent_runner_client()
        sys.modules.pop('index', None)
        config = make.call_args.kwargs['config']
        assert config.read_timeout >= 900
        assert config.retries['max_attempts'] == 1

    def test_a_function_error_fails_the_run_without_echoing_the_payload(self, index):
        client = MagicMock()
        client.invoke.return_value = _invoke_response(
            {'errorType': 'AgentRunnerRequestError', 'errorMessage': 'baseEnv must be an object of strings'},
            function_error='Unhandled')
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            with pytest.raises(index.AgentExecutionError) as ei:
                index._invoke_agent_runner(b'{"scopedCredentials": "SECRETVALUE"}', 'org-test')
        assert ei.value.error_class == 'AgentRunnerError'
        assert 'AgentRunnerRequestError' in ei.value.message
        assert 'SECRETVALUE' not in ei.value.message

    def test_a_failed_invoke_call_fails_the_run_and_is_not_retried(self, index):
        client = MagicMock()
        client.invoke.side_effect = RuntimeError('connection reset SECRETVALUE')
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            with pytest.raises(index.AgentExecutionError) as ei:
                index._invoke_agent_runner(b'{}', 'org-test')
        assert client.invoke.call_count == 1
        assert ei.value.error_class == 'AgentRunnerUnavailable'

    def test_a_non_json_payload_fails_the_run(self, index):
        client = MagicMock()
        client.invoke.return_value = {'StatusCode': 200, 'Payload': io.BytesIO(b'not json')}
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            with pytest.raises(index.AgentExecutionError) as ei:
                index._invoke_agent_runner(b'{}', 'org-test')
        assert ei.value.error_class == 'AgentRunnerBadResponse'


# ---------------------------------------------------------------------------
# The runner-failure metric (CIT-872)
# ---------------------------------------------------------------------------
#
# The runner process exits after every run (CIT-852), so Lambda's own Errors
# metric for the runner counts every run and says nothing about a failed one.
# The worker is the invoker: it counts the runs the runner itself failed.

def _failure_metric_docs(out: str) -> list[dict]:
    docs = []
    for line in out.splitlines():
        if line.startswith('{') and '"_aws"' in line:
            doc = json.loads(line)
            if 'AgentRunnerFailed' in doc:
                docs.append(doc)
    return docs


def _failure_log_lines(out: str) -> list[dict]:
    return [json.loads(line) for line in out.splitlines()
            if line.startswith('{') and '"agent_runner_failed"' in line]


def _good_envelope() -> dict:
    return {'version': 1, 'returncode': 0, 'timedOut': False, 'stderr': '',
            'stdout': json.dumps({'response': 'r', 'usage': []}), 'outbox': None}


class TestRunnerFailureMetric:
    def test_a_function_error_counts_one_failed_runner_run(self, index, capsys):
        client = MagicMock()
        client.invoke.return_value = _invoke_response(
            {'errorType': 'AgentRunnerRequestError', 'errorMessage': 'bad'},
            function_error='Unhandled')
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            with pytest.raises(index.AgentExecutionError):
                index._invoke_agent_runner(b'{}', 'org-test')
        docs = _failure_metric_docs(capsys.readouterr().out)
        assert len(docs) == 1
        assert docs[0]['AgentRunnerFailed'] == 1
        metrics = docs[0]['_aws']['CloudWatchMetrics'][0]
        assert metrics['Namespace'] == 'Citadel/Workflows'
        assert metrics['Metrics'] == [{'Name': 'AgentRunnerFailed', 'Unit': 'Count'}]
        assert metrics['Dimensions'] == [[]]

    def test_a_failed_invoke_call_counts_one(self, index, capsys):
        client = MagicMock()
        client.invoke.side_effect = RuntimeError('connection reset')
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            with pytest.raises(index.AgentExecutionError):
                index._invoke_agent_runner(b'{}', 'org-test')
        assert len(_failure_metric_docs(capsys.readouterr().out)) == 1

    def test_a_non_json_payload_counts_one(self, index, capsys):
        client = MagicMock()
        client.invoke.return_value = {'StatusCode': 200, 'Payload': io.BytesIO(b'not json')}
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            with pytest.raises(index.AgentExecutionError):
                index._invoke_agent_runner(b'{}', 'org-test')
        assert len(_failure_metric_docs(capsys.readouterr().out)) == 1

    def test_a_response_of_the_wrong_shape_counts_one(self, index, capsys):
        with patch.object(index, '_invoke_agent_runner', return_value={'version': 2}):
            with pytest.raises(index.AgentExecutionError):
                _run(index)
        assert len(_failure_metric_docs(capsys.readouterr().out)) == 1

    def test_an_outbox_that_is_not_base64_counts_one(self, index, capsys, tmp_path):
        outbox = tmp_path / 'outbox.jsonl'
        outbox.write_text('')
        out = dict(_good_envelope(), outbox='***')
        with patch.object(index, '_invoke_agent_runner', return_value=out):
            with pytest.raises(index.AgentExecutionError):
                _run(index, extra_env={'CITADEL_GOVERNANCE_FINDINGS_OUTBOX': str(outbox)})
        assert len(_failure_metric_docs(capsys.readouterr().out)) == 1

    def test_a_good_answer_counts_nothing(self, index, capsys):
        client = MagicMock()
        client.invoke.return_value = _invoke_response(_good_envelope())
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            index._invoke_agent_runner(b'{}', 'org-test')
        assert _failure_metric_docs(capsys.readouterr().out) == []

    def test_an_agent_that_fails_is_not_a_runner_failure(self, index, capsys):
        # The runner answered normally; the child exited non-zero. The runner
        # did its job, so this is a node failure, not a runner failure.
        out = dict(_good_envelope(), returncode=7, stdout='')
        with patch.object(index, '_invoke_agent_runner', return_value=out):
            with pytest.raises(index.AgentExecutionError):
                _run(index, raise_on_error=True)
        assert _failure_metric_docs(capsys.readouterr().out) == []

    def test_a_payload_over_the_invoke_limit_is_not_a_runner_failure(self, index, capsys, monkeypatch):
        monkeypatch.setattr(index, 'AGENT_RUNNER_MAX_REQUEST_BYTES', 10)
        with pytest.raises(index.AgentExecutionError) as ei:
            _run(index)
        assert ei.value.error_class == 'AgentRunnerPayloadTooLarge'
        assert _failure_metric_docs(capsys.readouterr().out) == []

    def test_the_log_line_names_the_kind_and_holds_no_payload_text(self, index, capsys):
        client = MagicMock()
        client.invoke.side_effect = RuntimeError('connection reset SECRETVALUE')
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            with pytest.raises(index.AgentExecutionError):
                index._invoke_agent_runner(b'{"scopedCredentials": "SECRETVALUE"}', 'org-test')
        out = capsys.readouterr().out
        lines = _failure_log_lines(out)
        assert len(lines) == 1
        assert lines[0]['kind'] == 'unavailable'
        assert lines[0]['metric'] == 'AgentRunnerFailed'
        assert 'SECRETVALUE' not in out

    @pytest.mark.parametrize('how, kind', [
        ('function_error', 'function_error'),
        ('not_json', 'bad_response'),
    ])
    def test_the_kind_tells_the_failures_apart(self, index, capsys, how, kind):
        client = MagicMock()
        if how == 'function_error':
            client.invoke.return_value = _invoke_response({'errorType': 'X'}, function_error='Unhandled')
        else:
            client.invoke.return_value = {'StatusCode': 200, 'Payload': io.BytesIO(b'nope')}
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            with pytest.raises(index.AgentExecutionError):
                index._invoke_agent_runner(b'{}', 'org-test')
        assert [l['kind'] for l in _failure_log_lines(capsys.readouterr().out)] == [kind]

    def test_a_telemetry_failure_never_changes_the_error_the_run_fails_with(self, index):
        client = MagicMock()
        client.invoke.side_effect = RuntimeError('boom')
        with patch.object(index, '_get_agent_runner_client', return_value=client), \
             patch.object(index.emf_metrics, 'emit_count', side_effect=RuntimeError('emf')):
            with pytest.raises(index.AgentExecutionError) as ei:
                index._invoke_agent_runner(b'{}', 'org-test')
        assert ei.value.error_class == 'AgentRunnerUnavailable'


# ---------------------------------------------------------------------------
# End to end across a real process boundary
# ---------------------------------------------------------------------------

_WORKER_WRAPPER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_ARBITER_DIR = os.path.dirname(_WORKER_WRAPPER_DIR)

# Runs the runner handler in its own process, as the runner function does.
_HOST_DRIVER = textwrap.dedent(
    """
    import json, sys
    sys.path[:0] = [sys.argv[1], sys.argv[2]]
    import index
    import agent_runner_host as host
    index.INVOCATION_TMP_ROOT = sys.argv[3]
    host.AGENT_RUNNER_PATH = sys.argv[4]
    print(json.dumps(host.handle_event(json.load(sys.stdin), None)))
    """
)

# Stand-in agent: reports what code running as the agent child can reach.
_PROBE = textwrap.dedent(
    """
    import json, os, sys
    payload = json.load(sys.stdin)
    needle = 'WORKER' + 'SECRET'
    ppid = os.getppid()

    def read(path):
        try:
            with open(path, 'rb') as fh:
                return fh.read()
        except OSError:
            return None

    def scan_memory(pid, needles):
        found = {n: False for n in needles}
        readable = False
        try:
            maps = open(f'/proc/{pid}/maps').read().splitlines()
            mem = open(f'/proc/{pid}/mem', 'rb', 0)
        except OSError:
            return readable, found
        with mem:
            for line in maps:
                parts = line.split()
                if len(parts) < 2 or not parts[1].startswith('rw'):
                    continue
                start, end = (int(x, 16) for x in parts[0].split('-'))
                if end - start > 512 * 1024 * 1024:
                    continue
                try:
                    mem.seek(start)
                    data = mem.read(end - start)
                except (OSError, ValueError, OverflowError):
                    continue
                readable = True
                for n in needles:
                    if n.encode() in data:
                        found[n] = True
        return readable, found

    control = os.environ.get('AWS_SECRET_ACCESS_KEY', '')
    parent_environ = read(f'/proc/{ppid}/environ')
    parent_cmdline = read(f'/proc/{ppid}/cmdline')
    mem_readable, mem_found = scan_memory(ppid, [needle, control] if control else [needle])
    report = {
        'own_env_hits': [k for k, v in os.environ.items() if needle in k or needle in v],
        'own_has_scoped': os.environ.get('AWS_ACCESS_KEY_ID') == 'ASIASCOPEDKEY',
        'own_has_runner_role': any(v.startswith('RUNNERROLE') for v in os.environ.values()),
        'own_has_config': os.environ.get('TOOL_RESULT_BUCKET') == 'results-bucket',
        'parent_environ_readable': parent_environ is not None,
        'parent_environ_hit': parent_environ is not None and needle.encode() in parent_environ,
        'parent_environ_has_runner_role': parent_environ is not None and b'RUNNERROLE' in parent_environ,
        'parent_cmdline_hit': parent_cmdline is not None and needle.encode() in parent_cmdline,
        'mem_readable': mem_readable,
        'mem_hit': mem_found.get(needle, False),
        'mem_control_found': mem_found.get(control, False) if control else False,
    }
    print(json.dumps({'response': json.dumps(report), 'usage': []}))
    """
)


@pytest.fixture
def separate_runner_process(index, tmp_path, monkeypatch):
    """Send the worker's invoke to the runner handler in a separate process
    whose environment holds a runner role credential and none of the worker's."""
    probe = tmp_path / 'probe.py'
    probe.write_text(_PROBE)
    scratch = tmp_path / 'runner-tmp'
    scratch.mkdir()

    def invoke(payload: bytes, tenant_id=None) -> dict:
        env = {
            'PATH': os.environ.get('PATH', ''),
            'AWS_ACCESS_KEY_ID': 'RUNNERROLE-akid',
            'AWS_SECRET_ACCESS_KEY': 'RUNNERROLE-secret',
            'AWS_SESSION_TOKEN': 'RUNNERROLE-session',
            'AWS_REGION': 'us-east-1',
        }
        done = subprocess.run(
            [sys.executable, '-c', _HOST_DRIVER, _WORKER_WRAPPER_DIR, _ARBITER_DIR,
             str(scratch), str(probe)],
            input=payload.decode(), env=env, capture_output=True, text=True, timeout=120,
        )
        assert done.returncode == 0, done.stderr
        return json.loads(done.stdout.strip().splitlines()[-1])

    for key, value in _WORKER_CREDENTIALS.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setenv('TOOL_RESULT_BUCKET', 'results-bucket')
    with patch.object(index, '_invoke_agent_runner', side_effect=invoke):
        yield


@pytest.mark.skipif(not sys.platform.startswith('linux') or not os.path.isdir('/proc/self'),
                    reason='needs /proc')
class TestAgentCodeNeverSeesTheWorkersCredentials:
    def _report(self, index):
        out = index.run_agent_in_subprocess(
            {'prompt': 'probe'}, _SCOPED, None, credential_mode='scoped', raise_on_error=True, tenant_org_id='org-test')
        return json.loads(out)

    def test_child_holds_the_scoped_credentials_and_the_configuration_only(
        self, index, separate_runner_process,
    ):
        report = self._report(index)
        assert report['own_has_scoped'] is True
        assert report['own_has_config'] is True
        assert report['own_has_runner_role'] is False
        assert report['own_env_hits'] == []

    def test_the_process_that_hosts_the_child_never_held_the_workers_credentials(
        self, index, separate_runner_process,
    ):
        report = self._report(index)
        assert report['parent_environ_readable'] is True         # the exposure CIT-409 describes exists...
        assert report['parent_environ_has_runner_role'] is True  # ...it holds the runner's own role (no data access)...
        assert report['parent_environ_hit'] is False             # ...and nothing of the worker's
        assert report['parent_cmdline_hit'] is False

    def test_the_hosts_memory_holds_nothing_of_the_workers_credentials(
        self, index, separate_runner_process,
    ):
        report = self._report(index)
        if not report['mem_readable'] or not report['mem_control_found']:
            pytest.skip('same-user reads of the parent are blocked here (ptrace_scope); '
                        'the scan would not discriminate')
        assert report['mem_hit'] is False
