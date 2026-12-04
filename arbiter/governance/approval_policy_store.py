"""Loader for the per-organisation approval policy table (CIT-031).

The worker parent reads the caller's organisation rows with its own role and
hands them to the credential-less agent subprocess in the governance snapshot
(``constitution_gate.prepare_governance_snapshot``).  Rows come back as plain
JSON-compatible dicts (``approval_policy.policy_to_dict``): no Decimals and no
class instances cross the pickle boundary.

``APPROVAL_POLICIES_TABLE`` unset means the policy phase is skipped
(:func:`load_org_policies` returns ``None``), exactly the behaviour before the
feature.  A set table that cannot be read raises
:class:`ApprovalPolicyLoadError`; the caller decides how to fail (the gate
refuses under ``strict``).

A policy edit takes effect on the next dispatch after the per-org cache
(:data:`CACHE_TTL_SECONDS`) expires, in a warm worker container.  This
includes edits that loosen a policy.
"""

from __future__ import annotations

import logging
import os
import time
from typing import Any

import boto3
from boto3.dynamodb.conditions import Key

try:
    from .approval_policy import parse_policies, policy_to_dict
except ImportError:  # pragma: no cover — imported as a top-level module in a bundle
    from approval_policy import parse_policies, policy_to_dict  # type: ignore[no-redef]

logger = logging.getLogger(__name__)

TABLE_ENV = 'APPROVAL_POLICIES_TABLE'
CACHE_TTL_SECONDS = 60.0
MAX_POLICIES_PER_ORG = 1000
_MAX_PAGES = 50

# org id -> (loaded_at, rows).  Successful loads only.
_cache: dict[str, tuple[float, list[dict]]] = {}


class ApprovalPolicyLoadError(RuntimeError):
    """The policy table is configured but could not be read in full."""


def _now() -> float:
    return time.time()


def _get_dynamodb_resource() -> Any:
    """Boto3 DynamoDB resource, built on demand (never at import time)."""
    return boto3.resource('dynamodb')


def policies_table_name() -> str | None:
    name = (os.environ.get(TABLE_ENV) or '').strip()
    return name or None


def policies_enabled() -> bool:
    """True when the policy table is configured for this process."""
    return policies_table_name() is not None


def reset_cache_for_test() -> None:
    _cache.clear()


def load_org_policies(
    org_id: str | None, *, force_reload: bool = False
) -> list[dict] | None:
    """Rows of one organisation, or ``None`` when the phase is not configured.

    An empty or missing ``org_id`` has no policies (``[]``).  Malformed rows
    are dropped and counted in the log.  Raises
    :class:`ApprovalPolicyLoadError` on any read failure and when the org has
    more than :data:`MAX_POLICIES_PER_ORG` rows, since a truncated rule set
    could silently drop a ``deny``.
    """
    table_name = policies_table_name()
    if table_name is None:
        return None
    if not org_id:
        return []
    now = _now()
    cached = _cache.get(org_id)
    if cached is not None and not force_reload and now - cached[0] < CACHE_TTL_SECONDS:
        return list(cached[1])

    try:
        table = _get_dynamodb_resource().Table(table_name)
        raw: list[dict] = []
        kwargs: dict[str, Any] = {
            'KeyConditionExpression': Key('orgId').eq(org_id),
            'ConsistentRead': True,
        }
        for _ in range(_MAX_PAGES):
            page = table.query(**kwargs)
            raw.extend(page.get('Items') or [])
            if len(raw) > MAX_POLICIES_PER_ORG:
                raise ApprovalPolicyLoadError(
                    f'organisation has more than {MAX_POLICIES_PER_ORG} approval policies'
                )
            last_key = page.get('LastEvaluatedKey')
            if not isinstance(last_key, dict) or not last_key:
                break
            kwargs['ExclusiveStartKey'] = last_key
        else:
            raise ApprovalPolicyLoadError('approval policy query did not terminate')
    except ApprovalPolicyLoadError:
        raise
    except Exception as exc:  # noqa: BLE001 — any read failure is "unreadable"
        raise ApprovalPolicyLoadError(f'approval policies unreadable: {exc}') from exc

    parsed, rejected = parse_policies(raw)
    if rejected:
        logger.error(
            'approval policy rows rejected as malformed org=%s rejected=%d',
            org_id,
            rejected,
        )
    rows = [policy_to_dict(p) for p in parsed]
    _cache[org_id] = (now, rows)
    return list(rows)
