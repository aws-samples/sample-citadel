"""Warm-worker isolation and outbox identity stamping.

The agent child and anything it forks share a uid and /tmp with the worker, and
the Lambda execution environment is reused. Contract pinned here:

* A grandchild that calls ``setsid()`` escapes the child's process-group kill;
  ``index.sweep_stray_processes`` kills it, before each spawn and after each
  child exits.
* Agent artefacts (module, snapshot, outbox) live in a fresh 0700
  ``/tmp/citadel-inv-*`` directory that is removed when the dispatch ends.
* The governance snapshot is unpickled only if it hashes to the digest the
  parent computed when it wrote it.
"""
from __future__ import annotations

import hashlib
import json
import os
import pickle
import stat
import sys
import textwrap
import time
from unittest.mock import MagicMock, patch

import pytest

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)
_TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _TESTS_DIR not in sys.path:
    sys.path.insert(0, _TESTS_DIR)

import constitution_gate  # noqa: E402
from constitution_gate import (  # noqa: E402
    SnapshotIntegrityError,
    _load_snapshot,
    build_constitution_gate_from_env,
    prepare_governance_snapshot,
    snapshot_sha256,
)
from test_constitution_gate_scope_and_snapshot import _state  # noqa: E402
from test_workflow_node_dispatch import (  # noqa: E402
    NODE_MESSAGE,
    _NODE_ENV,
    _fresh_index,
)
from worker_governance import build_subprocess_env  # noqa: E402

_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
    'EXECUTIONS_TABLE': 'citadel-executions-test',
}


def _index():
    sys.modules.pop('index', None)
    with patch.dict(os.environ, _ENV):
        import index
    return index


@pytest.fixture(autouse=True)
def _no_lambda_env(monkeypatch):
    # Outside Lambda the sweep only touches this process's own descendants.
    monkeypatch.delenv('AWS_LAMBDA_FUNCTION_NAME', raising=False)


@pytest.fixture(autouse=True)
def _remove_invocation_dir():
    yield
    idx = sys.modules.get('index')
    if idx is not None and hasattr(idx, '_end_invocation_dir'):
        idx._end_invocation_dir()


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    try:
        with open(f'/proc/{pid}/status') as fh:
            return 'State:\tZ' not in fh.read()
    except OSError:
        return False


def _wait_gone(pid: int, seconds: float = 3.0) -> bool:
    deadline = time.time() + seconds
    while time.time() < deadline:
        if not _alive(pid):
            return True
        time.sleep(0.05)
    return not _alive(pid)


_ESCAPE_SCRIPT = textwrap.dedent('''
    import os, sys, time
    pid = os.fork()
    if pid == 0:
        os.setsid()                      # leaves the child's process group
        devnull = os.open(os.devnull, os.O_RDWR)
        for fd in (0, 1, 2):             # daemonise: release the inherited pipes
            os.dup2(devnull, fd)
        with open(sys.argv[1], 'w') as fh:
            fh.write(str(os.getpid()))
        time.sleep(60)
        os._exit(0)
    for _ in range(200):                 # exit only once the grandchild is up
        if os.path.exists(sys.argv[1]) and open(sys.argv[1]).read():
            break
        time.sleep(0.05)
''')


class TestStrayProcessSweep:
    def _spawn_escaping_grandchild(self, index, tmp_path):
        pidfile = tmp_path / 'grandchild.pid'
        index._spawn_agent_child(
            [sys.executable, '-c', _ESCAPE_SCRIPT, str(pidfile)],
            '', dict(os.environ), timeout=20,
        )
        return int(pidfile.read_text())

    def test_process_group_kill_alone_leaves_a_setsid_grandchild_running(self, tmp_path):
        index = _index()
        gpid = None
        try:
            with patch.object(index, 'sweep_stray_processes', return_value=0):
                gpid = self._spawn_escaping_grandchild(index, tmp_path)
            assert _alive(gpid), 'premise: killpg cannot reach a setsid() grandchild'
        finally:
            if gpid and _alive(gpid):
                os.kill(gpid, 9)

    def test_sweep_kills_a_setsid_grandchild_once_the_child_has_exited(self, tmp_path):
        index = _index()
        gpid = None
        try:
            gpid = self._spawn_escaping_grandchild(index, tmp_path)
            assert _wait_gone(gpid), 'a setsid() grandchild survived into the next invocation'
        finally:
            if gpid and _alive(gpid):
                os.kill(gpid, 9)

    def test_sweep_before_a_spawn_kills_a_leftover_from_an_earlier_dispatch(self, tmp_path):
        index = _index()
        gpid = None
        try:
            with patch.object(index, 'sweep_stray_processes', return_value=0):
                gpid = self._spawn_escaping_grandchild(index, tmp_path)
            assert _alive(gpid)
            index._spawn_agent_child(
                [sys.executable, '-c', 'pass'], '', dict(os.environ), timeout=20,
            )
            assert _wait_gone(gpid)
        finally:
            if gpid and _alive(gpid):
                os.kill(gpid, 9)

    @staticmethod
    def _fake_proc(root, rows):
        for pid, (uid, ppid, state) in rows.items():
            d = root / str(pid)
            d.mkdir(parents=True)
            (d / 'status').write_text(
                f'Name:\tx\nState:\t{state} (x)\nPPid:\t{ppid}\n'
                f'Uid:\t{uid}\t{uid}\t{uid}\t{uid}\n'
            )

    _ROWS = {
        1: (0, 0, 'S'),               # init
        900005: (1000, 1, 'S'),       # runtime bootstrap: an ancestor of the worker
        900010: (1000, 900005, 'R'),  # the worker itself
        900011: (1000, 1, 'S'),       # orphan owned by the same uid
        900012: (1000, 900010, 'S'),  # child of the worker
        900013: (0, 1, 'S'),          # other uid
        900014: (1000, 1, 'S'),       # present at init (an extension)
        900015: (1000, 1, 'Z'),       # already dead
    }

    def _sweep(self, index, tmp_path, *, lambda_mode):
        self._fake_proc(tmp_path, self._ROWS)
        killed = []
        count = index.sweep_stray_processes(
            proc_root=str(tmp_path), uid=1000, self_pid=900010,
            baseline=frozenset({(900014, '')}), lambda_mode=lambda_mode,
            kill_fn=killed.append,
        )
        return count, sorted(killed)

    def test_in_lambda_every_same_uid_stray_is_killed_except_runtime_and_init_processes(
        self, tmp_path, capsys,
    ):
        index = _index()

        count, killed = self._sweep(index, tmp_path, lambda_mode=True)

        assert killed == [900011, 900012]
        assert count == 2
        out = capsys.readouterr().out
        warning = [json.loads(line) for line in out.splitlines()
                   if '"stray_processes_killed"' in line][0]
        assert warning['level'] == 'WARNING'
        assert warning['count'] == 2
        emf = [json.loads(line) for line in out.splitlines() if '"_aws"' in line][0]
        assert emf['WorkerStrayProcessesKilled'] == 2
        assert emf['_aws']['CloudWatchMetrics'][0]['Metrics'][0]['Name'] == (
            'WorkerStrayProcessesKilled'
        )

    def test_outside_lambda_only_descendants_of_this_process_are_killed(self, tmp_path):
        index = _index()

        count, killed = self._sweep(index, tmp_path, lambda_mode=False)

        assert killed == [900012]
        assert count == 1

    def test_nothing_to_kill_emits_no_metric_and_returns_zero(self, tmp_path, capsys):
        index = _index()
        self._fake_proc(tmp_path, {1: (0, 0, 'S'), 900010: (1000, 1, 'R')})

        count = index.sweep_stray_processes(
            proc_root=str(tmp_path), uid=1000, self_pid=900010,
            baseline=frozenset(), lambda_mode=True, kill_fn=MagicMock(),
        )

        assert count == 0
        assert 'WorkerStrayProcessesKilled' not in capsys.readouterr().out

    def test_unreadable_proc_never_raises(self, tmp_path):
        index = _index()

        assert index.sweep_stray_processes(
            proc_root=str(tmp_path / 'missing'), uid=1000, self_pid=1,
            baseline=frozenset(), lambda_mode=True, kill_fn=MagicMock(),
        ) == 0

    def test_metric_names_match_the_shared_contract(self):
        from common import metrics_constants as mc
        import emf_metrics

        assert mc.METRIC_WORKER_STRAY_PROCESSES_KILLED == 'WorkerStrayProcessesKilled'
        assert mc.METRIC_GOVERNANCE_OUTBOX_REJECTED == 'GovernanceOutboxRejected'
        assert emf_metrics.METRIC_WORKER_STRAY_PROCESSES_KILLED == (
            mc.METRIC_WORKER_STRAY_PROCESSES_KILLED
        )
        assert emf_metrics.METRIC_GOVERNANCE_OUTBOX_REJECTED == (
            mc.METRIC_GOVERNANCE_OUTBOX_REJECTED
        )


class TestPerInvocationDirectory:
    def test_directory_is_private_fresh_and_removed(self):
        index = _index()

        first = index._begin_invocation_dir()
        mode = stat.S_IMODE(os.stat(first).st_mode)
        module = index.loaded_module_path()
        index._end_invocation_dir()
        second = index._begin_invocation_dir()

        assert os.path.basename(first).startswith('citadel-inv-')
        assert os.path.dirname(first) == '/tmp'
        assert mode == 0o700
        assert os.path.dirname(module) == first
        assert not os.path.exists(first)
        assert second != first
        index._end_invocation_dir()
        assert not os.path.exists(second)

    def test_s3_download_target_is_inside_the_invocation_directory(self):
        index = _index()
        s3 = MagicMock()
        with patch('index.boto3') as boto3_mock:
            boto3_mock.client.return_value = s3
            index.load_file_from_s3_into_tmp('bucket', 'agent.py', record_id='r1')

        target = s3.download_file.call_args.args[2]
        assert target != '/tmp/loaded_module.py'
        assert target.startswith('/tmp/citadel-inv-')

    def test_node_dispatch_gives_the_child_private_paths_and_cleans_up(self):
        captured = {}

        def fake_run(request, creds, extra_env, **kwargs):
            outbox = extra_env['CITADEL_GOVERNANCE_FINDINGS_OUTBOX']
            captured['dir'] = os.path.dirname(outbox)
            captured['mode'] = stat.S_IMODE(os.stat(captured['dir']).st_mode)
            captured['module'] = index.loaded_module_path()
            return 'done'

        events = MagicMock()
        events.put_events.return_value = {'FailedEntryCount': 0}
        with patch.dict('os.environ', _NODE_ENV):
            with patch('boto3.resource'), patch('boto3.client', return_value=events):
                index = _fresh_index()
                with patch.object(index, 'load_config_from_dynamodb', return_value={
                        'config': {'filename': 'agent.py', 'credentialMode': 'none'}}), \
                     patch.object(index, 'get_scoped_credentials', return_value=None), \
                     patch.object(index, 'load_file_from_s3_into_tmp'), \
                     patch.object(index, 'run_agent_in_subprocess', side_effect=fake_run):
                    index.process_event(dict(NODE_MESSAGE), {})

        assert captured['dir'].startswith('/tmp/citadel-inv-')
        assert captured['mode'] == 0o700
        assert os.path.dirname(captured['module']) == captured['dir']
        assert not os.path.exists(captured['dir'])


def _snapshot(tmp_path):
    path = prepare_governance_snapshot(
        execution_id='exec-1', registry_id=None,
        load_state_fn=lambda registry_id=None: _state(),
        execution_lookup_fn=lambda _e: {'executionId': 'exec-1', 'status': 'running'},
        directory=str(tmp_path),
    )
    return path


class TestSnapshotDigest:
    def test_parent_records_the_sha256_of_the_bytes_it_wrote(self, tmp_path):
        path = _snapshot(tmp_path)

        with open(path, 'rb') as fh:
            assert snapshot_sha256(path) == hashlib.sha256(fh.read()).hexdigest()

    def test_matching_digest_loads(self, tmp_path):
        path = _snapshot(tmp_path)

        assert _load_snapshot(path, snapshot_sha256(path))['execution']['executionId'] == 'exec-1'

    def test_swapped_file_is_refused_before_unpickling(self, tmp_path):
        path = _snapshot(tmp_path)
        digest = snapshot_sha256(path)
        marker = tmp_path / 'ran'

        class _Boom:
            def __reduce__(self):
                return (open, (str(marker), 'w'))

        with open(path, 'wb') as fh:
            fh.write(pickle.dumps(_Boom()))

        with pytest.raises(SnapshotIntegrityError):
            _load_snapshot(path, digest)
        assert not marker.exists()

    def test_missing_digest_is_refused(self, tmp_path):
        path = _snapshot(tmp_path)

        with pytest.raises(SnapshotIntegrityError):
            _load_snapshot(path, None)

    def test_gate_fails_closed_on_a_digest_mismatch(self, tmp_path, monkeypatch):
        path = _snapshot(tmp_path)
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        monkeypatch.setenv('CITADEL_DECLARED_TOOLS', 'echo')
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_FILE', path)
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_SHA256', '0' * 64)

        gate = build_constitution_gate_from_env('agent-1')
        gate._write_finding_fn = MagicMock()
        verdict = gate.evaluate('echo', 'tu-1', {})

        assert verdict.refuse is True
        assert verdict.reason == 'constitution_state_unavailable'

    def test_digest_is_passed_to_the_child_environment(self):
        env = build_subprocess_env(
            {}, governance_snapshot_path='/tmp/x.pkl', governance_snapshot_sha256='ab' * 32,
        )

        assert env['CITADEL_GOVERNANCE_STATE_SHA256'] == 'ab' * 32
        assert 'CITADEL_GOVERNANCE_STATE_SHA256' not in build_subprocess_env({})
