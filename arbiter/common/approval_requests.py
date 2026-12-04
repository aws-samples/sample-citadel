"""Approval-request helpers for the execution pause/resume engine (CIT-030).

Pure functions and constants for building, validating, and querying
approval-request records persisted as additive DynamoDB attributes on the
execution row.  No AWS calls — all I/O is the caller's responsibility.
"""
from __future__ import annotations

import hashlib
import re
import secrets
from datetime import datetime, timezone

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
