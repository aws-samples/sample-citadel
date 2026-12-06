"""Fail-closed agent credentialing — ambient-AWS-env scrub + structured
refusal (owner decision 5750aeec: FAIL CLOSED, no grandfathering).

Bundle-sibling module (entry: arbiter/workerWrapper) — top-level importable,
no ``arbiter.`` prefix, so it ships correctly in the deployed Lambda bundle
(see ``__tests__/test_deployed_bundle_importability.py``).

Supersedes the ambient-inherit fallback documented in
``docs/AGENT_PERMISSIONS.md`` §5 and implemented as the deliberate
``else: pass`` branch in ``run_agent_in_subprocess`` (finding 9ef192d1): an
agent subprocess must NEVER be able to read the worker Lambda's broad
execution-role credentials. Every dispatch now either vends a scoped role
or refuses before a subprocess is ever spawned. The sole exception is the
explicit ``credentialMode: "none"`` sentinel (§1e of the design) for
genuinely credential-less (pure-compute) agents, which still scrubs the
ambient env and injects nothing.
"""
from __future__ import annotations

import ctypes
import ctypes.util
import logging
import sys

_logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Refusal reasons + exception
# ---------------------------------------------------------------------------

NO_REQUIRED_PERMISSIONS = "NO_REQUIRED_PERMISSIONS"
VEND_FAILED = "VEND_FAILED"
VEND_REFUSED = "VEND_REFUSED"
NO_ORG = "NO_ORG"
# A workflow node's ``modelOverride`` names a model that is missing from, or
# not ``enabled`` in, the model catalog (or the catalog could not be read).
MODEL_NOT_ENABLED = "MODEL_NOT_ENABLED"
MODEL_CATALOG_UNAVAILABLE = "MODEL_CATALOG_UNAVAILABLE"
# Supervisor task path (CIT-628): the approval policy table is configured but
# the organisation's policies, its enforcement mode or a policy finding could
# not be read or written.
APPROVAL_POLICIES_UNAVAILABLE = "APPROVAL_POLICIES_UNAVAILABLE"


class CredentialRefusal(Exception):
    """Non-retryable: dispatch refused to run an agent without a vetted
    credential source.

    ``error_class`` mirrors the convention used elsewhere in this bundle
    (e.g. ``AgentExecutionError.error_class``) so the workflow-node except
    handler's existing ``getattr(exc, 'error_class', None) or
    type(exc).__name__`` line feeds this exact string into
    ``stepRunner/retry.py``'s ``should_retry`` classification. This class is
    deliberately NOT a member of any ``retryableErrors`` list shipped by the
    repo's node definitions — a credential refusal never self-heals on
    retry.
    """

    error_class = "CredentialRefusal"

    def __init__(self, reason: str, agent_id: str | None = None):
        self.reason = reason
        self.agent_id = agent_id
        self.message = (
            f"agent '{agent_id}' refused: {reason}" if agent_id else reason
        )
        super().__init__(self.message)


# ---------------------------------------------------------------------------
# Ambient AWS credential scrub
# ---------------------------------------------------------------------------

# Every environment variable through which boto3's default credential
# provider chain (botocore.credentials.create_credential_resolver) can
# obtain ambient AWS credentials. Deliberately NOT included: AWS_REGION /
# AWS_DEFAULT_REGION — those configure the SDK, they do not authenticate it.
AMBIENT_AWS_KEYS = frozenset({
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_SECURITY_TOKEN",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_ROLE_ARN",
    "AWS_ROLE_SESSION_NAME",
    "AWS_PROFILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_CONFIG_FILE",
    # Lambda runtime API endpoint: with the right request id it hands out
    # invocation data, and it is the address the runtime itself trusts.
    "AWS_LAMBDA_RUNTIME_API",
})


def scrub_ambient_aws_env(env: dict) -> dict:
    """Return a COPY of *env* with every :data:`AMBIENT_AWS_KEYS` entry
    removed. ``AWS_REGION`` / ``AWS_DEFAULT_REGION`` are preserved — they
    are not credential material."""
    return {k: v for k, v in env.items() if k not in AMBIENT_AWS_KEYS}


def build_agent_credential_env(
    base_env: dict,
    scoped_credentials: dict | None,
    *,
    credential_mode: str,
    agent_id: str | None = None,
) -> dict:
    """Build the agent subprocess environment: scrub ambient AWS credentials
    from *base_env*, then inject per *credential_mode*.

    ``credential_mode='scoped'`` requires a non-empty *scoped_credentials*
    dict (with ``accessKeyId`` / ``secretAccessKey`` / ``sessionToken``) and
    injects exactly those three keys. ``credential_mode='none'`` injects
    nothing — the explicit no-cloud sentinel for pure-compute agents; the
    result carries NO AWS credential material at all. Any other value, or
    ``mode='scoped'`` with empty/missing credentials, raises
    :class:`CredentialRefusal` — this function never silently falls back to
    leaving an ambient key in place.
    """
    env = scrub_ambient_aws_env(base_env)

    if credential_mode == "none":
        return env

    if credential_mode == "scoped":
        if not scoped_credentials:
            raise CredentialRefusal(VEND_FAILED, agent_id)
        env["AWS_ACCESS_KEY_ID"] = scoped_credentials["accessKeyId"]
        env["AWS_SECRET_ACCESS_KEY"] = scoped_credentials["secretAccessKey"]
        env["AWS_SESSION_TOKEN"] = scoped_credentials["sessionToken"]
        return env

    raise CredentialRefusal(f"UNKNOWN_CREDENTIAL_MODE:{credential_mode!r}", agent_id)


# ---------------------------------------------------------------------------
# Parent-process hardening (agent child must not read the parent's secrets)
# ---------------------------------------------------------------------------
#
# ``build_agent_credential_env`` only scrubs the CHILD's copy of the env. The
# parent worker process keeps the Lambda execution role's credentials in its
# own environment, and the agent child runs under the same uid. While the
# parent is dumpable, the child can read ``/proc/<ppid>/environ`` or ptrace
# the parent and recover those credentials. Clearing the dumpable flag makes
# /proc/<pid>/{environ,mem,...} root-owned and denies same-uid ptrace (the
# child has no CAP_SYS_PTRACE). The flag is reset to 1 by exec, so the child
# itself stays debuggable by its own owner; only the parent is protected.

PR_GET_DUMPABLE = 3
PR_SET_DUMPABLE = 4

# ``sys.platform`` values that may skip hardening with a WARNING because they
# are local developer/test machines. The deployed worker is always Linux
# (AWS Lambda), where hardening is mandatory. Any other non-Linux platform
# fails closed.
LOCAL_TEST_PLATFORMS = frozenset({"darwin", "win32"})


class ParentHardeningError(Exception):
    """Non-retryable: the worker could not make itself non-dumpable, so
    dispatch is refused rather than spawning an agent that might read the
    worker's credentials.

    ``error_class`` follows the bundle convention (see
    :class:`CredentialRefusal`) so workflow-node failure handling reports it
    by name.
    """

    error_class = "ParentHardeningError"

    def __init__(self, reason: str):
        self.reason = reason
        self.message = f"parent process hardening failed: {reason}"
        super().__init__(self.message)


def _load_libc():
    """Return a ``ctypes`` handle to the C library (raises ``OSError``)."""
    try:
        return ctypes.CDLL(None, use_errno=True)
    except OSError:
        name = ctypes.util.find_library("c")
        if not name:
            raise
        return ctypes.CDLL(name, use_errno=True)


def harden_parent_process() -> None:
    """Mark this process non-dumpable (``prctl(PR_SET_DUMPABLE, 0)``).

    Idempotent and cheap. Raises :class:`ParentHardeningError` on ANY
    failure, including a post-condition check that the flag really reads 0,
    so callers can fail closed and never spawn with a dumpable parent. On a
    non-Linux platform listed in :data:`LOCAL_TEST_PLATFORMS` it logs a
    WARNING and returns; any other non-Linux platform raises. Linux can never
    be skipped.
    """
    if not sys.platform.startswith("linux"):
        if sys.platform in LOCAL_TEST_PLATFORMS:
            _logger.warning(
                "parent hardening skipped on non-Linux local test platform %r; "
                "the deployed worker must run on Linux",
                sys.platform,
            )
            return
        raise ParentHardeningError(
            f"unsupported platform {sys.platform!r} (PR_SET_DUMPABLE needs Linux)"
        )

    try:
        libc = _load_libc()
        libc.prctl.argtypes = [
            ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong,
        ]
        libc.prctl.restype = ctypes.c_int
        if libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
            raise ParentHardeningError(
                f"prctl(PR_SET_DUMPABLE, 0) failed (errno {ctypes.get_errno()})"
            )
        state = libc.prctl(PR_GET_DUMPABLE, 0, 0, 0, 0)
    except ParentHardeningError:
        raise
    except Exception as exc:  # noqa: BLE001 — any failure must refuse dispatch
        raise ParentHardeningError(f"{type(exc).__name__}: {exc}") from exc

    if state != 0:
        raise ParentHardeningError(f"process is still dumpable after prctl (state {state})")
