"""The agent runner function's handler (CIT-812, option C).

``agent_runner_host.handle_event`` runs the agent child for the worker. The
worker holds the broad execution role and never runs agent code; the runner's
role holds no data permissions, and every credential the child sees is the
scoped set the worker vended and sent in the event.

Contract pinned here: event validation, the child environment (the runner's own
credentials are scrubbed, the worker's configuration is forwarded, the scoped
credentials are injected), the files that cross the function boundary (agent
module, governance snapshot, findings outbox), the process-group kill and the
time limit, and the response size guard.
"""
from __future__ import annotations

import base64
import json
import os
import signal
import subprocess
import sys
import textwrap
import time
from unittest.mock import patch

import pytest

_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
}

_SCOPED = {
    'accessKeyId': 'ASIASCOPEDKEY',
    'secretAccessKey': 'scoped-secret',
    'sessionToken': 'scoped-token',
}


def _b64(data: bytes | str) -> str:
    raw = data.encode() if isinstance(data, str) else data
    return base64.b64encode(raw).decode()


def _event(**over):
    event = {
        'version': 1,
        'credentialMode': 'none',
        'scopedCredentials': None,
        'baseEnv': {},
        'extraEnv': {},
        'request': {'prompt': 'hi'},
        'moduleSource': None,
        'governanceSnapshot': None,
        'wantOutbox': False,
        'timeoutSeconds': 30,
    }
    event.update(over)
    return event


@pytest.fixture(autouse=True)
def _no_lambda_env(monkeypatch):
    monkeypatch.delenv('AWS_LAMBDA_FUNCTION_NAME', raising=False)
    monkeypatch.delenv('LAMBDA_TASK_ROOT', raising=False)


@pytest.fixture
def host(tmp_path, monkeypatch):
    sys.modules.pop('index', None)
    sys.modules.pop('agent_runner_host', None)
    with patch.dict(os.environ, _ENV):
        import index
        import agent_runner_host
    root = tmp_path / 'tmp'
    root.mkdir()
    monkeypatch.setattr(index, 'INVOCATION_TMP_ROOT', str(root))
    yield agent_runner_host
    index._end_invocation_dir()
    sys.modules.pop('index', None)
    sys.modules.pop('agent_runner_host', None)


@pytest.fixture
def probe_child(tmp_path, host):
    """Stand-in for ``agent_runner.py``: reports what the child can see."""
    script = tmp_path / 'probe_child.py'
    script.write_text(textwrap.dedent(
        """
        import json, os, sys
        payload = json.load(sys.stdin)
        module_path = payload['modulePath']
        outbox = os.environ.get('CITADEL_GOVERNANCE_FINDINGS_OUTBOX')
        if outbox:
            with open(outbox, 'a') as fh:
                fh.write(json.dumps({'finding': 1}) + '\\n')
        snap = os.environ.get('CITADEL_GOVERNANCE_STATE_FILE')
        report = {
            'response': 'ok',
            'usage': [],
            'env': dict(os.environ),
            'cwd': os.getcwd(),
            'module_exists': os.path.exists(module_path),
            'module_text': open(module_path).read() if os.path.exists(module_path) else None,
            'module_path': module_path,
            'snapshot_bytes': open(snap, 'rb').read().decode() if snap and os.path.exists(snap) else None,
            'snapshot_mode': oct(os.stat(snap).st_mode & 0o777) if snap and os.path.exists(snap) else None,
            'request': payload['request'],
        }
        print(json.dumps(report))
        """
    ))
    with patch.object(host, 'AGENT_RUNNER_PATH', str(script)):
        yield script


def _report(out) -> dict:
    assert out['returncode'] == 0, out
    return json.loads(out['stdout'])


# ---------------------------------------------------------------------------
# Event validation
# ---------------------------------------------------------------------------

class TestEventValidation:
    @pytest.mark.parametrize('bad', [
        None,
        'text',
        [],
        _event(version=2),
        _event(version='1'),
        _event(credentialMode='ambient'),
        _event(credentialMode=None),
        _event(request='not a dict'),
        _event(baseEnv=['A']),
        _event(baseEnv={'A': 1}),
        _event(extraEnv={'A': None}),
        _event(moduleSource=12),
        _event(moduleSource='***not base64***'),
        _event(governanceSnapshot=b'bytes'),
        _event(wantOutbox='yes'),
        _event(timeoutSeconds=0),
        _event(timeoutSeconds='30'),
        _event(timeoutSeconds=10_000),
        _event(credentialMode='scoped', scopedCredentials=None),
        _event(credentialMode='scoped', scopedCredentials={'accessKeyId': 'A'}),
        _event(credentialMode='none', scopedCredentials=_SCOPED),
    ])
    def test_a_malformed_event_is_refused_before_anything_runs(self, host, probe_child, bad):
        with patch('subprocess.Popen') as popen:
            with pytest.raises(host.AgentRunnerRequestError):
                host.handle_event(bad, None)
        popen.assert_not_called()

    def test_error_text_never_carries_credentials(self, host, probe_child):
        bad = _event(credentialMode='scoped',
                     scopedCredentials={'accessKeyId': 'ASIASECRETLEAK', 'secretAccessKey': 'S3CRETLEAK'})
        with pytest.raises(host.AgentRunnerRequestError) as ei:
            host.handle_event(bad, None)
        assert 'ASIASECRETLEAK' not in str(ei.value)
        assert 'S3CRETLEAK' not in str(ei.value)


# ---------------------------------------------------------------------------
# Child environment
# ---------------------------------------------------------------------------

class TestChildEnvironment:
    def test_runner_own_role_credentials_never_reach_the_child(self, host, probe_child, monkeypatch):
        for key in ('AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
                    'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_LAMBDA_RUNTIME_API'):
            monkeypatch.setenv(key, f'RUNNER-{key}')
        env = _report(host.handle_event(_event(), None))['env']
        assert not [k for k in env if k.startswith('AWS_') and 'RUNNER-' in env[k]]
        assert 'AWS_ACCESS_KEY_ID' not in env
        assert 'AWS_LAMBDA_RUNTIME_API' not in env

    def test_scoped_credentials_are_the_only_credentials_injected(self, host, probe_child, monkeypatch):
        monkeypatch.setenv('AWS_ACCESS_KEY_ID', 'RUNNER-AKID')
        env = _report(host.handle_event(
            _event(credentialMode='scoped', scopedCredentials=_SCOPED), None))['env']
        assert env['AWS_ACCESS_KEY_ID'] == 'ASIASCOPEDKEY'
        assert env['AWS_SECRET_ACCESS_KEY'] == 'scoped-secret'
        assert env['AWS_SESSION_TOKEN'] == 'scoped-token'

    def test_credential_less_mode_leaves_no_aws_credential_material(self, host, probe_child, monkeypatch):
        monkeypatch.setenv('AWS_SESSION_TOKEN', 'RUNNER-TOKEN')
        env = _report(host.handle_event(_event(credentialMode='none'), None))['env']
        assert not {'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'} & set(env)

    def test_worker_configuration_is_forwarded(self, host, probe_child):
        env = _report(host.handle_event(
            _event(baseEnv={'TOOL_EXECUTION_LEDGER_TABLE': 'ledger', 'TOOL_RESULT_BUCKET': 'results'}), None))['env']
        assert env['TOOL_EXECUTION_LEDGER_TABLE'] == 'ledger'
        assert env['TOOL_RESULT_BUCKET'] == 'results'

    def test_runner_runtime_variables_win_over_the_workers(self, host, probe_child, monkeypatch):
        monkeypatch.setenv('AWS_LAMBDA_FUNCTION_NAME', 'citadel-agent-runner-dev')
        env = _report(host.handle_event(
            _event(baseEnv={'AWS_LAMBDA_FUNCTION_NAME': 'citadel-worker-wrapper-dev'}), None))['env']
        assert env['AWS_LAMBDA_FUNCTION_NAME'] == 'citadel-agent-runner-dev'

    @pytest.mark.parametrize('key', ['AWS_ACCESS_KEY_ID', 'AWS_SESSION_TOKEN',
                                     'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_LAMBDA_RUNTIME_API'])
    def test_ambient_credential_keys_in_base_env_are_dropped(self, host, probe_child, key):
        env = _report(host.handle_event(_event(baseEnv={key: 'WORKER-SECRET'}), None))['env']
        assert 'WORKER-SECRET' not in env.values()

    @pytest.mark.parametrize('key', ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
                                     'AWS_LAMBDA_RUNTIME_API'])
    def test_ambient_credential_keys_in_extra_env_are_refused(self, host, probe_child, key):
        with patch('subprocess.Popen') as popen:
            with pytest.raises(host.AgentRunnerRequestError):
                host.handle_event(_event(extraEnv={key: 'x'}), None)
        popen.assert_not_called()

    def test_extra_env_is_applied(self, host, probe_child):
        env = _report(host.handle_event(
            _event(extraEnv={'CITADEL_AGENT_ID': 'agent-1', 'MODEL_OVERRIDE': 'm'}), None))['env']
        assert env['CITADEL_AGENT_ID'] == 'agent-1'
        assert env['MODEL_OVERRIDE'] == 'm'

    def test_scratch_variables_point_at_the_private_directory_whatever_extra_env_says(
        self, host, probe_child,
    ):
        report = _report(host.handle_event(
            _event(extraEnv={'TMPDIR': '/tmp', 'HOME': '/tmp'}), None))
        private = os.path.realpath(report['cwd'])
        for var in ('TMPDIR', 'TMP', 'TEMP', 'HOME'):
            assert os.path.realpath(report['env'][var]) == private

    def test_private_directory_is_mode_0700_under_the_temp_root(self, host, probe_child):
        import stat
        import index
        seen = {}
        real = index._begin_invocation_dir

        def spy():
            path = real()
            seen['mode'] = stat.S_IMODE(os.stat(path).st_mode)
            seen['parent'] = os.path.dirname(path)
            return path

        with patch.object(index, '_begin_invocation_dir', side_effect=spy):
            _report(host.handle_event(_event(), None))
        assert seen['mode'] == 0o700
        assert seen['parent'] == index.INVOCATION_TMP_ROOT

    def test_child_imports_resolve_against_the_runner_roots(self, host, probe_child):
        env = _report(host.handle_event(_event(), None))['env']
        for root in (p for p in sys.path if p):
            assert root in env['PYTHONPATH'].split(os.pathsep)


# ---------------------------------------------------------------------------
# Files that cross the function boundary
# ---------------------------------------------------------------------------

class TestFilesAcrossTheBoundary:
    def test_module_source_is_written_where_the_child_is_told_to_load_it(self, host, probe_child):
        report = _report(host.handle_event(_event(moduleSource=_b64('print("agent")\n')), None))
        assert report['module_exists'] is True
        assert report['module_text'] == 'print("agent")\n'
        assert os.path.dirname(report['module_path']) == report['cwd'] or \
            os.path.realpath(os.path.dirname(report['module_path'])) == os.path.realpath(report['cwd'])

    def test_request_reaches_the_child_unchanged(self, host, probe_child):
        report = _report(host.handle_event(_event(request={'a': [1, {'b': 'c'}]}), None))
        assert report['request'] == {'a': [1, {'b': 'c'}]}

    def test_snapshot_is_written_private_and_the_env_points_at_it(self, host, probe_child):
        report = _report(host.handle_event(_event(
            governanceSnapshot=_b64(b'snapshot-bytes'),
            extraEnv={'CITADEL_GOVERNANCE_STATE_FILE': '/worker/only/path.pkl',
                      'CITADEL_GOVERNANCE_STATE_SHA256': 'abc123'},
        ), None))
        assert report['snapshot_bytes'] == 'snapshot-bytes'
        assert report['snapshot_mode'] == '0o600'
        assert report['env']['CITADEL_GOVERNANCE_STATE_FILE'] != '/worker/only/path.pkl'
        assert report['env']['CITADEL_GOVERNANCE_STATE_SHA256'] == 'abc123'

    def test_without_a_snapshot_the_worker_path_is_left_for_the_child_to_fail_on(
        self, host, probe_child,
    ):
        report = _report(host.handle_event(_event(
            extraEnv={'CITADEL_GOVERNANCE_STATE_FILE': '/worker/only/path.pkl'}), None))
        assert report['env']['CITADEL_GOVERNANCE_STATE_FILE'] == '/worker/only/path.pkl'
        assert report['snapshot_bytes'] is None

    def test_findings_the_child_queued_come_back_in_the_response(self, host, probe_child):
        out = host.handle_event(_event(
            wantOutbox=True,
            extraEnv={'CITADEL_GOVERNANCE_FINDINGS_OUTBOX': '/worker/only/outbox.jsonl'}), None)
        report = _report(out)
        assert base64.b64decode(out['outbox']) == (json.dumps({'finding': 1}) + '\n').encode()
        assert report['env']['CITADEL_GOVERNANCE_FINDINGS_OUTBOX'] != '/worker/only/outbox.jsonl'

    def test_the_outbox_is_returned_as_exact_bytes_even_when_they_are_not_utf8(self, host, tmp_path):
        script = tmp_path / 'child.py'
        script.write_text(
            'import os, sys\n'
            'sys.stdin.read()\n'
            'open(os.environ["CITADEL_GOVERNANCE_FINDINGS_OUTBOX"], "wb").write(b"\\xff\\xfe{}\\n")\n'
        )
        with patch.object(host, 'AGENT_RUNNER_PATH', str(script)):
            out = host.handle_event(_event(wantOutbox=True), None)
        assert base64.b64decode(out['outbox']) == b'\xff\xfe{}\n'

    def test_no_outbox_requested_none_returned(self, host, probe_child):
        assert host.handle_event(_event(wantOutbox=False), None)['outbox'] is None

    def test_everything_is_removed_when_the_invocation_ends(self, host, probe_child):
        import index
        report = _report(host.handle_event(
            _event(moduleSource=_b64('x = 1\n'), governanceSnapshot=_b64(b's'), wantOutbox=True), None))
        assert not os.path.exists(report['cwd'])
        assert os.listdir(index.INVOCATION_TMP_ROOT) == []

    def test_a_second_invocation_sees_nothing_of_the_first(self, host, probe_child):
        first = _report(host.handle_event(_event(moduleSource=_b64('SECRET_A')), None))
        second = _report(host.handle_event(_event(), None))
        assert first['module_text'] == 'SECRET_A'
        assert second['module_exists'] is False
        assert second['cwd'] != first['cwd']


# ---------------------------------------------------------------------------
# Result shape, limits
# ---------------------------------------------------------------------------

class TestResult:
    def test_result_carries_exit_status_and_streams(self, host, tmp_path):
        script = tmp_path / 'child.py'
        script.write_text('import sys\nprint("out")\nprint("err", file=sys.stderr)\nsys.exit(3)\n')
        with patch.object(host, 'AGENT_RUNNER_PATH', str(script)):
            out = host.handle_event(_event(), None)
        assert out['version'] == 1
        assert out['returncode'] == 3
        assert out['stdout'].strip() == 'out'
        assert out['stderr'].strip() == 'err'
        assert out['timedOut'] is False

    def test_stderr_is_cut_to_its_tail(self, host, tmp_path):
        script = tmp_path / 'child.py'
        script.write_text('import sys\nsys.stderr.write("a" * 400000 + "TAIL")\n')
        with patch.object(host, 'AGENT_RUNNER_PATH', str(script)):
            out = host.handle_event(_event(), None)
        assert len(out['stderr']) <= host.MAX_STDERR_CHARS + 100
        assert out['stderr'].endswith('TAIL')

    def test_a_response_over_the_limit_is_an_error_not_a_truncation(self, host, tmp_path):
        script = tmp_path / 'child.py'
        script.write_text('print("x" * 6000000)\n')
        with patch.object(host, 'AGENT_RUNNER_PATH', str(script)):
            with pytest.raises(host.AgentRunnerResponseTooLarge):
                host.handle_event(_event(), None)

    def test_a_large_stderr_is_dropped_before_the_response_is_refused(self, host, tmp_path):
        script = tmp_path / 'child.py'
        script.write_text(
            'import sys\nsys.stderr.write("e" * 300000)\nprint("y" * 5300000)\n')
        with patch.object(host, 'AGENT_RUNNER_PATH', str(script)), \
             patch.object(host, 'MAX_STDERR_CHARS', 300000):
            out = host.handle_event(_event(), None)
        assert out['returncode'] == 0
        assert len(json.dumps(out)) <= host.MAX_RESPONSE_BYTES


class TestTimeLimit:
    def test_a_child_past_its_limit_is_killed_and_reported(self, host, tmp_path):
        script = tmp_path / 'child.py'
        script.write_text('import time\nprint("partial", flush=True)\ntime.sleep(60)\n')
        started = time.time()
        with patch.object(host, 'AGENT_RUNNER_PATH', str(script)):
            out = host.handle_event(_event(timeoutSeconds=1), None)
        assert time.time() - started < 20
        assert out['timedOut'] is True

    def test_limit_is_cut_to_what_the_function_has_left(self, host, probe_child):
        class _Ctx:
            @staticmethod
            def get_remaining_time_in_millis():
                return 40_000

        seen = {}

        def fake_spawn(argv, runner_input, child_env, *, timeout, cwd=None):
            seen['timeout'] = timeout
            return subprocess.CompletedProcess(argv, 0, '{"response": "x"}', '')

        with patch.object(host, '_spawn_agent_child', side_effect=fake_spawn):
            host.handle_event(_event(timeoutSeconds=840), _Ctx())
        assert 1 <= seen['timeout'] <= 30


# ---------------------------------------------------------------------------
# Process group handling (moved with the spawn from the worker)
# ---------------------------------------------------------------------------

def _mock_proc(pid=4242, returncode=0, stdout=None, stderr=''):
    from unittest.mock import MagicMock
    proc = MagicMock()
    proc.pid = pid
    proc.returncode = returncode
    proc.communicate.return_value = (
        stdout if stdout is not None else json.dumps({'response': 'ok', 'usage': []}),
        stderr,
    )
    return proc


class TestSpawnProcessGroup:
    def test_spawn_uses_new_session_and_kills_group_after_exit(self, host):
        proc = _mock_proc(pid=4242)
        with patch('subprocess.Popen', return_value=proc) as popen, patch('os.killpg') as killpg:
            host.handle_event(_event(), None)
        assert popen.call_args.kwargs['start_new_session'] is True
        killpg.assert_called_once_with(4242, signal.SIGKILL)

    def test_group_killed_after_timeout(self, host):
        proc = _mock_proc(pid=4343)
        proc.communicate.side_effect = [subprocess.TimeoutExpired(cmd='x', timeout=1), ('', '')]
        with patch('subprocess.Popen', return_value=proc), patch('os.killpg') as killpg:
            out = host.handle_event(_event(), None)
        assert out['timedOut'] is True
        killpg.assert_called_once_with(4343, signal.SIGKILL)

    def test_group_killed_when_communicate_raises(self, host):
        proc = _mock_proc(pid=4444)
        proc.communicate.side_effect = RuntimeError('boom')
        with patch('subprocess.Popen', return_value=proc), patch('os.killpg') as killpg:
            with pytest.raises(RuntimeError):
                host.handle_event(_event(), None)
        killpg.assert_called_once_with(4444, signal.SIGKILL)

    def test_process_lookup_error_is_tolerated(self, host):
        proc = _mock_proc(pid=4545)
        with patch('subprocess.Popen', return_value=proc), \
             patch('os.killpg', side_effect=ProcessLookupError()) as killpg:
            out = host.handle_event(_event(), None)
        killpg.assert_called_once()
        assert out['returncode'] == 0

    def test_never_signals_own_or_invalid_process_group(self, host):
        for bad_pid in (0, 1, os.getpgrp()):
            proc = _mock_proc(pid=bad_pid)
            with patch('subprocess.Popen', return_value=proc), patch('os.killpg') as killpg:
                host.handle_event(_event(), None)
            killpg.assert_not_called()

    def test_spawn_sweeps_before_and_after_the_child(self, host):
        import index
        calls = []
        with patch.object(index, 'sweep_stray_processes',
                          side_effect=lambda **kw: calls.append('sweep') or 0):
            real_popen = subprocess.Popen

            def _popen(*a, **kw):
                calls.append('popen')
                return real_popen(*a, **kw)

            with patch.object(subprocess, 'Popen', side_effect=_popen):
                host._spawn_agent_child([sys.executable, '-c', 'pass'], '', dict(os.environ), timeout=20)
        assert calls[calls.index('popen') - 1] == 'sweep'
        assert calls[-1] == 'sweep'

    def test_spawn_kills_every_descendant_after_the_group_kill_and_before_the_last_sweep(self, host):
        import index
        calls = []
        proc = _mock_proc(pid=4747)
        with patch.object(index, 'kill_descendants',
                          side_effect=lambda **kw: calls.append('descendants') or 0), \
             patch.object(index, 'sweep_stray_processes',
                          side_effect=lambda **kw: calls.append('sweep') or 0), \
             patch('subprocess.Popen', return_value=proc), \
             patch('os.killpg', side_effect=lambda *a: calls.append('killpg')):
            host._spawn_agent_child([sys.executable, '-c', 'pass'], '', dict(os.environ), timeout=20)
        assert calls == ['sweep', 'killpg', 'descendants', 'sweep']

    def test_handle_event_kills_every_descendant_before_it_returns(self, host):
        import index
        events = []
        proc = _mock_proc(pid=4848)
        with patch.object(index, 'kill_descendants',
                          side_effect=lambda **kw: events.append('descendants') or 0), \
             patch.object(index, '_end_invocation_dir',
                          side_effect=lambda: events.append('end_dir')), \
             patch('subprocess.Popen', return_value=proc), patch('os.killpg'):
            host.handle_event(_event(), None)
        # the last two steps: descendants first, then the private directory
        assert events[-2:] == ['descendants', 'end_dir']

    def test_handle_event_kills_every_descendant_when_the_run_raises(self, host):
        import index
        proc = _mock_proc(pid=4949)
        proc.communicate.side_effect = RuntimeError('boom')
        with patch.object(index, 'kill_descendants', return_value=0) as kill, \
             patch('subprocess.Popen', return_value=proc), patch('os.killpg'):
            with pytest.raises(RuntimeError):
                host.handle_event(_event(), None)
        assert kill.call_count >= 1

    @pytest.mark.skipif(not sys.platform.startswith('linux'), reason='needs POSIX sessions')
    def test_real_daemonised_grandchild_does_not_survive(self, host, tmp_path):
        pidfile = tmp_path / 'grandchild.pid'
        script = tmp_path / 'child.py'
        script.write_text(textwrap.dedent(
            f"""
            import json, subprocess, sys
            gc = subprocess.Popen(
                [sys.executable, "-c", "import time; time.sleep(60)"],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            open({str(pidfile)!r}, "w").write(str(gc.pid))
            print(json.dumps({{"response": "ok", "usage": []}}))
            """
        ))
        with patch.object(host, 'AGENT_RUNNER_PATH', str(script)):
            assert host.handle_event(_event(), None)['returncode'] == 0
        gc_pid = int(pidfile.read_text())
        for _ in range(50):
            try:
                with open(f'/proc/{gc_pid}/stat') as fh:
                    state = fh.read().rsplit(')', 1)[1].split()[0]
            except FileNotFoundError:
                return
            if state == 'Z':
                return
            time.sleep(0.1)
        pytest.fail('daemonised grandchild survived the agent invocation')
