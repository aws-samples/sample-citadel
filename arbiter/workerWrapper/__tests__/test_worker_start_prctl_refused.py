"""The worker function must start when its sandbox refuses ``prctl`` (CIT-812).

Lambda's sandbox refuses ``prctl(PR_SET_DUMPABLE, 0)`` with errno 1 (EPERM).
Commit ff1f1249 called that at import time and failed closed, so
``citadel-worker-wrapper`` raised ``ParentHardeningError`` at every cold start
and no agent ran. These tests reproduce the refusal with a fake libc and pin
three things:

* the worker module imports, and a dispatch completes, when the call is refused;
* the worker never calls ``prctl`` at all: it holds the credentials but runs no
  agent code (the agent child runs in the agent runner function, see
  ``agent_runner_host.py``);
* the agent runner function, which also runs in the sandbox, starts and runs a
  child when the call is refused.
"""
from __future__ import annotations

import ctypes
import json
import os
import sys
from unittest.mock import MagicMock, patch

import pytest

_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
    'EXECUTIONS_TABLE': 'citadel-executions-test',
}

_EPERM = 1


def _refusing_libc() -> MagicMock:
    """A libc whose every ``prctl`` is refused with errno 1, as in the sandbox."""
    libc = MagicMock(name='libc')

    def refuse(*_args):
        ctypes.set_errno(_EPERM)
        return -1

    libc.prctl.side_effect = refuse
    return libc


@pytest.fixture
def refused_prctl():
    """Hand the process's own libc (``CDLL(None)``) to a fake whose ``prctl`` is
    refused, as the sandbox does."""
    # ``strands`` loads libc through ctypes when it is first imported (watchdog),
    # and the worker imports it. Import it first so the fake never meets that load.
    import strands  # noqa: F401

    libc = _refusing_libc()
    with patch('ctypes.CDLL', return_value=libc):
        yield libc


def _import_fresh(name: str):
    sys.modules.pop(name, None)
    with patch.dict(os.environ, _ENV):
        return __import__(name)


def test_worker_module_imports_when_prctl_is_refused(refused_prctl):
    try:
        index = _import_fresh('index')
    finally:
        sys.modules.pop('index', None)
    assert index.lambda_handler is not None


def test_worker_never_calls_prctl_for_dumpable(refused_prctl):
    try:
        _import_fresh('index')
    finally:
        sys.modules.pop('index', None)
    set_dumpable = [c for c in refused_prctl.prctl.call_args_list if c.args[:1] == (4,)]
    assert set_dumpable == []


def test_no_parent_hardening_guard_remains_in_the_bundle():
    import credential_guard

    assert not hasattr(credential_guard, 'harden_parent_process')
    assert not hasattr(credential_guard, 'ParentHardeningError')


def test_agent_runner_function_starts_and_runs_a_child_when_prctl_is_refused(
    refused_prctl, tmp_path,
):
    """The runner shares the worker's sandbox; it must not need the refused call."""
    script = tmp_path / 'child.py'
    script.write_text(
        'import json, sys\n'
        'json.load(sys.stdin)\n'
        'print(json.dumps({"response": "ok", "usage": []}))\n'
    )
    event = {
        'version': 1,
        'credentialMode': 'none',
        'scopedCredentials': None,
        'baseEnv': {},
        'extraEnv': {},
        'request': {},
        'moduleSource': None,
        'governanceSnapshot': None,
        'wantOutbox': False,
        'timeoutSeconds': 30,
    }
    try:
        _import_fresh('index')  # the runner reuses the worker module's isolation helpers
        host = _import_fresh('agent_runner_host')
        with patch.object(host, 'AGENT_RUNNER_PATH', str(script)):
            out = host.lambda_handler(event, None)
    finally:
        sys.modules.pop('index', None)
        sys.modules.pop('agent_runner_host', None)
    assert out['returncode'] == 0
    assert json.loads(out['stdout'])['response'] == 'ok'
    assert [c for c in refused_prctl.prctl.call_args_list if c.args[:1] == (4,)] == []
