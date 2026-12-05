"""Approval-request helpers for the execution pause/resume engine (CIT-030).

Pure functions and constants for building, validating, and querying
approval-request records persisted as additive DynamoDB attributes on the
execution row.  No AWS calls — all I/O is the caller's responsibility.
"""
from __future__ import annotations

import hashlib
import json
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal

# ---------------------------------------------------------------------------
# Status constants — shared between executor, watchdog, and future resume path
# ---------------------------------------------------------------------------

AWAITING_APPROVAL = 'awaiting_approval'
"""Node and execution status while a human decision is outstanding."""

EXECUTION_SENTINEL = '__execution__'
"""Sentinel key in ``approvalRequests`` for execution-scoped pause requests.

Real node ids come from the workflow definition's ``nodes[].id``, which the
frontend validator disallows containing ``__`` double-underscore prefixes
(confirmed: ``^[a-zA-Z0-9-]+$``), so no collision is possible.
"""


ORCHESTRATION_SENTINEL = '__orchestration__'
"""Sentinel ``nodeId`` of a supervisor orchestration approval request (CIT-032).

The ``approveExecution`` / ``denyExecution`` mutations take a ``nodeId``; this
reserved ``__`` id (a real node id can never start with ``__``) tells them the
request lives on an orchestration row, not an execution row.
"""

ORCHESTRATION_SCOPE = 'orchestration'
"""``scope`` of an approval request held on a supervisor orchestration row."""

DEFAULT_ORCHESTRATION_WAIT_SECONDS = 86400
"""Wait for a human decision when ``APPROVAL_TIMEOUT_SECONDS`` is unset."""

MAX_ORCHESTRATION_WAIT_SECONDS = 6 * 24 * 3600
"""Longest wait of a parked orchestration. Six days, so the request expires
before the 7-day workflow-tracking row (``TRACKING_ROW_TTL_SECONDS`` in the
supervisor) does."""

SYSTEM_TIMEOUT_DECIDER = 'system:approval_timeout'
"""``decidedBy`` stamped by the watchdogs when a request expires undecided."""

_MAX_REASON = 500


TOOL_APPROVALS_ATTR = 'toolApprovals'
"""Per-node map ``nodeResults.<node>.toolApprovals`` of ``callKey`` -> decision
metadata. Written in the same fenced write that approves a parked tool call
and read at the next dispatch so the approved call is not gated again."""

MAX_PENDING_CALLS = 20
"""Most pending tool calls one park may carry (the list crosses a model-
influenced subprocess and an EventBridge hop, so it is bounded)."""

MAX_TOOL_APPROVALS = 200
"""Most approved call keys one node hands to a re-dispatch."""

EXECUTION_TOOL_APPROVALS_ATTR = 'toolApprovalsExecution'
"""Execution-level map of ``tool_scope_key`` -> decision metadata, written when
an approval policy with ``cache: execution`` is approved.  It covers the tool,
with any arguments, in any node of this execution."""

MIN_TIMEOUT_SECONDS = 60
MAX_TIMEOUT_SECONDS = 604800
_RISK_CLASSES = frozenset({'low', 'medium', 'high', 'critical'})
_CACHE_SCOPES = frozenset({'call', 'execution'})
_APPROVER_ROLES = ('architect', 'admin')  # weakest first
_MAX_POLICY_ID = 128

_HEX64 = re.compile(r'^[0-9a-f]{64}$')
_MAX_NAME = 256
_MAX_KEY = 512


def _is_hex64(value: object) -> bool:
    return isinstance(value, str) and _HEX64.match(value) is not None


def _bounded_str(value: object, limit: int) -> str:
    return value[:limit] if isinstance(value, str) else ''


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def tool_scope_key(tool_name: str) -> str:
    """Key of an execution-scope approval: "this tool, any arguments".

    SHA-256 of a fixed tag and the folded tool name (case-insensitive, ``-``
    read as ``_``, the fold the policy matcher uses).  The tag keeps it
    disjoint from a call key, which hashes the tool name and an argument hash.
    """
    folded = tool_name.strip().lower().replace('-', '_') if isinstance(tool_name, str) else ''
    return hashlib.sha256(b'tool-scope\x00' + folded.encode('utf-8')).hexdigest()


def _policy_fields(entry: dict) -> dict:
    """The validated approval-policy fields of one pending call (CIT-031)."""
    out: dict = {}
    policy_id = entry.get('policyId')
    if isinstance(policy_id, str) and 0 < len(policy_id) <= _MAX_POLICY_ID:
        out['policyId'] = policy_id
    version = entry.get('policyVersion')
    if _is_int(version) and version >= 1:
        out['policyVersion'] = version
    if entry.get('riskClass') in _RISK_CLASSES:
        out['riskClass'] = entry['riskClass']
    if entry.get('cacheScope') in _CACHE_SCOPES:
        out['cacheScope'] = entry['cacheScope']
    if entry.get('approverRole') in _APPROVER_ROLES:
        out['approverRole'] = entry['approverRole']
    timeout = entry.get('timeoutSeconds')
    if _is_int(timeout) and MIN_TIMEOUT_SECONDS <= timeout <= MAX_TIMEOUT_SECONDS:
        out['timeoutSeconds'] = timeout
    return out


def earliest_timeout_seconds(calls: object) -> int | None:
    """Shortest ``timeoutSeconds`` among the held calls, or None when none set."""
    if not isinstance(calls, list):
        return None
    timeouts = [
        c['timeoutSeconds'] for c in calls
        if isinstance(c, dict) and _is_int(c.get('timeoutSeconds'))
    ]
    return min(timeouts) if timeouts else None


def strictest_approver_role(calls: object) -> str:
    """The highest ``approverRole`` among the held calls (default architect)."""
    roles = {
        c.get('approverRole') for c in calls if isinstance(c, dict)
    } if isinstance(calls, list) else set()
    for role in reversed(_APPROVER_ROLES):
        if role in roles:
            return role
    return _APPROVER_ROLES[0]


def sanitize_pending_calls(raw: object) -> list[dict]:
    """Return the well-formed pending tool calls of a park signal.

    A call identifies itself by ``callKey`` (64 lowercase hex characters, the
    worker's hash of tool name and canonical input). Entries that are not
    dicts or whose key is malformed are dropped, only the known fields are
    kept, strings are length-capped, duplicates by ``callKey`` keep the first,
    and the list is bounded to :data:`MAX_PENDING_CALLS`.
    """
    if not isinstance(raw, list):
        return []
    out: list[dict] = []
    seen: set[str] = set()
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        key = entry.get('callKey')
        if not _is_hex64(key) or key in seen:
            continue
        seen.add(key)
        args_hash = entry.get('argsHash')
        out.append({
            'callKey': key,
            'toolName': _bounded_str(entry.get('toolName'), _MAX_NAME),
            'argsHash': args_hash if _is_hex64(args_hash) else '',
            'idempotencyKey': _bounded_str(entry.get('idempotencyKey'), _MAX_KEY),
            'toolUseId': _bounded_str(entry.get('toolUseId'), _MAX_NAME),
            **_policy_fields(entry),
        })
        if len(out) >= MAX_PENDING_CALLS:
            break
    return out


def sanitize_call_keys(raw: object) -> list[str]:
    """Return the well-formed, de-duplicated call keys of ``raw`` (order kept,
    bounded to :data:`MAX_TOOL_APPROVALS`)."""
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for key in raw:
        if _is_hex64(key) and key not in seen:
            seen.add(key)
            out.append(key)
            if len(out) >= MAX_TOOL_APPROVALS:
                break
    return out


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def build_approval_request(
    request_type: str,
    reason: str,
    requested_by: str,
    expires_at: str | None = None,
    metadata: dict | None = None,
    org_id: str | None = None,
    *,
    scope: str | None = None,
    node_ids: list[str] | None = None,
) -> dict:
    """Build an approval-request record for one node or execution-wide.

    ``resumeToken`` is a server-generated, unguessable, URL-safe token
    (``secrets.token_urlsafe``) — never logged, never included in events.
    The token gates the one-time approve/deny mutation (PR3).

    ``expiresAt`` is optional; ``None`` means no automatic timeout.

    ``orgId`` is persisted on the request for audit completeness; the
    approve/deny fence checks the *execution-level* ``orgId`` attribute
    (not this copy) so the field is informational only.

    ``scope`` is ``'execution'`` for execution-scoped pause requests,
    absent/``None`` for legacy per-node requests.

    ``node_ids`` records which nodes are parked under this request
    (execution-scoped only).  Validated: node ids starting with ``'__'``
    are rejected (reserved namespace) EXCEPT the ``EXECUTION_SENTINEL``
    itself (which is the map key, never an element of ``node_ids``).
    """
    if node_ids is not None:
        bad = [nid for nid in node_ids if nid.startswith('__')]
        if bad:
            raise ValueError(
                f"node ids starting with '__' are reserved and cannot appear "
                f"in an approval request's nodeIds list: {bad}"
            )

    record: dict = {
        'requestType': request_type,
        'reason': reason,
        'requestedBy': requested_by,
        'requestedAt': datetime.now(timezone.utc).isoformat(),
        'resumeToken': secrets.token_urlsafe(32),
        'expiresAt': expires_at,
        'decidedBy': None,
        'decidedAt': None,
        'decision': None,
        'orgId': org_id,
        'metadata': metadata if metadata is not None else {},
    }
    if scope is not None:
        record['scope'] = scope
    if node_ids is not None:
        record['nodeIds'] = list(node_ids)
    return record


def is_awaiting(status: str | None) -> bool:
    """Return ``True`` when *status* represents a parked approval wait."""
    return status == AWAITING_APPROVAL


def validate_transition(current: str, target: str) -> bool:
    """Return ``True`` when *current → target* is a legal status transition
    involving ``awaiting_approval``.

    Allowed transitions (design §1):
      - ``pending`` → ``awaiting_approval``  (park before dispatch)
      - ``awaiting_approval`` → ``pending``  (approved — ready for dispatch)
      - ``running`` → ``awaiting_approval``  (execution-level: all nodes settled)
      - ``awaiting_approval`` → ``running``  (execution-level: resume)
    """
    _ALLOWED = {
        ('pending', AWAITING_APPROVAL),
        (AWAITING_APPROVAL, 'pending'),
        ('running', AWAITING_APPROVAL),
        (AWAITING_APPROVAL, 'running'),
    }
    return (current, target) in _ALLOWED


# ---------------------------------------------------------------------------
# Supervisor orchestration escalation requests (CIT-032)
# ---------------------------------------------------------------------------


def clamp_wait_seconds(raw: object) -> int:
    """The wait, in seconds, before a parked orchestration's request expires.

    ``raw`` is the ``APPROVAL_TIMEOUT_SECONDS`` value. Anything that is not a
    positive integer (unset, empty, non-numeric, zero, negative, bool, float)
    gives :data:`DEFAULT_ORCHESTRATION_WAIT_SECONDS`; a valid value is clamped
    into ``[MIN_TIMEOUT_SECONDS, MAX_ORCHESTRATION_WAIT_SECONDS]``.
    """
    if isinstance(raw, bool):
        return DEFAULT_ORCHESTRATION_WAIT_SECONDS
    try:
        value = int(raw) if isinstance(raw, (int, str)) else None
    except ValueError:
        value = None
    if value is None or value <= 0:
        return DEFAULT_ORCHESTRATION_WAIT_SECONDS
    return max(MIN_TIMEOUT_SECONDS, min(value, MAX_ORCHESTRATION_WAIT_SECONDS))


def _canonical(value: object) -> object:
    """Fold DynamoDB ``Decimal`` and integral floats to ints so a model input
    hashes the same before it is stored and after it is read back."""
    if isinstance(value, (bool, int, str)) or value is None:
        return value
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, float):
        return int(value) if value.is_integer() else value
    if isinstance(value, dict):
        return {str(k): _canonical(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_canonical(v) for v in value]
    return str(value)


def canonical_input_hash(value: object) -> str:
    """SHA-256 (hex) of the canonical JSON form of a tool input.

    Stored on a held call so the resume can tell that the input it is about to
    dispatch is the one a human was asked about.
    """
    text = json.dumps(
        _canonical(value), sort_keys=True, separators=(',', ':'), ensure_ascii=True,
    )
    return hashlib.sha256(b'orchestration-call\x00' + text.encode('utf-8')).hexdigest()


def build_escalation_call(
    *,
    tool_use_id: str,
    agent: str,
    tool_input: object,
    finding_id: str,
    reason: str,
) -> dict:
    """One escalated call held in an orchestration approval request.

    Identifies the call by its ``toolUseId`` and the hash of its input, never
    the input itself (the conversation on the row is the only copy).
    """
    return {
        'toolUseId': _bounded_str(tool_use_id, _MAX_NAME),
        'agent': _bounded_str(agent, _MAX_NAME),
        'inputHash': canonical_input_hash(tool_input),
        'findingId': _bounded_str(finding_id, _MAX_NAME),
        'reason': _bounded_str(reason, _MAX_REASON),
    }


def escalation_reason(calls: list[dict]) -> str:
    """The one-line reason an approver sees for a request holding ``calls``."""
    if not calls:
        return 'escalation'
    first = calls[0]
    tail = f" +{len(calls) - 1} more" if len(calls) > 1 else ''
    head = f"escalation:{first.get('reason', '')} agent={first.get('agent', '')}"
    # Cut the head, never the "+N more" tail.
    return head[: _MAX_REASON - len(tail)] + tail


def build_orchestration_escalation_request(
    *,
    calls: list[dict],
    requested_by: str,
    wait_seconds: int,
    org_id: str | None,
    app_id: str | None = None,
    approver_role: str = 'architect',
) -> dict:
    """Build the approval request of a parked supervisor orchestration.

    Same record shape as an execution's request (``build_approval_request``),
    ``scope`` ``'orchestration'``, ``expiresAt`` = now + ``wait_seconds``, and
    the held calls in ``metadata.calls``. ``wait_seconds`` is used as given:
    callers pass :func:`clamp_wait_seconds`.
    """
    metadata: dict = {
        'calls': list(calls),
        'approverRole': approver_role,
    }
    if app_id:
        metadata['appId'] = app_id
    expires_at = (datetime.now(timezone.utc) + timedelta(seconds=wait_seconds)).isoformat()
    return build_approval_request(
        request_type='escalation',
        reason=escalation_reason(calls),
        requested_by=requested_by,
        expires_at=expires_at,
        metadata=metadata,
        org_id=org_id,
        scope=ORCHESTRATION_SCOPE,
    )


def append_escalation_call(request: dict, call: dict) -> bool:
    """Add ``call`` to a request that is already parked.

    One request carries every held call of a turn. The token and the expiry are
    never regenerated. Returns True when the call is held afterwards (a repeat
    of a ``toolUseId`` already held counts), False when the request is full.
    """
    calls = request['metadata']['calls']
    if any(c.get('toolUseId') == call.get('toolUseId') for c in calls):
        return True
    if len(calls) >= MAX_PENDING_CALLS:
        return False
    calls.append(call)
    request['reason'] = escalation_reason(calls)
    return True


def sanitize_escalation_calls(raw: object) -> list[dict]:
    """Return the well-formed held calls of a request read back from the row.

    The request crosses DynamoDB and an EventBridge hop, so the receiver
    re-validates it: only the known fields are kept, strings are capped,
    ``inputHash`` must be 64 lowercase hex characters, duplicates by
    ``toolUseId`` keep the first, and the list is bounded.
    """
    if not isinstance(raw, list):
        return []
    out: list[dict] = []
    seen: set[str] = set()
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        tool_use_id = entry.get('toolUseId')
        agent = entry.get('agent')
        if (
            not isinstance(tool_use_id, str) or not tool_use_id
            or not isinstance(agent, str) or not agent
            or not _is_hex64(entry.get('inputHash'))
            or tool_use_id in seen
        ):
            continue
        seen.add(tool_use_id)
        out.append({
            'toolUseId': tool_use_id[:_MAX_NAME],
            'agent': agent[:_MAX_NAME],
            'inputHash': entry['inputHash'],
            'findingId': _bounded_str(entry.get('findingId'), _MAX_NAME),
            'reason': _bounded_str(entry.get('reason'), _MAX_REASON),
        })
        if len(out) >= MAX_PENDING_CALLS:
            break
    return out


def escalation_decision_finding_id(orchestration_id: str, tool_use_id: str, decision: str) -> str:
    """Deterministic ledger ``findingId`` of one call's escalation decision.

    Same tuple-hash convention as the record-approval finding in the
    supervisor: a redelivered decision rewrites the same write-once row.
    """
    return uuid.uuid5(
        uuid.NAMESPACE_URL,
        '|'.join([str(orchestration_id), str(tool_use_id), 'escalation_decision', str(decision)]),
    ).hex
