"""
Approval-required tool gating — pre-grantable, single-use approval store
(finding c947aa77).

CHECK-AND-REFUSE v1 (decision 6ac67191): a gated tool is REFUSED at the
governance seam unless a valid, pre-granted, not-yet-consumed approval covers
this call. There is NO pause-and-resume and NO in-flight approval — a call
lacking a pre-existing approval is refused, never parked for a human to approve
mid-run. See docs/APPROVAL_GATING.md.

Scope (decision f0056afe): an approval is PRE-GRANTED per the FULL tuple
``(orgId, workflowDefinitionId, nodeId, toolName)`` — NOT per execution
(un-grantable before dispatch) and NOT per tool (a standing bearer grant). The
grant carries a short APPLICATION validity (``expiresAt``) that is DISTINCT
from the row's DynamoDB ``ttl`` retention attribute: the ``ttl`` keeps the
audit row for the accountability window (``retention.ledger_retention_days()``, 365 days by default), while ``expiresAt`` is the
application-checked validity used here. NEVER conflate the two — a TTL deletion
must never be the mechanism that "expires" an approval, and an expired approval
must never delete the audit record.

Single-use consumption (decision f0056afe, CIT-869): every approval is a
grant of its own. ``decideToolApproval`` stores a new row per approval whose id
is the tuple digest plus a random instance (``tool-approval:<digest>:<instance>``),
so a second approval of one tuple is never lost to an earlier row that has
expired or been used. Consumption is recorded against the consuming
``executionId`` as a SEPARATE write-once row whose id derives from the GRANT's id
(``tool-approval-consumption:<digest>:<instance>``), never from the executionId, so
exactly one execution can ever claim a given grant and one grant's use does not
touch another's. Consumption is an atomic conditional
``PutItem(attribute_not_exists(findingId))`` — the same first-write-wins
primitive the tool-execution ledger's ``reserve`` uses — so two concurrent
executions can never both consume one approval; the loser gets
``ConditionalCheckFailedException`` and goes on to the next grant, or is refused.
The reader (:func:`claim_grant`) takes the newest unexpired, unconsumed grant of
the tuple. A row written before CIT-869 (id ``tool-approval:<digest>``, marker
``tool-approval-consumption:<digest>``) is read as one more grant of the tuple and
works until it expires; no migration is needed.

Storage (settled constraint): both rows live in ``GOVERNANCE_LEDGER_TABLE``
(PK ``findingId``, sole key) under two categories, ``tool-approval`` (grant) and
``tool-approval-consumption`` (single-use marker). The grants of one tuple share
the ``workflow-index`` partition ``TOOL_APPROVAL#<digest>``, so the worker finds
them with one Query (newest first, last 24 hours only: the writer caps a grant's
validity at 24 hours), plus a GetItem for a row of the old format. The grant is
written by the ``decideToolApproval`` backend mutation (server-derived
``decidedBy``); the worker only READS grants and WRITES the consumption marker
(conditional PutItem) at the seam. The index is eventually consistent, so a grant
may be seen a moment after it was stored; that refuses (fail closed), it never
accepts early.

Finding-id derives from the FULL tuple (decision f0056afe) — NO prefix
matching. Any two distinct tuples produce distinct ids; a partial match can
never widen an approval's scope.

Fail direction:
  * a gated tool whose grant is ABSENT / EXPIRED / already-CONSUMED ⇒ a POLICY
    refusal (:class:`ApprovalRequiredError`, non-retryable) — the node FAILS
    (decision c0ca4576), distinct from a governance policy-DENY which COMPLETES
    (a deny is settled; an absent approval is transient and human-changeable).
  * an UNREADABLE gated set or UNREADABLE / un-writable approval record ⇒ an
    INFRASTRUCTURE refusal (:class:`ApprovalReadError`, retryable) — the node
    FAILS loud, never silently permits.

Marshalling: all writes route through the single ``marshal_ddb_item`` boundary
(finding 96d24639) and store INTEGER epoch timestamps — a native float is
rejected by DynamoDB.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import time
from typing import Any, NamedTuple

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import BotoCoreError, ClientError

# Single marshalling boundary (finding 96d24639) — same helper the governance
# ledger + tool-execution ledger write through. FAIL LOUD on ImportError (no
# identity-shim fallback): an unimportable boundary means a mis-deployed bundle,
# and a bare float reaching DynamoDB is exactly what this boundary prevents.
from common.ddb_marshalling import marshal_ddb_item

from .retention import ledger_retention_days

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Categories + id derivation
# ---------------------------------------------------------------------------

APPROVAL_GRANT_CATEGORY = "tool-approval"
APPROVAL_CONSUMPTION_CATEGORY = "tool-approval-consumption"

# Deterministic finding-id prefixes so a grant row and its single-use
# consumption marker can never collide even though both derive from the same
# scope tuple. The scope digest itself is over the FULL 4-tuple.
_GRANT_ID_PREFIX = "tool-approval:"
_CONSUMPTION_ID_PREFIX = "tool-approval-consumption:"

# The ``workflowId`` of every grant of one tuple (the ``workflow-index`` GSI
# partition key). Must match grantPartitionId in
# backend/src/lambda/utils/tool-approval-grant-writer.ts.
_GRANT_PARTITION_PREFIX = "TOOL_APPROVAL#"
_GRANT_INDEX_NAME = "workflow-index"

# The grant writer caps a grant's validity at 24 hours, so a grant that is still
# valid was written within the last 24 hours. The reader reads only that window
# (plus a minute for clock skew) so the Query stays bounded.
_MAX_GRANT_VALIDITY_SECONDS = 24 * 3600
_QUERY_WINDOW_SKEW_SECONDS = 60
# At most ``_QUERY_PAGE_LIMIT * _QUERY_MAX_PAGES`` grants of one tuple are
# considered per call, newest first. A tuple approved more often than that in
# 24 hours has bigger problems than this bound.
_QUERY_PAGE_LIMIT = 25
_QUERY_MAX_PAGES = 4

# Default application validity window (seconds) for a pre-granted approval when
# the grant writer does not stamp its own expiresAt. Deliberately short — an
# approval is meaningful only for the imminent run it was granted for. This is
# the APPLICATION validity, NOT the row's DDB ttl retention (see module doc).
DEFAULT_APPROVAL_VALIDITY_SECONDS = 3600  # 1h

# The consumption marker's DDB ttl attribute uses the same window as every
# other governance ledger row (``retention.ledger_retention_days()``, CIT-569 and
# CIT-649): the consumption row is an audit artifact of single-use, kept well
# beyond the approval's validity so TTL deletion never races the audit trail.


def _scope_digest(org_id: str, workflow_definition_id: str, node_id: str, tool_name: str) -> str:
    """SHA-256 over the canonical FULL tuple (decision f0056afe: no prefix
    matching). Uses a JSON array with an unambiguous encoding so no component
    boundary can be forged by embedding a separator — ``["a#b","c"]`` and
    ``["a","b#c"]`` produce distinct digests."""
    canonical = json.dumps(
        [org_id, workflow_definition_id, node_id, tool_name],
        separators=(",", ":"),
        ensure_ascii=True,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def grant_finding_id(org_id: str, workflow_definition_id: str, node_id: str, tool_name: str) -> str:
    """The tuple's own id: the id of a grant written before CIT-869, and the
    prefix of every later grant's id (``<this>:<instance>``). Nothing is stored
    under it any more; a lookup by it is a GetItem."""
    return _tuple_grant_id(org_id, workflow_definition_id, node_id, tool_name)


def _tuple_grant_id(org_id: str, workflow_definition_id: str, node_id: str, tool_name: str) -> str:
    # Also called from functions that take a ``grant_finding_id`` argument, which
    # would shadow the public name above.
    return _GRANT_ID_PREFIX + _scope_digest(org_id, workflow_definition_id, node_id, tool_name)


def grant_partition_id(org_id: str, workflow_definition_id: str, node_id: str, tool_name: str) -> str:
    """The ``workflowId`` (GSI partition) shared by every grant of the tuple."""
    return _GRANT_PARTITION_PREFIX + _scope_digest(org_id, workflow_definition_id, node_id, tool_name)


def consumption_finding_id(org_id: str, workflow_definition_id: str, node_id: str, tool_name: str) -> str:
    """The single-use marker of a grant written before CIT-869. Derived from the
    grant tuple ONLY (never the executionId) so exactly one execution can win the
    conditional write and consume the grant. Later grants have a marker of their
    own: :func:`consumption_finding_id_for_grant`."""
    return _CONSUMPTION_ID_PREFIX + _scope_digest(org_id, workflow_definition_id, node_id, tool_name)


def consumption_finding_id_for_grant(grant_finding_id_value: str) -> str:
    """The marker id of one grant: its id with the marker prefix. For a grant
    written before CIT-869 this is :func:`consumption_finding_id`'s value, so a
    row that was already consumed stays consumed."""
    if not isinstance(grant_finding_id_value, str) or not grant_finding_id_value.startswith(_GRANT_ID_PREFIX):
        raise ValueError("not a tool-approval grant id")
    rest = grant_finding_id_value[len(_GRANT_ID_PREFIX):]
    if not rest:
        raise ValueError("not a tool-approval grant id")
    return _CONSUMPTION_ID_PREFIX + rest


def _grant_id_belongs_to(
    grant_finding_id_value: Any, org_id: str, workflow_definition_id: str, node_id: str, tool_name: str,
) -> bool:
    """True iff the id is the tuple's own id, or the tuple's id followed by a
    colon and a non-empty instance of safe characters. A marker id is derived
    from the grant's id, so an id of another tuple must never get this far."""
    if not isinstance(grant_finding_id_value, str):
        return False
    base = _tuple_grant_id(org_id, workflow_definition_id, node_id, tool_name)
    if grant_finding_id_value == base:
        return True
    if not grant_finding_id_value.startswith(base + ":"):
        return False
    instance = grant_finding_id_value[len(base) + 1:]
    return 0 < len(instance) <= 64 and all(c.isalnum() or c == "-" for c in instance)


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class ApprovalError(Exception):
    """Base for approval-gating failures. ``retryable`` mirrors the ledger
    exception hierarchy so the refusal sink can carry it into retry.py."""

    retryable = False


class ApprovalRequiredError(ApprovalError):
    """POLICY refusal: a gated tool has no valid, unconsumed approval (absent /
    expired / already-consumed). The node FAILS (decision c0ca4576).
    Non-retryable — an absent approval is human-changeable, not transient at
    the infrastructure level; a human grants a new approval and re-triggers the
    workflow (v1 is check-and-refuse, no in-flight approval)."""

    retryable = False


class ApprovalReadError(ApprovalError):
    """INFRASTRUCTURE refusal: the gated set or the approval record could not
    be read/written (table unset, transport/credential error). FAIL LOUD — the
    node FAILS, never silently permits. Retryable — a transport blip may
    recover on re-dispatch."""

    retryable = True


# ---------------------------------------------------------------------------
# Lazy DDB resource (mirror ledger.py — patchable, no import-time creds)
# ---------------------------------------------------------------------------

_ddb_resource: Any = None


def _get_dynamodb_resource() -> Any:
    global _ddb_resource
    if _ddb_resource is None:
        _ddb_resource = boto3.resource("dynamodb")
    return _ddb_resource


def __reset_approval_client_for_test() -> None:
    """Test-only: clear the cached boto3 resource so mocks/moto can bind."""
    global _ddb_resource
    _ddb_resource = None


def _table():
    table_name = os.environ.get("GOVERNANCE_LEDGER_TABLE")
    if not table_name:
        # FAIL LOUD: an approval check with no ledger table configured cannot
        # validate an approval, and must not silently permit a gated tool.
        raise ApprovalReadError(
            "GOVERNANCE_LEDGER_TABLE not configured — cannot read/write approval "
            "records (fail-loud)"
        )
    return _get_dynamodb_resource().Table(table_name)


# ---------------------------------------------------------------------------
# Grant read + application-validity check
# ---------------------------------------------------------------------------


def read_grant(
    org_id: str, workflow_definition_id: str, node_id: str, tool_name: str,
) -> dict[str, Any] | None:
    """GetItem the grant written for the tuple before CIT-869 (id
    ``tool-approval:<digest>``). Returns the item dict, or ``None`` when no such
    row exists. Grants written since then have ids of their own and are found by
    :func:`read_grants`.

    Raises :class:`ApprovalReadError` on any transport/credential/config error
    (infra refusal → FAIL LOUD). NEVER returns ``None`` on an error — an
    unreadable record must fail the node, not read as "absent" (which would be
    indistinguishable from a genuine absence and could be exploited to force
    the absent-⇒-refuse path to look benign)."""
    finding_id = grant_finding_id(org_id, workflow_definition_id, node_id, tool_name)
    try:
        resp = _table().get_item(Key={"findingId": finding_id})
    except (ClientError, BotoCoreError) as exc:
        raise ApprovalReadError(
            f"approval grant read failed for {finding_id!r}: {exc}"
        ) from exc
    except ApprovalReadError:
        raise
    except Exception as exc:  # noqa: BLE001 — never let an unexpected error read as absent
        raise ApprovalReadError(
            f"unexpected error reading approval grant {finding_id!r}: {exc}"
        ) from exc
    return resp.get("Item")


def _query_grants(
    org_id: str, workflow_definition_id: str, node_id: str, tool_name: str, *, now: float,
) -> list[dict[str, Any]]:
    """Query the ``workflow-index`` partition of the tuple, newest first, for the
    grants written in the last 24 hours (the longest a grant can stay valid).
    Raises :class:`ApprovalReadError` on any error, never returns a short list
    for one."""
    partition = grant_partition_id(org_id, workflow_definition_id, node_id, tool_name)
    cutoff = int(now) - _MAX_GRANT_VALIDITY_SECONDS - _QUERY_WINDOW_SKEW_SECONDS
    found: list[dict[str, Any]] = []
    start_key: dict[str, Any] | None = None
    try:
        table = _table()
        for _ in range(_QUERY_MAX_PAGES):
            kwargs: dict[str, Any] = {
                "IndexName": _GRANT_INDEX_NAME,
                "KeyConditionExpression": Key("workflowId").eq(partition) & Key("timestamp").gte(cutoff),
                "ScanIndexForward": False,
                "Limit": _QUERY_PAGE_LIMIT,
            }
            if start_key:
                kwargs["ExclusiveStartKey"] = start_key
            resp = table.query(**kwargs)
            found.extend(resp.get("Items") or [])
            start_key = resp.get("LastEvaluatedKey")
            if not start_key:
                break
    except ApprovalReadError:
        raise
    except (ClientError, BotoCoreError) as exc:
        raise ApprovalReadError(
            f"approval grant query failed for {partition!r}: {exc}"
        ) from exc
    except Exception as exc:  # noqa: BLE001 — never let an unexpected error read as absent
        raise ApprovalReadError(
            f"unexpected error querying approval grants {partition!r}: {exc}"
        ) from exc
    return found


def _granted_at(grant: dict[str, Any]) -> float:
    try:
        return float(grant.get("timestamp"))
    except (TypeError, ValueError):
        return 0.0


def read_grants(
    org_id: str, workflow_definition_id: str, node_id: str, tool_name: str,
    *, now: float | None = None,
) -> list[dict[str, Any]]:
    """Every grant row stored for the tuple that the reader may still consider,
    newest first: the grants written since CIT-869 (a Query of the tuple's
    ``workflow-index`` partition) and the row of the old format (a GetItem). A
    row is returned whether or not it has expired or been consumed; whether it
    can be used is :func:`grant_is_valid` and :func:`consume`.

    Raises :class:`ApprovalReadError` on any read error (see :func:`read_grant`)."""
    now = time.time() if now is None else now
    rows: dict[str, dict[str, Any]] = {}
    for grant in _query_grants(org_id, workflow_definition_id, node_id, tool_name, now=now):
        fid = grant.get("findingId")
        if isinstance(fid, str):
            rows[fid] = grant
    legacy = read_grant(org_id, workflow_definition_id, node_id, tool_name)
    if legacy and isinstance(legacy.get("findingId"), str):
        rows.setdefault(legacy["findingId"], legacy)
    return sorted(rows.values(), key=lambda g: (_granted_at(g), g["findingId"]), reverse=True)


def grant_is_valid(
    grant: dict[str, Any] | None,
    org_id: str,
    workflow_definition_id: str,
    node_id: str,
    tool_name: str,
    *,
    now: float | None = None,
) -> bool:
    """Application-level validity check (DISTINCT from the row's DDB ttl).

    Returns True iff the grant exists, its id and its stored tuple match the
    requested tuple (defense-in-depth against a mis-keyed row), it is a
    ``tool-approval`` grant, and its APPLICATION ``expiresAt`` lies in the future.
    Fail-safe: a malformed grant (missing/garbage ``expiresAt``, wrong category,
    tuple or id mismatch) is treated as INVALID — a gated tool then requires a
    fresh approval rather than running on an unparseable record."""
    if not grant:
        return False
    now = time.time() if now is None else now
    if grant.get("category") != APPROVAL_GRANT_CATEGORY:
        return False
    # The marker is keyed by the grant's id, so the id must be this tuple's.
    if not _grant_id_belongs_to(
        grant.get("findingId"), org_id, workflow_definition_id, node_id, tool_name,
    ):
        return False
    # Tuple match: the id is derived from the tuple, so a matching id already
    # implies the tuple; re-check the stored attributes so a row hand-written
    # with a colliding id but different scope cannot be honoured.
    if (
        grant.get("orgId") != org_id
        or grant.get("workflowDefinitionId") != workflow_definition_id
        or grant.get("nodeId") != node_id
        or grant.get("toolName") != tool_name
    ):
        return False
    expires_at = grant.get("expiresAt")
    try:
        expires_at = float(expires_at)
    except (TypeError, ValueError):
        return False  # malformed validity ⇒ fail-safe invalid
    return expires_at > now


# ---------------------------------------------------------------------------
# Single-use atomic consumption
# ---------------------------------------------------------------------------


def _marker_id(
    org_id: str, workflow_definition_id: str, node_id: str, tool_name: str,
    grant_finding_id_value: str | None,
) -> str:
    if grant_finding_id_value is None:
        # A grant written before CIT-869: its id is the tuple's own id.
        return consumption_finding_id(org_id, workflow_definition_id, node_id, tool_name)
    if not _grant_id_belongs_to(
        grant_finding_id_value, org_id, workflow_definition_id, node_id, tool_name,
    ):
        raise ValueError("grant id does not belong to this (org, workflowDefinition, node, tool)")
    return consumption_finding_id_for_grant(grant_finding_id_value)


def consume(
    org_id: str,
    workflow_definition_id: str,
    node_id: str,
    tool_name: str,
    execution_id: str,
    grant_finding_id: str | None = None,
    *,
    now: float | None = None,
) -> bool:
    """Atomically claim single-use of ONE grant for the consuming
    ``execution_id``. Returns True if THIS caller won the claim, False if that
    grant was already consumed (by any execution).

    ``grant_finding_id`` is the id of the grant row being used. ``None`` means the
    grant written before CIT-869, whose id is the tuple's own id. A grant id that
    is not of this tuple raises ``ValueError``.

    Implemented as a conditional first-write-wins ``PutItem`` of a write-once
    consumption marker keyed by the GRANT (NOT the executionId), so two
    concurrent executions can never both win one grant, and one grant's marker
    never blocks another grant of the tuple. The winner's ``executionId`` is
    recorded on the row. Raises :class:`ApprovalReadError` on any other write
    error (infra refusal → FAIL LOUD)."""
    now = time.time() if now is None else now
    now_i = int(now)
    finding_id = _marker_id(
        org_id, workflow_definition_id, node_id, tool_name, grant_finding_id,
    )
    item = {
        "findingId": finding_id,
        "category": APPROVAL_CONSUMPTION_CATEGORY,
        "orgId": org_id,
        "workflowDefinitionId": workflow_definition_id,
        "nodeId": node_id,
        "toolName": tool_name,
        "grantFindingId": grant_finding_id
        or _tuple_grant_id(org_id, workflow_definition_id, node_id, tool_name),
        # The consuming execution — the single-use attribution (decision
        # f0056afe). Stored as an attribute; NEVER part of the key.
        "consumedByExecutionId": execution_id,
        "consumedAt": now_i,
        # DDB retention ttl (accountability), DISTINCT from any approval
        # validity — this row is the durable single-use audit marker.
        "ttl": now_i + ledger_retention_days() * 86400,
    }
    try:
        _table().put_item(
            Item=marshal_ddb_item(item),
            ConditionExpression="attribute_not_exists(findingId)",
        )
        return True
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
            # Already consumed by another execution — single-use exhausted.
            return False
        raise ApprovalReadError(
            f"approval consumption write failed for {finding_id!r}: {exc}"
        ) from exc
    except BotoCoreError as exc:
        raise ApprovalReadError(
            f"approval consumption transport error for {finding_id!r}: {exc}"
        ) from exc


class ClaimOutcome(NamedTuple):
    """What :func:`claim_grant` found. ``grant_finding_id`` is the grant this
    execution consumed, or ``None``. ``valid_seen`` counts the unexpired grants
    of the tuple that were already consumed (``> 0`` with no grant claimed means
    "already consumed"; ``0`` means "absent or expired")."""

    grant_finding_id: str | None
    valid_seen: int


def claim_grant(
    org_id: str,
    workflow_definition_id: str,
    node_id: str,
    tool_name: str,
    execution_id: str,
    *,
    now: float | None = None,
) -> ClaimOutcome:
    """Take the newest unexpired, unconsumed grant of the tuple for
    ``execution_id`` and consume it. Grants are tried newest first; an expired
    or malformed one is skipped without being touched, one that another
    execution already consumed is skipped after its marker refused the write.
    Raises :class:`ApprovalReadError` when the grants cannot be read or a marker
    cannot be written."""
    now = time.time() if now is None else now
    already_consumed = 0
    for grant in read_grants(org_id, workflow_definition_id, node_id, tool_name, now=now):
        if not grant_is_valid(
            grant, org_id, workflow_definition_id, node_id, tool_name, now=now,
        ):
            continue
        grant_id = grant["findingId"]
        if consume(
            org_id, workflow_definition_id, node_id, tool_name, execution_id,
            grant_finding_id=grant_id, now=now,
        ):
            return ClaimOutcome(grant_id, already_consumed)
        already_consumed += 1
    return ClaimOutcome(None, already_consumed)


def read_consumption(
    org_id: str, workflow_definition_id: str, node_id: str, tool_name: str,
    grant_finding_id: str | None = None,
) -> dict[str, Any] | None:
    """Test/inspection helper: GetItem the single-use consumption marker of one
    grant (``None`` = the grant written before CIT-869), or None. Raises
    :class:`ApprovalReadError` on a transport error."""
    finding_id = _marker_id(
        org_id, workflow_definition_id, node_id, tool_name, grant_finding_id,
    )
    try:
        resp = _table().get_item(Key={"findingId": finding_id})
    except (ClientError, BotoCoreError) as exc:
        raise ApprovalReadError(
            f"approval consumption read failed for {finding_id!r}: {exc}"
        ) from exc
    return resp.get("Item")
