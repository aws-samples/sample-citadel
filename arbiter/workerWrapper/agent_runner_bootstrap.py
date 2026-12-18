"""One-run bootstrap of the agent runner function (CIT-852).

The agent runner function runs the agent child for every organisation. Under a
managed Python runtime one long-lived process parses each event, so the scoped
credentials of an earlier tenant's run stay in that process's heap while the
next tenant's agent child can read ``/proc/<ppid>/mem``. This module is the
process the function runs instead. ``agent_runner_wrapper.sh`` (set through
``AWS_LAMBDA_EXEC_WRAPPER``) starts it in place of the runtime's own loop.

It asks the Lambda Runtime API for ONE event, hands it to
``agent_runner_host.handle_event``, posts the answer (or the error) and exits
without asking for another event. The next run is served by a new process
with an empty heap: Lambda starts the runtime again once this one has gone.

Only the standard library is used before the event arrives, so this module
works before the layer's packages are on the path. The event holds
credentials: nothing here logs it, and a failure names the error type and the
message of the exception, never the event.
"""
from __future__ import annotations

import http.client
import json
import os
import sys
import time

_API_VERSION = '2018-06-01'
_NEXT_PATH = f'/{_API_VERSION}/runtime/invocation/next'
_MAX_ERROR_MESSAGE_CHARS = 2000

_EXIT_OK = 0
_EXIT_FAILED = 1


def _now_ms() -> int:
    return int(time.time() * 1000)


def _log_error(message: str) -> None:
    print(f'agent runner bootstrap: {message}', file=sys.stderr, flush=True)


def runtime_sys_paths(environ, version_info=None, *, layer_root: str = '/opt') -> list[str]:
    """The import roots the managed runtime would have put on ``sys.path``.

    The function code (``LAMBDA_TASK_ROOT``), then the layer's site-packages
    and the layer's ``python`` directory. The host exports ``sys.path`` as the
    child's ``PYTHONPATH``, so the child finds the same packages.
    """
    version = version_info or sys.version_info
    task_root = environ.get('LAMBDA_TASK_ROOT') or '/var/task'
    return [
        task_root,
        f'{layer_root}/python/lib/python{version[0]}.{version[1]}/site-packages',
        f'{layer_root}/python',
    ]


class InvocationContext:
    """The parts of the Lambda context object the host uses.

    ``tenant_id`` is the tenant the invoker named (CIT-866), as the Runtime API
    delivers it in ``Lambda-Runtime-Aws-Tenant-Id``, the header the runtime's own
    Python client (awslambdaric) reads into ``context.tenant_id``. ``None`` when
    the header is absent.
    """

    def __init__(self, request_id: str, function_arn: str, deadline_ms: int,
                 tenant_id: str | None = None) -> None:
        self.aws_request_id = request_id
        self.invoked_function_arn = function_arn
        self._deadline_ms = deadline_ms
        self.tenant_id = tenant_id

    def get_remaining_time_in_millis(self) -> int:
        return max(0, self._deadline_ms - _now_ms())


def _connect(api: str) -> http.client.HTTPConnection:
    host, _sep, port = api.partition(':')
    # No timeout: GET /next waits for as long as Lambda keeps the environment.
    return http.client.HTTPConnection(host, int(port) if port else 80, timeout=None)


def _fetch_event(api: str) -> tuple[bytes, dict]:
    conn = _connect(api)
    try:
        conn.request('GET', _NEXT_PATH)
        response = conn.getresponse()
        body = response.read()
        if response.status != 200:
            raise RuntimeError(f'Runtime API answered {response.status} to the next-event request')
        return body, {k.lower(): v for k, v in response.getheaders()}
    finally:
        conn.close()


def _post(api: str, path: str, body: bytes, headers: dict | None = None) -> bool:
    conn = _connect(api)
    try:
        conn.request('POST', path, body=body, headers={'Content-Type': 'application/json', **(headers or {})})
        response = conn.getresponse()
        response.read()
        return 200 <= response.status < 300
    finally:
        conn.close()


def _post_error(api: str, request_id: str, error_type: str, message: str) -> bool:
    payload = {
        'errorType': error_type,
        'errorMessage': message[:_MAX_ERROR_MESSAGE_CHARS],
        'stackTrace': [],
    }
    return _post(
        api, f'/{_API_VERSION}/runtime/invocation/{request_id}/error',
        json.dumps(payload).encode('utf-8'),
        {'Lambda-Runtime-Function-Error-Type': 'Unhandled'},
    )


def serve_one_event(environ, handler) -> int:
    """Fetch one event, answer it, return the process exit code.

    ``environ`` is the process environment (the trace variable is set in it
    for the agent child, as the runtime does). ``handler(event, context)``
    returns the response body. Never asks for a second event.
    """
    api = environ.get('AWS_LAMBDA_RUNTIME_API')
    if not api:
        _log_error('AWS_LAMBDA_RUNTIME_API is not set')
        return _EXIT_FAILED

    try:
        raw, headers = _fetch_event(api)
    except Exception as exc:  # noqa: BLE001 - nothing to answer if no event came
        _log_error(f'could not fetch the event ({type(exc).__name__})')
        return _EXIT_FAILED

    request_id = headers.get('lambda-runtime-aws-request-id', '')
    trace_id = headers.get('lambda-runtime-trace-id')
    if trace_id:
        environ['_X_AMZN_TRACE_ID'] = trace_id
    else:
        environ.pop('_X_AMZN_TRACE_ID', None)
    context = InvocationContext(
        request_id,
        headers.get('lambda-runtime-invoked-function-arn', ''),
        int(headers.get('lambda-runtime-deadline-ms') or 0),
        headers.get('lambda-runtime-aws-tenant-id') or None,
    )

    try:
        try:
            event = json.loads(raw)
        except ValueError:
            return _EXIT_OK if _post_error(
                api, request_id, 'AgentRunnerRequestError', 'event is not valid JSON') else _EXIT_FAILED
        try:
            result = handler(event, context)
            body = json.dumps(result).encode('utf-8')
        except Exception as exc:  # noqa: BLE001 - any failure is the run's answer
            _log_error(f'the run failed ({type(exc).__name__})')
            return _EXIT_OK if _post_error(
                api, request_id, type(exc).__name__, str(exc)) else _EXIT_FAILED
        if _post(api, f'/{_API_VERSION}/runtime/invocation/{request_id}/response', body):
            return _EXIT_OK
        _log_error('the Runtime API refused the answer')
        return _EXIT_FAILED
    except Exception as exc:  # noqa: BLE001 - a lost connection ends the process too
        _log_error(f'could not post the answer ({type(exc).__name__})')
        return _EXIT_FAILED


def main(environ=None) -> int:
    """Serve one event with ``agent_runner_host.handle_event`` and return."""
    environ = os.environ if environ is None else environ
    for path in reversed(runtime_sys_paths(environ)):
        if path not in sys.path:
            sys.path.insert(0, path)
    import agent_runner_host  # after sys.path is set up; cheap, no AWS call

    return serve_one_event(environ, agent_runner_host.handle_event)


if __name__ == '__main__':
    code = main()
    sys.stdout.flush()
    sys.stderr.flush()
    # Leave without waiting for threads or exit hooks that a library started:
    # the process must be gone, with its heap, before Lambda reuses anything.
    os._exit(code)
