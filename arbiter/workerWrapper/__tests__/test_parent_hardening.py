"""Parent-process hardening: the agent child must not be able to read the
worker's own credentials.

The agent child runs under the same uid as the worker parent. The child env
is scrubbed (``credential_guard.build_agent_credential_env``), but the PARENT
keeps its ambient AWS credentials in its environment, and a dumpable same-uid
process lets the child read ``/proc/<ppid>/environ`` (or ptrace the parent).

Contract pinned here:

* ``credential_guard.harden_parent_process()`` sets ``PR_SET_DUMPABLE=0`` via
  ctypes, verifies it, and raises ``ParentHardeningError`` on ANY failure
  (fail closed); non-Linux is skipped with a WARNING only for platforms in
  ``LOCAL_TEST_PLATFORMS``.
* ``index`` hardens at import and again immediately before every spawn, and
  never spawns when hardening fails.
* The child is spawned with ``start_new_session=True`` and its process group
  is SIGKILLed in a ``finally`` (exit, timeout or error), tolerating
  ``ProcessLookupError``.
* The newly added credential-bearing env keys are scrubbed from the child env.
"""
from __future__ import annotations

import ctypes
import json
import logging
import os
import signal
import subprocess
import sys
import textwrap
from unittest.mock import MagicMock, patch

import pytest

import credential_guard as cg

_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
    'EXECUTIONS_TABLE': 'citadel-executions-test',
}

_PR_SET_DUMPABLE = 4
_PR_GET_DUMPABLE = 3

_NEW_SCRUBBED_KEYS = (
    'AWS_LAMBDA_RUNTIME_API',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI',
    'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
    'AWS_CONTAINER_AUTHORIZATION_TOKEN',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
)


def _fresh_index():
    sys.modules.pop('index', None)
    with patch.dict(os.environ, _ENV):
        import index
    return index


def _libc():
    return ctypes.CDLL(None, use_errno=True)


def _get_dumpable() -> int:
    return _libc().prctl(_PR_GET_DUMPABLE, 0, 0, 0, 0)


def _set_dumpable(value: int) -> None:
    assert _libc().prctl(_PR_SET_DUMPABLE, value, 0, 0, 0) == 0


@pytest.fixture
def restore_dumpable():
    """Put the test process back to its original dumpable state."""
    before = _get_dumpable() if sys.platform.startswith('linux') else 1
    yield
    if sys.platform.startswith('linux'):
        _set_dumpable(before)


# ---------------------------------------------------------------------------
# Real-process probe: the child cannot read the hardened parent's environ
# ---------------------------------------------------------------------------

_PROBE = textwrap.dedent(
    """
    import os, sys
    try:
        with open(f"/proc/{os.getppid()}/environ", "rb") as fh:
            fh.read(1)
    except PermissionError:
        print("PERMISSION_DENIED")
        sys.exit(0)
    print("READ_OK")
    """
)


def _run_probe() -> str:
    out = subprocess.run(
        [sys.executable, '-c', _PROBE], capture_output=True, text=True, timeout=30,
    )
    assert out.returncode == 0, out.stderr
    return out.stdout.strip()


@pytest.mark.skipif(not os.path.isdir('/proc/self'), reason='/proc is absent')
@pytest.mark.skipif(
    not hasattr(os, 'geteuid') or os.geteuid() == 0,
    reason='root holds CAP_SYS_PTRACE and can read any /proc/<pid>/environ',
)
class TestRealProcEnvironProbe:
    def test_control_dumpable_parent_environ_is_readable_by_child(self, restore_dumpable):
        _set_dumpable(1)
        if _run_probe() != 'READ_OK':
            pytest.skip('environment already blocks same-uid /proc reads; probe is not discriminating')

    def test_hardened_parent_environ_is_unreadable_by_child(self, restore_dumpable):
        _set_dumpable(1)
        if _run_probe() != 'READ_OK':
            pytest.skip('environment already blocks same-uid /proc reads; probe is not discriminating')

        cg.harden_parent_process()

        assert _get_dumpable() == 0
        assert _run_probe() == 'PERMISSION_DENIED'


# ---------------------------------------------------------------------------
# harden_parent_process unit behaviour
# ---------------------------------------------------------------------------

class TestHardenParentProcess:
    def test_sets_dumpable_zero_and_verifies(self):
        libc = MagicMock()
        libc.prctl.side_effect = [0, 0]  # SET ok, GET returns 0
        with patch.object(cg, '_load_libc', return_value=libc), \
             patch.object(cg.sys, 'platform', 'linux'):
            cg.harden_parent_process()
        assert libc.prctl.call_args_list[0].args == (_PR_SET_DUMPABLE, 0, 0, 0, 0)
        assert libc.prctl.call_args_list[1].args[0] == _PR_GET_DUMPABLE

    def test_prctl_failure_raises(self):
        libc = MagicMock()
        libc.prctl.return_value = -1
        with patch.object(cg, '_load_libc', return_value=libc), \
             patch.object(cg.sys, 'platform', 'linux'):
            with pytest.raises(cg.ParentHardeningError):
                cg.harden_parent_process()

    def test_still_dumpable_after_set_raises(self):
        libc = MagicMock()
        libc.prctl.side_effect = [0, 1]  # SET claims ok, GET reports dumpable
        with patch.object(cg, '_load_libc', return_value=libc), \
             patch.object(cg.sys, 'platform', 'linux'):
            with pytest.raises(cg.ParentHardeningError):
                cg.harden_parent_process()

    def test_libc_load_failure_raises(self):
        with patch.object(cg, '_load_libc', side_effect=OSError('no libc')), \
             patch.object(cg.sys, 'platform', 'linux'):
            with pytest.raises(cg.ParentHardeningError):
                cg.harden_parent_process()

    def test_non_linux_outside_local_test_platforms_raises(self):
        with patch.object(cg.sys, 'platform', 'freebsd14'), \
             patch.object(cg, 'LOCAL_TEST_PLATFORMS', frozenset({'darwin'})), \
             patch.object(cg, '_load_libc') as load:
            with pytest.raises(cg.ParentHardeningError):
                cg.harden_parent_process()
        load.assert_not_called()

    def test_non_linux_local_test_platform_skips_with_warning(self, caplog):
        with patch.object(cg.sys, 'platform', 'darwin'), \
             patch.object(cg, 'LOCAL_TEST_PLATFORMS', frozenset({'darwin'})), \
             patch.object(cg, '_load_libc') as load:
            with caplog.at_level(logging.WARNING, logger=cg.__name__):
                cg.harden_parent_process()  # no raise
        load.assert_not_called()
        assert any(r.levelno == logging.WARNING for r in caplog.records)

    def test_linux_is_never_treated_as_local_test_platform(self):
        """A Linux failure must raise even if someone lists linux as a test platform."""
        with patch.object(cg.sys, 'platform', 'linux'), \
             patch.object(cg, 'LOCAL_TEST_PLATFORMS', frozenset({'linux'})), \
             patch.object(cg, '_load_libc', side_effect=OSError('nope')):
            with pytest.raises(cg.ParentHardeningError):
                cg.harden_parent_process()

    def test_error_class_is_stable_and_not_a_credential_refusal(self):
        exc = cg.ParentHardeningError('boom')
        assert exc.error_class == 'ParentHardeningError'
        assert not isinstance(exc, cg.CredentialRefusal)


# ---------------------------------------------------------------------------
# Scrubbed key set
# ---------------------------------------------------------------------------

class TestNewScrubbedKeys:
    @pytest.mark.parametrize('key', _NEW_SCRUBBED_KEYS)
    def test_key_is_in_ambient_set(self, key):
        assert key in cg.AMBIENT_AWS_KEYS

    @pytest.mark.parametrize('mode,creds', [
        ('none', None),
        ('scoped', {'accessKeyId': 'A', 'secretAccessKey': 'S', 'sessionToken': 'T'}),
    ])
    def test_child_env_lacks_new_keys(self, mode, creds):
        base = {k: 'leak' for k in _NEW_SCRUBBED_KEYS}
        base['PATH'] = '/usr/bin'
        env = cg.build_agent_credential_env(base, creds, credential_mode=mode)
        for key in _NEW_SCRUBBED_KEYS:
            assert key not in env
        assert env['PATH'] == '/usr/bin'


# ---------------------------------------------------------------------------
# index.py wiring: hardening at import + before each spawn, process-group kill
# ---------------------------------------------------------------------------

def _mock_proc(pid=4242, returncode=0, stdout=None, stderr=''):
    proc = MagicMock()
    proc.pid = pid
    proc.returncode = returncode
    proc.communicate.return_value = (
        stdout if stdout is not None else json.dumps({'response': 'ok', 'usage': []}),
        stderr,
    )
    return proc


class TestIndexHardeningWiring:
    def test_import_hardens_parent(self):
        with patch.object(cg, 'harden_parent_process') as harden:
            _fresh_index()
        assert harden.call_count >= 1

    def test_import_fails_closed_when_hardening_fails(self):
        with patch.object(cg, 'harden_parent_process', side_effect=cg.ParentHardeningError('x')):
            with pytest.raises(cg.ParentHardeningError):
                _fresh_index()
        sys.modules.pop('index', None)

    def test_hardening_runs_immediately_before_spawn(self):
        index = _fresh_index()
        order = []
        proc = _mock_proc()
        with patch.object(index, 'harden_parent_process', side_effect=lambda: order.append('harden')), \
             patch('subprocess.Popen', side_effect=lambda *a, **k: (order.append('spawn'), proc)[1]), \
             patch('os.killpg'):
            index.run_agent_in_subprocess({}, None, credential_mode='none')
        assert order == ['harden', 'spawn']

    def test_harden_failure_refuses_dispatch_without_spawning(self):
        index = _fresh_index()
        with patch.object(index, 'harden_parent_process',
                          side_effect=cg.ParentHardeningError('prctl failed')), \
             patch('subprocess.Popen') as popen, \
             patch('subprocess.run') as run, \
             patch('os.killpg') as killpg:
            with pytest.raises(cg.ParentHardeningError) as ei:
                index.run_agent_in_subprocess({}, None, credential_mode='none')
        popen.assert_not_called()
        run.assert_not_called()
        killpg.assert_not_called()
        assert ei.value.error_class == 'ParentHardeningError'

    def test_harden_failure_also_refuses_scoped_mode(self):
        index = _fresh_index()
        creds = {'accessKeyId': 'A', 'secretAccessKey': 'S', 'sessionToken': 'T'}
        with patch.object(index, 'harden_parent_process',
                          side_effect=cg.ParentHardeningError('x')), \
             patch('subprocess.Popen') as popen:
            with pytest.raises(cg.ParentHardeningError):
                index.run_agent_in_subprocess({}, creds, credential_mode='scoped')
        popen.assert_not_called()


class TestSpawnProcessGroup:
    def test_spawn_uses_new_session_and_kills_group_after_exit(self):
        index = _fresh_index()
        proc = _mock_proc(pid=4242)
        with patch.object(index, 'harden_parent_process'), \
             patch('subprocess.Popen', return_value=proc) as popen, \
             patch('os.killpg') as killpg:
            index.run_agent_in_subprocess({}, None, credential_mode='none')
        assert popen.call_args.kwargs['start_new_session'] is True
        killpg.assert_called_once_with(4242, signal.SIGKILL)

    def test_group_killed_after_timeout_and_timeout_propagates(self):
        index = _fresh_index()
        proc = _mock_proc(pid=4343)
        proc.communicate.side_effect = [
            subprocess.TimeoutExpired(cmd='x', timeout=840),
            ('', ''),  # post-kill drain
        ]
        with patch.object(index, 'harden_parent_process'), \
             patch('subprocess.Popen', return_value=proc), \
             patch('os.killpg') as killpg:
            with pytest.raises(subprocess.TimeoutExpired):
                index.run_agent_in_subprocess({}, None, credential_mode='none')
        killpg.assert_called_once_with(4343, signal.SIGKILL)

    def test_group_killed_when_communicate_raises(self):
        index = _fresh_index()
        proc = _mock_proc(pid=4444)
        proc.communicate.side_effect = RuntimeError('boom')
        with patch.object(index, 'harden_parent_process'), \
             patch('subprocess.Popen', return_value=proc), \
             patch('os.killpg') as killpg:
            with pytest.raises(RuntimeError):
                index.run_agent_in_subprocess({}, None, credential_mode='none')
        killpg.assert_called_once_with(4444, signal.SIGKILL)

    def test_process_lookup_error_is_tolerated(self):
        index = _fresh_index()
        proc = _mock_proc(pid=4545)
        with patch.object(index, 'harden_parent_process'), \
             patch('subprocess.Popen', return_value=proc), \
             patch('os.killpg', side_effect=ProcessLookupError()) as killpg:
            result = index.run_agent_in_subprocess({}, None, credential_mode='none')
        killpg.assert_called_once()
        assert result == 'ok'

    def test_timeout_value_is_still_840_seconds(self):
        index = _fresh_index()
        proc = _mock_proc()
        with patch.object(index, 'harden_parent_process'), \
             patch('subprocess.Popen', return_value=proc), \
             patch('os.killpg'):
            index.run_agent_in_subprocess({}, None, credential_mode='none')
        assert proc.communicate.call_args.kwargs['timeout'] == 840

    def test_never_signals_own_or_invalid_process_group(self):
        index = _fresh_index()
        for bad_pid in (0, 1, os.getpgrp()):
            proc = _mock_proc(pid=bad_pid)
            with patch.object(index, 'harden_parent_process'), \
                 patch('subprocess.Popen', return_value=proc), \
                 patch('os.killpg') as killpg:
                index.run_agent_in_subprocess({}, None, credential_mode='none')
            killpg.assert_not_called()

    @pytest.mark.skipif(not sys.platform.startswith('linux'), reason='needs POSIX sessions')
    def test_real_daemonised_grandchild_does_not_survive(self, tmp_path):
        """A grandchild that outlives the agent child is SIGKILLed with its group."""
        index = _fresh_index()
        pidfile = tmp_path / 'grandchild.pid'
        runner = tmp_path / 'runner.py'
        runner.write_text(textwrap.dedent(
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
        with patch.object(index, 'harden_parent_process'), \
             patch.object(index, 'AGENT_RUNNER_PATH', str(runner)):
            assert index.run_agent_in_subprocess({}, None, credential_mode='none') == 'ok'
        gc_pid = int(pidfile.read_text())
        import time
        for _ in range(50):
            try:
                with open(f'/proc/{gc_pid}/stat') as fh:
                    state = fh.read().rsplit(')', 1)[1].split()[0]
            except FileNotFoundError:
                return
            if state == 'Z':  # killed, awaiting reap by init/subreaper
                return
            time.sleep(0.1)
        pytest.fail('daemonised grandchild survived the agent invocation')
