"""Call a platform capability broker from agent code (CIT-784).

A capability broker (``backend/src/capabilities/broker.ts``) is a platform
Lambda behind a function URL with auth type ``AWS_IAM``. An organisation
registers it as an ``AWS_LAMBDA`` integration, and the integration has a role
``citadel-int-<integrationId>``. :func:`call_capability` assumes that role,
signs one POST with SigV4 (service ``lambda``) and returns the broker's JSON
answer. The broker takes the caller's identity from the signature, never from
the request body.

This module is on the validator's allowlist (``code_validation.ALLOWED_MODULES``),
so agent code may import it. That is why it is narrow on purpose. It is not a
general signed HTTP client:

* the role must be a ``citadel-int-<uuid>`` role and the URL must be a Lambda
  function URL (``https://<32 characters>.lambda-url.<region>.on.aws/``), with
  no other scheme, host, port, user, path, query or fragment;
* every refusal below happens before the first STS or HTTP call;
* redirects are not followed, the request is capped at the broker's own limit
  and the answer at the Lambda payload limit, and the time is bounded;
* an error carries a status and a short code, never a credential or a body.

It imports only modules that the validator allows in agent code, because agent
code can reach every name this module binds (``from common.capabilities import
x``). It reads no environment variable: the caller passes the role and the URL.
"""

from __future__ import annotations

import json
import math
import re
import uuid
from typing import Any, NamedTuple

import boto3
import requests
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

__all__ = ["CapabilityCallError", "call_capability"]

# ``backend/src/capabilities/identity.ts``: the role family and the uuid shape.
_ROLE_RE = re.compile(
    r"arn:aws[a-z-]*:iam::[0-9]{12}:role/citadel-int-"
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
_SESSION_SECONDS = 900  # the STS minimum


class CapabilityCallError(Exception):
    """A call that did not succeed.

    ``code`` is a short token (a broker code such as ``rate_limited`` or one of
    this module's own: ``invalid_url``, ``invalid_role``, ``invalid_request``,
    ``request_too_large``, ``invalid_timeout``, ``assume_role_failed``,
    ``transport_failed``, ``bad_response``, ``response_too_large``).
    ``status`` is the HTTP status of the broker's answer, or ``None`` when the
    call failed before or without one.
    """

    def __init__(self, code: str, status: int | None = None) -> None:
        super().__init__(code if status is None else f"{code} ({status})")
        self.code = code
        self.status = status


class _Credentials(NamedTuple):
    access_key: str
    secret_key: str
    token: str


def _check_role(role_arn: Any) -> None:
    if not isinstance(role_arn, str) or not _ROLE_RE.fullmatch(role_arn):
        raise CapabilityCallError("invalid_role")


def _check_url(function_url: Any) -> tuple[str, str]:
    """Returns the URL as it is signed and sent, and its region."""
    match = _URL_RE.fullmatch(function_url) if isinstance(function_url, str) else None
    if match is None:
        raise CapabilityCallError("invalid_url")
    host_id, region = match.groups()
    return f"https://{host_id}.lambda-url.{region}.on.aws/", region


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


def _assume(role_arn: str, region: str) -> _Credentials:
    try:
        sts = boto3.client("sts", region_name=region)
        issued = sts.assume_role(
            RoleArn=role_arn,
            RoleSessionName=f"cap-{uuid.uuid4().hex[:16]}",
            DurationSeconds=_SESSION_SECONDS,
        )["Credentials"]
        creds = _Credentials(
            issued["AccessKeyId"], issued["SecretAccessKey"], issued["SessionToken"]
        )
        if not all(isinstance(v, str) and v for v in creds):
            raise ValueError("incomplete credentials")
        return creds
    except Exception:
        # Dropped without its message or cause: either may hold a secret.
        raise CapabilityCallError("assume_role_failed") from None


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
    role_arn: str,
    function_url: str,
    request: dict,
    *,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
) -> Any:
    """Calls one capability broker and returns its JSON answer.

    ``role_arn`` is the ``citadel-int-<integrationId>`` role of the integration
    and ``function_url`` the broker's function URL. ``request`` is the JSON
    object the capability expects. Raises :class:`CapabilityCallError` on any
    refusal or failure.
    """
    _check_role(role_arn)
    url, region = _check_url(function_url)
    body = _encode(request)
    seconds = _check_timeout(timeout)

    credentials = _assume(role_arn, region)
    signed = AWSRequest(
        method="POST",
        url=url,
        data=body,
        headers={"Content-Type": "application/json"},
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
