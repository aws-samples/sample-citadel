"""Tenant isolation of /tmp in a warm worker Lambda sandbox.

The agent child shares a uid and /tmp with every earlier dispatch handled by
the same execution environment. Contract pinned here:

* The child gets a private per-invocation directory (0700, under the
  temp root) as TMPDIR, TMP, TEMP, HOME and cwd, and the directory is removed
  when the invocation ends, whether it succeeded or failed.
* At the start of an invocation every stale entry under the temp root is
  removed except the directory just created. Symlinks are unlinked, never
  followed, so nothing outside the root is touched. Errors are tolerated.
* The wipe never runs against the real /tmp of a developer or CI machine; it
  only runs inside the Lambda sandbox or against an injected root.

Every test points ``INVOCATION_TMP_ROOT`` at a pytest directory, so the real
/tmp is never written to or swept.
"""
from __future__ import annotations

import json
import os
import stat
import sys
import textwrap
from unittest.mock import patch

import pytest

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
    'EXECUTIONS_TABLE': 'citadel-executions-test',
}

_PROBE_RUNNER = textwrap.dedent('''\
    import json, os, sys
    sys.stdin.read()
    print(json.dumps({'response': json.dumps({
        'cwd': os.path.realpath(os.getcwd()),
        'TMPDIR': os.environ.get('TMPDIR'),
        'TMP': os.environ.get('TMP'),
        'TEMP': os.environ.get('TEMP'),
        'HOME': os.environ.get('HOME'),
    })}))
''')


def _index():
    sys.modules.pop('index', None)
    with patch.dict(os.environ, _ENV):
        import index
    return index


@pytest.fixture(autouse=True)
def _no_lambda_env(monkeypatch):
    monkeypatch.delenv('AWS_LAMBDA_FUNCTION_NAME', raising=False)
    monkeypatch.delenv('LAMBDA_TASK_ROOT', raising=False)


@pytest.fixture
def index(tmp_path, monkeypatch):
    idx = _index()
    root = tmp_path / 'tmp'
    root.mkdir()
    monkeypatch.setattr(idx, 'INVOCATION_TMP_ROOT', str(root))
    yield idx
    idx._end_invocation_dir()


@pytest.fixture
def root(index):
    return index.INVOCATION_TMP_ROOT


def _populate_stale(root, outside):
    """Leave what an earlier tenant's agent could leave behind."""
    with open(os.path.join(root, 'stale.txt'), 'w') as fh:
        fh.write('tenant-a secret')
    nested = os.path.join(root, 'stale-dir', 'deeper')
    os.makedirs(nested)
    with open(os.path.join(nested, 'secret.json'), 'w') as fh:
        fh.write('{}')
    os.symlink(str(outside), os.path.join(root, 'link-to-outside'))
    os.symlink(str(outside / 'keep.txt'), os.path.join(root, 'link-to-file'))
    os.symlink('/nonexistent/target', os.path.join(root, 'dangling'))


@pytest.fixture
def outside(tmp_path):
    out = tmp_path / 'outside'
    out.mkdir()
    (out / 'keep.txt').write_text('must survive')
    return out


class TestChildGetsPrivateDirectory:
    def _run_probe(self, index, tmp_path):
        runner = tmp_path / 'probe_runner.py'
        runner.write_text(_PROBE_RUNNER)
        with patch.object(index, 'AGENT_RUNNER_PATH', str(runner)):
            out = index.run_agent_in_subprocess(
                {}, None, credential_mode='none', raise_on_error=True,
            )
        return json.loads(out)

    def test_child_tmp_vars_and_cwd_are_the_private_directory(self, index, tmp_path):
        seen = self._run_probe(index, tmp_path)
        private = os.path.realpath(index._invocation_dir)

        assert os.path.realpath(seen['cwd']) == private
        for var in ('TMPDIR', 'TMP', 'TEMP', 'HOME'):
            assert os.path.realpath(seen[var]) == private, var

    def test_private_directory_is_mode_0700_under_the_temp_root(self, index, tmp_path, root):
        self._run_probe(index, tmp_path)
        private = index._invocation_dir

        assert os.path.dirname(private) == root
        assert stat.S_IMODE(os.stat(private).st_mode) == 0o700

    def test_caller_extra_env_cannot_redirect_the_child_tmp_vars(self, index, tmp_path):
        runner = tmp_path / 'probe_runner.py'
        runner.write_text(_PROBE_RUNNER)
        hostile = {v: '/tmp/shared' for v in ('TMPDIR', 'TMP', 'TEMP', 'HOME')}
        with patch.object(index, 'AGENT_RUNNER_PATH', str(runner)):
            seen = json.loads(index.run_agent_in_subprocess(
                {}, None, hostile, credential_mode='none', raise_on_error=True,
            ))

        private = os.path.realpath(index._invocation_dir)
        assert {os.path.realpath(seen[v]) for v in hostile} == {private}

    def test_each_invocation_gets_a_different_directory(self, index, tmp_path):
        first = self._run_probe(index, tmp_path)['cwd']
        index._end_invocation_dir()
        second = self._run_probe(index, tmp_path)['cwd']

        assert first != second


class TestDirectoryRemovedWhenInvocationEnds:
    def _handler_event(self):
        return {'Records': [{'messageId': 'm1', 'body': '{}'}]}

    def test_removed_after_a_successful_invocation(self, index, tmp_path):
        seen = []

        def _process(event, context, message_attributes=None):
            seen.append(index._begin_invocation_dir())

        with patch.object(index, 'process_event', side_effect=_process):
            index.lambda_handler(self._handler_event(), {})

        assert len(seen) == 1
        assert not os.path.exists(seen[0])

    def test_removed_after_a_failed_invocation(self, index):
        seen = []

        def _process(event, context, message_attributes=None):
            seen.append(index._begin_invocation_dir())
            raise RuntimeError('agent blew up')

        with patch.object(index, 'process_event', side_effect=_process):
            result = index.lambda_handler(self._handler_event(), {})

        assert result == {'batchItemFailures': [{'itemIdentifier': 'm1'}]}
        assert not os.path.exists(seen[0])


class TestStaleEntriesRemovedAtInvocationStart:
    def test_everything_except_the_new_directory_is_removed(self, index, root, outside):
        _populate_stale(root, outside)

        private = index._begin_invocation_dir()

        assert os.listdir(root) == [os.path.basename(private)]

    def test_symlinks_are_unlinked_not_followed(self, index, root, outside):
        _populate_stale(root, outside)

        index._begin_invocation_dir()

        assert (outside / 'keep.txt').read_text() == 'must survive'

    def test_lambda_handler_sweeps_before_the_first_record_runs(self, index, root, outside):
        _populate_stale(root, outside)
        listing = []

        def _process(event, context, message_attributes=None):
            index._begin_invocation_dir()
            listing.extend(os.listdir(root))

        with patch.object(index, 'process_event', side_effect=_process):
            index.lambda_handler({'Records': [{'messageId': 'm1', 'body': '{}'}]}, {})

        assert len(listing) == 1
        assert listing[0].startswith(index.INVOCATION_DIR_PREFIX)

    def test_the_directory_is_not_swept_again_within_one_invocation(self, index, root):
        private = index._begin_invocation_dir()
        marker = os.path.join(private, 'module.py')
        open(marker, 'w').close()
        sibling = os.path.join(root, 'created-mid-invocation')
        open(sibling, 'w').close()

        assert index._begin_invocation_dir() == private
        assert os.path.exists(marker)
        assert os.path.exists(sibling)

    def test_an_unreadable_stale_directory_is_still_removed(self, index, root):
        locked = os.path.join(root, 'locked', 'inner')
        os.makedirs(locked)
        open(os.path.join(locked, 'secret'), 'w').close()
        os.chmod(locked, 0o000)
        os.chmod(os.path.dirname(locked), 0o500)

        index._begin_invocation_dir()

        assert not os.path.lexists(os.path.join(root, 'locked'))

    def test_removal_errors_are_tolerated_and_the_rest_is_still_swept(self, index, root):
        for name in ('a', 'b', 'c'):
            os.makedirs(os.path.join(root, name))

        real_rmtree = index.shutil.rmtree

        def _flaky(path, *args, **kwargs):
            if os.path.basename(path) == 'b':
                raise OSError('simulated EBUSY')
            return real_rmtree(path, *args, **kwargs)

        with patch.object(index.shutil, 'rmtree', side_effect=_flaky):
            private = index._begin_invocation_dir()  # must not raise

        left = set(os.listdir(root))
        assert os.path.basename(private) in left
        assert 'a' not in left and 'c' not in left


class TestSweepNeverTouchesARealMachine:
    def test_the_real_tmp_is_not_swept_outside_the_lambda_sandbox(self):
        idx = _index()
        assert idx.INVOCATION_TMP_ROOT == '/tmp'

        with patch.object(idx.os, 'scandir', side_effect=AssertionError('scanned /tmp')), \
             patch.object(idx.os, 'listdir', side_effect=AssertionError('listed /tmp')):
            assert idx.sweep_stale_tmp() == 0

    def test_the_real_tmp_is_swept_inside_the_lambda_sandbox(self, monkeypatch):
        idx = _index()
        monkeypatch.setenv('AWS_LAMBDA_FUNCTION_NAME', 'fn')
        monkeypatch.setenv('LAMBDA_TASK_ROOT', '/var/task')

        with patch.object(idx.os, 'scandir', side_effect=OSError('seen')) as scan:
            assert idx.sweep_stale_tmp() == 0  # error tolerated, never raised

        scan.assert_called_once_with('/tmp')
