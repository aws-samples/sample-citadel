"""Test adapter: keep ``subprocess.run``-style mocks working now that the agent
child runs in the agent runner function (CIT-812).

The worker no longer spawns the child. ``index.run_agent_in_subprocess`` sends
the run to the runner function (``index._invoke_agent_runner``), whose handler
(``agent_runner_host.handle_event``) spawns the child with
``subprocess.Popen``.

``patch_subprocess_run(return_value=..., side_effect=...)`` yields a
``MagicMock`` standing in for ``subprocess.run``. It routes the worker's invoke
into the real runner handler in this process, and the fake ``Popen`` there
forwards ``communicate()`` to the mock as
``run(argv, input=..., timeout=..., **popen_kwargs)``, so existing assertions on
``call_args`` / ``assert_not_called`` (child environment, working directory,
stdin) still apply. The event and the result make a JSON round trip, as they do
over the wire. ``os.killpg`` is patched so a fake pid can never signal a real
process group.
"""
from __future__ import annotations

import json
import sys
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import MagicMock, patch


@contextmanager
def patch_subprocess_run(return_value=None, side_effect=None, *, worker=None):
    """``worker`` is the worker module under test when it is not ``sys.modules['index']``
    (the step runner's end-to-end harness loads it under its own name)."""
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

    index = worker if worker is not None else sys.modules.get('index')
    if index is None:
        import index  # noqa: F811 — the worker module under test

    host = index.agent_runner_host  # the module the worker under test imported

    def _invoke_runner(payload, tenant_id=None):
        try:
            result = host.handle_event(json.loads(payload), None)
        except (host.AgentRunnerRequestError, host.AgentRunnerResponseTooLarge) as exc:
            raise index.AgentExecutionError('AgentRunnerError', str(exc)) from None
        return json.loads(json.dumps(result))

    # CIT-866: the runner's tenant is the organisation of the run's execution row.
    # These tests are about something else and run no execution table, so give
    # every run an organisation here; a test that checks the tenant patches its own.
    # The patch is unconditional: if the worker's function is renamed, this fails
    # with an AttributeError instead of silently leaving the tenant unpatched.
    with patch.object(index, '_resolve_run_tenant_org_id', return_value='org-test'), \
         patch('subprocess.Popen', _FakePopen), patch('os.killpg'), \
         patch.dict('os.environ', {'AGENT_RUNNER_FUNCTION': 'citadel-agent-runner-tenant-test'}), \
         patch.object(host, '_worker', return_value=index), \
         patch.object(index, '_invoke_agent_runner', side_effect=_invoke_runner):
        yield run


@contextmanager
def patch_index_subprocess():
    """Stand-in for ``patch('index.subprocess')``: yields a namespace whose
    ``.run`` is the forwarded mock."""
    with patch_subprocess_run() as run:
        yield SimpleNamespace(run=run)
