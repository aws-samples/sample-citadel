"""Consent gate for privileged intake actions.

Privileged tools (post-fabrication steps AND fabrication-lifecycle tools)
must verify that the real user clicked the confirm button in the UI before
proceeding.

ACTION_CATALOGUE is the server-defined source of truth: it maps each
privileged action id to a fixed human label and description. Tools pass
their own catalogue-id constant to ``require_consent``; unknown ids are
rejected. Button labels shown to the user come from the catalogue — the
model cannot alter them.

The frontend writes a short-lived consent record to DynamoDB via the
recordIntakeConsent AppSync mutation. This module checks (without deleting)
that record via ``require_consent`` and returns a **ConsentHandle**.  The
tool calls ``consume_consent(handle)`` ONLY AFTER the privileged work has
succeeded (after S3/SQS/DDB side effects).  This way, a failed attempt
within the TTL retries without a new click — while the one-shot guarantee
still holds (a second *successful* call needs a new grant).

``require_consent`` also CLAIMS the row: a conditional update sets
``claimId`` and ``claimUntil`` (``_CLAIM_TTL_SECONDS`` ahead) only when no live
claim exists. Concurrent tool calls in one turn all read the same row, so the
read alone would let each of them run on one click; the claim lets exactly one
through and the others get ``ConsentRequired`` (``claim_refused``). A claim that
is not consumed is released: every tool that calls ``require_consent`` carries
``@releases_unconsumed_consent``, which releases the claims of its call when
it returns or raises without consuming them (CIT-821). A claim that is never
released, for example after a crash, expires on its own.

Record shape in SESSION_MEMORY_TABLE:
    PK (p_key): <session_id>
    SK (s_key): "consent#<action>"
    ttl:        <epoch seconds, +10 minutes from grant>
    grantedBy:  <Cognito sub of the user who clicked, written by the backend>
    claimId:    <random id of the call that holds the row; written by require_consent>
    claimUntil: <epoch seconds when that claim lapses>

A row is redeemed and consumed only by the user who granted it: every member
of a project shares one session, so the session key alone does not say who
clicked. The user comes from the request-bound identity
(``request_context.current_session().user_id``). A row without a grantor, and
a turn without a user, are refused.
"""
import contextvars
import functools
import json
import logging
import os
import time
import uuid
from dataclasses import dataclass

import boto3
from botocore.exceptions import ClientError

import request_context
from region import deployment_region

logger = logging.getLogger(__name__)

_dynamodb = boto3.resource(
    "dynamodb",
    region_name=deployment_region(),
)

_CATALOGUE_PATH = os.path.join(os.path.dirname(__file__), "consent_catalogue.json")

with open(_CATALOGUE_PATH) as _f:
    _RAW_CATALOGUE: dict[str, dict[str, str]] = json.load(_f)

ACTION_CATALOGUE: dict[str, dict[str, str]] = {
    action_id: {"label": entry["label"], "description": entry["description"]}
    for action_id, entry in _RAW_CATALOGUE.items()
}
"""Server-defined catalogue of privileged action ids.

Loaded from ``consent_catalogue.json`` — the canonical source of truth shared
with the backend and frontend. Every privileged tool passes its own constant id
from this catalogue to ``require_consent``. Unknown ids are rejected. Button
labels shown to the user come from the ``label`` field — the model cannot alter
them.
"""

PRIVILEGED_ACTIONS = frozenset(ACTION_CATALOGUE.keys())

# How long one call may hold a consent row before another call can take it. It
# covers the slowest privileged step (AppSync's 30 s request timeout with its
# retries, or a Bedrock call). A claim is released as soon as the work fails.
_CLAIM_TTL_SECONDS = 120


class ConsentRequired(Exception):
    """Raised when a privileged action is attempted without a valid consent."""
    def __init__(self, action: str, reason: str = "missing"):
        self.action = action
        self.reason = reason
        super().__init__(f"Consent required for {action} ({reason})")


@dataclass(frozen=True)
class ConsentHandle:
    """Opaque token returned by ``require_consent``.

    Holds the DynamoDB key needed by ``consume_consent`` to delete the
    record after the privileged work succeeds, and the id of the claim that
    ``release_consent`` clears when the work does not succeed.  Frozen so
    callers cannot mutate it.
    """
    session_id: str
    action: str
    user_id: str = ""
    claim_id: str = ""


def _current_user_id() -> str:
    """The user of the bound turn, or "" outside a request or without a user."""
    try:
        return request_context.current_session().user_id or ""
    except RuntimeError:
        return ""


def _get_table_name() -> str:
    """Resolve the table name at call time so tests can set the env var
    via monkeypatch/fixture after the module is imported."""
    return os.environ.get("SESSION_MEMORY_TABLE", "")


def _table():
    return _dynamodb.Table(_get_table_name())


def require_consent(session_id: str, action: str) -> ConsentHandle:
    """Check (and TTL-validate) a consent record, then claim it, WITHOUT deleting it.

    Returns a ``ConsentHandle`` on success.  The caller MUST call
    ``consume_consent(handle)`` after the privileged work succeeds to
    delete the record (one-shot).  If the tool fails before consuming,
    the claim is released (``releases_unconsumed_consent``) and the consent
    stays valid, so the user can retry without clicking again.

    Raises ``ConsentRequired`` if the action is not in the server-defined
    ACTION_CATALOGUE, or if the DDB record is absent, expired, for a
    different session/action, has no grantor (``no_grantor``), or was granted
    by another user than the one of this turn (``other_user``), or is claimed
    by a concurrent call (``claim_refused``; ``claim_failed`` when the claim
    write errors: the gate fails closed).
    """
    if action not in ACTION_CATALOGUE:
        raise ConsentRequired(action, reason="unknown_action")

    if action not in PRIVILEGED_ACTIONS:
        # Should not happen (catalogue == privileged set), but guard anyway.
        return ConsentHandle(session_id=session_id, action=action)

    table_name = _get_table_name()
    if not table_name:
        logger.warning("SESSION_MEMORY_TABLE not configured; consent check skipped")
        return ConsentHandle(session_id=session_id, action=action)

    key = {"p_key": session_id, "s_key": f"consent#{action}"}

    try:
        resp = _table().get_item(Key=key)
    except Exception:
        logger.exception("consent check DDB get_item failed session=%s action=%s", session_id, action)
        raise ConsentRequired(action, reason="lookup_failed")

    item = resp.get("Item")
    if not item:
        raise ConsentRequired(action, reason="missing")

    # TTL is enforced by DynamoDB eventually (up to 48h lag); verify explicitly.
    if item.get("ttl", 0) < int(time.time()):
        # Clean up the expired record.
        try:
            _table().delete_item(Key=key)
        except Exception:
            logger.warning("consent cleanup of expired record failed session=%s", session_id)
        raise ConsentRequired(action, reason="expired")

    # Only the user who granted may redeem. A missing grantor or a turn without
    # a user fails closed.
    user_id = _current_user_id()
    granted_by = item.get("grantedBy")
    if not user_id or not isinstance(granted_by, str) or not granted_by:
        raise ConsentRequired(action, reason="no_grantor")
    if granted_by != user_id:
        logger.warning(
            "consent redeem by another user refused session=%s action=%s",
            session_id, action,
        )
        raise ConsentRequired(action, reason="other_user")

    # Valid. Claim the row before returning: the read above is shared by every
    # concurrent call of this turn, so only an atomic conditional write lets
    # exactly one of them through. The row is NOT deleted yet (CIT-334).
    claim_id = uuid.uuid4().hex
    now = int(time.time())
    try:
        _table().update_item(
            Key=key,
            UpdateExpression="SET claimId = :c, claimUntil = :until",
            ConditionExpression=(
                "grantedBy = :u AND "
                "(attribute_not_exists(claimUntil) OR claimUntil < :now)"
            ),
            ExpressionAttributeValues={
                ":c": claim_id,
                ":until": now + _CLAIM_TTL_SECONDS,
                ":u": user_id,
                ":now": now,
            },
        )
    except Exception as exc:
        code = (
            exc.response.get("Error", {}).get("Code")
            if isinstance(exc, ClientError) else None
        )
        if code == "ConditionalCheckFailedException":
            # Held by a concurrent call, or consumed or re-granted since the read.
            logger.warning(
                "consent claim refused session=%s action=%s", session_id, action,
            )
            raise ConsentRequired(action, reason="claim_refused")
        logger.exception(
            "consent claim update_item failed session=%s action=%s", session_id, action,
        )
        raise ConsentRequired(action, reason="claim_failed")

    handle = ConsentHandle(
        session_id=session_id, action=action, user_id=user_id, claim_id=claim_id,
    )
    open_claims = _open_claims.get()
    if open_claims is not None:
        open_claims.append(handle)
    return handle


def release_consent(handle: ConsentHandle) -> None:
    """Give the claim of a run that did not succeed back, keeping the grant.

    The row stays valid, so the user can retry within its TTL without a new
    click (CIT-334). Only the claim this handle holds is cleared: a claim that
    lapsed and was taken by another call is left alone. Never raises; a claim
    that cannot be released lapses on its own after ``_CLAIM_TTL_SECONDS``.
    """
    if not handle.claim_id:
        return
    try:
        _table().update_item(
            Key={"p_key": handle.session_id, "s_key": f"consent#{handle.action}"},
            UpdateExpression="REMOVE claimId, claimUntil",
            ConditionExpression="claimId = :c",
            ExpressionAttributeValues={":c": handle.claim_id},
        )
    except Exception as exc:
        code = (
            exc.response.get("Error", {}).get("Code")
            if isinstance(exc, ClientError) else None
        )
        if code == "ConditionalCheckFailedException":
            return  # consumed, re-granted or taken over: nothing of ours to clear
        logger.exception(
            "consent release failed session=%s action=%s",
            handle.session_id, handle.action,
        )


_open_claims: contextvars.ContextVar[list | None] = contextvars.ContextVar(
    "intake_consent_open_claims", default=None,
)


def releases_unconsumed_consent(fn):
    """Decorator for a privileged tool: release its claims unless consumed.

    Wrap every tool that calls ``require_consent`` (a test fails when one is
    missing). Each call of the tool tracks the claims it takes; when the call
    returns or raises, every claim that ``consume_consent`` did not consume is
    released, so an error result, an early return or an exception leaves the
    grant retryable. The tracking is per call (a ContextVar), so concurrent
    calls never release each other's claims.
    """
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        claims: list[ConsentHandle] = []
        token = _open_claims.set(claims)
        try:
            return fn(*args, **kwargs)
        finally:
            _open_claims.reset(token)
            for handle in claims:
                release_consent(handle)

    return wrapper


def consume_consent(handle: ConsentHandle) -> None:
    """Delete the consent record after the privileged work has succeeded.

    This is the one-shot gate: once consumed, a second successful call to
    the same tool needs a new grant from the user. The delete is conditional
    on ``grantedBy`` equal to the handle's user, so another user cannot burn
    a grant; a failed condition is a refusal.

    Once this is called the handle is no longer released by
    ``releases_unconsumed_consent``, whatever the outcome: the work has been
    done, so the claim must not reopen the grant.
    """
    open_claims = _open_claims.get()
    if open_claims is not None and handle in open_claims:
        open_claims.remove(handle)
    if not handle.user_id:
        raise ConsentRequired(handle.action, reason="no_grantor")
    key = {"p_key": handle.session_id, "s_key": f"consent#{handle.action}"}
    try:
        _table().delete_item(
            Key=key,
            ConditionExpression="grantedBy = :u",
            ExpressionAttributeValues={":u": handle.user_id},
        )
    except Exception as exc:
        code = (
            exc.response.get("Error", {}).get("Code")
            if isinstance(exc, ClientError) else None
        )
        if code == "ConditionalCheckFailedException":
            logger.warning(
                "consent consume refused session=%s action=%s",
                handle.session_id, handle.action,
            )
            raise ConsentRequired(handle.action, reason="other_user")
        logger.exception(
            "consent consume delete_item failed session=%s action=%s",
            handle.session_id, handle.action,
        )
        raise ConsentRequired(handle.action, reason="consume_failed")
