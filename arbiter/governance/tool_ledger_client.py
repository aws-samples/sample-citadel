"""Ledger transport of the agent child (CIT-834).

The agent child holds no credential for the tool-execution ledger table. When
``CITADEL_LEDGER_BROKER_URL`` is set, which only the worker's launch of the
child does, every ledger step of ``tool_execution_ledger`` (reserve, get,
finalize, release) goes to the ledger broker
(``arbiter/ledgerBroker/index.py``) as one SigV4-signed request, signed with the
session the child already holds. The broker authorises the call by the signed
role and the run, builds the keys and does the write.

The variable is the whole switch, and a value that is set but not a usable
function URL is a ledger error: the module never falls back to the table, so a
child with a bad value fails closed instead of reaching for credentials it does
not have. The worker's own process never sets it.

Only the shapes of the answer are read here; every refusal, transport error or
unreadable answer is a :class:`LedgerError`, and a stale dispatch generation is
the ledger's own :class:`StaleWorkerFencedError`.
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request
from typing import Any

import boto3
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

from . import tool_execution_ledger as ledger

#: The child's switch. Set by the worker to the broker's function URL.
BROKER_URL_ENV = "CITADEL_LEDGER_BROKER_URL"
EXECUTION_ID_ENV = "CITADEL_EXECUTION_ID"
NODE_ID_ENV = "CITADEL_NODE_ID"

_URL_RE = re.compile(
    r"https://([a-z0-9]{32})\.lambda-url\.([a-z]{2}(?:-[a-z]+)+-[0-9]{1,2})\.on\.aws/?"
)
_ERROR_CODE_RE = re.compile(r"[a-z][a-z0-9_]{1,40}")

#: Seconds for each socket operation. The broker does one or two DynamoDB calls.
_TIMEOUT_SECONDS = 30.0
#: The Lambda response limit; nothing larger can arrive.
_MAX_RESPONSE_BYTES = 6 * 1024 * 1024


def broker_url() -> str | None:
    """The configured value, or ``None`` when the child is not in broker mode."""
    value = os.environ.get(BROKER_URL_ENV)
    return value if value else None


def _checked_url() -> tuple[str, str]:
    value = broker_url()
    match = _URL_RE.fullmatch(value) if value is not None else None
    if match is None:
        raise ledger.LedgerError(
            "ledger broker URL is not a usable function URL (fail-closed; the "
            "table is not used as a fallback)"
        )
    host_id, region = match.groups()
    return f"https://{host_id}.lambda-url.{region}.on.aws/", region


def _session_credentials() -> Any:
    try:
        credentials = boto3.Session().get_credentials()
        frozen = credentials.get_frozen_credentials() if credentials else None
        if frozen is None or not all(
            isinstance(v, str) and v
            for v in (frozen.access_key, frozen.secret_key, frozen.token)
        ):
            raise ValueError("incomplete credentials")
        return frozen
    except Exception:
        # Dropped without its message or cause: either may hold a secret.
        raise ledger.LedgerError(
            "ledger broker call has no session credentials (fail-closed)"
        ) from None


def _error_code(raw: bytes) -> str:
    try:
        error = json.loads(raw).get("error")
    except (ValueError, AttributeError):
        return "unreadable"
    return error if isinstance(error, str) and _ERROR_CODE_RE.fullmatch(error) else "unreadable"


def _post(op: str, fields: dict[str, Any]) -> dict[str, Any]:
    url, region = _checked_url()
    try:
        body = json.dumps({"op": op, **fields}, separators=(",", ":"), default=str).encode("utf-8")
    except (TypeError, ValueError, RecursionError) as exc:
        raise ledger.LedgerError(f"ledger broker request is not JSON-serializable: {exc}") from None
    credentials = _session_credentials()
    signed = AWSRequest(
        method="POST", url=url, data=body, headers={"Content-Type": "application/json"},
    )
    try:
        SigV4Auth(credentials, "lambda", region).add_auth(signed)
    except Exception:
        raise ledger.LedgerError("ledger broker request could not be signed") from None

    try:
        status, raw = _send(url, body, dict(signed.headers.items()))
    except ledger.LedgerError:
        raise
    except Exception as exc:
        raise ledger.LedgerError(
            f"ledger broker transport error for {op}: {type(exc).__name__}"
        ) from None

    if status == 409 and _error_code(raw) == "stale_worker":
        raise ledger.StaleWorkerFencedError(
            "worker dispatchGeneration is stale; refused at the ledger broker's "
            "reserve fence before any side effect"
        )
    if not isinstance(status, int) or not 200 <= status < 300:
        raise ledger.LedgerError(
            f"ledger broker refused {op}: {_error_code(raw)} ({status})"
        )
    try:
        answer = json.loads(raw)
    except ValueError:
        raise ledger.LedgerError(f"ledger broker answer for {op} is not JSON") from None
    if not isinstance(answer, dict):
        raise ledger.LedgerError(f"ledger broker answer for {op} is not an object")
    return answer


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is an error, never followed: the call is signed for one URL."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


def _send(url: str, body: bytes, headers: dict[str, str]) -> tuple[int, bytes]:
    """One POST; the status and the body, at most the Lambda response limit.

    Standard library only (the layer holds no HTTP client for platform code), no
    proxy from the environment and no redirect.
    """
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect)
    try:
        with opener.open(request, timeout=_TIMEOUT_SECONDS) as response:
            status = response.status
            raw = response.read(_MAX_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as err:
        status = err.code
        try:
            raw = err.read(_MAX_RESPONSE_BYTES + 1)
        finally:
            err.close()
    if len(raw) > _MAX_RESPONSE_BYTES:
        raise ledger.LedgerError("ledger broker answer is too large")
    return status, raw


def _run(execution_id: str | None, node_id: str | None) -> dict[str, str]:
    execution_id = execution_id or os.environ.get(EXECUTION_ID_ENV) or ""
    node_id = node_id or os.environ.get(NODE_ID_ENV) or ""
    if not execution_id or not node_id:
        raise ledger.LedgerError(
            "ledger broker call needs the execution and node ids (fail-closed)"
        )
    return {"executionId": execution_id, "nodeId": node_id}


def _row(answer: dict[str, Any]) -> dict[str, Any] | None:
    row = answer.get("row")
    if row is None:
        return None
    if not isinstance(row, dict):
        raise ledger.LedgerError("ledger broker answer holds a malformed row")
    return row


def get(pk: str, sk: str) -> dict[str, Any] | None:
    return _row(_post("get", {**_run(None, None), "sk": sk}))


def reserve(
    pk: str,
    sk: str,
    *,
    tool_name: str,
    dispatch_generation: int | None,
    execution_id: str | None,
    node_id: str | None,
) -> ledger.ReserveResult:
    if dispatch_generation is None:
        # The broker only reserves under the generation fence; an unfenced
        # reserve is not offered to the agent child.
        raise ledger.LedgerError(
            "ledger broker reserve needs a dispatch generation (fail-closed)"
        )
    answer = _post(
        "reserve",
        {**_run(execution_id, node_id), "sk": sk, "generation": int(dispatch_generation)},
    )
    try:
        outcome = ledger.ReserveOutcome(answer.get("outcome"))
    except ValueError:
        raise ledger.LedgerError("ledger broker answer holds an unknown outcome") from None
    return ledger.ReserveResult(
        outcome, row=_row(answer), reclaimed=bool(answer.get("reclaimed"))
    )


def finalize_success(pk: str, sk: str, *, result: Any) -> None:
    _post("finalize_success", {**_run(None, None), "sk": sk, "result": result})


def finalize_failure(
    pk: str,
    sk: str,
    *,
    error_type: str,
    retryable: bool,
    outcome_indeterminate: bool = False,
) -> None:
    _post(
        "finalize_failure",
        {
            **_run(None, None),
            "sk": sk,
            "errorType": error_type,
            "retryable": retryable,
            "outcomeIndeterminate": outcome_indeterminate,
        },
    )


def release(pk: str, sk: str) -> None:
    _post("release", {**_run(None, None), "sk": sk})
