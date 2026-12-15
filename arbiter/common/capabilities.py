"""Call a platform capability broker from agent code (CIT-784, CIT-826).

A capability broker (``backend/src/capabilities/broker.ts``) is a platform
Lambda behind a function URL with auth type ``AWS_IAM``. An organisation
registers it as an ``AWS_LAMBDA`` integration, and an agent that declares that
integration in its ``requiredPermissions.integrations`` may call it: the
credential vender adds ``lambda:InvokeFunctionUrl`` on the broker to the
agent's scoped session, and the worker puts the broker's function URL in the
environment variable ``CITADEL_CAPABILITY_BROKERS`` (a JSON list of
``{integrationId, capability, url}``). :func:`call_capability` takes the
capability *name*, finds the matching entry, signs one POST with SigV4 (service
``lambda``) using the session the agent child already runs with, and returns the
broker's JSON answer. It assumes no role and holds no other credential. The
broker takes the caller's identity from the signature (the agent's role) and
checks the integration named in the ``x-citadel-integration`` header against
the agent's own record; neither the body nor the header is an identity.

This module is on the validator's allowlist (``code_validation.ALLOWED_MODULES``),
so agent code may import it. That is why it is narrow on purpose. It is not a
general signed HTTP client:

* the URL comes only from the declared list, and must be a Lambda function URL
  (``https://<32 characters>.lambda-url.<region>.on.aws/``), with no other
  scheme, host, port, user, path, query or fragment; agent code passes no URL
  and no role;
* every refusal below happens before the first HTTP call;
* redirects are not followed, the request is capped at the broker's own limit
  and the answer at the Lambda payload limit, and the time is bounded;
* an error carries a status and a short code, never a credential or a body.

It imports only modules that the validator allows in agent code, because agent
code can reach every name this module binds (``from common.capabilities import
x``). The one environment variable it reads is ``CITADEL_CAPABILITY_BROKERS``.
Hostile agent code can read any variable and sign with the session it holds
without this helper, so the helper limits honest code; the limit on hostile
code is the session policy, the broker's own checks and the caps.
"""

from __future__ import annotations

import json
import math
import os
import re
from typing import Any

import boto3
import requests
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

__all__ = ["CapabilityCallError", "call_capability"]

# Where the worker puts the brokers the agent declares.
_BROKERS_ENV = "CITADEL_CAPABILITY_BROKERS"
# Header the broker reads the integration selector from.
_SELECTOR_HEADER = "x-citadel-integration"

# ``backend/src/capabilities/broker.ts``: capability and integration shapes.
_CAPABILITY_RE = re.compile(r"[a-z][a-z0-9-]{1,31}")
_INTEGRATION_RE = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
)
_URL_RE = re.compile(
    r"https://([a-z0-9]{32})\.lambda-url\."
    r"([a-z]{2}(?:-[a-z]+)+-[0-9]{1,2})\.on\.aws/?"
)
_ERROR_CODE_RE = re.compile(r"[a-z][a-z0-9_]{1,40}")

# ``DEFAULT_MAX_REQUEST_BYTES`` of the broker framework.
MAX_REQUEST_BYTES = 256 * 1024
# The Lambda response payload limit; nothing larger can arrive.
MAX_RESPONSE_BYTES = 6 * 1024 * 1024
DEFAULT_TIMEOUT_SECONDS = 30.0
MAX_TIMEOUT_SECONDS = 300.0


class CapabilityCallError(Exception):
    """A call that did not succeed.

    ``code`` is a short token (a broker code such as ``rate_limited`` or one of
    this module's own: ``invalid_capability``, ``invalid_integration``,
    ``no_broker``, ``ambiguous_integration``, ``invalid_request``,
    ``request_too_large``, ``invalid_timeout``, ``no_credentials``,
    ``transport_failed``, ``bad_response``, ``response_too_large``).
    ``status`` is the HTTP status of the broker's answer, or ``None`` when the
    call failed before or without one.
    """

    def __init__(self, code: str, status: int | None = None) -> None:
        super().__init__(code if status is None else f"{code} ({status})")
        self.code = code
        self.status = status


def _check_capability(capability: Any) -> None:
    if not isinstance(capability, str) or not _CAPABILITY_RE.fullmatch(capability):
        raise CapabilityCallError("invalid_capability")


def _check_integration(integration_id: Any) -> None:
    if integration_id is None:
        return
    if not isinstance(integration_id, str) or not _INTEGRATION_RE.fullmatch(integration_id):
        raise CapabilityCallError("invalid_integration")


def _check_url(function_url: Any) -> tuple[str, str] | None:
    """Returns the URL as it is signed and sent, and its region; None if unusable."""
    match = _URL_RE.fullmatch(function_url) if isinstance(function_url, str) else None
    if match is None:
        return None
    host_id, region = match.groups()
    return f"https://{host_id}.lambda-url.{region}.on.aws/", region


def _declared_brokers(capability: str) -> list[tuple[str, str, str]]:
    """The declared brokers of ``capability`` as (integration id, URL, region).

    An entry that is not a well-formed broker is ignored, never repaired.
    """
    raw = os.environ.get(_BROKERS_ENV)
    if not raw:
        return []
    try:
        entries = json.loads(raw)
    except ValueError:
        return []
    if not isinstance(entries, list):
        return []
    found: list[tuple[str, str, str]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        integration_id = entry.get("integrationId")
        name = entry.get("capability")
        if (
            not isinstance(integration_id, str)
            or not _INTEGRATION_RE.fullmatch(integration_id)
            or not isinstance(name, str)
            or name != capability
        ):
            continue
        checked = _check_url(entry.get("url"))
        if checked is None:
            continue
        found.append((integration_id, checked[0], checked[1]))
    return found


def _select_broker(capability: str, integration_id: str | None) -> tuple[str, str, str]:
    brokers = _declared_brokers(capability)
    if integration_id is not None:
        brokers = [b for b in brokers if b[0] == integration_id]
    if not brokers:
        raise CapabilityCallError("no_broker")
    if len(brokers) > 1:
        raise CapabilityCallError("ambiguous_integration")
    return brokers[0]


def _encode(request: Any) -> bytes:
    if not isinstance(request, dict) or not all(isinstance(k, str) for k in request):
        raise CapabilityCallError("invalid_request")
    try:
        body = json.dumps(request, allow_nan=False, separators=(",", ":")).encode("utf-8")
    except (TypeError, ValueError, RecursionError):
        raise CapabilityCallError("invalid_request") from None
    if len(body) > MAX_REQUEST_BYTES:
        raise CapabilityCallError("request_too_large")
    return body


def _check_timeout(timeout: Any) -> float:
    if (
        isinstance(timeout, bool)
        or not isinstance(timeout, (int, float))
        or not math.isfinite(timeout)
        or not 0 < timeout <= MAX_TIMEOUT_SECONDS
    ):
        raise CapabilityCallError("invalid_timeout")
    return float(timeout)


def _session_credentials() -> Any:
    """The credentials of the session the agent child already runs with."""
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
        raise CapabilityCallError("no_credentials") from None


def _read_limited(response: Any) -> bytes:
    chunks: list[bytes] = []
    size = 0
    for chunk in response.iter_content(chunk_size=64 * 1024):
        size += len(chunk)
        if size > MAX_RESPONSE_BYTES:
            raise CapabilityCallError("response_too_large")
        chunks.append(chunk)
    return b"".join(chunks)


def _broker_code(raw: bytes) -> str:
    try:
        error = json.loads(raw).get("error")
    except (ValueError, AttributeError):
        return "capability_error"
    if isinstance(error, str) and _ERROR_CODE_RE.fullmatch(error):
        return error
    return "capability_error"


def call_capability(
    capability: str,
    request: dict,
    integration_id: str | None = None,
    *,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
) -> Any:
    """Calls one capability broker and returns its JSON answer.

    ``capability`` is the broker's name (``docparse``, ``mail``, ...), one of
    the brokers the agent declares. ``request`` is the JSON object the
    capability expects. ``integration_id`` is needed only when the agent
    declares two integrations of the same broker. Raises
    :class:`CapabilityCallError` on any refusal or failure.
    """
    _check_capability(capability)
    _check_integration(integration_id)
    selected, url, region = _select_broker(capability, integration_id)
    body = _encode(request)
    seconds = _check_timeout(timeout)

    credentials = _session_credentials()
    signed = AWSRequest(
        method="POST",
        url=url,
        data=body,
        headers={"Content-Type": "application/json", _SELECTOR_HEADER: selected},
    )
    try:
        SigV4Auth(credentials, "lambda", region).add_auth(signed)
    except Exception:
        raise CapabilityCallError("transport_failed") from None

    response = None
    try:
        response = requests.post(
            url,
            data=body,
            headers=dict(signed.headers.items()),
            timeout=seconds,
            allow_redirects=False,
            stream=True,
        )
        status = response.status_code
        raw = _read_limited(response)
    except CapabilityCallError:
        raise
    except Exception:
        raise CapabilityCallError("transport_failed") from None
    finally:
        if response is not None:
            response.close()

    if not isinstance(status, int) or not 200 <= status < 300:
        raise CapabilityCallError(
            _broker_code(raw), status if isinstance(status, int) else None
        )
    try:
        return json.loads(raw)
    except ValueError:
        raise CapabilityCallError("bad_response", status) from None
