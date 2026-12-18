"""One run per process in the agent runner function (CIT-852).

The runner function used to be a managed Python runtime: one long-lived process
parsed the event of every invocation, so the scoped STS credentials of an
earlier tenant's run stayed in that process's heap (``_parse_event`` copies the
three strings, ``_build_child_env`` copies them again into the child's
environment) while the next tenant's agent child, a same-user child, could read
``/proc/<ppid>/mem``. Nothing zeroes or ends that process.

``agent_runner_bootstrap`` replaces the runtime's own loop. It asks the Lambda
Runtime API for ONE event, hands it to ``agent_runner_host.handle_event``,
posts the answer and exits without asking for another. The next run is served
by a new process, so no process that served one tenant ever hosts another
tenant's child.

Pinned here:

* the bootstrap fetches exactly one event, answers it and exits (a fake Runtime
  API holds a second event that must never be requested);
* the answer and every error go to the right Runtime API endpoint, and the
  event is never logged;
* the handler context has the deadline, the request id and the trace id;
* the interpreter path the managed runtime would have set up is rebuilt;
* a real second process, as Lambda starts it, finds nothing of the first run's
  credentials in its parent's memory (with a control that proves the scan works);
* the managed-runtime entry ``lambda_handler`` refuses to serve an event, so a
  deploy that does not start the bootstrap fails loudly instead of silently
  bringing the shared process back;
* the wrapper script that starts the bootstrap, and that it is executable.
"""
from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import sys
import textwrap
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

_WORKER_WRAPPER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_ARBITER_DIR = os.path.dirname(_WORKER_WRAPPER_DIR)
_BOOTSTRAP_PATH = os.path.join(_WORKER_WRAPPER_DIR, 'agent_runner_bootstrap.py')
_WRAPPER_PATH = os.path.join(_WORKER_WRAPPER_DIR, 'agent_runner_wrapper.sh')

_NEXT = '/2018-06-01/runtime/invocation/next'


class FakeRuntimeApi:
    """A local stand-in for the Lambda Runtime API.

    Serves the queued events in order and records every request, so a test can
    prove how many events the bootstrap asked for.
    """

    def __init__(self, events, *, response_status=202):
        self.events = list(events)
        self.requests: list[tuple[str, str, bytes, dict]] = []
        self.response_status = response_status
        self._lock = threading.Lock()
        api = self

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):  # silence
                pass

            def do_GET(self):  # noqa: N802
                with api._lock:
                    api.requests.append(('GET', self.path, b'', dict(self.headers)))
                    event = api.events.pop(0) if api.events else None
                if self.path != _NEXT or event is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                body = event['body'] if isinstance(event['body'], bytes) else json.dumps(event['body']).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Lambda-Runtime-Aws-Request-Id', event['id'])
                self.send_header('Lambda-Runtime-Deadline-Ms', str(event.get('deadline_ms', 0)))
                self.send_header('Lambda-Runtime-Invoked-Function-Arn',
                                 event.get('arn', 'arn:aws:lambda:us-east-1:111122223333:function:citadel-agent-runner-test'))
                if event.get('trace'):
                    self.send_header('Lambda-Runtime-Trace-Id', event['trace'])
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):  # noqa: N802
                length = int(self.headers.get('Content-Length') or 0)
                data = self.rfile.read(length) if length else b''
                with api._lock:
                    api.requests.append(('POST', self.path, data, dict(self.headers)))
                self.send_response(api.response_status)
                self.send_header('Content-Length', '0')
                self.end_headers()

        self._server = ThreadingHTTPServer(('127.0.0.1', 0), _Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @property
    def address(self) -> str:
        host, port = self._server.server_address[:2]
        return f'{host}:{port}'

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._server.shutdown()
        self._server.server_close()

    def gets(self):
        return [r for r in self.requests if r[0] == 'GET']

    def posts(self):
        return [r for r in self.requests if r[0] == 'POST']


def _bootstrap_module():
    sys.modules.pop('agent_runner_bootstrap', None)
    path = _WORKER_WRAPPER_DIR
    sys.path.insert(0, path)
    try:
        import agent_runner_bootstrap
    finally:
        sys.path.remove(path)
    return agent_runner_bootstrap


@pytest.fixture
def bootstrap():
    module = _bootstrap_module()
    yield module
    sys.modules.pop('agent_runner_bootstrap', None)


@pytest.fixture(autouse=True)
def _clean_trace_env(monkeypatch):
    monkeypatch.delenv('_X_AMZN_TRACE_ID', raising=False)


def _env(api, **extra):
    env = {'AWS_LAMBDA_RUNTIME_API': api.address, 'LAMBDA_TASK_ROOT': '/nonexistent-task-root'}
    env.update(extra)
    return env


# ---------------------------------------------------------------------------
# One event, then exit
# ---------------------------------------------------------------------------

class TestOneEventPerProcess:
    def test_asks_for_exactly_one_event_although_another_is_waiting(self, bootstrap):
        with FakeRuntimeApi([{'id': 'req-1', 'body': {'n': 1}}, {'id': 'req-2', 'body': {'n': 2}}]) as api:
            code = bootstrap.serve_one_event(_env(api), lambda event, context: {'ok': event['n']})
        assert code == 0
        assert len(api.gets()) == 1
        assert [p for _m, p, _b, _h in api.posts()] == ['/2018-06-01/runtime/invocation/req-1/response']

    def test_posts_the_handlers_answer_as_json(self, bootstrap):
        with FakeRuntimeApi([{'id': 'req-1', 'body': {'n': 1}}]) as api:
            bootstrap.serve_one_event(_env(api), lambda event, context: {'version': 1, 'stdout': 'hi'})
        (_m, path, body, _h), = api.posts()
        assert path.endswith('/req-1/response')
        assert json.loads(body) == {'version': 1, 'stdout': 'hi'}

    def test_a_handler_error_is_posted_to_the_error_endpoint_and_the_process_still_ends(self, bootstrap):
        def handler(event, context):
            raise ValueError('timeoutSeconds must be an integer')

        with FakeRuntimeApi([{'id': 'req-9', 'body': {}}, {'id': 'req-10', 'body': {}}]) as api:
            code = bootstrap.serve_one_event(_env(api), handler)
        assert code == 0
        assert len(api.gets()) == 1
        (_m, path, body, headers), = api.posts()
        assert path == '/2018-06-01/runtime/invocation/req-9/error'
        payload = json.loads(body)
        assert payload['errorType'] == 'ValueError'
        assert payload['errorMessage'] == 'timeoutSeconds must be an integer'
        assert headers.get('Lambda-Runtime-Function-Error-Type') == 'Unhandled'

    def test_an_event_that_is_not_json_is_refused_without_calling_the_handler(self, bootstrap):
        calls = []
        with FakeRuntimeApi([{'id': 'req-3', 'body': b'{not json'}]) as api:
            code = bootstrap.serve_one_event(_env(api), lambda e, c: calls.append(e))
        assert code == 0
        assert calls == []
        (_m, path, body, _h), = api.posts()
        assert path.endswith('/req-3/error')
        assert 'JSON' in json.loads(body)['errorMessage']

    def test_a_refused_answer_post_fails_the_process(self, bootstrap):
        with FakeRuntimeApi([{'id': 'req-1', 'body': {}}], response_status=500) as api:
            code = bootstrap.serve_one_event(_env(api), lambda e, c: {})
        assert code == 1

    def test_without_a_runtime_api_address_it_fails_without_a_traceback(self, bootstrap, capsys):
        assert bootstrap.serve_one_event({}, lambda e, c: {}) == 1
        assert 'AWS_LAMBDA_RUNTIME_API' in capsys.readouterr().err

    def test_the_event_is_never_written_to_the_log(self, bootstrap, capsys):
        secret = 'ASIAWRITTENTONOLOG0'

        def handler(event, context):
            raise RuntimeError('boom')

        with FakeRuntimeApi([{'id': 'r', 'body': {'scopedCredentials': {'accessKeyId': secret}}}]) as api:
            bootstrap.serve_one_event(_env(api), handler)
        captured = capsys.readouterr()
        assert secret not in captured.out + captured.err
        assert secret not in b''.join(b for _m, _p, b, _h in api.posts()).decode()


class TestContext:
    def test_context_carries_request_id_function_arn_and_remaining_time(self, bootstrap):
        seen = {}

        def handler(event, context):
            seen['id'] = context.aws_request_id
            seen['arn'] = context.invoked_function_arn
            seen['left'] = context.get_remaining_time_in_millis()
            return {}

        deadline = bootstrap._now_ms() + 120_000
        with FakeRuntimeApi([{'id': 'req-7', 'body': {}, 'deadline_ms': deadline}]) as api:
            bootstrap.serve_one_event(_env(api), handler)
        assert seen['id'] == 'req-7'
        assert seen['arn'].endswith(':function:citadel-agent-runner-test')
        assert 100_000 < seen['left'] <= 120_000

    def test_remaining_time_never_goes_below_zero(self, bootstrap):
        seen = {}
        with FakeRuntimeApi([{'id': 'r', 'body': {}, 'deadline_ms': 1}]) as api:
            bootstrap.serve_one_event(
                _env(api), lambda e, c: seen.setdefault('left', c.get_remaining_time_in_millis()) and {})
        assert seen['left'] == 0

    def test_trace_header_becomes_the_trace_environment_variable(self, bootstrap):
        env = {}
        with FakeRuntimeApi([{'id': 'r', 'body': {}, 'trace': 'Root=1-abc-def;Sampled=1'}]) as api:
            env.update(_env(api))
            bootstrap.serve_one_event(env, lambda e, c: {})
        assert env['_X_AMZN_TRACE_ID'] == 'Root=1-abc-def;Sampled=1'

    def test_a_stale_trace_variable_is_removed_when_the_event_has_none(self, bootstrap):
        env = {}
        with FakeRuntimeApi([{'id': 'r', 'body': {}}]) as api:
            env.update(_env(api, _X_AMZN_TRACE_ID='Root=old'))
            bootstrap.serve_one_event(env, lambda e, c: {})
        assert '_X_AMZN_TRACE_ID' not in env


class TestRuntimePaths:
    def test_task_root_and_layer_paths_come_first_in_the_order_the_runtime_uses(self, bootstrap):
        paths = bootstrap.runtime_sys_paths({'LAMBDA_TASK_ROOT': '/var/task'}, (3, 15), layer_root='/opt')
        assert paths == ['/var/task', '/opt/python/lib/python3.15/site-packages', '/opt/python']

    def test_task_root_defaults_to_var_task(self, bootstrap):
        assert bootstrap.runtime_sys_paths({}, (3, 15), layer_root='/opt')[0] == '/var/task'


# ---------------------------------------------------------------------------
# Across real processes, as Lambda starts them
# ---------------------------------------------------------------------------

# The first tenant's secret is never written whole in this file's processes: the
# scans look for it through a pattern that cannot match its own text.
_FIRST_SECRET = 'FIRSTTENANTSECRETAAAA'
_SECOND_SECRET = 'SECONDTENANTSECRETBBB'
_FIRST_PATTERN = 'FIRSTTENANT[S]ECRETAAAA'
_SECOND_PATTERN = 'SECONDTENANT[S]ECRETBBB'

_SCAN = textwrap.dedent(
    """
    import re

    def scan_memory(pid, patterns):
        \"\"\"(readable, {pattern: found}) for the writable maps of ``pid``.\"\"\"
        found = {p: False for p in patterns}
        readable = False
        compiled = {p: re.compile(p.encode()) for p in patterns}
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
                for p, rx in compiled.items():
                    if rx.search(data):
                        found[p] = True
        return readable, found
    """
)

# Runs the bootstrap in its own process, as the runner function does. The agent
# child is a stand-in that scans ITS parent (the bootstrap process).
_DRIVER = textwrap.dedent(
    """
    import sys
    sys.path[:0] = [sys.argv[1], sys.argv[2]]
    import index
    import agent_runner_host as host
    index.INVOCATION_TMP_ROOT = sys.argv[3]
    host.AGENT_RUNNER_PATH = sys.argv[4]
    import agent_runner_bootstrap as bootstrap
    sys.exit(bootstrap.main())
    """
)

# The dev log of 2026-12-18 (CIT-876): every runner process had pid 2. This
# driver makes a new interpreter report pid 2, as a restarted runtime process
# does, so a test can show that the id does not follow the pid.
_DRIVER_WITH_PID_2 = 'import os\nos.getpid = lambda: 2\n' + _DRIVER

_PROBE = _SCAN + textwrap.dedent(
    """
    import json, os, sys
    json.load(sys.stdin)
    control = os.environ.get('AWS_SECRET_ACCESS_KEY', '')
    patterns = [%(first)r, %(second)r]
    readable, found = scan_memory(os.getppid(), patterns)
    print(json.dumps({'response': json.dumps({'readable': readable, 'found': found}), 'usage': []}))
    """
) % {'first': _FIRST_PATTERN, 'second': _SECOND_PATTERN}

# Runs the bootstrap, then scans the bootstrap process's OWN memory after the
# run has been handled. No ptrace permission is needed to read /proc/self/mem.
_SELF_SCAN_DRIVER = _SCAN + textwrap.dedent(
    """
    import json, os, sys
    sys.path[:0] = [sys.argv[1], sys.argv[2]]
    import index
    import agent_runner_host as host
    index.INVOCATION_TMP_ROOT = sys.argv[3]
    host.AGENT_RUNNER_PATH = sys.argv[4]
    import agent_runner_bootstrap as bootstrap

    def handler(event, context):
        result = host.handle_event(event, context)
        readable, found = scan_memory(os.getpid(), [%(first)r, %(second)r])
        result['stdout'] = json.dumps({'readable': readable, 'found': found})
        return result

    sys.exit(bootstrap.serve_one_event(os.environ, handler))
    """
) % {'first': _FIRST_PATTERN, 'second': _SECOND_PATTERN}

_TRIVIAL_CHILD = textwrap.dedent(
    """
    import json, sys
    json.load(sys.stdin)
    print(json.dumps({'response': 'ok', 'usage': []}))
    """
)


_PROCESS_ID_RE = re.compile(r'[0-9a-f]{32}')

# Two runs handed to handle_event in one interpreter (the bootstrap serves one;
# this is how a test sees that the id belongs to the process, not to the run).
_TWO_RUNS_DRIVER = textwrap.dedent(
    """
    import json, sys
    sys.path[:0] = [sys.argv[1], sys.argv[2]]
    import index
    import agent_runner_host as host
    index.INVOCATION_TMP_ROOT = sys.argv[3]
    host.AGENT_RUNNER_PATH = sys.argv[4]
    import agent_runner_bootstrap as bootstrap
    event = json.load(sys.stdin)
    context = bootstrap.InvocationContext('request-id', 'test-function', bootstrap._now_ms() + 60000)
    for _ in range(2):
        host.handle_event(event, context)
    """
)


def _child_finished_lines(out: str) -> list[dict]:
    return [json.loads(line) for line in out.splitlines()
            if line.startswith('{') and '"agent_child_finished"' in line]


def _runner_event(secret: str) -> dict:
    return {
        'version': 1,
        'credentialMode': 'scoped',
        'scopedCredentials': {'accessKeyId': 'ASIA' + secret, 'secretAccessKey': secret * 2,
                              'sessionToken': 'IQoJb3JpZ2lu' + secret},
        'baseEnv': {},
        'extraEnv': {},
        'request': {'prompt': 'probe'},
        'moduleSource': None,
        'governanceSnapshot': None,
        'wantOutbox': False,
        'timeoutSeconds': 60,
    }


def _run_runner_process(tmp_path, driver, child_source, event, log_sink=None):
    """One runner process, as Lambda starts one: a new interpreter that is
    handed one event by a fake Runtime API (with a second one waiting)."""
    child = tmp_path / 'child.py'
    child.write_text(child_source)
    scratch = tmp_path / 'runner-tmp'
    scratch.mkdir(exist_ok=True)
    with FakeRuntimeApi([{'id': 'run-1', 'body': event}, {'id': 'run-2', 'body': event}]) as api:
        env = {'PATH': os.environ.get('PATH', ''), 'AWS_REGION': 'us-east-1',
               'AWS_LAMBDA_RUNTIME_API': api.address}
        done = subprocess.run(
            [sys.executable, '-c', driver, _WORKER_WRAPPER_DIR, _ARBITER_DIR, str(scratch), str(child)],
            env=env, capture_output=True, text=True, timeout=120,
        )
    assert done.returncode == 0, done.stderr
    if log_sink is not None:
        log_sink.append(done.stdout)
    assert len(api.gets()) == 1, 'the process asked for a second event'
    (_m, path, body, _h), = api.posts()
    assert path.endswith('/run-1/response'), path
    result = json.loads(body)
    assert result['returncode'] == 0, result
    return result


@pytest.mark.skipif(not sys.platform.startswith('linux') or not os.path.isdir('/proc/self'),
                    reason='needs /proc')
class TestAcrossProcesses:
    def test_the_second_runs_process_holds_nothing_of_the_first_runs_credentials(self, tmp_path):
        # run 1: an earlier tenant's run, in its own process, which then exits
        _run_runner_process(tmp_path, _DRIVER, _TRIVIAL_CHILD, _runner_event(_FIRST_SECRET))
        # run 2: the next tenant's run, in a new process, scanned after it ran
        result = _run_runner_process(tmp_path, _SELF_SCAN_DRIVER, _TRIVIAL_CHILD, _runner_event(_SECOND_SECRET))
        report = json.loads(result['stdout'])
        assert report['readable'] is True
        assert report['found'][_SECOND_PATTERN] is True, 'control: the scan must see this run\'s own secret'
        assert report['found'][_FIRST_PATTERN] is False

    def test_each_run_logs_a_process_id_of_its_own_runner_process(self, tmp_path):
        # CIT-876: the after-deploy check reads one value per run from the
        # runner's log group. The pid cannot be that value: Lambda restarts the
        # runtime process in the same execution environment after each exit,
        # and the dev log showed hostPid 2 on every run. The id is random,
        # drawn once at process start, so two processes never share it.
        logs: list[str] = []
        _run_runner_process(tmp_path, _DRIVER, _TRIVIAL_CHILD, _runner_event(_FIRST_SECRET), logs)
        _run_runner_process(tmp_path, _DRIVER, _TRIVIAL_CHILD, _runner_event(_SECOND_SECRET), logs)
        ids, pids = [], []
        for out in logs:
            line = _child_finished_lines(out)[0]
            assert _PROCESS_ID_RE.fullmatch(line['processId']), line['processId']
            assert isinstance(line['hostPid'], int) and not isinstance(line['hostPid'], bool)
            ids.append(line['processId'])
            pids.append(line['hostPid'])
        assert ids[0] != ids[1]
        assert os.getpid() not in pids

    def test_two_processes_with_the_same_pid_log_different_process_ids(self, tmp_path):
        logs: list[str] = []
        _run_runner_process(tmp_path, _DRIVER_WITH_PID_2, _TRIVIAL_CHILD, _runner_event(_FIRST_SECRET), logs)
        _run_runner_process(tmp_path, _DRIVER_WITH_PID_2, _TRIVIAL_CHILD, _runner_event(_SECOND_SECRET), logs)
        lines = [_child_finished_lines(out)[0] for out in logs]
        assert [line['hostPid'] for line in lines] == [2, 2]
        assert lines[0]['processId'] != lines[1]['processId']

    def test_two_processes_handed_the_same_event_log_different_process_ids(self, tmp_path):
        # The id comes from neither the event nor a credential in it: the same
        # event bytes, the same request id and the same secrets give two ids.
        logs: list[str] = []
        event = _runner_event(_FIRST_SECRET)
        _run_runner_process(tmp_path, _DRIVER, _TRIVIAL_CHILD, event, logs)
        _run_runner_process(tmp_path, _DRIVER, _TRIVIAL_CHILD, event, logs)
        first, second = (_child_finished_lines(out)[0]['processId'] for out in logs)
        assert first != second
        for out in logs:
            assert _FIRST_SECRET not in out
            assert 'ASIA' + _FIRST_SECRET not in out

    def test_the_process_id_stays_the_same_across_runs_in_one_process(self, tmp_path):
        child = tmp_path / 'child.py'
        child.write_text(_TRIVIAL_CHILD)
        scratch = tmp_path / 'runner-tmp'
        scratch.mkdir()
        env = {'PATH': os.environ.get('PATH', ''), 'AWS_REGION': 'us-east-1'}
        done = subprocess.run(
            [sys.executable, '-c', _TWO_RUNS_DRIVER, _WORKER_WRAPPER_DIR, _ARBITER_DIR,
             str(scratch), str(child)],
            input=json.dumps(_runner_event(_FIRST_SECRET)),
            env=env, capture_output=True, text=True, timeout=120,
        )
        assert done.returncode == 0, done.stderr
        lines = _child_finished_lines(done.stdout)
        assert len(lines) == 2
        assert lines[0]['processId'] == lines[1]['processId']
        assert _PROCESS_ID_RE.fullmatch(lines[0]['processId'])

    def test_the_second_runs_agent_child_cannot_read_the_first_runs_credentials(self, tmp_path):
        _run_runner_process(tmp_path, _DRIVER, _PROBE, _runner_event(_FIRST_SECRET))
        result = _run_runner_process(tmp_path, _DRIVER, _PROBE, _runner_event(_SECOND_SECRET))
        report = json.loads(json.loads(result['stdout'])['response'])
        if not report['readable'] or not report['found'][_SECOND_PATTERN]:
            pytest.skip('same-user reads of the parent are blocked here (ptrace_scope); '
                        'the scan would not discriminate')
        assert report['found'][_FIRST_PATTERN] is False

    def test_the_process_ends_on_its_own_after_one_event(self, tmp_path):
        with FakeRuntimeApi([{'id': 'a', 'body': {'version': 2}}, {'id': 'b', 'body': {'version': 2}}]) as api:
            env = {'PATH': os.environ.get('PATH', ''), 'AWS_LAMBDA_RUNTIME_API': api.address}
            done = subprocess.run([sys.executable, _BOOTSTRAP_PATH], env=env,
                                  capture_output=True, text=True, timeout=60)
        assert done.returncode == 0, done.stderr
        assert len(api.gets()) == 1
        (_m, path, body, _h), = api.posts()
        assert path.endswith('/a/error')
        assert json.loads(body)['errorType'] == 'AgentRunnerRequestError'


# ---------------------------------------------------------------------------
# The managed runtime's entry refuses
# ---------------------------------------------------------------------------

class TestManagedRuntimeEntryRefuses:
    @pytest.fixture
    def host(self, tmp_path, monkeypatch):
        sys.modules.pop('index', None)
        sys.modules.pop('agent_runner_host', None)
        with pytest.MonkeyPatch.context() as mp:
            mp.setenv('AGENT_CONFIG_TABLE', 'test-table')
            mp.setenv('AGENT_BUCKET_NAME', 'test-bucket')
            import index
            import agent_runner_host
        root = tmp_path / 'tmp'
        root.mkdir()
        monkeypatch.setattr(index, 'INVOCATION_TMP_ROOT', str(root))
        yield agent_runner_host
        sys.modules.pop('index', None)
        sys.modules.pop('agent_runner_host', None)

    def test_lambda_handler_refuses_an_event_before_reading_it(self, host):
        event = _runner_event('NEVERPARSEDSECRET')
        with pytest.raises(host.AgentRunnerNotIsolated) as excinfo:
            host.lambda_handler(event, None)
        assert 'NEVERPARSEDSECRET' not in str(excinfo.value)

    def test_lambda_handler_starts_no_child(self, host, monkeypatch):
        spawned = []
        monkeypatch.setattr(host.subprocess, 'Popen', lambda *a, **k: spawned.append(a))
        with pytest.raises(host.AgentRunnerNotIsolated):
            host.lambda_handler(_runner_event('X'), None)
        assert spawned == []

    def test_the_bootstrap_entry_exists(self, host):
        # The event contract itself is pinned in test_agent_runner_host.py.
        assert callable(host.handle_event)


# ---------------------------------------------------------------------------
# The wrapper that starts the bootstrap
# ---------------------------------------------------------------------------

class TestWrapperScript:
    def test_it_is_executable_and_starts_with_a_bash_shebang(self):
        mode = os.stat(_WRAPPER_PATH).st_mode
        assert mode & stat.S_IXUSR, 'the wrapper must be executable in the repository'
        with open(_WRAPPER_PATH) as fh:
            assert fh.readline().rstrip('\n') == '#!/bin/bash'

    def _run(self, tmp_path, args, task_root=None):
        task = tmp_path / 'task'
        task.mkdir(exist_ok=True)
        (task / 'agent_runner_bootstrap.py').write_text(
            'import json, sys\nprint(json.dumps([sys.argv, sys.flags.optimize]))\n')
        env = {k: os.environ[k] for k in ('PATH', 'HOME') if k in os.environ}
        env['LAMBDA_TASK_ROOT'] = task_root or str(task)
        return subprocess.run([_WRAPPER_PATH, *args], env=env, capture_output=True, text=True, timeout=30), task

    def test_it_runs_the_bootstrap_with_the_runtimes_interpreter(self, tmp_path):
        done, task = self._run(tmp_path, [sys.executable, '/var/runtime/bootstrap.py'])
        assert done.returncode == 0, done.stderr
        assert json.loads(done.stdout) == [[str(task / 'agent_runner_bootstrap.py')], 0]

    def test_it_keeps_the_interpreter_options_and_drops_only_the_runtimes_script(self, tmp_path):
        done, task = self._run(tmp_path, [sys.executable, '-O', '/var/runtime/bootstrap'])
        assert done.returncode == 0, done.stderr
        # -O reached the interpreter, and argv holds only our script
        assert json.loads(done.stdout) == [[str(task / 'agent_runner_bootstrap.py')], 1]

    def test_a_command_that_is_only_the_runtimes_bootstrap_uses_python3_from_the_path(self, tmp_path):
        done, task = self._run(tmp_path, ['/var/runtime/bootstrap'])
        assert done.returncode == 0, done.stderr
        assert json.loads(done.stdout)[0] == [str(task / 'agent_runner_bootstrap.py')]

    @pytest.mark.parametrize('args', [
        [],
        [sys.executable],
        [sys.executable, '/var/runtime/something-else.py'],
    ])
    def test_it_refuses_a_command_it_does_not_recognise(self, tmp_path, args):
        done, _task = self._run(tmp_path, args)
        assert done.returncode != 0
        assert done.stdout == ''
        assert 'agent runner wrapper' in done.stderr
