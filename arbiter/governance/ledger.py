"""
Governance ledger — write-once legibility records (US-ARB-004).

Every ``GovernanceFinding`` produced by the arbitration engine is written to
DynamoDB immediately after evaluation. The ledger is write-once: never
updated, never deleted (TTL-managed retention, ``retention.ledger_retention_days()``,
365 days unless the environment sets ``LEDGER_RETENTION_DAYS``, CIT-649;
``arbiter/ledgerExport`` keeps a copy beyond that, CIT-569).

Fail-closed contract (Article 3 of the framework): if the ledger write fails
for *any* reason — throttling, network, permission, missing env var — the
caller MUST treat the underlying governance decision as ``DENY``. A
successful PERMIT without a successful ledger write is not allowed. To
guarantee this at the code level, every failure path in this module raises
``LedgerWriteError``; no exception is swallowed.

Ported from the Agentic Fabric reference (``src/governance/ledger.py``) with
Citadel-specific adaptations:

* boto3 resource is constructed lazily (QB-013-1) rather than at import time,
  so tests can patch ``boto3.resource`` before the first call and the module
  does not trigger AWS credential discovery on import.
* TTL is derived from ``time.time()`` at write-time rather than from the
  finding's own timestamp, so retention is counted from the moment the record
  was *persisted*, independent of any clock drift on the producing agent.
* Enum / datetime / Decimal normalisation is centralised in
  ``_normalize_value`` so dataclass fields of any supported type flatten to a
  DDB-safe scalar. ``None`` values are stripped because DDB rejects them for
  type S/N attributes.
"""

from __future__ import annotations

import dataclasses
import datetime
import decimal
import logging
import os
import time
from enum import Enum
from typing import Any

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from .models import GovernanceFinding
from .retention import ledger_retention_days

try:
    # Shared marshalling boundary (finding 96d24639). Deployed at
    # /opt/python/common via ArbiterCatalogLayer; resolves from the arbiter
    # root under pytest. Imported at module top (this package is layer-staged,
    # not a single-file agent, so a top-level import is safe here).
    from common.ddb_marshalling import marshal_ddb_item, FloatMarshallingError
except ImportError:  # pragma: no cover — defensive: relative-package fallback
    from ..common.ddb_marshalling import marshal_ddb_item, FloatMarshallingError

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Public exception
# ---------------------------------------------------------------------------


class LedgerWriteError(Exception):
    """Raised when the ledger write fails.

    Callers MUST treat a ``LedgerWriteError`` as a governance DENY: the
    legibility record was not produced, therefore the underlying decision
    cannot be honoured (fail-closed per Article 3).
    """


# ---------------------------------------------------------------------------
# Lazy DDB resource accessor (QB-013-1: do NOT construct at import time)
# ---------------------------------------------------------------------------


_ddb_resource: Any = None


def _get_dynamodb_resource() -> Any:
    """Return a boto3 DynamoDB resource, constructed on demand and cached.

    Constructing the resource lazily lets tests patch ``boto3.resource``
    before this function is first called, and avoids triggering AWS
    credential discovery at import time.
    """
    global _ddb_resource
    if _ddb_resource is None:
        _ddb_resource = boto3.resource("dynamodb")
    return _ddb_resource


# ---------------------------------------------------------------------------
# Serialisation helpers
# ---------------------------------------------------------------------------


def _normalize_value(value: Any) -> Any:
    """Normalise a Python value to a DynamoDB-safe representation.

    * ``Enum`` → ``.value``
    * ``datetime`` → ISO-8601 string
    * ``Decimal`` → preserved (DDB accepts Decimal directly)
    * ``float`` / ``int`` / ``bool`` / ``str`` → as-is
    * ``dict`` → recursively normalised, ``None`` children stripped
    * ``list`` / ``tuple`` → recursively normalised, ``None`` children stripped
    * ``None`` → returned as-is; callers are responsible for stripping it
      before writing to DDB.

    Anything else is coerced to ``str`` so the ledger write cannot fail on an
    unexpected field type — losing fidelity is preferable to losing the
    audit record.
    """
    if value is None:
        return None
    if isinstance(value, Enum):
        return value.value
    if isinstance(value, bool):  # bool is a subclass of int — check first
        return value
    if isinstance(value, (int, float, str, decimal.Decimal)):
        return value
    if isinstance(value, datetime.datetime):
        return value.isoformat()
    if isinstance(value, dict):
        return {k: _normalize_value(v) for k, v in value.items() if v is not None}
    if isinstance(value, (list, tuple)):
        return [_normalize_value(v) for v in value if v is not None]
    return str(value)


def _serialize_finding(finding: GovernanceFinding) -> dict[str, Any]:
    """Flatten a ``GovernanceFinding`` dataclass into a DDB item.

    Dataclass field names are used as-is for every attribute EXCEPT
    ``finding_id`` / ``workflow_id``, which are unified to their camelCase
    forms only (decision 2dd461f6, slice 1: attribute-naming unification
    across the governance ledger). Historically this method dual-wrote
    both ``finding_id``/``workflow_id`` (snake_case, straight off
    ``dataclasses.asdict``) AND ``findingId``/``workflowId`` (camelCase
    aliases) — every downstream reader across both languages already only
    reads the camelCase forms for these two fields (they are also the
    table's own key-schema attributes), so the snake_case duplicates were
    pure write-time baggage with no reader. They are dropped here; the
    three attributes that participate in the table's key schema / GSI are
    emitted ONLY in camelCase form:

    * ``findingId``  — table HASH key (write-once condition target)
    * ``workflowId`` — ``workflow-index`` GSI HASH key
    * ``timestamp``  — ``workflow-index`` GSI RANGE key (NUMBER)

    Every OTHER dataclass field (``requesting_agent``, ``target_agent``,
    ``reason``, ``decided_by``-equivalents, ``scope_evaluated``, etc.) is
    intentionally left in its existing snake_case form — unifying those is
    out of scope for this slice (decision 2dd461f6 scopes slice 1 to the
    org attribute plus findingId/workflowId only).

    ``None`` values are stripped because DDB rejects ``None`` for type S / N.
    """
    raw = dataclasses.asdict(finding)
    item: dict[str, Any] = {}
    for key, value in raw.items():
        if key in ("finding_id", "workflow_id"):
            # Unified to camelCase only — see docstring above. Skipped here
            # (rather than written then deleted) so a future dataclass
            # field rename can't silently resurrect the snake_case
            # duplicate through this loop.
            continue
        normalised = _normalize_value(value)
        if normalised is None:
            continue
        item[key] = normalised

    # Key-schema aliases. These MUST always be present on the written item:
    # findingId is the table HASH and the write-once condition target;
    # workflowId / timestamp are the workflow-index GSI keys. These are now
    # the ONLY form in which finding_id/workflow_id appear on the item
    # (decision 2dd461f6, slice 1) — see docstring above.
    item["findingId"] = finding.finding_id
    item["workflowId"] = finding.workflow_id
    item["timestamp"] = float(finding.timestamp)

    # Optional camelCase alias for the stamped X-Ray trace id (decision<->
    # runtime trace linking). Emitted ONLY when present so an unstamped
    # write (trace_id is None — no active trace context at write time) is
    # byte-identical to the pre-linking serialization: the top-level loop
    # above already stripped the None-valued `trace_id` dataclass field,
    # and we do not add `traceId` in that case either.
    if finding.trace_id is not None:
        item["traceId"] = finding.trace_id

    # Optional camelCase alias for the server-minted run_id (Pass 1,
    # decision f1cbd5ef). Same byte-identical-when-absent discipline as
    # traceId immediately above: emitted ONLY when finding.run_id is not
    # None. The best-effort stamp in governed_process_agent_call can NEVER
    # gate this fail-closed write — an absent run_id here simply means the
    # stamp found nothing on the orchestration dict, not a write failure.
    if finding.run_id is not None:
        item["runId"] = finding.run_id

    # Optional camelCase alias for the CIT-102 Pass B eval-run correlation
    # id. Same byte-identical-when-absent discipline as traceId/runId
    # immediately above: emitted ONLY when finding.eval_run_id is not
    # None. The top-level loop already stripped the None-valued
    # `eval_run_id` dataclass field, so a non-eval finding (the vast
    # majority) writes an item with neither `eval_run_id` nor `evalRunId`
    # — byte-identical to the pre-CIT-102 shape.
    if finding.eval_run_id is not None:
        item["evalRunId"] = finding.eval_run_id

    # Optional camelCase alias for the Governance ledger SLICE 2 org
    # stamp. Same byte-identical-when-absent discipline as traceId/runId/
    # evalRunId immediately above: emitted ONLY when finding.org_id is not
    # None. The top-level loop already stripped the None-valued `org_id`
    # dataclass field, so a finding with no tenant context available at
    # its write site (a platform-internal finding — see per-site
    # enumeration in the slice-2 write sites) writes an item with neither
    # `org_id` nor `orgId` — byte-identical to the pre-org-stamping shape,
    # and such rows remain admin-only by construction (decision 2dd461f6's
    # legacy-row ruling), never defaulted to a placeholder org.
    if finding.org_id is not None:
        item["orgId"] = finding.org_id
    return item


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def write_finding(
    finding: GovernanceFinding, *, ttl_days: int | None = None
) -> None:
    """Write-once record of a governance finding to the ledger.

    Enforces write-once semantics with
    ``ConditionExpression='attribute_not_exists(findingId)'`` — a duplicate
    ``finding_id`` is rejected by DDB as ``ConditionalCheckFailedException``
    and re-raised here as :class:`LedgerWriteError`.

    Sets ``ttl = time.time() + ttl_days * 86400`` seconds. ``ttl_days``
    defaults to ``retention.ledger_retention_days()``: the ``LEDGER_RETENTION_DAYS``
    setting of the environment, 365 when it is absent (it was 90 before
    CIT-569, shorter than a regulated tenant's audit trail needs).

    Reads the table name from the ``GOVERNANCE_LEDGER_TABLE`` environment
    variable. If it is unset, raises :class:`LedgerWriteError` immediately
    without attempting any network I/O (fail-closed).

    Any other exception from the underlying ``boto3`` call — ``ClientError``,
    ``BotoCoreError``, ``TypeError`` from a malformed item, etc. — is wrapped
    and re-raised as :class:`LedgerWriteError`. Callers MUST treat the wrap
    as a DENY.
    """
    table_name = os.environ.get("GOVERNANCE_LEDGER_TABLE")
    if not table_name:
        # Fail-closed: no table configured means no legibility record can
        # be produced, so the caller's decision cannot be honoured.
        raise LedgerWriteError(
            "GOVERNANCE_LEDGER_TABLE not configured — cannot produce "
            "legibility record (fail-closed)"
        )

    try:
        item = _serialize_finding(finding)
        # ttl as INT epoch seconds — DynamoDB TTL requires an integer attribute
        # (a float ttl is exactly what boto3 rejects). Retention counted from
        # persist time (``ledger_retention_days()`` unless overridden).
        days = ledger_retention_days() if ttl_days is None else ttl_days
        item["ttl"] = int(time.time()) + (days * 86400)
        # Single marshalling boundary (finding 96d24639): normalize every float
        # in the item (integral → int, fractional → Decimal, non-finite →
        # reject) so a native float — e.g. the fractional epoch ``timestamp``
        # GSI key, or any future float-valued field — can never silently reach
        # DynamoDB and either crash the write or (worse) be swallowed into a
        # row that never lands. This is the SAME boundary the smoke tool and
        # the tool-execution ledger route through.
        item = marshal_ddb_item(item)
    except FloatMarshallingError as exc:
        raise LedgerWriteError(
            f"GovernanceFinding {finding.finding_id!r} carries an "
            f"unrepresentable float: {exc}"
        ) from exc
    except Exception as exc:  # pragma: no cover — defensive, asdict is total
        raise LedgerWriteError(
            f"Failed to serialise GovernanceFinding {finding.finding_id!r}: {exc}"
        ) from exc

    try:
        table = _get_dynamodb_resource().Table(table_name)
        table.put_item(
            Item=item,
            ConditionExpression="attribute_not_exists(findingId)",
        )
    except ClientError as exc:
        code = exc.response.get("Error", {}).get("Code", "Unknown")
        raise LedgerWriteError(
            f"DDB put_item failed ({code}) for finding "
            f"{finding.finding_id!r}: {exc}"
        ) from exc
    except BotoCoreError as exc:
        raise LedgerWriteError(
            f"boto3 transport error writing finding "
            f"{finding.finding_id!r}: {exc}"
        ) from exc
    except Exception as exc:
        # Catch-all: never let an unexpected exception bypass the
        # fail-closed contract by being raised as something other than
        # LedgerWriteError.
        raise LedgerWriteError(
            f"Unexpected error writing finding "
            f"{finding.finding_id!r}: {exc}"
        ) from exc


def __reset_ledger_client_for_test() -> None:
    """Clear the cached boto3 resource.

    Test-only helper. Safe to call from production code — the next
    ``write_finding`` call will simply rebuild the resource.
    """
    global _ddb_resource
    _ddb_resource = None
