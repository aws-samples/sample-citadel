"""End-of-run kill of every descendant of the agent runner process (CIT-867).

Since CIT-852 each run has its own runner process, and ``index`` is imported
(and its stray-process baseline taken) after the event has arrived. A process
that an earlier run left behind is then part of the baseline and the sweep
spares it. The runner therefore does not rely on the baseline for its own
descendants: before the process ends it kills every descendant, in passes,
until a pass finds none, stopping each one with SIGSTOP before SIGKILL so it
cannot fork again between the listing and the kill. The number of passes is
bounded.

The tests drive the kill with a fake /proc tree and a recording signal
callback, never the real /proc, except one that signals a real child it
started itself, by allowlist.
"""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import textwrap
import time
from unittest.mock import MagicMock, patch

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

SELF = 900010
UID = os.getuid()  # the baseline capture keeps only processes of the runner's own uid


def _index():
    sys.modules.pop('index', None)
    with patch.dict(os.environ, _ENV):
        import index
    return index


@pytest.fixture(autouse=True)
def _no_lambda_env(monkeypatch):
    monkeypatch.delenv('AWS_LAMBDA_FUNCTION_NAME', raising=False)
    monkeypatch.delenv('LAMBDA_TASK_ROOT', raising=False)


@pytest.fixture(autouse=True)
def _remove_invocation_dir():
    yield
    idx = sys.modules.get('index')
    if idx is not None and hasattr(idx, '_end_invocation_dir'):
        idx._end_invocation_dir()


class FakeProc:
    """A /proc tree on disk that a recording signal callback can change."""

    def __init__(self, root, rows, *, on_kill=None):
        self.root = root
        self.signals = []  # (pid, signum) in the order sent
        self._on_kill = on_kill
        self._next_pid = 910000
        for pid, (uid, ppid, state) in rows.items():
            self.add(pid, uid, ppid, state)

    def add(self, pid, uid, ppid, state='S'):
        d = self.root / str(pid)
        d.mkdir(parents=True)
        (d / 'status').write_text(
            f'Name:\tx\nState:\t{state} (x)\nPPid:\t{ppid}\n'
            f'Uid:\t{uid}\t{uid}\t{uid}\t{uid}\n'
        )

    def new_pid(self):
        self._next_pid += 1
        return self._next_pid

    def alive(self):
        return sorted(int(p.name) for p in self.root.iterdir() if p.name.isdigit())

    def signal(self, pid, signum):
        self.signals.append((pid, signum))
        if signum == signal.SIGKILL:
            d = self.root / str(pid)
            if not d.exists():
                raise ProcessLookupError(pid)
            for f in d.iterdir():
                f.unlink()
            d.rmdir()
            if self._on_kill:
                self._on_kill(self, pid)

    def kills(self):
        return [pid for pid, sig in self.signals if sig == signal.SIGKILL]


_BASE_ROWS = {
    1: (0, 0, 'S'),             # init
    900005: (UID, 1, 'S'),     # the runtime's own process: an ancestor
    SELF: (UID, 900005, 'R'),  # the runner process
}


def _count_listings(index, fake, *, on_call=None):
    """Patch ``_list_pids`` so each listing is counted; ``on_call(n)`` may change the tree first."""
    real = index._list_pids
    calls = []

    def listing(proc_root='/proc'):
        calls.append(1)
        if on_call:
            on_call(len(calls))
        return real(proc_root)

    return patch.object(index, '_list_pids', side_effect=listing), calls


def _run(index, fake, **kw):
    return index.kill_descendants(
        proc_root=str(fake.root), self_pid=SELF, signal_fn=fake.signal, **kw)


class TestLeftoverAtImport:
    def test_a_leftover_in_the_import_time_baseline_is_killed(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {**_BASE_ROWS, 900011: (UID, SELF, 'S')})
        # The runner imports ``index`` after the event arrived: the leftover is
        # already there and is recorded in the baseline.
        index._capture_stray_baseline(proc_root=str(tmp_path))
        assert (900011, '') in index._stray_baseline

        # Cause of CIT-867: the sweep spares everything in the baseline.
        assert index.sweep_stray_processes(
            proc_root=str(tmp_path), uid=UID, self_pid=SELF,
            lambda_mode=True, kill_fn=MagicMock(),
        ) == 0

        # The descendant kill ignores the baseline.
        assert _run(index, fake) == 1
        assert fake.alive() == [1, 900005, SELF]

    def test_a_grandchild_below_the_leftover_is_killed_too(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {
            **_BASE_ROWS,
            900011: (UID, SELF, 'S'),
            900012: (UID, 900011, 'S'),
            900013: (UID, 900012, 'S'),
        })
        index._capture_stray_baseline(proc_root=str(tmp_path))

        assert _run(index, fake) == 3
        assert fake.alive() == [1, 900005, SELF]


class TestForkHoppingTree:
    @staticmethod
    def _hopper(hops):
        """Each kill makes the dead process's successor, adopted by the runner."""
        state = {'left': hops}

        def on_kill(fake, _pid):
            if state['left'] > 0:
                state['left'] -= 1
                fake.add(fake.new_pid(), UID, SELF)

        return on_kill

    def test_one_pass_of_the_existing_sweep_is_outrun(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {**_BASE_ROWS, 900011: (UID, SELF, 'S')},
                        on_kill=self._hopper(3))

        index.sweep_stray_processes(
            proc_root=str(tmp_path), uid=UID, self_pid=SELF,
            baseline=frozenset(), lambda_mode=True, kill_fn=lambda p: fake.signal(p, signal.SIGKILL),
        )

        assert len(fake.alive()) > 3  # a successor is still there

    def test_the_loop_ends_only_after_three_quiet_passes_in_a_row(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {**_BASE_ROWS, 900011: (UID, SELF, 'S')},
                        on_kill=self._hopper(7))
        patcher, calls = _count_listings(index, fake)

        with patcher:
            assert _run(index, fake) == 8  # the first process and its 7 successors

        assert fake.alive() == [1, 900005, SELF]
        assert len(calls) == 8 + index.DESCENDANT_KILL_QUIET_PASSES  # 8 with a kill, then 3 quiet

    def test_a_successor_that_appears_after_a_quiet_pass_is_still_killed(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, dict(_BASE_ROWS))  # nothing there at the first listing
        # A hopper whose newest generation was mid-fork during the first listing:
        # it is in the table from the second listing on.
        patcher, calls = _count_listings(
            index, fake,
            on_call=lambda n: fake.add(910001, UID, SELF) if n == 2 else None)

        with patcher:
            assert _run(index, fake) == 1

        assert fake.alive() == [1, 900005, SELF]
        # quiet, one with a kill, then three quiet in a row (the count restarted)
        assert len(calls) == 1 + 1 + index.DESCENDANT_KILL_QUIET_PASSES

    def test_a_quiet_pass_resets_when_a_later_pass_finds_a_descendant(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, dict(_BASE_ROWS))
        patcher, calls = _count_listings(
            index, fake,
            on_call=lambda n: fake.add(910000 + n, UID, SELF) if n in (3, 5) else None)

        with patcher:
            assert _run(index, fake) == 2

        # Q Q K Q K Q Q Q
        assert len(calls) == 8

    def test_the_pids_are_read_newest_first(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {
            **_BASE_ROWS,
            900011: (UID, SELF, 'S'),
            900012: (UID, 900011, 'S'),
            900013: (UID, SELF, 'S'),
            1000500: (UID, 900013, 'S'),
        })
        order = []
        real = index._proc_stat

        def spy(pid, proc_root='/proc'):
            order.append(pid)
            return real(pid, proc_root)

        with patch.object(index, '_proc_stat', side_effect=spy):
            _run(index, fake)

        first_listing = order[:7]  # the 7 entries of the tree: the first listing
        assert first_listing == sorted(first_listing, reverse=True)
        assert first_listing[0] == 1000500  # the newest generation is read first

    def test_a_tree_that_hops_forever_is_bounded_and_reported(self, tmp_path, capsys):
        index = _index()
        fake = FakeProc(tmp_path, {**_BASE_ROWS, 900011: (UID, SELF, 'S')},
                        on_kill=self._hopper(10_000))

        killed = _run(index, fake)

        assert index.DESCENDANT_KILL_MAX_PASSES == 20
        assert killed == index.DESCENDANT_KILL_MAX_PASSES  # one per pass here
        lines = [json.loads(line) for line in capsys.readouterr().out.splitlines()
                 if '"descendant_kill_incomplete"' in line]
        assert len(lines) == 1
        assert lines[0]['level'] == 'ERROR'
        assert lines[0]['remaining'] == 1
        assert lines[0]['passes'] == index.DESCENDANT_KILL_MAX_PASSES

    def test_the_pass_limit_can_be_set_by_the_caller(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {**_BASE_ROWS, 900011: (UID, SELF, 'S')},
                        on_kill=self._hopper(10_000))

        assert _run(index, fake, max_passes=3) == 3


class TestSignalOrderAndScope:
    def test_every_descendant_is_stopped_before_any_is_killed_in_a_pass(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {
            **_BASE_ROWS,
            900011: (UID, SELF, 'S'),
            900012: (UID, 900011, 'S'),
            900013: (UID, SELF, 'S'),
        })

        _run(index, fake)

        sigs = [sig for _pid, sig in fake.signals]
        assert sigs == [signal.SIGSTOP] * 3 + [signal.SIGKILL] * 3
        assert sorted(pid for pid, sig in fake.signals if sig == signal.SIGSTOP) == [
            900011, 900012, 900013]

    def test_only_descendants_are_signalled(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {
            **_BASE_ROWS,
            900011: (UID, SELF, 'S'),       # a child of the runner
            900020: (UID, 1, 'S'),          # same uid, not ours (an extension)
            900021: (UID, 900005, 'S'),     # a sibling of the runner
            900022: (UID, 900020, 'S'),     # a child of the extension
        })

        assert _run(index, fake) == 1
        assert fake.kills() == [900011]
        assert {1, 900005, SELF, 900020, 900021, 900022} <= set(fake.alive())

    def test_a_zombie_descendant_is_not_signalled_and_does_not_hold_the_loop(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {**_BASE_ROWS, 900011: (UID, SELF, 'Z')})

        assert _run(index, fake) == 0
        assert fake.signals == []

    def test_a_cyclic_parent_chain_does_not_hang(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {
            **_BASE_ROWS,
            900030: (UID, 900031, 'S'),
            900031: (UID, 900030, 'S'),  # a cycle that never reaches the runner
            900011: (UID, SELF, 'S'),
        })

        assert _run(index, fake) == 1

    def test_a_process_that_is_already_gone_is_tolerated(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {**_BASE_ROWS, 900011: (UID, SELF, 'S')})

        def gone(pid, signum):
            raise ProcessLookupError(pid)

        assert index.kill_descendants(
            proc_root=str(tmp_path), self_pid=SELF, signal_fn=gone) == 0

    def test_a_refused_signal_is_logged_and_the_loop_still_ends(self, tmp_path, capsys):
        index = _index()
        fake = FakeProc(tmp_path, {**_BASE_ROWS, 900011: (UID, SELF, 'S')})

        def refuse(pid, signum):
            raise PermissionError(1, 'Operation not permitted')

        killed = index.kill_descendants(
            proc_root=str(tmp_path), self_pid=SELF, signal_fn=refuse)

        assert killed == 0
        out = capsys.readouterr().out
        assert '"descendant_kill_failed"' in out
        assert '"descendant_kill_incomplete"' in out

    def test_a_kill_counts_in_the_stray_process_metric(self, tmp_path, capsys):
        index = _index()
        fake = FakeProc(tmp_path, {**_BASE_ROWS, 900011: (UID, SELF, 'S')})

        _run(index, fake)

        out = capsys.readouterr().out
        emf = [json.loads(line) for line in out.splitlines() if '"_aws"' in line][0]
        assert emf['WorkerStrayProcessesKilled'] == 1

    def test_nothing_to_kill_emits_no_metric_and_no_error(self, tmp_path, capsys):
        index = _index()
        fake = FakeProc(tmp_path, dict(_BASE_ROWS))

        assert _run(index, fake) == 0
        out = capsys.readouterr().out
        assert 'WorkerStrayProcessesKilled' not in out
        assert 'descendant_kill' not in out

    def test_an_unreadable_proc_never_raises(self, tmp_path):
        index = _index()

        assert index.kill_descendants(
            proc_root=str(tmp_path / 'missing'), self_pid=SELF,
            signal_fn=MagicMock()) == 0


class TestGating:
    def test_outside_the_sandbox_the_real_proc_is_never_read(self, monkeypatch):
        index = _index()
        signal_fn = MagicMock()

        with patch.object(index, '_list_pids', side_effect=AssertionError('read /proc')) as lp, \
             patch.object(index.os, 'kill', side_effect=AssertionError('os.kill')):
            assert index.kill_descendants(signal_fn=signal_fn) == 0
            assert index.kill_descendants(proc_root='/proc', signal_fn=signal_fn) == 0

        lp.assert_not_called()
        signal_fn.assert_not_called()

    def test_inside_the_sandbox_the_real_proc_is_enumerated(self, monkeypatch):
        index = _index()
        monkeypatch.setenv('AWS_LAMBDA_FUNCTION_NAME', 'fn')
        monkeypatch.setenv('LAMBDA_TASK_ROOT', '/var/task')

        with patch.object(index, '_list_pids', return_value=[]) as lp:
            assert index.kill_descendants(signal_fn=MagicMock()) == 0

        lp.assert_called()
        assert {c.args for c in lp.call_args_list} == {('/proc',)}

    def test_a_fake_tree_without_a_signal_callback_or_allowlist_signals_nothing(self, tmp_path):
        index = _index()
        FakeProc(tmp_path, {**_BASE_ROWS, 900011: (UID, SELF, 'S')})

        with patch.object(index.os, 'kill', side_effect=AssertionError('os.kill')):
            assert index.kill_descendants(proc_root=str(tmp_path), self_pid=SELF) == 0

    def test_an_allowlist_limits_every_signal(self, tmp_path):
        index = _index()
        fake = FakeProc(tmp_path, {
            **_BASE_ROWS,
            900011: (UID, SELF, 'S'),
            900012: (UID, SELF, 'S'),
        })

        killed = index.kill_descendants(
            proc_root=str(tmp_path), self_pid=SELF, signal_fn=fake.signal,
            allowed_pids=frozenset({900011}))

        assert killed == 1
        assert fake.kills() == [900011]


def _proc_state(pid):
    try:
        with open(f'/proc/{pid}/status') as fh:
            for line in fh:
                if line.startswith('State:'):
                    return line.split()[1]
    except OSError:
        return None
    return None


@pytest.mark.skipif(not sys.platform.startswith('linux'), reason='needs /proc')
class TestRealChildTree:
    """The only real signals: to processes this test started, by allowlist."""

    def test_a_real_child_and_grandchild_are_stopped_killed_and_reaped(self, tmp_path):
        index = _index()
        pidfile = tmp_path / 'grandchild.pid'
        script = tmp_path / 'child.py'
        script.write_text(textwrap.dedent(
            f"""
            import subprocess, sys, time
            gc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
            open({str(pidfile)!r}, 'w').write(str(gc.pid))
            time.sleep(60)
            """
        ))
        # A symlink to the real tree is an injected root: the allowlist applies.
        link = tmp_path / 'proc'
        link.symlink_to('/proc')
        child = subprocess.Popen([sys.executable, str(script)])
        try:
            deadline = time.monotonic() + 20
            while not pidfile.exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            grandchild = int(pidfile.read_text())

            killed = index.kill_descendants(
                proc_root=str(link), self_pid=os.getpid(),
                allowed_pids=frozenset({child.pid, grandchild}))

            assert killed == 2
            assert child.wait(timeout=5) is not None  # the kill reaps it, so the status may be gone
            assert _proc_state(grandchild) in (None, 'Z')  # gone, or awaiting its reaper
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
