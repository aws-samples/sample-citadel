"""Warm-worker isolation and outbox identity stamping.

The agent child and anything it forks share a uid and /tmp with the worker, and
the Lambda execution environment is reused. Contract pinned here:

* A grandchild that calls ``setsid()`` escapes the child's process-group kill;
  ``index.sweep_stray_processes`` kills it, before each spawn and after each
  child exits. The sweep runs only inside the Lambda sandbox; tests drive it with
  a fake /proc tree and a recording kill callback, never the real /proc.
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
import subprocess
import sys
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
    # Developer/CI default: not in the function sandbox, so the sweep is inert.
    monkeypatch.delenv('AWS_LAMBDA_FUNCTION_NAME', raising=False)
    monkeypatch.delenv('LAMBDA_TASK_ROOT', raising=False)


@pytest.fixture(autouse=True)
def _remove_invocation_dir():
    yield
    idx = sys.modules.get('index')
    if idx is not None and hasattr(idx, '_end_invocation_dir'):
        idx._end_invocation_dir()


class TestStrayProcessSweepGating:
    """The sweep must never look at, or signal, processes on a dev/CI machine."""

    def test_spawn_sweeps_before_and_after_the_child(self):
        index = _index()
        calls = []
        with patch.object(index, 'sweep_stray_processes',
                          side_effect=lambda **kw: calls.append('sweep') or 0):
            real_popen = index.subprocess.Popen

            def _popen(*a, **kw):
                calls.append('popen')
                return real_popen(*a, **kw)

            with patch.object(index.subprocess, 'Popen', side_effect=_popen):
                index._spawn_agent_child(
                    [sys.executable, '-c', 'pass'], '', dict(os.environ), timeout=20,
                )

        assert calls == ['sweep', 'popen', 'sweep']

    @pytest.mark.parametrize('env', [
        {},
        {'AWS_LAMBDA_FUNCTION_NAME': 'fn'},
        {'LAMBDA_TASK_ROOT': '/var/task'},
    ])
    def test_outside_the_sandbox_the_real_proc_is_never_read(self, env, monkeypatch):
        index = _index()
        for key, value in env.items():
            monkeypatch.setenv(key, value)
        kill = MagicMock()

        with patch.object(index, '_list_pids', side_effect=AssertionError('read /proc')) as lp, \
             patch.object(index.os, 'kill', side_effect=AssertionError('os.kill')):
            assert index.sweep_stray_processes(kill_fn=kill) == 0
            assert index.sweep_stray_processes(proc_root='/proc', kill_fn=kill) == 0
            index._capture_stray_baseline()

        lp.assert_not_called()
        kill.assert_not_called()

    def test_inside_the_sandbox_the_real_proc_is_enumerated(self, monkeypatch):
        index = _index()
        monkeypatch.setenv('AWS_LAMBDA_FUNCTION_NAME', 'fn')
        monkeypatch.setenv('LAMBDA_TASK_ROOT', '/var/task')

        with patch.object(index, '_list_pids', return_value=[]) as lp:
            assert index.sweep_stray_processes(kill_fn=MagicMock()) == 0

        lp.assert_called_once_with('/proc')

    def test_orphans_are_not_adopted_outside_the_sandbox(self):
        index = _index()
        with patch('ctypes.CDLL', side_effect=AssertionError('prctl')):
            index._adopt_orphans()  # returns before touching libc

    def test_a_fake_tree_without_a_kill_callback_or_allowlist_kills_nothing(self, tmp_path):
        index = _index()
        TestStrayProcessSweep._fake_proc(tmp_path, TestStrayProcessSweep._ROWS)

        with patch.object(index.os, 'kill', side_effect=AssertionError('os.kill')):
            assert index.sweep_stray_processes(
                proc_root=str(tmp_path), uid=1000, self_pid=900010,
                baseline=frozenset(), lambda_mode=True,
            ) == 0


class TestStrayProcessSweepOwnChild:
    """The only real signal a test sends: to a child it spawned, by allowlist."""

    def test_allowlist_limits_the_real_kill_to_the_tests_own_child(self, tmp_path):
        index = _index()
        child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
        try:
            own = child.pid
            other = own + 1_000_000  # fake pid, in the tree but not allowlisted
            TestStrayProcessSweep._fake_proc(tmp_path, {
                1: (0, 0, 'S'),
                900010: (1000, 1, 'R'),
                own: (1000, 1, 'S'),
                other: (1000, 1, 'S'),
            })

            count = index.sweep_stray_processes(
                proc_root=str(tmp_path), uid=1000, self_pid=900010,
                baseline=frozenset(), lambda_mode=True,
                allowed_pids=frozenset({own}),
            )

            assert count == 1
            # The sweep reaps the killed child itself, so the exit status may
            # already be collected; a live ``sleep 60`` would time out here.
            assert child.wait(timeout=5) is not None
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()


class TestStrayProcessSweep:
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
        assert mc.METRIC_UNBOUND_AGENT_CODE_REFUSED == 'UnboundAgentCodeRefused'
        assert emf_metrics.METRIC_UNBOUND_AGENT_CODE_REFUSED == (
            mc.METRIC_UNBOUND_AGENT_CODE_REFUSED
        )
        assert emf_metrics.GOVERNANCE_METRIC_NAMESPACE == mc.GOVERNANCE_METRIC_NAMESPACE
        assert emf_metrics.METRIC_CONSTITUTION_TABLE_MISMATCH == (
            mc.METRIC_CONSTITUTION_TABLE_MISMATCH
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

        def write_module(bucket, key, path):
            with open(path, 'wb') as fh:
                fh.write(b'x = 1\n')

        s3.download_file.side_effect = write_module
        with patch('index.boto3') as boto3_mock:
            boto3_mock.client.return_value = s3
            index.load_file_from_s3_into_tmp(
                'bucket', 'agent.py', record_id='r1',
                expected_sha256=hashlib.sha256(b'x = 1\n').hexdigest(),
                code_key='agents/r1/agent.py',
            )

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
        execution_id='exec-1', registry_id=None, agent_id='agent-1',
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

        assert _load_snapshot(path, snapshot_sha256(path))['execution']['status'] == 'running'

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
