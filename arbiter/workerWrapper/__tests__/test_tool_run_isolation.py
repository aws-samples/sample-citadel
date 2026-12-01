"""The direct-invoke tool-run path gets the same per-invocation isolation as
the SQS dispatch paths.

``process_event`` hands a ``{kind: 'tool-run'}`` message to
``tool_run_handler.process_tool_run`` in-process. Contract pinned here, for both
``process_event`` and the ``lambda_handler`` direct-invoke branch:

* while the run executes, TMPDIR/TMP/TEMP/HOME, the cwd and ``tempfile``'s
  default directory are one private 0700 directory under the temp root;
* creating that directory sweeps every stale entry under the temp root
  (symlinks unlinked, never followed);
* afterwards the directory is removed and the process environment, cwd and
  ``tempfile`` default are restored, whether the run succeeded or raised.

Every test points ``INVOCATION_TMP_ROOT`` at a pytest directory, so the real
/tmp is never written to or swept.
"""
from __future__ import annotations

import os
import stat
import sys
import tempfile
from unittest.mock import patch

import pytest

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

import index  # noqa: E402
import tool_run_handler  # noqa: E402

_EVENT = {'kind': 'tool-run', 'toolId': 't1', 'runId': 'r1', 'orgId': 'o1', 'inputs': {}}
_OK = {'runId': 'r1', 'status': 'success', 'output': {}, 'durationMs': 1}
_TMP_VARS = ('TMPDIR', 'TMP', 'TEMP', 'HOME')


@pytest.fixture(autouse=True)
def _no_lambda_env(monkeypatch):
    monkeypatch.delenv('AWS_LAMBDA_FUNCTION_NAME', raising=False)
    monkeypatch.delenv('LAMBDA_TASK_ROOT', raising=False)


@pytest.fixture
def root(tmp_path, monkeypatch):
    path = tmp_path / 'tmp'
    path.mkdir()
    monkeypatch.setattr(index, 'INVOCATION_TMP_ROOT', str(path))
    yield str(path)
    index._end_invocation_dir()


@pytest.fixture(params=['process_event', 'lambda_handler'])
def entry(request):
    """Both entry points that reach the direct tool-run path."""
    if request.param == 'process_event':
        return lambda event: index.process_event(event, context=None)
    return lambda event: index.lambda_handler(event, context=None)


def _observe(seen):
    """A ``process_tool_run`` stand-in recording the isolation it runs under."""
    def _run(event):
        seen['cwd'] = os.path.realpath(os.getcwd())
        seen['env'] = {v: os.environ.get(v) for v in _TMP_VARS}
        seen['tempdir'] = tempfile.gettempdir()
        seen['listing'] = os.listdir(index.INVOCATION_TMP_ROOT)
        seen['dir'] = index._invocation_dir
        seen['mode'] = stat.S_IMODE(os.stat(index._invocation_dir).st_mode)
        return _OK
    return _run


class TestDirectToolRunIsIsolated:
    def test_tmp_vars_home_cwd_and_tempfile_are_one_private_directory(self, root, entry):
        seen = {}
        with patch.object(tool_run_handler, 'process_tool_run', side_effect=_observe(seen)):
            result = entry(_EVENT)

        private = os.path.realpath(seen['dir'])
        assert result == _OK
        assert os.path.dirname(seen['dir']) == root
        assert seen['cwd'] == private
        assert {os.path.realpath(v) for v in seen['env'].values()} == {private}
        assert os.path.realpath(seen['tempdir']) == private

    def test_private_directory_is_mode_0700(self, root, entry):
        seen = {}
        with patch.object(tool_run_handler, 'process_tool_run', side_effect=_observe(seen)):
            entry(_EVENT)

        assert seen['mode'] == 0o700

    def test_stale_entries_are_swept_before_the_run_starts(self, root, tmp_path, entry):
        outside = tmp_path / 'outside'
        outside.mkdir()
        (outside / 'keep.txt').write_text('must survive')
        with open(os.path.join(root, 'stale.txt'), 'w') as fh:
            fh.write('tenant-a secret')
        os.makedirs(os.path.join(root, 'stale-dir', 'deeper'))
        os.symlink(str(outside), os.path.join(root, 'link-to-outside'))
        seen = {}

        with patch.object(tool_run_handler, 'process_tool_run', side_effect=_observe(seen)):
            entry(_EVENT)

        assert seen['listing'] == [os.path.basename(seen['dir'])]
        assert (outside / 'keep.txt').read_text() == 'must survive'

    def test_each_run_gets_a_different_directory(self, root, entry):
        first, second = {}, {}
        with patch.object(tool_run_handler, 'process_tool_run', side_effect=_observe(first)):
            entry(_EVENT)
        with patch.object(tool_run_handler, 'process_tool_run', side_effect=_observe(second)):
            entry(_EVENT)

        assert first['dir'] != second['dir']


class TestDirectToolRunCleanup:
    def _snapshot(self):
        return os.getcwd(), {v: os.environ.get(v) for v in _TMP_VARS}, tempfile.tempdir

    def test_directory_is_removed_and_process_state_restored_after_success(self, root, entry):
        before = self._snapshot()
        seen = {}
        with patch.object(tool_run_handler, 'process_tool_run', side_effect=_observe(seen)):
            entry(_EVENT)

        assert not os.path.exists(seen['dir'])
        assert os.listdir(root) == []
        assert self._snapshot() == before

    def test_directory_is_removed_and_process_state_restored_after_a_raise(self, root, entry):
        before = self._snapshot()
        seen = {}

        def _boom(event):
            _observe(seen)(event)
            raise RuntimeError('tool run blew up')

        with patch.object(tool_run_handler, 'process_tool_run', side_effect=_boom):
            with pytest.raises(RuntimeError, match='blew up'):
                entry(_EVENT)

        assert not os.path.exists(seen['dir'])
        assert self._snapshot() == before

    def test_unset_tmp_vars_are_unset_again_afterwards(self, root, entry, monkeypatch):
        for var in _TMP_VARS:
            monkeypatch.delenv(var, raising=False)

        with patch.object(tool_run_handler, 'process_tool_run', return_value=_OK):
            entry(_EVENT)

        assert all(v not in os.environ for v in _TMP_VARS)


class TestDirectPathSweepsStrayProcesses:
    def test_stray_process_sweep_runs_before_the_tool_run(self, root):
        order = []
        with patch.object(index, 'sweep_stray_processes', side_effect=lambda **k: order.append('sweep')), \
             patch.object(tool_run_handler, 'process_tool_run',
                          side_effect=lambda e: order.append('run') or _OK):
            index.lambda_handler(_EVENT, context=None)

        assert order[0] == 'sweep'
        assert 'run' in order
