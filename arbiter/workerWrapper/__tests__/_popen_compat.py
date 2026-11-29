"""Test adapter: keep ``subprocess.run``-style mocks working now that the agent
child is spawned with ``subprocess.Popen`` (``index._spawn_agent_child``).

``patch_subprocess_run(return_value=..., side_effect=...)`` yields a
``MagicMock`` standing in for ``subprocess.run``: the fake ``Popen`` forwards
``communicate()`` to it as ``run(argv, input=..., timeout=..., **popen_kwargs)``
so existing assertions on ``call_args`` / ``assert_not_called`` still apply.
``os.killpg`` is patched so a fake pid can never signal a real process group.
"""
from __future__ import annotations

from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import MagicMock, patch


@contextmanager
def patch_subprocess_run(return_value=None, side_effect=None):
    run = MagicMock(name='subprocess.run')
    if return_value is not None:
        run.return_value = return_value
    if side_effect is not None:
        run.side_effect = side_effect

    class _FakePopen:
        def __init__(self, argv, **kwargs):
            self._argv = argv
            self._kwargs = kwargs
            self.pid = 424242
            self.returncode = None

        def communicate(self, input=None, timeout=None):  # noqa: A002
            result = run(self._argv, input=input, timeout=timeout, **self._kwargs)
            self.returncode = result.returncode
            return result.stdout, result.stderr

        def kill(self):
            pass

    with patch('subprocess.Popen', _FakePopen), patch('os.killpg'):
        yield run


@contextmanager
def patch_index_subprocess():
    """Stand-in for ``patch('index.subprocess')``: yields a namespace whose
    ``.run`` is the forwarded mock."""
    with patch_subprocess_run() as run:
        yield SimpleNamespace(run=run)
