"""Approval policy evaluator (CIT-031).

Pure, deterministic decision logic for "which tool calls need a human, which
are pre-approved, and which are refused", per organisation.  No I/O, no
clock, no randomness; every function accepts hostile input and never raises.
Loading rows from DynamoDB lives in :mod:`approval_policy_store`; applying a
decision to a tool call lives in ``workerWrapper/approval_policy_gate.py``.

Policy row
----------
One row per (``orgId``, ``policyId``)::

    {
      orgId, policyId, version, enabled, priority (0..1000, lower first),
      selector: {
        agentId:   exact id | '*'
        toolName:  exact | trailing glob 'aws_s3_*' | '*'   (no regex)
        riskClass: 'low' | 'medium' | 'high' | 'critical' | '*'
        argMatch:  [{path: 'a.b' (<= 3 deep), op: eq|in|prefix|exists, value}]
      },
      action:         'require_approval' | 'auto_approve' | 'deny'
      cache:          'call' (default) | 'execution'
      timeoutSeconds: 60..604800 (optional)
      approverRole:   'architect' (default) | 'admin'
    }

An organisation default is a row whose selector is all wildcards.  There is
no platform-wide layer.

Resolution (order-independent)
------------------------------
1. Keep enabled rows of the caller's organisation whose selector matches.
2. The most specific selector wins.  Specificity compares, in this order:
   tool (exact, then glob by prefix length, then ``*``), exact agent, risk
   class, number of ``argMatch`` entries.
3. Ties: lower ``priority`` number, then ``deny`` > ``require_approval`` >
   ``auto_approve`` (safest wins), then ``policyId`` so the result never
   depends on input order.
4. No match: ``action == 'none'`` (today's behaviour, no policy layer).

A row that fails validation contributes nothing.  It can never become an
``auto_approve``: every enum is closed and there is no default action.

Tool names compare case-insensitively with ``-`` folded to ``_`` (the fold the
constitution gate applies to declared tools); over-matching is the safe side.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any, Iterable, Mapping

WILDCARD = '*'

ACTION_REQUIRE_APPROVAL = 'require_approval'
ACTION_AUTO_APPROVE = 'auto_approve'
ACTION_DENY = 'deny'
ACTION_NONE = 'none'
ACTIONS = (ACTION_REQUIRE_APPROVAL, ACTION_AUTO_APPROVE, ACTION_DENY)

RISK_CLASSES = ('low', 'medium', 'high', 'critical')
CACHE_SCOPES = ('call', 'execution')
APPROVER_ROLES = ('architect', 'admin')
ARG_OPS = ('eq', 'in', 'prefix', 'exists')

MIN_TIMEOUT_SECONDS = 60
MAX_TIMEOUT_SECONDS = 604800
MAX_PRIORITY = 1000
MAX_ARG_MATCHES = 5
MAX_ARG_PATH_DEPTH = 3
MAX_IN_VALUES = 50
MAX_STRING = 1024

# Lower rank = safer = wins a tie.
_ACTION_RANK = {ACTION_DENY: 0, ACTION_REQUIRE_APPROVAL: 1, ACTION_AUTO_APPROVE: 2}

_POLICY_ID = re.compile(r'^[A-Za-z0-9_.:\-]{1,128}$')
_TOOL_PATTERN = re.compile(r'^(\*|[A-Za-z0-9_.:\-]+\*?)$')
_PATH_SEGMENT = re.compile(r'^[A-Za-z0-9_\-]{1,64}$')
_MAX_AGENT_ID = 256


# ---------------------------------------------------------------------------
# Interim tool risk classes (D3, decision d13e33a0)
# ---------------------------------------------------------------------------
# INTERIM. No risk data exists on tool configs or registry records today, so
# risk classes come from this module constant until a stored per-tool or
# per-org source replaces it.  Keys are tool names (exact, or a trailing glob
# 'prefix*') compared with the same fold as the selector.  Categories are the
# free-form ``ToolConfig.categories`` strings; the highest class among a
# tool's categories applies when no name entry does.  An unknown tool has no
# class (``None``), so only rows with ``riskClass: '*'`` match it.  Extend by
# editing these constants; do not read from them anywhere else.
INTERIM_TOOL_RISK_CLASSES: Mapping[str, str] = {
    'calculator': 'low',
    'current_time': 'low',
    'escalate': 'low',
    'file_read': 'low',
    'retrieve': 'low',
    'http_request': 'medium',
    'file_write': 'high',
    'editor': 'high',
    'use_aws': 'high',
    'python_repl': 'critical',
    'shell': 'critical',
    'delete_*': 'high',
    'drop_*': 'high',
    'terminate_*': 'high',
}

INTERIM_CATEGORY_RISK_CLASSES: Mapping[str, str] = {
    'read': 'low',
    'search': 'low',
    'query': 'low',
    'analytics': 'low',
    'write': 'medium',
    'create': 'medium',
    'update': 'medium',
    'notify': 'medium',
    'messaging': 'medium',
    'delete': 'high',
    'deploy': 'high',
    'admin': 'high',
    'code_execution': 'critical',
    'iam': 'critical',
    'payment': 'critical',
    'financial': 'critical',
}

_RISK_ORDER = {name: i for i, name in enumerate(RISK_CLASSES)}


def fold_name(name: Any) -> str:
    """Case- and hyphen-insensitive form of a tool name or category."""
    return name.strip().lower().replace('-', '_') if isinstance(name, str) else ''


def _glob_prefix(pattern: str) -> str | None:
    """Prefix of a trailing-glob pattern, or None for an exact pattern."""
    return pattern[:-1] if pattern.endswith('*') else None


def resolve_risk_class(
    tool_name: Any,
    categories: Iterable[Any] | None = None,
    *,
    tool_map: Mapping[str, str] | None = None,
    category_map: Mapping[str, str] | None = None,
) -> str | None:
    """Risk class of a tool, or None when nothing maps it (interim, see above)."""
    try:
        name = fold_name(tool_name)
        if not name:
            return None
        table = INTERIM_TOOL_RISK_CLASSES if tool_map is None else tool_map
        folded = {fold_name(k): v for k, v in table.items() if isinstance(k, str)}
        exact = folded.get(name)
        if exact in _RISK_ORDER:
            return exact
        best_len = -1
        best: str | None = None
        for pattern, risk in folded.items():
            prefix = _glob_prefix(pattern)
            if (
                prefix
                and risk in _RISK_ORDER
                and name.startswith(prefix)
                and len(prefix) > best_len
            ):
                best_len, best = len(prefix), risk
        if best is not None:
            return best
        cats = INTERIM_CATEGORY_RISK_CLASSES if category_map is None else category_map
        found = [
            cats[fold_name(c)]
            for c in (categories or ())
            if fold_name(c) in cats and cats[fold_name(c)] in _RISK_ORDER
        ]
        return max(found, key=_RISK_ORDER.__getitem__) if found else None
    except Exception:  # noqa: BLE001 — a lookup problem means "unknown", never a crash
        return None


# ---------------------------------------------------------------------------
# Data model
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class ArgMatch:
    path: tuple[str, ...]
    op: str
    value: Any


@dataclass(frozen=True)
class Selector:
    agent_id: str = WILDCARD
    tool_name: str = WILDCARD
    risk_class: str = WILDCARD
    arg_match: tuple[ArgMatch, ...] = ()


@dataclass(frozen=True)
class ApprovalPolicy:
    org_id: str
    policy_id: str
    version: int
    enabled: bool
    priority: int
    selector: Selector
    action: str
    cache: str = 'call'
    timeout_seconds: int | None = None
    approver_role: str = 'architect'
    description: str = ''


@dataclass(frozen=True)
class PolicyContext:
    """What the evaluator needs to know about one tool call."""

    agent_id: str
    tool_name: str
    risk_class: str | None = None
    args: Any = None
    org_id: str = ''


@dataclass(frozen=True)
class PolicyDecision:
    action: str = ACTION_NONE
    policy_id: str = ''
    policy_version: int = 0
    cache: str = 'call'
    timeout_seconds: int | None = None
    approver_role: str = 'architect'
    risk_class: str | None = None
    specificity: tuple = field(default_factory=tuple)


# ---------------------------------------------------------------------------
# Parsing
# ---------------------------------------------------------------------------
def _as_int(value: Any) -> int | None:
    """An int from an int or an integral Decimal (DynamoDB), never a bool."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, Decimal) and value == value.to_integral_value():
        return int(value)
    return None


def _as_scalar(value: Any) -> Any:
    """A str, bool, int or float from a JSON/DynamoDB scalar, else the sentinel."""
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value if len(value) <= MAX_STRING else _BAD
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else _BAD
    if isinstance(value, Decimal):
        if not value.is_finite():
            return _BAD
        return int(value) if value == value.to_integral_value() else float(value)
    return _BAD


_BAD = object()


def _parse_arg_match(raw: Any) -> tuple[ArgMatch, ...] | None:
    if raw is None:
        return ()
    if not isinstance(raw, (list, tuple)) or len(raw) > MAX_ARG_MATCHES:
        return None
    out: list[ArgMatch] = []
    for entry in raw:
        if not isinstance(entry, Mapping):
            return None
        path_raw, op, value = entry.get('path'), entry.get('op'), entry.get('value')
        if not isinstance(path_raw, str) or op not in ARG_OPS:
            return None
        path = tuple(path_raw.split('.'))
        if len(path) > MAX_ARG_PATH_DEPTH or not all(
            _PATH_SEGMENT.match(s) for s in path
        ):
            return None
        if op == 'eq':
            value = _as_scalar(value)
            if value is _BAD:
                return None
        elif op == 'in':
            if (
                not isinstance(value, (list, tuple))
                or not 1 <= len(value) <= MAX_IN_VALUES
            ):
                return None
            members = tuple(_as_scalar(v) for v in value)
            if any(m is _BAD for m in members):
                return None
            value = members
        elif op == 'prefix':
            if not isinstance(value, str) or not 1 <= len(value) <= MAX_STRING:
                return None
        else:  # exists
            if not isinstance(value, bool):
                return None
        out.append(ArgMatch(path=path, op=op, value=value))
    return tuple(out)


def _selector_text(raw: Any, key: str) -> str | None:
    value = raw.get(key, WILDCARD) if isinstance(raw, Mapping) else None
    return value if isinstance(value, str) else None


def parse_policy(row: Any) -> ApprovalPolicy | None:
    """Validate one stored row; None when it is malformed.  Never raises."""
    try:
        return _parse_policy(row)
    except Exception:  # noqa: BLE001 — hostile input is a rejected row, not a crash
        return None


def _parse_policy(row: Any) -> ApprovalPolicy | None:
    if not isinstance(row, Mapping):
        return None
    org_id, policy_id = row.get('orgId'), row.get('policyId')
    if not isinstance(org_id, str) or not org_id or len(org_id) > 256:
        return None
    if not isinstance(policy_id, str) or not _POLICY_ID.match(policy_id):
        return None
    version = _as_int(row.get('version', 1))
    if version is None or version < 1:
        return None
    enabled = row.get('enabled', True)
    if not isinstance(enabled, bool):
        return None
    priority = _as_int(row.get('priority', 500))
    if priority is None or not 0 <= priority <= MAX_PRIORITY:
        return None
    action = row.get('action')
    if action not in ACTIONS:
        return None
    cache = row.get('cache', 'call')
    if cache not in CACHE_SCOPES:
        return None
    approver_role = row.get('approverRole', 'architect')
    if approver_role not in APPROVER_ROLES:
        return None
    timeout_raw = row.get('timeoutSeconds')
    timeout = None
    if timeout_raw is not None:
        timeout = _as_int(timeout_raw)
        if timeout is None or not MIN_TIMEOUT_SECONDS <= timeout <= MAX_TIMEOUT_SECONDS:
            return None
    description = row.get('description', '')
    if not isinstance(description, str) or len(description) > 500:
        return None

    raw_selector = row.get('selector')
    if not isinstance(raw_selector, Mapping):
        return None
    agent_id = _selector_text(raw_selector, 'agentId')
    tool_name = _selector_text(raw_selector, 'toolName')
    risk_class = _selector_text(raw_selector, 'riskClass')
    if (
        agent_id is None
        or not agent_id
        or len(agent_id) > _MAX_AGENT_ID
        or not agent_id.isprintable()
    ):
        return None
    if tool_name is None or not _TOOL_PATTERN.match(tool_name):
        return None
    if risk_class is None or (
        risk_class != WILDCARD and risk_class not in RISK_CLASSES
    ):
        return None
    arg_match = _parse_arg_match(raw_selector.get('argMatch'))
    if arg_match is None:
        return None

    return ApprovalPolicy(
        org_id=org_id,
        policy_id=policy_id,
        version=version,
        enabled=enabled,
        priority=priority,
        selector=Selector(
            agent_id=agent_id,
            tool_name=tool_name,
            risk_class=risk_class,
            arg_match=arg_match,
        ),
        action=action,
        cache=cache,
        timeout_seconds=timeout,
        approver_role=approver_role,
        description=description,
    )


def parse_policies(rows: Any) -> tuple[list[ApprovalPolicy], int]:
    """Parse many rows: ``(valid policies, number of rejected rows)``."""
    if not isinstance(rows, (list, tuple)):
        return [], 0
    parsed: list[ApprovalPolicy] = []
    rejected = 0
    for raw in rows:
        policy = parse_policy(raw)
        if policy is None:
            rejected += 1
        else:
            parsed.append(policy)
    return parsed, rejected


def policy_to_dict(policy: ApprovalPolicy) -> dict:
    """Plain JSON-compatible form of a policy (what the snapshot stores)."""
    selector: dict[str, Any] = {
        'agentId': policy.selector.agent_id,
        'toolName': policy.selector.tool_name,
        'riskClass': policy.selector.risk_class,
    }
    if policy.selector.arg_match:
        selector['argMatch'] = [
            {
                'path': '.'.join(m.path),
                'op': m.op,
                'value': list(m.value) if m.op == 'in' else m.value,
            }
            for m in policy.selector.arg_match
        ]
    out: dict[str, Any] = {
        'orgId': policy.org_id,
        'policyId': policy.policy_id,
        'version': policy.version,
        'enabled': policy.enabled,
        'priority': policy.priority,
        'selector': selector,
        'action': policy.action,
        'cache': policy.cache,
        'approverRole': policy.approver_role,
        'description': policy.description,
    }
    if policy.timeout_seconds is not None:
        out['timeoutSeconds'] = policy.timeout_seconds
    return out


def narrow_rows_for_agent(
    rows: Any, agent_id: str, org_id: str | None
) -> Any:
    """The stored rows an agent's own gate can match, in the form the gate reads.

    The agent's own code can read the governance snapshot, so it must not hold
    another agent's policies or free text it never reads (CIT-679).  A row
    stays when ``evaluate_approval_policy`` could pick it for a call by
    ``agent_id``: its selector names that agent or ``*`` and its organisation is
    empty or the caller's (when the caller has one).  The tool, risk class and
    arguments belong to a future call, so they never exclude a row.  A row that
    ``parse_policy`` rejects is dropped: the gate rejects it too and it can
    neither deny nor require approval.  Kept rows are rewritten with
    :func:`policy_to_dict` minus ``description``, which no decision reads.

    Anything that is not a list is returned unchanged, because the gate treats
    that as "unreadable" and that must not change.
    """
    if not isinstance(rows, list):
        return rows
    kept: list[dict] = []
    for raw in rows:
        policy = parse_policy(raw)
        if policy is None:
            continue
        if policy.selector.agent_id not in (WILDCARD, agent_id):
            continue
        if org_id and policy.org_id and policy.org_id != org_id:
            continue
        row = policy_to_dict(policy)
        del row['description']
        kept.append(row)
    return kept


# ---------------------------------------------------------------------------
# Matching and resolution
# ---------------------------------------------------------------------------
def _tool_matches(pattern: str, tool_name: str) -> bool:
    if pattern == WILDCARD:
        return True
    name, pat = fold_name(tool_name), fold_name(pattern)
    prefix = _glob_prefix(pat)
    return name.startswith(prefix) if prefix is not None else name == pat


def _scalar_equal(a: Any, b: Any) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    num = (int, float, Decimal)
    if isinstance(a, num) and isinstance(b, num):
        return a == b
    return isinstance(a, str) and isinstance(b, str) and a == b


_MISSING = object()


def _lookup(args: Any, path: tuple[str, ...]) -> Any:
    cur = args
    for segment in path:
        if not isinstance(cur, Mapping) or segment not in cur:
            return _MISSING
        cur = cur[segment]
    return cur


def _arg_matches(match: ArgMatch, args: Any) -> bool:
    found = _lookup(args, match.path)
    if match.op == 'exists':
        return (found is not _MISSING) == match.value
    if found is _MISSING:
        return False
    if match.op == 'eq':
        return _scalar_equal(found, match.value)
    if match.op == 'in':
        return any(_scalar_equal(found, member) for member in match.value)
    return isinstance(found, str) and found.startswith(match.value)  # prefix


def selector_matches(selector: Selector, context: PolicyContext) -> bool:
    """Whether a selector covers a call.  Never raises."""
    try:
        if selector.agent_id != WILDCARD and selector.agent_id != context.agent_id:
            return False
        if (
            selector.risk_class != WILDCARD
            and selector.risk_class != context.risk_class
        ):
            return False
        if not _tool_matches(selector.tool_name, context.tool_name):
            return False
        return all(_arg_matches(m, context.args) for m in selector.arg_match)
    except Exception:  # noqa: BLE001 — an unmatchable call never matches
        return False


def specificity(selector: Selector) -> tuple[int, int, int, int, int]:
    """Orderable specificity: bigger is more specific."""
    prefix = _glob_prefix(selector.tool_name)
    if selector.tool_name == WILDCARD:
        tool_rank, glob_len = 0, 0
    elif prefix is None:
        tool_rank, glob_len = 2, 0
    else:
        tool_rank, glob_len = 1, len(prefix)
    return (
        tool_rank,
        glob_len,
        0 if selector.agent_id == WILDCARD else 1,
        0 if selector.risk_class == WILDCARD else 1,
        len(selector.arg_match),
    )


def _order_key(policy: ApprovalPolicy) -> tuple:
    return (
        tuple(-n for n in specificity(policy.selector)),
        policy.priority,
        _ACTION_RANK[policy.action],
        policy.policy_id,
    )


def evaluate_approval_policy(
    policies: Iterable[ApprovalPolicy],
    context: PolicyContext,
) -> PolicyDecision:
    """Resolve the decision for one tool call.  Pure and order-independent.

    Parsed policies are well-formed by construction and ``selector_matches``
    does not raise, so this does not either.  A caller that still hits an
    exception must treat it as "could not evaluate" and fail closed; this
    function never turns an error into ``none``.
    """
    candidates = [
        p
        for p in policies
        if p.enabled
        and (not context.org_id or not p.org_id or p.org_id == context.org_id)
        and selector_matches(p.selector, context)
    ]
    if not candidates:
        return PolicyDecision(risk_class=context.risk_class)
    winner = min(candidates, key=_order_key)
    return PolicyDecision(
        action=winner.action,
        policy_id=winner.policy_id,
        policy_version=winner.version,
        cache=winner.cache,
        timeout_seconds=winner.timeout_seconds,
        approver_role=winner.approver_role,
        risk_class=context.risk_class,
        specificity=specificity(winner.selector),
    )
