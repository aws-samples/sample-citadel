"""Agent runner function: runs the agent child on behalf of the worker (CIT-812).

Why this function exists. The worker (``index.py``) holds the broad execution
role and loads the agent's governance evidence, so agent code must never run
in its process tree: the agent child runs as the same user and could read the
parent's credentials from ``/proc/<ppid>/environ`` or ``/proc/<ppid>/mem``, or
ptrace it. The earlier control, ``prctl(PR_SET_DUMPABLE, 0)`` in the worker
(commit ff1f1249), is refused by the Lambda sandbox with errno 1, so the worker
could not start. This function takes its place as the parent of the agent
child. Its execution role holds no data permissions (see
``backend/lib/arbiter-stack.ts``, ``AgentRunner``), and the only credentials the
child sees are the scoped set the worker vended and sent in the event. Nothing
of the worker's role or memory is in this process.

Contract (version 1). The worker invokes this function synchronously. The event
carries the credential mode and the scoped credentials, the worker's
environment without its ambient credential keys (``baseEnv``), the governance
and configuration overrides (``extraEnv``), the agent request, and three
things that were files shared by parent and child when both ran in one
function: the agent module source, the governance snapshot and, as a result,
the findings outbox. The response carries the child's exit status, its output
and the findings it queued (base64 of the file's bytes), so the worker can drain them with its own role.

This module is a bundle sibling of ``index.py`` and reuses its private
invocation directory and stray-process helpers, so a warm runner environment
keeps one tenant's files and processes from reaching the next one's.

The event holds credentials. Nothing here logs it, and error text names fields,
never values.

One run per process (CIT-852). A managed Python runtime keeps one process alive
across invocations and parses every event in it, so the scoped credentials of an
earlier tenant's run stayed in that process's heap, in reach of the next
tenant's agent child (``/proc/<ppid>/mem``). The function therefore does not run
under the runtime's own loop: ``AWS_LAMBDA_EXEC_WRAPPER`` starts
``agent_runner_bootstrap.py``, which asks the Runtime API for one event, calls
``handle_event`` below, posts the answer and exits. The next run is served by a
new process. ``lambda_handler`` stays as the name the
function configuration points at, and refuses: if a deploy ever starts the
runtime's own loop instead of the bootstrap, every run fails loudly with
``AgentRunnerNotIsolated`` rather than silently bringing the shared process back.

Nothing outlives its run (CIT-867). ``index`` is imported in each new process
after the event has arrived, so its stray-process baseline holds anything an
earlier run left behind, and the sweep spares it. ``handle_event`` therefore
ends by killing every descendant of the process (``index.kill_descendants``),
in bounded passes, before the answer is posted and the process exits.
"""
from __future__ import annotations

import base64
import binascii
import importlib
import json
import os
import secrets
import signal
import subprocess
import sys
import tempfile
import time

from credential_guard import (
    AMBIENT_AWS_KEYS,
    CredentialRefusal,
    build_agent_credential_env,
    scrub_ambient_aws_env,
)

CONTRACT_VERSION = 1

# A random id drawn once, when this module is imported at the start of the
# runner process (CIT-876). It is logged next to the pid on each run, because
# Lambda restarts the runtime process in the same execution environment and the
# new process can get the same pid (dev, 2026-12-18: hostPid 2 on every run).
# It comes from the OS random source, never from the event or a credential.
_PROCESS_ID = secrets.token_hex(16)

AGENT_RUNNER_PATH = os.path.join(os.path.dirname(__file__), 'agent_runner.py')

# Env names the worker and the child agree on (worker_governance.py,
# constitution_gate.py). A test pins them against those modules.
SNAPSHOT_FILE_ENV = 'CITADEL_GOVERNANCE_STATE_FILE'
FINDINGS_OUTBOX_ENV = 'CITADEL_GOVERNANCE_FINDINGS_OUTBOX'
SNAPSHOT_FILE_NAME = 'citadel-governance-state.pkl'

# The function's own time limit is 900 s; the worker asks for 840.
MAX_TIMEOUT_SECONDS = 900
# Head room left for the response after the child is killed.
_TIME_RESERVE_SECONDS = 10

# A synchronous Lambda response may not exceed 6 MB.
MAX_RESPONSE_BYTES = 5_500_000
MAX_STDERR_CHARS = 64 * 1024


class AgentRunnerRequestError(ValueError):
    """The event is not a well-formed version-1 request. Names fields only."""


class AgentRunnerResponseTooLarge(RuntimeError):
    """The child's output does not fit in a Lambda response."""


class AgentRunnerNotIsolated(RuntimeError):
    """The event reached a process that may serve more than one run (CIT-852)."""


def _worker():
    """The worker module (``index``), looked up at call time."""
    return importlib.import_module('index')


def _log(action: str, **fields) -> None:
    print(json.dumps({'level': 'INFO', 'component': 'AgentRunner', 'action': action, **fields}))


# ---------------------------------------------------------------------------
# Event validation
# ---------------------------------------------------------------------------

class _Run:
    """A validated request."""

    __slots__ = ('credential_mode', 'scoped_credentials', 'base_env', 'extra_env',
                 'request', 'module_source', 'snapshot', 'want_outbox', 'timeout')


def _is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _require_str_map(event: dict, field: str) -> dict:
    value = event.get(field)
    if not isinstance(value, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in value.items()
    ):
        raise AgentRunnerRequestError(f'{field} must be an object of strings')
    return value


def _decode_optional_file(event: dict, field: str) -> bytes | None:
    value = event.get(field)
    if value is None:
        return None
    if not isinstance(value, str):
        raise AgentRunnerRequestError(f'{field} must be a base64 string or null')
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise AgentRunnerRequestError(f'{field} is not valid base64') from None


def _parse_event(event) -> _Run:
    if not isinstance(event, dict):
        raise AgentRunnerRequestError('event must be an object')
    if not _is_int(event.get('version')) or event['version'] != CONTRACT_VERSION:
        raise AgentRunnerRequestError(f'unsupported contract version (expected {CONTRACT_VERSION})')

    run = _Run()
    mode = event.get('credentialMode')
    if mode not in ('scoped', 'none'):
        raise AgentRunnerRequestError("credentialMode must be 'scoped' or 'none'")
    run.credential_mode = mode

    creds = event.get('scopedCredentials')
    if mode == 'none':
        if creds is not None:
            raise AgentRunnerRequestError("scopedCredentials must be null when credentialMode is 'none'")
    else:
        keys = ('accessKeyId', 'secretAccessKey', 'sessionToken')
        if not isinstance(creds, dict) or not all(
            isinstance(creds.get(k), str) and creds.get(k) for k in keys
        ):
            raise AgentRunnerRequestError(
                'scopedCredentials must hold accessKeyId, secretAccessKey and sessionToken')
        creds = {k: creds[k] for k in keys}
    run.scoped_credentials = creds

    run.base_env = _require_str_map(event, 'baseEnv')
    run.extra_env = _require_str_map(event, 'extraEnv')
    ambient = sorted(AMBIENT_AWS_KEYS & set(run.extra_env))
    if ambient:
        raise AgentRunnerRequestError(
            'extraEnv may not set ambient credential keys: ' + ', '.join(ambient))

    if not isinstance(event.get('request'), dict):
        raise AgentRunnerRequestError('request must be an object')
    run.request = event['request']
    run.module_source = _decode_optional_file(event, 'moduleSource')
    run.snapshot = _decode_optional_file(event, 'governanceSnapshot')

    if not isinstance(event.get('wantOutbox'), bool):
        raise AgentRunnerRequestError('wantOutbox must be a boolean')
    run.want_outbox = event['wantOutbox']

    timeout = event.get('timeoutSeconds')
    if not _is_int(timeout) or not 1 <= timeout <= MAX_TIMEOUT_SECONDS:
        raise AgentRunnerRequestError(
            f'timeoutSeconds must be an integer from 1 to {MAX_TIMEOUT_SECONDS}')
    run.timeout = timeout
    return run


# ---------------------------------------------------------------------------
# Child environment and files
# ---------------------------------------------------------------------------

def _build_child_env(run: _Run, private_dir: str) -> dict:
    """The agent child's environment.

    Starts from this function's own environment with its role credentials
    removed. The worker's configuration is added where this function sets no
    value of its own (runtime variables such as ``AWS_LAMBDA_FUNCTION_NAME``
    stay the runner's). Then ``build_agent_credential_env`` scrubs every
    ambient credential key again and injects exactly the scoped credentials
    (or none).
    """
    base = scrub_ambient_aws_env(os.environ.copy())
    for key, value in run.base_env.items():
        if key not in AMBIENT_AWS_KEYS:
            base.setdefault(key, value)
    child_env = build_agent_credential_env(
        base, run.scoped_credentials, credential_mode=run.credential_mode,
    )
    child_env.update(run.extra_env)

    # Set AFTER extra_env so a caller-supplied value cannot point the child
    # back at the shared /tmp.
    worker = _worker()
    for var in worker._PRIVATE_DIR_ENV_VARS:
        child_env[var] = private_dir

    # The Lambda runtime adds /var/task and the layer paths to this process's
    # sys.path but does not export them, so a fresh interpreter would not find
    # the bundle siblings or ``/opt/python``. Prepend them, deduplicated.
    roots = [p for p in sys.path if p]
    inherited = child_env.get('PYTHONPATH', '')
    if inherited:
        roots.append(inherited)
    if roots:
        child_env['PYTHONPATH'] = os.pathsep.join(dict.fromkeys(roots))
    return child_env


def _write_private_file(path: str, data: bytes) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'wb') as fh:
        fh.write(data)


def _read_outbox(path: str) -> str:
    """The findings file as base64 of its exact bytes.

    Bytes, not text: the worker's drain decodes the file strictly and treats an
    undecodable one as unreadable, which fails the node. Repairing the text
    here would turn that failure into a partial write.
    """
    try:
        with open(path, 'rb') as fh:
            return base64.b64encode(fh.read()).decode('ascii')
    except OSError as exc:
        # The worker treats an empty outbox as "nothing queued", so say so loudly.
        print(json.dumps({'level': 'ERROR', 'component': 'AgentRunner',
                          'action': 'outbox_unreadable', 'error': type(exc).__name__}))
        return ''


# ---------------------------------------------------------------------------
# Spawning the child
# ---------------------------------------------------------------------------

def _kill_process_group(pgid) -> None:
    """SIGKILL the agent child's whole process group; tolerate it being gone.

    The child is its own session/group leader (``start_new_session=True``), so
    its pgid equals its pid. The kernel never reuses a pid while a group with
    that id still has members, so any surviving grandchild is still reachable
    here; if none survive the group is gone and ``ProcessLookupError`` is
    expected and ignored.
    """
    if not isinstance(pgid, int) or pgid <= 1 or pgid == os.getpgrp():
        return  # never signal init, an invalid id, or our own group
    try:
        os.killpg(pgid, signal.SIGKILL)
    except ProcessLookupError:
        pass  # intentional-empty-catch: group already gone, nothing to kill


def _spawn_agent_child(argv, runner_input, child_env, *, timeout, cwd=None):
    """Run the agent child and return a ``subprocess.CompletedProcess``.

    * The child runs in a new session, and its process group is SIGKILLed in
      ``finally`` on every exit path (normal exit, timeout, error), so a
      daemonised grandchild cannot outlive the invocation and linger in the
      warm execution environment into the next one. Then every descendant of
      this process is killed in bounded passes (``index.kill_descendants``),
      which catches a grandchild that left the group with ``setsid()``.
    * A timeout kills the child, drains its pipes and re-raises
      ``subprocess.TimeoutExpired``.
    * ``cwd`` is the child's working directory (the per-invocation private
      directory).
    """
    worker = _worker()
    worker.sweep_stray_processes()  # nothing from an earlier dispatch survives into this one
    proc = subprocess.Popen(
        argv,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=child_env,
        cwd=cwd,
        start_new_session=True,
    )
    try:
        try:
            stdout, stderr = proc.communicate(input=runner_input, timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            proc.kill()
            exc.stdout, exc.stderr = proc.communicate()
            raise
        return subprocess.CompletedProcess(argv, proc.returncode, stdout, stderr)
    finally:
        _kill_process_group(proc.pid)
        worker.kill_descendants()  # setsid() escapees are outside the group kill (CIT-867)
        worker.sweep_stray_processes()  # whatever else of this uid is not in the init baseline


def _effective_timeout(requested: int, context) -> int:
    """The child's limit, cut to what this invocation has left."""
    remaining_ms = getattr(context, 'get_remaining_time_in_millis', None)
    if callable(remaining_ms):
        left = int(remaining_ms() / 1000) - _TIME_RESERVE_SECONDS
        return max(1, min(requested, left))
    return requested


def _text(value) -> str:
    if value is None:
        return ''
    if isinstance(value, bytes):
        return value.decode('utf-8', errors='replace')
    return value


def _fit_response(result: dict) -> dict:
    """Return ``result`` if it fits in a Lambda response, else refuse.

    The child's stderr is the only thing dropped to make room. Its stdout (the
    agent's answer) and the findings it queued are never truncated: a
    shortened ledger would be a silent loss, so an oversized response fails
    the dispatch instead.
    """
    size = len(json.dumps(result).encode('utf-8'))
    if size > MAX_RESPONSE_BYTES and result['stderr']:
        result['stderr'] = '[stderr dropped: response size limit]'
        size = len(json.dumps(result).encode('utf-8'))
    if size > MAX_RESPONSE_BYTES:
        raise AgentRunnerResponseTooLarge(
            f'agent output of {size} bytes exceeds the {MAX_RESPONSE_BYTES} byte response limit')
    return result


# ---------------------------------------------------------------------------
# Handler
# ---------------------------------------------------------------------------

def lambda_handler(event, context):
    """Entry of the managed runtime's own loop. Always refuses (CIT-852).

    The function runs under ``agent_runner_bootstrap``, which calls
    :func:`handle_event` in a process that serves exactly one event. This name
    is only what the function configuration points at. It is reached when the
    runtime's own loop runs instead of the bootstrap, a process that would serve
    several tenants one after the other, so it reads nothing from the event.
    """
    raise AgentRunnerNotIsolated(
        'the agent runner must run under agent_runner_bootstrap (AWS_LAMBDA_EXEC_WRAPPER); '
        'refusing to serve an event in a process that can serve another tenant')


def handle_event(event, context):
    """Run one agent child for one validated request. Called once per process."""
    # The tenant Lambda delivered with this event (CIT-866), for the after-deploy
    # check: one line per run, and nothing of the event.
    _log('agent_run_tenant', tenantId=getattr(context, 'tenant_id', None))
    run = _parse_event(event)
    worker = _worker()
    # Warm environment: nothing from an earlier invocation may still be
    # running or lying around when this one starts.
    worker.sweep_stray_processes()
    worker._end_invocation_dir()
    try:
        return _run(run, context, worker)
    finally:
        # Nothing of this run may outlive this process (CIT-867): the next
        # process takes its stray-process baseline after its event has arrived,
        # and would spare a leftover.
        worker.kill_descendants()
        worker._end_invocation_dir()


def _run(run: _Run, context, worker) -> dict:
    started = time.monotonic()
    private_dir = worker._begin_invocation_dir()
    module_path = worker.loaded_module_path()
    if run.module_source is not None:
        _write_private_file(module_path, run.module_source)

    try:
        child_env = _build_child_env(run, private_dir)
    except CredentialRefusal as refusal:
        raise AgentRunnerRequestError(f'credential refusal: {refusal.reason}') from None

    if run.snapshot is not None:
        snapshot_path = os.path.join(private_dir, SNAPSHOT_FILE_NAME)
        _write_private_file(snapshot_path, run.snapshot)
        child_env[SNAPSHOT_FILE_ENV] = snapshot_path

    outbox_path = None
    if run.want_outbox:
        fd, outbox_path = tempfile.mkstemp(
            prefix='citadel-findings-', suffix='.jsonl', dir=private_dir)
        os.close(fd)
        child_env[FINDINGS_OUTBOX_ENV] = outbox_path

    runner_input = json.dumps({'modulePath': module_path, 'request': run.request})
    timed_out = False
    try:
        proc = _spawn_agent_child(
            [sys.executable, AGENT_RUNNER_PATH], runner_input, child_env,
            timeout=_effective_timeout(run.timeout, context), cwd=private_dir,
        )
        returncode, stdout, stderr = proc.returncode, _text(proc.stdout), _text(proc.stderr)
    except subprocess.TimeoutExpired as exc:
        timed_out = True
        returncode, stdout, stderr = -int(signal.SIGKILL), _text(exc.stdout), _text(exc.stderr)

    result = {
        'version': CONTRACT_VERSION,
        'returncode': returncode,
        'stdout': stdout,
        'stderr': stderr[-MAX_STDERR_CHARS:],
        'timedOut': timed_out,
        'outbox': _read_outbox(outbox_path) if outbox_path else None,
    }
    _log('agent_child_finished', returncode=returncode, timedOut=timed_out,
         stdoutBytes=len(stdout), stderrChars=len(stderr),
         durationMs=int((time.monotonic() - started) * 1000),
         hostPid=os.getpid(), processId=_PROCESS_ID)
    return _fit_response(result)
