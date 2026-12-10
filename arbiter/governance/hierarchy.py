"""
Constitutional hierarchy loader (US-ARB-003).

Loads the four governance config tables (authority units, composition
contracts, case law, constitutional layers) from DynamoDB and caches the
result in-process for ``CACHE_TTL_SECONDS``. Applies the D2 app-scoped
filter on authority units in Python after the scan (filter expressions are
intentionally not used — the in-memory filter is clearer and Scan-with-filter
is no cheaper on read capacity).

Ported from the Agentic Fabric reference with Citadel-specific adaptations:

* boto3 resource is constructed lazily (QB-013-1) rather than at import time,
  so tests can patch ``boto3.resource`` before the first call.
* Cache is keyed by ``(registry_id, effective_enforcement_mode)``, with
  ``registry_id`` ``'__ALL__'`` when no filter is supplied, because different
  callers may legitimately request different scopes of the authority graph
  and the loaders behave differently per mode (CIT-217 slice 2).
* Missing table env vars produce a logged warning, a ``GovernancePolicyInvalid``
  count (``Kind=table``) and an empty list for that domain, so the loader
  stays callable in partially-provisioned environments (AC 4). Under strict
  the state also carries a refusal layer per unset table, which denies every
  dispatch (CIT-576).
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
from datetime import datetime, timezone
from dataclasses import dataclass, field, replace
from typing import Any, Callable

import boto3

from common.dynamo_pagination import collect_items

from .grandfathering import (
    CUTOFF_MISSING,
    CUTOFF_REQUIRED_MODES,
    EFFECTIVE_AT_UNRESOLVED,
    is_cutoff_missing,
)
from .models import (
    ArbitrationDecision,
    AuthorityScope,
    AuthorityUnit,
    CaseLawEntry,
    CompositionContract,
    ConflictResolution,
    ConstitutionalLayer,
)
from .policy_validation import (
    FAIL_CLOSED_KEY,
    INERT_CONTRACT_CODES,
    UNKNOWN_PATTERN_KEY,
    parse_expiry,
    problem_code,
    validate_contract,
    validate_case_law,
    validate_layer_rules,
    validate_rule,
    validate_unit_row,
)

logger = logging.getLogger(__name__)


CACHE_TTL_SECONDS = 300
_GLOBAL_REGISTRY_ID = "*GLOBAL*"
_CACHE_KEY_ALL = "__ALL__"

# Enforcement-mode cache is independent of the four-table state cache above
# (different TTL, different backing store — SSM vs DynamoDB) but is exposed
# through the same ``GovernanceState`` snapshot for a single call site.
_MODE_CACHE_TTL_SECONDS = 300
_VALID_ENFORCEMENT_MODES = ("permissive", "shadow", "strict")
# Fail closed: when the mode cannot be resolved (and no last-known-good value
# exists) the resolver returns 'strict', never a weaker mode.
_DEFAULT_ENFORCEMENT_MODE = "strict"

# After a failed SSM read, do not cache the failure for the success TTL:
# retry after this many seconds, serving the last-known-good value (or
# 'strict' when there is none) in the meantime.
_MODE_FAILURE_RETRY_TTL_SECONDS = 30

# Maps env name to (mode, loaded_at). Holds ONLY successfully read values,
# so an entry is always a last-known-good value, even once it has expired.
_mode_cache: dict[str, tuple[str, float]] = {}

# Maps env name to the time before which a failed read is not retried.
_mode_retry_after: dict[str, float] = {}

# CloudWatch namespace/metric for "the governance mode (or effective_at)
# could not be resolved and the resolver failed closed or served a
# last-known-good value". Dimension ``Reason``: environment_unset |
# ssm_error | invalid_value | org_read_error (the per-organisation override
# row could not be read; the resolver used the deployment mode, never a stale
# override) | cutoff_missing (the effective mode is shadow or strict but no
# usable grandfathering cutoff exists, so nothing is grandfathered; see
# ``_note_cutoff_missing``).
_METRIC_NAMESPACE = "Citadel/Workflows"
_METRIC_UNRESOLVED = "GovernanceModeUnresolved"
# Emitted once per (Kind, Reason) per state load when a policy row fails
# ``policy_validation``. Dimensions: ``Kind`` = rule | unit | case_law | table
# and ``Reason`` = the stable problem code (e.g. ``unknown_operator``). Each
# flush also emits one dimension-free ``GovernancePolicyInvalid`` datapoint
# holding the total: ``Reason`` is open-ended and a CloudWatch alarm cannot
# SEARCH, so ``GovernancePolicyInvalidAlarm`` (arbiter-stack.ts) reads that
# total.
_METRIC_POLICY_INVALID = "GovernancePolicyInvalid"

# The four tables ``load_governance_state`` scans. A variable that is unset
# means a Lambda that is wired to evaluate governance cannot see part of the
# policy. Under strict that refuses every dispatch (see
# ``_unset_table_layers``); in other modes it warns and counts a ``table``
# defect, as before it loaded that domain as empty.
_GOVERNANCE_TABLE_ENV_VARS: tuple[str, ...] = (
    "AUTHORITY_UNITS_TABLE",
    "COMPOSITION_CONTRACTS_TABLE",
    "CASE_LAW_TABLE",
    "CONSTITUTIONAL_LAYERS_TABLE",
)
_TABLE_UNSET_PROBLEM = "table_unset"
_TABLE_UNSET_LAYER_PREFIX = "policy_table_unset:"

# Once-per-cold-start guard so the "ENVIRONMENT not set" warning fires only once.
_env_unset_warned: bool = False

# Same guard for "ORGANIZATIONS_TABLE not set" (a function that is not wired to
# read organisation overrides): one warning and one metric per cold start, not
# one per dispatch.
_org_table_unset_warned: bool = False

# effective_at cache — same TTL/cache shape as the enforcement-mode cache
# above (independent SSM parameter, same env-scoped cache key). Mirrors the
# second parameter ``backend/src/utils/governance-flag.ts`` reads
# (``getGovernanceEffectiveAt``). ``None`` means "no cutoff set" (pre-flip),
# which is the value the grandfathering rule
# (``arbiter/governance/grandfathering.py``) treats as "grandfather
# everyone" — same semantics as the TS reader's ``effectiveAt: string |
# null``.
_EFFECTIVE_AT_CACHE_TTL_SECONDS = 300

# Maps env name to (effective_at, loaded_at). Holds only successful reads
# (``None`` is a legitimate successful value), so an entry is always a
# last-known-good value even once expired.
_effective_at_cache: dict[str, tuple[str | None, float]] = {}

# Maps env name to the time before which a failed read is not retried.
_effective_at_retry_after: dict[str, float] = {}

# Maps env name to the time of the last ``cutoff_missing`` emission, so a
# deployment that stays in that state emits once per
# ``_MODE_FAILURE_RETRY_TTL_SECONDS`` instead of once per dispatch.
_cutoff_missing_emitted_at: dict[str, float] = {}

# Per-cache-key TTL override for the four-table state cache: a state built
# from a degraded (failed) mode/effective_at read must be re-resolved after
# the failure retry TTL, not the 300 s success TTL.
_cache_ttl_override: dict[tuple[str, str], float] = {}

# Per-organisation override reader (CIT-217 slice 2). The organisation is
# identified by NAME; the override lives on the organisation row, reached
# through the ``NAME#<name>`` reservation row, like
# ``loadOrgOverrideByName`` in ``backend/src/utils/governance-flag.ts``.
_NAME_RESERVATION_KEY_PREFIX = "NAME#"
_NAME_RESERVATION_ITEM_TYPE = "name_reservation"
# The ONLY attributes the reader projects. The organisation table also holds
# ``EXTERNAL_ID#<name>`` rows whose ``externalId`` must never be readable, so
# the Lambda roles' GetItem grant is restricted to exactly these attributes
# (``dynamodb:Attributes`` in ``backend/lib/arbiter-stack.ts``) and every
# request must carry a ProjectionExpression. Keep both lists in sync.
_ORG_RESERVATION_ATTRIBUTES = ("orgId", "itemType", "reservedOrgId")
_ORG_ROW_ATTRIBUTES = (
    "orgId",
    "itemType",
    "enforcementMode",
    "enforcementEffectiveAt",
)


# ---------------------------------------------------------------------------
# Public dataclass
# ---------------------------------------------------------------------------


@dataclass
class GovernanceState:
    """Snapshot of the four governance config tables at ``loaded_at``.

    ``registry_id`` records the filter that produced this snapshot:

    * ``None`` — no filter was applied; all authority units are present.
    * any string — only ``authority_units`` with ``registryId`` equal to this
      value or to ``'*GLOBAL*'`` are present. The other three collections are
      always unfiltered.

    ``enforcement_mode`` is the persisted governance enforcement mode
    (``'permissive'`` | ``'shadow'`` | ``'strict'``) resolved from the same
    SSM-backed control surface the platform's other governance-aware
    components read (``/citadel/governance/enforce/{env}``). Defaults to
    ``'strict'`` (fail closed) when unresolvable — see
    ``_resolve_enforcement_mode``.
    """

    authority_units: list[AuthorityUnit] = field(default_factory=list)
    composition_contracts: list[CompositionContract] = field(default_factory=list)
    case_law: list[CaseLawEntry] = field(default_factory=list)
    constitutional_layers: list[ConstitutionalLayer] = field(default_factory=list)
    loaded_at: float = 0.0
    registry_id: str | None = None
    enforcement_mode: str = _DEFAULT_ENFORCEMENT_MODE
    # The persisted grandfathering cutoff (``/citadel/governance/
    # effective_at/{env}``), resolved from the same SSM-backed control
    # surface as ``enforcement_mode`` — see ``_resolve_effective_at``.
    # ``None`` means no cutoff has been written yet (pre-shadow-flip);
    # every grandfathering check for that state treats every subject as
    # grandfathered, matching ``is_grandfathered_pure``'s ``None``/``''``
    # branch and the TS reader's ``effectiveAt: string | null`` contract.
    effective_at: str | None = None


# ---------------------------------------------------------------------------
# Module-level cache
# ---------------------------------------------------------------------------


# Maps cache key (registry_id or _CACHE_KEY_ALL, effective enforcement mode)
# to (state, loaded_at). The mode is part of the key because the loaders fail
# closed on defective policy rows only in strict: one entry must never serve a
# state built under a different mode.
_cache: dict[tuple[str, str], tuple[GovernanceState, float]] = {}


# ---------------------------------------------------------------------------
# Lazy DDB resource accessor (QB-013-1: do NOT construct at import time)
# ---------------------------------------------------------------------------


def _get_dynamodb_resource() -> Any:
    """Return a boto3 DynamoDB resource, constructed on demand.

    Constructing the resource lazily lets tests patch ``boto3.resource``
    before this function is first called, and avoids triggering AWS
    credential discovery at import time.
    """
    return boto3.resource("dynamodb")


# ---------------------------------------------------------------------------
# Scan helpers
# ---------------------------------------------------------------------------


_SCAN_ALL_MAX_PAGES = 10000


def _scan_all(table: Any) -> list[dict]:
    """Scan a DDB table and collect every page into a single list.

    Defensive termination (finding: PR213 CI hang) is now shared across the
    arbiter tree via ``common.dynamo_pagination.collect_items`` rather than
    re-derived here: a real DynamoDB response's ``LastEvaluatedKey`` is
    either absent or a non-empty dict, but in unit tests that stub ``table``
    with a bare ``MagicMock``, ``response.get("LastEvaluatedKey")`` returns
    a fresh (truthy) ``MagicMock`` forever, so a naive ``if not last_key:
    break`` never fires and loops indefinitely. Real tables are unaffected
    by the guards in ``collect_items``: a well-formed paginated scan always
    yields a non-empty dict key until the final page, and legitimate scans
    stay far below ``_SCAN_ALL_MAX_PAGES``. Behaviour for callers is
    unchanged — same return type, same cap, same log-and-stop-rather-than-
    raise semantics (``raise_on_cap`` defaults to ``False``).
    """
    return collect_items(table.scan, max_pages=_SCAN_ALL_MAX_PAGES)


def _maybe_json(value: Any, default: Any) -> Any:
    """Accept a value that may be a JSON string or already-decoded object.

    DDB items deserialised by boto3 are normally dicts/lists, but some
    writers store nested structures as JSON strings. Accept either shape
    so the loader stays forward-compatible.
    """
    if value is None:
        return default
    if isinstance(value, str):
        try:
            return json.loads(value)
        except (json.JSONDecodeError, TypeError):
            return default
    return value


def _scan_table_by_env(env_var: str) -> list[dict] | None:
    """Resolve ``env_var`` to a table name and scan it.

    Returns ``None`` when the env var is unset (caller emits a warning and
    returns an empty domain list). Returns a (possibly empty) list of raw
    items otherwise.
    """
    table_name = os.environ.get(env_var)
    if not table_name:
        logger.warning(
            "Governance loader: %s is not set; loading empty list for this domain.",
            env_var,
        )
        return None
    table = _get_dynamodb_resource().Table(table_name)
    return _scan_all(table)


# ---------------------------------------------------------------------------
# Policy-row validation (strict: fail closed; otherwise warn + metric)
# ---------------------------------------------------------------------------

# Maps (Kind, Reason) to the number of rows that failed in one table load.
PolicyTally = dict[tuple[str, str], int]


def _note_policy_defect(
    kind: str,
    ident: Any,
    problems: list[str],
    enforcement_mode: str | None,
    tally: PolicyTally | None,
    always_skip: bool = False,
) -> bool:
    """Log a WARNING and tally the defect. Returns True when the row is dropped.

    The row is dropped in strict mode, or in any mode when ``always_skip`` is
    set (a defect that makes the row inert, such as a pattern key the engine
    never matches). ``enforcement_mode`` is the mode resolved by
    ``load_governance_state``; ``None`` (a loader called directly) behaves
    like a non-strict mode.

    The WARNING carries structured ``extra`` fields so log queries can filter
    on ``governance_policy_invalid``, ``policy_kind``, ``policy_id`` and
    ``policy_reason`` instead of parsing the message.
    """
    strict = enforcement_mode == "strict"
    code = problem_code(problems[0])
    if strict:
        action = "fail_closed"
    elif always_skip:
        action = "skipped"
    else:
        action = "kept"
    logger.warning(
        "Governance policy row invalid (kind=%s id=%s mode=%s action=%s): %s",
        kind,
        ident,
        enforcement_mode,
        action,
        "; ".join(problems),
        extra={
            "governance_policy_invalid": True,
            "policy_kind": kind,
            "policy_id": str(ident),
            "policy_reason": code,
        },
    )
    if tally is not None:
        key = (kind, code)
        tally[key] = tally.get(key, 0) + 1
    return strict or always_skip


def _flush_policy_tally(tally: PolicyTally) -> None:
    total = 0
    for (kind, reason), count in tally.items():
        _emit_metric(
            _METRIC_POLICY_INVALID, {"Kind": kind, "Reason": reason}, count
        )
        total += count
    if total:
        # Dimension-free total for the alarm (see _METRIC_POLICY_INVALID).
        _emit_metric(_METRIC_POLICY_INVALID, {}, total)


def _unset_table_layers(
    enforcement_mode: str | None, tally: PolicyTally
) -> list[ConstitutionalLayer]:
    """Report every unset governance table; under strict return refusal layers.

    An unset table variable used to load as an empty domain in every mode, so
    an unset ``CONSTITUTIONAL_LAYERS_TABLE`` skipped the constitutional review
    and an unset ``CASE_LAW_TABLE`` dropped every precedent. In strict mode
    each one now yields a layer holding a rule the engine always treats as
    violated, so every dispatch the other steps would permit is denied with a
    reason that names the variable. Other modes warn and count the defect only.
    """
    layers: list[ConstitutionalLayer] = []
    for env_var in _GOVERNANCE_TABLE_ENV_VARS:
        if os.environ.get(env_var):
            continue
        refuse = _note_policy_defect(
            "table",
            env_var,
            [f"{_TABLE_UNSET_PROBLEM}: {env_var} is not set"],
            enforcement_mode,
            tally,
        )
        if refuse:
            layers.append(
                ConstitutionalLayer(
                    layer_id=f"{_TABLE_UNSET_LAYER_PREFIX}{env_var}",
                    layer_type="global",
                    applies_to=["*"],
                    rules=[
                        {
                            "field": _TABLE_UNSET_PROBLEM,
                            "operator": "invalid",
                            FAIL_CLOSED_KEY: True,
                        }
                    ],
                )
            )
    return layers


# ---------------------------------------------------------------------------
# Row deserialisers — each tolerates missing / extra fields for forward compat
# ---------------------------------------------------------------------------


def _scope_from_item(item: dict) -> AuthorityScope:
    scope_data = _maybe_json(item.get("scope"), {}) or {}
    return AuthorityScope(
        decision_type=scope_data.get("decision_type", "*"),
        domain=scope_data.get("domain", "*"),
        conditions=scope_data.get("conditions", {}) or {},
        limits=scope_data.get("limits", {}) or {},
    )


def _authority_unit_from_item(
    item: dict,
    enforcement_mode: str | None = None,
    tally: PolicyTally | None = None,
) -> AuthorityUnit | None:
    try:
        unit_id = item["unitId"]
        agent_id = item["agentId"]
    except KeyError as exc:
        logger.warning(
            "Skipping malformed authority unit row (missing %s): keys=%s",
            exc,
            list(item.keys()),
        )
        return None
    problems = validate_unit_row(item)
    if problems and _note_policy_defect(
        "unit", unit_id, problems, enforcement_mode, tally
    ):
        # Strict: a defective unit grants nothing. (An unparsable or
        # key-less scope would otherwise default to the '*' wildcard.)
        return None
    # An unusable expiry was reported by ``validate_unit_row`` above (and the
    # unit dropped in strict). Outside strict the unit loads as never expiring,
    # as before; a NaN is normalised to that too, because it would otherwise
    # sit in the field as a value that can never compare as expired.
    try:
        expiry_value = parse_expiry(item.get("expiryTimestamp"))
    except (TypeError, ValueError, OverflowError):
        expiry_value = None
    return AuthorityUnit(
        unit_id=unit_id,
        agent_id=agent_id,
        scope=_scope_from_item(item),
        delegation_source=item.get("delegationSource"),
        can_redelegate=bool(item.get("canRedelegate", False)),
        expiry_timestamp=expiry_value,
        revoked=bool(item.get("revoked", False)),
        risk_rating=item.get("riskRating", "low"),
        registry_id=item.get("registryId"),
    )


def _composition_contract_from_item(
    item: dict,
    enforcement_mode: str | None = None,
    tally: PolicyTally | None = None,
) -> CompositionContract | None:
    try:
        contract_id = item["contractId"]
        party_a = item["partyA"]
        party_b = item["partyB"]
    except KeyError as exc:
        logger.warning(
            "Skipping malformed composition contract row (missing %s): keys=%s",
            exc,
            list(item.keys()),
        )
        return None
    problems = validate_contract(item)
    fail_closed = False
    if problems:
        # A party that is not a non-empty string can never match a request
        # (and a list party is unhashable): the row is inert in every mode.
        inert = any(problem_code(p) in INERT_CONTRACT_CODES for p in problems)
        _note_policy_defect(
            "contract", contract_id, problems, enforcement_mode, tally, always_skip=inert
        )
        if inert:
            return None
        # Strict keeps the row and flags it. Dropping it would let the pair
        # fall through to the single-domain permit.
        fail_closed = enforcement_mode == "strict"
    invariants = _list_or_empty(item.get("invariants"))
    stop_rights = _list_or_empty(item.get("stopRights"))
    try:
        conflict_resolution = ConflictResolution(
            item.get("conflictResolution", ConflictResolution.DEFAULT_DENY.value)
        )
    except ValueError:
        conflict_resolution = ConflictResolution.DEFAULT_DENY
    return CompositionContract(
        contract_id=contract_id,
        party_a=party_a,
        party_b=party_b,
        authority_precedence=item.get("authorityPrecedence", "none"),
        invariants=invariants,
        conflict_resolution=conflict_resolution,
        stop_rights=stop_rights,
        scope=_scope_from_item(item),
        escalation_path=item.get("escalationPath"),
        fail_closed=fail_closed,
    )


def _list_or_empty(raw: Any) -> list:
    """The stored list attribute, or ``[]`` when it is absent or not a list.

    ``list(value)`` on a dict or a string would turn it into its keys or its
    characters, so only a real list is kept.
    """
    value = _maybe_json(raw, []) or []
    return list(value) if isinstance(value, list) else []


def _case_law_from_item(
    item: dict,
    enforcement_mode: str | None = None,
    tally: PolicyTally | None = None,
) -> CaseLawEntry | None:
    # US-ARB-013: skip revoked rows at load time so they never reach the
    # engine. Schema is reconciled with the CDK ``CaseLawTable``:
    #   entryId    (PK, string) -> CaseLawEntry.case_id
    #   pattern    (map)        -> CaseLawEntry.pattern
    #   resolution (string)     -> CaseLawEntry.resolution
    #   createdAt  (ISO-8601)   -> CaseLawEntry.encoded_at (kept as string)
    #   createdBy  (string)     -> CaseLawEntry.encoded_by
    #   scopeOfApplicability    -> CaseLawEntry.scope_of_applicability
    #   precedence (number)     -> CaseLawEntry.precedence
    #   revoked    (bool)       -> filtered here; not re-surfaced
    if item.get("revoked", False):
        return None
    try:
        case_id = item["entryId"]
        resolution_raw = item["resolution"]
    except KeyError as exc:
        logger.warning(
            "Skipping malformed case-law row (missing %s): keys=%s",
            exc,
            list(item.keys()),
        )
        return None
    try:
        resolution = ArbitrationDecision(resolution_raw)
    except ValueError:
        logger.warning(
            "Skipping case-law row with unknown resolution %r (entryId=%s)",
            resolution_raw,
            case_id,
        )
        return None
    problems = validate_case_law(item)
    if problems and _note_policy_defect(
        "case_law",
        case_id,
        problems,
        enforcement_mode,
        tally,
        always_skip=problem_code(problems[0]) == UNKNOWN_PATTERN_KEY,
    ):
        # Strict: an empty/unparsable pattern would match every request.
        # Any mode: a row with a key the engine never matches is inert, so
        # it is dropped rather than carried as dead policy.
        return None
    pattern = _maybe_json(item.get("pattern"), {}) or {}
    scope_of_applicability = _maybe_json(item.get("scopeOfApplicability"), {}) or {}
    # createdAt is an ISO-8601 string in the CDK schema; coerce to str defensively.
    encoded_at = str(item.get("createdAt", ""))
    try:
        precedence = int(item.get("precedence", 0))
    except (TypeError, ValueError):
        precedence = 0
    return CaseLawEntry(
        case_id=case_id,
        pattern=pattern,
        resolution=resolution,
        encoded_at=encoded_at,
        encoded_by=item.get("createdBy", "unknown"),
        scope_of_applicability=scope_of_applicability,
        precedence=precedence,
        revoked=False,  # filtered above
    )


def _fail_closed_rule(rule: Any) -> dict:
    """Mark a defective rule so the engine treats it as a violation (deny)."""
    if isinstance(rule, dict):
        return {**rule, FAIL_CLOSED_KEY: True}
    return {
        "field": "policy_rule_invalid",
        "operator": "invalid",
        FAIL_CLOSED_KEY: True,
    }


def _constitutional_layer_from_item(
    item: dict,
    enforcement_mode: str | None = None,
    tally: PolicyTally | None = None,
) -> ConstitutionalLayer | None:
    try:
        layer_id = item["layerId"]
    except KeyError:
        logger.warning(
            "Skipping malformed constitutional-layer row (missing layerId): keys=%s",
            list(item.keys()),
        )
        return None
    applies_to = _maybe_json(item.get("appliesTo"), []) or []
    rules = list(_maybe_json(item.get("rules"), []) or [])
    blob_problems = validate_layer_rules(item.get("rules"))
    if blob_problems:
        # Unparsable/non-list rules silently load as "no rules" (a pass).
        if _note_policy_defect(
            "rule", layer_id, blob_problems, enforcement_mode, tally
        ):
            rules = [_fail_closed_rule(None)]
    else:
        checked: list[Any] = []
        for index, rule in enumerate(rules):
            problems = validate_rule(rule)
            if problems and _note_policy_defect(
                "rule", f"{layer_id}[{index}]", problems, enforcement_mode, tally
            ):
                rule = _fail_closed_rule(rule)
            checked.append(rule)
        rules = checked
    return ConstitutionalLayer(
        layer_id=layer_id,
        layer_type=item.get("layerType", "global"),
        applies_to=list(applies_to),
        rules=list(rules),
        parent_layer_id=item.get("parentLayerId"),
    )


# ---------------------------------------------------------------------------
# Per-domain loaders
# ---------------------------------------------------------------------------


def _load_authority_units(enforcement_mode: str | None = None) -> list[AuthorityUnit]:
    items = _scan_table_by_env("AUTHORITY_UNITS_TABLE")
    if items is None:
        return []
    result: list[AuthorityUnit] = []
    tally: PolicyTally = {}
    for item in items:
        unit = _authority_unit_from_item(item, enforcement_mode, tally)
        if unit is not None:
            result.append(unit)
    _flush_policy_tally(tally)
    return result


def _load_composition_contracts(
    enforcement_mode: str | None = None,
) -> list[CompositionContract]:
    items = _scan_table_by_env("COMPOSITION_CONTRACTS_TABLE")
    if items is None:
        return []
    result: list[CompositionContract] = []
    tally: PolicyTally = {}
    for item in items:
        contract = _composition_contract_from_item(item, enforcement_mode, tally)
        if contract is not None:
            result.append(contract)
    _flush_policy_tally(tally)
    return result


def _load_case_law(enforcement_mode: str | None = None) -> list[CaseLawEntry]:
    items = _scan_table_by_env("CASE_LAW_TABLE")
    if items is None:
        return []
    result: list[CaseLawEntry] = []
    tally: PolicyTally = {}
    for item in items:
        entry = _case_law_from_item(item, enforcement_mode, tally)
        if entry is not None:
            result.append(entry)
    _flush_policy_tally(tally)
    # Highest precedence first — stable ordering across reloads.
    result.sort(key=lambda e: -e.precedence)
    return result


def _load_constitutional_layers(
    enforcement_mode: str | None = None,
) -> list[ConstitutionalLayer]:
    items = _scan_table_by_env("CONSTITUTIONAL_LAYERS_TABLE")
    if items is None:
        return []
    result: list[ConstitutionalLayer] = []
    tally: PolicyTally = {}
    for item in items:
        layer = _constitutional_layer_from_item(item, enforcement_mode, tally)
        if layer is not None:
            result.append(layer)
    _flush_policy_tally(tally)
    return result


# ---------------------------------------------------------------------------
# D2 filter
# ---------------------------------------------------------------------------


def _apply_registry_filter(
    units: list[AuthorityUnit], registry_id: str | None
) -> list[AuthorityUnit]:
    """Apply the D2 app-scoped filter on authority units.

    When ``registry_id`` is ``None`` the input is returned unchanged. Otherwise
    only units whose ``registryId`` equals ``registry_id`` or the global sentinel
    ``'*GLOBAL*'`` are retained. Units with no ``registryId`` at all are dropped
    because the D2 rule requires an explicit scope.
    """
    if registry_id is None:
        return units
    allowed = {registry_id, _GLOBAL_REGISTRY_ID}
    return [u for u in units if u.registry_id in allowed]


# ---------------------------------------------------------------------------
# Per-agent projection (CIT-642)
# ---------------------------------------------------------------------------

_TOOL_TARGET_PREFIX = "tool:"
_TOOL_ACTION = "invoke_tool"


def _is_tool_party(party: Any) -> bool:
    return isinstance(party, str) and party.startswith(_TOOL_TARGET_PREFIX)


def project_for_requesting_agent(
    state: GovernanceState, agent_id: str
) -> GovernanceState:
    """``state`` cut down to the rows one agent's tool checks can reach, on a copy.

    The agent's own code runs in a subprocess that reads the governance
    snapshot, so the snapshot must not carry another application's rows. The
    only request that process evaluates is ``requesting_agent_id=agent_id``,
    ``action_type='invoke_tool'`` and ``target_agent_id='tool:<name>'``. The
    engine can reach, for such a request:

    * units bound to ``agent_id``, to ``'*'`` or to a ``tool:`` target;
    * the contract for (agent, ``tool:`` target), or for (a domain of one of the
      agent's units, a domain of one of the ``tool:`` units);
    * case-law entries whose pattern does not pin another requesting agent,
      another action or a non-``tool:`` target;
    * every constitutional layer.

    Everything else is dropped. Four fields that nothing in the engine or in
    the child's gates reads are blanked on the rows that stay: ``encoded_by``
    (the adjudicator identity) and ``scope_of_applicability`` on case law,
    ``delegation_source`` (the grantor's unit id) on units, and ``applies_to``
    (agent ids and domain names) on constitutional layers. They are read by the
    loader and the seed and admin tools only. The mode, the cutoff and the
    layers' ids, types, rules and parents are unchanged. Like
    ``_with_org_cutoff``, the cached state shared by every caller is never
    mutated.
    """
    units = [
        replace(u, delegation_source=None)
        for u in state.authority_units
        if u.agent_id == agent_id or u.agent_id == "*" or _is_tool_party(u.agent_id)
    ]
    own_domains = {
        u.scope.domain for u in units
        if u.agent_id == agent_id and u.scope.domain != "*"
    }
    tool_domains = {
        u.scope.domain for u in units
        if _is_tool_party(u.agent_id) and u.scope.domain != "*"
    }

    def _contract_reachable(c: CompositionContract) -> bool:
        a, b = c.party_a, c.party_b
        if (a == agent_id and _is_tool_party(b)) or (b == agent_id and _is_tool_party(a)):
            return True
        return (a in own_domains and b in tool_domains) or (
            b in own_domains and a in tool_domains
        )

    def _case_reachable(e: CaseLawEntry) -> bool:
        pattern = e.pattern
        if "requesting_agent_id" in pattern and pattern["requesting_agent_id"] != agent_id:
            return False
        if "action_type" in pattern and pattern["action_type"] != _TOOL_ACTION:
            return False
        if "target_agent_id" in pattern and not _is_tool_party(pattern["target_agent_id"]):
            return False
        return True

    return replace(
        state,
        authority_units=units,
        composition_contracts=[
            c for c in state.composition_contracts if _contract_reachable(c)
        ],
        constitutional_layers=[
            replace(layer, applies_to=[]) for layer in state.constitutional_layers
        ],
        case_law=[
            replace(e, encoded_by="", scope_of_applicability={})
            for e in state.case_law
            if _case_reachable(e)
        ],
    )


# ---------------------------------------------------------------------------
# Enforcement-mode resolution (SSM-backed, mirrors backend/src/utils/governance-flag.ts)
# ---------------------------------------------------------------------------


def _get_ssm_client() -> Any:
    """Return a boto3 SSM client, constructed on demand (see QB-013-1)."""
    return boto3.client("ssm")


def _emit_metric(metric_name: str, dimensions: dict[str, str], value: float = 1) -> None:
    """Best-effort CloudWatch Count metric; never raises."""
    try:
        boto3.client("cloudwatch").put_metric_data(
            Namespace=_METRIC_NAMESPACE,
            MetricData=[
                {
                    "MetricName": metric_name,
                    "Dimensions": [
                        {"Name": k, "Value": v} for k, v in dimensions.items()
                    ],
                    "Value": value,
                    "Unit": "Count",
                }
            ],
        )
    except Exception:
        # Best-effort; metric emission must never block loading or fallback.
        logger.debug("%s metric emission failed", metric_name, exc_info=True)


def _emit_unresolved_metric(reason: str) -> None:
    """Best-effort ``GovernanceModeUnresolved`` metric with a Reason dimension."""
    _emit_metric(_METRIC_UNRESOLVED, {"Reason": reason})


def _note_cutoff_missing(state: GovernanceState) -> None:
    """Emit ``GovernanceModeUnresolved`` (Reason=``cutoff_missing``) once per
    retry window while ``state`` is shadow/strict and has no usable cutoff.

    Judged on the state the caller will use (the org cutoff, when one applies,
    is already merged in), with ``is_cutoff_missing`` and the mode set from
    ``grandfathering.py``, so the metric fires exactly when
    ``decide_grandfathered`` refuses to grandfather. Permissive never emits.
    An unset ``ENVIRONMENT`` never emits either: it already counts as
    ``environment_unset`` once per cold start. Best-effort: ``_emit_metric``
    never raises.
    """
    if state.enforcement_mode not in CUTOFF_REQUIRED_MODES:
        return
    if not is_cutoff_missing(state.effective_at):
        return
    env_name = os.environ.get("ENVIRONMENT") or ""
    if not env_name:
        return
    now = time.time()
    last = _cutoff_missing_emitted_at.get(env_name)
    if last is not None and now - last < _MODE_FAILURE_RETRY_TTL_SECONDS:
        return
    _cutoff_missing_emitted_at[env_name] = now
    logger.warning(
        "governance cutoff missing for env=%s under %s: effective_at is "
        "absent, '__EMPTY__' or unparseable, so no subject is grandfathered "
        "until it is stamped (run setGovernanceMode or put effective_at).",
        env_name, state.enforcement_mode,
    )
    _emit_unresolved_metric(CUTOFF_MISSING)


def _is_parameter_not_found(exc: BaseException) -> bool:
    """True when ``exc`` is SSM's ParameterNotFound (a missing parameter)."""
    if type(exc).__name__ == "ParameterNotFound":
        return True
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        return response.get("Error", {}).get("Code") == "ParameterNotFound"
    return False


def _resolve_deployment_enforcement_mode(force_reload: bool = False) -> str:
    """Resolve the persisted governance enforcement mode, failing closed.

    Reads the SSM parameter ``/citadel/governance/enforce/{ENVIRONMENT}`` —
    the same control-surface parameter the TypeScript governance-flag reader
    (``backend/src/utils/governance-flag.ts``) consults.

    Resolution order:

    1. ``ENVIRONMENT`` unset: return ``'strict'`` without an AWS read, log a
       WARNING and emit ``GovernanceModeUnresolved`` (Reason=
       ``environment_unset``) once per cold start.
    2. SSM error or a value outside the allowed literal set: return the
       last-known-good value from the container cache if one exists,
       otherwise ``'strict'``. Emit ``GovernanceModeUnresolved`` (Reason=
       ``ssm_error`` | ``invalid_value``) and log a WARNING. The failure is
       NOT cached for the success TTL: the read is retried after
       ``_MODE_FAILURE_RETRY_TTL_SECONDS`` (30 s).
    3. Success: cached for ``_MODE_CACHE_TTL_SECONDS`` (300 s).

    Why strict: an unresolvable mode must never silently weaken enforcement.
    A weaker fallback ('shadow' or 'permissive') would turn an SSM outage or
    a missing ``ENVIRONMENT`` into an unnoticed bypass of the gate verdict.
    The last-known-good value is preferred over 'strict' on a transient
    failure so a throttled read does not suddenly block traffic that an
    operator deliberately configured as permissive or shadow.
    """
    env_name = os.environ.get("ENVIRONMENT")
    if not env_name:
        global _env_unset_warned  # noqa: PLW0603
        if not _env_unset_warned:
            _env_unset_warned = True
            logger.warning(
                "governance enforcement mode resolved fail-closed to strict: "
                "ENVIRONMENT not set",
            )
            _emit_unresolved_metric("environment_unset")
        return _DEFAULT_ENFORCEMENT_MODE

    now = time.time()
    last_known_good = _mode_cache.get(env_name)

    if not force_reload:
        if last_known_good is not None:
            mode, loaded_at = last_known_good
            if now - loaded_at < _MODE_CACHE_TTL_SECONDS:
                return mode
        retry_after = _mode_retry_after.get(env_name)
        if retry_after is not None and now < retry_after:
            # A recent read failed: serve the fallback until the retry time.
            return last_known_good[0] if last_known_good else _DEFAULT_ENFORCEMENT_MODE

    reason: str | None = None
    error: BaseException | None = None
    raw_value: Any = None
    try:
        response = _get_ssm_client().get_parameter(
            Name=f"/citadel/governance/enforce/{env_name}"
        )
        raw_value = response.get("Parameter", {}).get("Value")
        if raw_value not in _VALID_ENFORCEMENT_MODES:
            reason = "invalid_value"
    except Exception as e:  # any SSM failure: missing param, IAM, throttling, network
        reason = "ssm_error"
        error = e

    if reason is None:
        _mode_cache[env_name] = (raw_value, now)
        _mode_retry_after.pop(env_name, None)
        return raw_value

    fallback = last_known_good[0] if last_known_good else _DEFAULT_ENFORCEMENT_MODE
    _mode_retry_after[env_name] = now + _MODE_FAILURE_RETRY_TTL_SECONDS
    extra = {
        # VISIBILITY: a distinct, filterable field so a degraded mode is
        # never indistinguishable from a configured one in log queries.
        "governance_flag_defaulted": True,
        "governance_flag_defaulted_reason": reason,
    }
    if reason == "invalid_value":
        logger.warning(
            "Governance enforcement mode parameter has unresolvable "
            "value %r for env=%s; using %r (%s); retrying in %ds.",
            raw_value, env_name, fallback,
            "last-known-good" if last_known_good else "fail-closed default",
            _MODE_FAILURE_RETRY_TTL_SECONDS,
            extra=extra,
        )
    else:
        logger.warning(
            "Failed to resolve governance enforcement mode from SSM for "
            "env=%s; using %r (%s); retrying in %ds. Error: %s",
            env_name, fallback,
            "last-known-good" if last_known_good else "fail-closed default",
            _MODE_FAILURE_RETRY_TTL_SECONDS, error,
            extra=extra,
        )
    _emit_unresolved_metric(reason)
    return fallback


_MODE_RANK = {"permissive": 0, "shadow": 1, "strict": 2}

_ISO_CUTOFF_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$"
)


def effective_enforcement_mode(deployment: str, org_override: Any) -> str:
    """The stricter of the deployment mode and an org override.

    Order: ``permissive`` < ``shadow`` < ``strict``. A ``None`` or
    out-of-allowlist override leaves the deployment mode unchanged, so an
    organisation can only tighten enforcement. Pure; no I/O. Mirrors
    ``effectiveEnforcementMode`` in ``backend/src/utils/governance-flag.ts``;
    both are pinned to ``backend/test/fixtures/governance-org-mode-parity.json``.
    """
    if not isinstance(org_override, str) or org_override not in _MODE_RANK:
        return deployment
    if _MODE_RANK[org_override] > _MODE_RANK.get(deployment, -1):
        return org_override
    return deployment


def _parse_cutoff(value: Any) -> datetime | None:
    """Parse a strict ISO-8601 cutoff to an aware datetime, else ``None``."""
    if not isinstance(value, str) or not _ISO_CUTOFF_RE.match(value):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def effective_grandfathering_cutoff(
    deployment: str | None, org_cutoff: Any
) -> str | None:
    """The earliest non-null of the deployment and org grandfathering cutoffs.

    An earlier cutoff grandfathers fewer subjects, so the org can only
    tighten. An empty or malformed org cutoff counts as ``None``. An
    unresolved deployment cutoff stays unresolved (an unreadable cutoff never
    grandfathers everyone). On a tie the deployment value is returned. Pure;
    no I/O. Mirrors ``effectiveGrandfatheringCutoff`` in
    ``backend/src/utils/governance-flag.ts``.
    """
    if deployment == EFFECTIVE_AT_UNRESOLVED:
        return deployment
    dep = None if deployment == "" else deployment
    org_parsed = _parse_cutoff(org_cutoff)
    if org_parsed is None:
        return dep
    if dep is None:
        return org_cutoff
    dep_parsed = _parse_cutoff(dep)
    if dep_parsed is not None and org_parsed < dep_parsed:
        return org_cutoff
    return dep


@dataclass(frozen=True)
class _OrgOverride:
    """An organisation's enforcement override. ``None`` means "not set"."""

    mode: str | None = None
    effective_at: str | None = None


_NO_ORG_OVERRIDE = _OrgOverride()

# Maps org NAME to (override, loaded_at). Holds ONLY successful reads. A failed
# read evicts the entry: the read-error floor is the deployment mode, so an
# expired override is never served again.
_org_override_cache: dict[str, tuple[_OrgOverride, float]] = {}

# Maps org NAME to the time before which a failed read is not retried.
_org_override_retry_after: dict[str, float] = {}


def _get_org_row(table: Any, key: str, attributes: tuple[str, ...]) -> dict | None:
    """GetItem one organisation-table row, projecting only ``attributes``.

    The ProjectionExpression is mandatory: the IAM grant on this table allows
    GetItem only when the request names attributes from the allow-list, so a
    bare GetItem would be denied (and would otherwise expose the
    ``externalId`` of an ``EXTERNAL_ID#`` row).
    """
    # Plain attribute names, no ExpressionAttributeNames aliases: the IAM
    # ``dynamodb:Attributes`` condition then sees exactly the names listed in
    # the grant. None of these is a DynamoDB reserved word.
    response = table.get_item(
        Key={"orgId": key},
        ProjectionExpression=", ".join(attributes),
    )
    item = response.get("Item")
    return item if isinstance(item, dict) else None


def _load_org_override(org_name: str) -> _OrgOverride:
    """Read an organisation's override: ``NAME#<name>`` reservation, then the row.

    Mirrors ``loadOrgOverrideByName`` in ``backend/src/utils/governance-flag.ts``;
    both are pinned by the ``orgRows`` section of
    ``backend/test/fixtures/governance-org-mode-parity.json``. A tombstoned or
    unknown name, a row that carries an ``itemType`` (it is not an organisation
    row), an out-of-allowlist mode and a malformed cutoff each yield "not set".

    Raises on a read failure or an unset ``ORGANIZATIONS_TABLE``; the caller
    (``_get_org_override``) turns that into the fail-safe fallback.
    """
    # A literal name (not a constant) so the deployment env-parity guard in
    # backend/test/arbiter-stack-env-parity.test.ts can see this read.
    table_name = os.environ.get("ORGANIZATIONS_TABLE")
    if not table_name:
        raise RuntimeError("ORGANIZATIONS_TABLE is not set")
    table = _get_dynamodb_resource().Table(table_name)

    reservation = _get_org_row(
        table, f"{_NAME_RESERVATION_KEY_PREFIX}{org_name}", _ORG_RESERVATION_ATTRIBUTES
    )
    if reservation is None or (
        reservation.get("itemType") != _NAME_RESERVATION_ITEM_TYPE
    ):
        return _NO_ORG_OVERRIDE
    reserved_org_id = reservation.get("reservedOrgId")
    if not isinstance(reserved_org_id, str) or not reserved_org_id:
        return _NO_ORG_OVERRIDE

    row = _get_org_row(table, reserved_org_id, _ORG_ROW_ATTRIBUTES)
    # A reservation, tombstone or policy row shares the table but is not an
    # organisation row: it never carries an override.
    if row is None or "itemType" in row:
        return _NO_ORG_OVERRIDE
    mode = row.get("enforcementMode")
    cutoff = row.get("enforcementEffectiveAt")
    return _OrgOverride(
        mode=mode if isinstance(mode, str) and mode in _MODE_RANK else None,
        effective_at=cutoff if _parse_cutoff(cutoff) is not None else None,
    )


def _get_org_override(org_id: Any, force_reload: bool = False) -> _OrgOverride:
    """The cached override for an organisation NAME; never raises.

    An unresolved org (``None``, empty, or not a string) has no override, so
    the caller uses the deployment values. Successful reads are cached for
    ``_MODE_CACHE_TTL_SECONDS``. A failed read yields "not set", so the caller
    floors at the deployment mode, exactly as ``resolveEnforcementModeForOrg``
    in ``backend/src/utils/governance-flag.ts`` does: a previously read
    override is evicted and never served stale. The failure is logged and
    emitted once as ``GovernanceModeUnresolved`` (Reason ``org_read_error``),
    and the read is retried after ``_MODE_FAILURE_RETRY_TTL_SECONDS`` (calls
    inside that window return "not set" without logging again).
    """
    if not isinstance(org_id, str) or not org_id:
        return _NO_ORG_OVERRIDE

    if not os.environ.get("ORGANIZATIONS_TABLE"):
        # Not wired to read organisation overrides: the deployment values
        # apply. Surface it once per cold start, never once per dispatch.
        global _org_table_unset_warned  # noqa: PLW0603
        if not _org_table_unset_warned:
            _org_table_unset_warned = True
            logger.warning(
                "organisation enforcement overrides are not applied: "
                "ORGANIZATIONS_TABLE is not set; using the deployment values",
                extra={
                    "governance_flag_defaulted": True,
                    "governance_flag_defaulted_reason": "org_read_error",
                },
            )
            _emit_unresolved_metric("org_read_error")
        return _NO_ORG_OVERRIDE

    now = time.time()
    cached = _org_override_cache.get(org_id)

    if not force_reload:
        if cached is not None:
            override, loaded_at = cached
            if now - loaded_at < _MODE_CACHE_TTL_SECONDS:
                return override
        retry_after = _org_override_retry_after.get(org_id)
        if retry_after is not None and now < retry_after:
            return _NO_ORG_OVERRIDE

    try:
        override = _load_org_override(org_id)
    except Exception as error:  # any read failure: IAM, throttling, network, config
        _org_override_cache.pop(org_id, None)
        _org_override_retry_after[org_id] = now + _MODE_FAILURE_RETRY_TTL_SECONDS
        logger.warning(
            "Failed to read the enforcement override of organisation %r; using "
            "the deployment mode; retrying in %ds. Error: %s",
            org_id,
            _MODE_FAILURE_RETRY_TTL_SECONDS,
            error,
            extra={
                "governance_flag_defaulted": True,
                "governance_flag_defaulted_reason": "org_read_error",
            },
        )
        _emit_unresolved_metric("org_read_error")
        return _NO_ORG_OVERRIDE

    _org_override_cache[org_id] = (override, now)
    _org_override_retry_after.pop(org_id, None)
    return override


def _with_org_cutoff(state: GovernanceState, override: _OrgOverride) -> GovernanceState:
    """``state`` with the org grandfathering cutoff applied, on a copy.

    The cached state is shared by every organisation, so it is never mutated.
    The copy is shallow: the policy lists are shared and must be treated as
    read-only (as they already are for every cache hit).
    """
    if override.effective_at is None:
        return state
    cutoff = effective_grandfathering_cutoff(state.effective_at, override.effective_at)
    if cutoff == state.effective_at:
        return state
    return replace(state, effective_at=cutoff)


def _resolve_enforcement_mode(
    force_reload: bool = False,
    org_override_supplier: Callable[[], str | None] | None = None,
) -> str:
    """Deployment enforcement mode, optionally tightened by an org override.

    The optional ``org_override_supplier`` returns the org's override (or
    ``None``) and the result is the stricter of the two. A supplier that
    raises counts as no override, so a failed org read floors at the
    deployment mode. The supplier is not consulted when the deployment mode is
    already ``strict``. The override is never written into the deployment
    cache. ``load_governance_state(org_id=...)`` does not use the supplier: it
    combines this deployment mode with ``_get_org_override`` through
    ``effective_enforcement_mode`` itself (so the org read also serves the
    cutoff). Without a supplier this is exactly the deployment mode.
    """
    deployment = _resolve_deployment_enforcement_mode(force_reload=force_reload)
    if org_override_supplier is None or deployment == "strict":
        return deployment
    try:
        override = org_override_supplier()
    except Exception:
        logger.warning(
            "org enforcement-mode override unavailable; using the deployment mode",
            exc_info=True,
        )
        return deployment
    return effective_enforcement_mode(deployment, override)


def resolve_enforcement_mode_for_org(org_id: Any) -> str:
    """The enforcement mode for one organisation NAME, without loading state.

    The stricter of the deployment mode and the organisation's override, the
    same value ``load_governance_state(org_id=...)`` carries as
    ``enforcement_mode``, but without scanning the policy tables. For a gate
    that needs only the mode (the fabricator's design-assessment gate). An
    unreadable deployment mode is ``strict``; an unresolved org or an
    unreadable org row uses the deployment mode (see ``_get_org_override``).
    """
    return effective_enforcement_mode(
        _resolve_enforcement_mode(), _get_org_override(org_id).mode
    )


def __reset_mode_cache_for_test() -> None:
    """Clear the process-local enforcement-mode cache. Test-only helper."""
    global _env_unset_warned, _org_table_unset_warned  # noqa: PLW0603
    _mode_cache.clear()
    _mode_retry_after.clear()
    _org_override_cache.clear()
    _org_override_retry_after.clear()
    _env_unset_warned = False
    _org_table_unset_warned = False


def _is_valid_effective_at(value: Any) -> bool:
    """True when ``value`` is a non-empty ISO-8601 timestamp string."""
    if not isinstance(value, str) or not value:
        return False
    try:
        datetime.fromisoformat(value)
    except ValueError:
        return False
    return True


def _resolve_deployment_effective_at(force_reload: bool = False) -> str | None:
    """Resolve the persisted grandfathering cutoff.

    Reads ``/citadel/governance/effective_at/{ENVIRONMENT}`` (the second
    parameter ``getGovernanceEffectiveAt`` in ``backend/src/utils/
    governance-flag.ts`` consults).

    * ``None`` — no cutoff set (pre-flip, legitimate "grandfather
      everyone"): ``ENVIRONMENT`` unset, ``ParameterNotFound``, an empty
      value, or the seeded ``'__EMPTY__'`` placeholder.
    * an ISO-8601 string — the cutoff.
    * ``EFFECTIVE_AT_UNRESOLVED`` — the read failed (transport error) or
      returned an invalid value AND there is no last-known-good value.
      ``is_grandfathered_pure`` treats it as NOT grandfathered, so an
      unreadable cutoff never silently grandfathers every subject.

    On a transport error or invalid value with a last-known-good value in
    the container cache (``None`` counts), that value is returned. Failures
    are retried after ``_MODE_FAILURE_RETRY_TTL_SECONDS`` instead of being
    cached for the success TTL, and emit ``GovernanceModeUnresolved`` with
    Reason ``ssm_error`` | ``invalid_value``. Successful reads are cached
    for ``_EFFECTIVE_AT_CACHE_TTL_SECONDS``.
    """
    env_name = os.environ.get("ENVIRONMENT")
    if not env_name:
        return None

    now = time.time()
    last_known_good = _effective_at_cache.get(env_name)

    if not force_reload:
        if last_known_good is not None:
            effective_at, loaded_at = last_known_good
            if now - loaded_at < _EFFECTIVE_AT_CACHE_TTL_SECONDS:
                return effective_at
        retry_after = _effective_at_retry_after.get(env_name)
        if retry_after is not None and now < retry_after:
            return last_known_good[0] if last_known_good else EFFECTIVE_AT_UNRESOLVED

    resolved: str | None = None
    reason: str | None = None
    error: BaseException | None = None
    try:
        response = _get_ssm_client().get_parameter(
            Name=f"/citadel/governance/effective_at/{env_name}"
        )
        raw_value = response.get("Parameter", {}).get("Value")
        if raw_value is None or raw_value in ("", "__EMPTY__"):
            resolved = None
        elif _is_valid_effective_at(raw_value):
            resolved = raw_value
        else:
            reason = "invalid_value"
            error = ValueError(f"invalid effective_at value {raw_value!r}")
    except Exception as e:
        if _is_parameter_not_found(e):
            resolved = None  # pre-flip: no cutoff has been written
        else:
            reason = "ssm_error"
            error = e

    if reason is None:
        _effective_at_cache[env_name] = (resolved, now)
        _effective_at_retry_after.pop(env_name, None)
        return resolved

    fallback = last_known_good[0] if last_known_good else EFFECTIVE_AT_UNRESOLVED
    _effective_at_retry_after[env_name] = now + _MODE_FAILURE_RETRY_TTL_SECONDS
    logger.warning(
        "Failed to resolve governance effective_at for env=%s (%s); using %r "
        "(%s); retrying in %ds. Error: %s",
        env_name, reason, fallback,
        "last-known-good" if last_known_good else "unresolved sentinel: not grandfathered",
        _MODE_FAILURE_RETRY_TTL_SECONDS, error,
        extra={
            "governance_flag_defaulted": True,
            "governance_flag_defaulted_reason": reason,
        },
    )
    _emit_unresolved_metric(reason)
    return fallback


def _resolve_effective_at(
    force_reload: bool = False,
    org_cutoff_supplier: Callable[[], str | None] | None = None,
) -> str | None:
    """Deployment grandfathering cutoff, optionally moved earlier by an org.

    The optional ``org_cutoff_supplier`` returns the org's cutoff (or
    ``None``); the result is the earliest non-null of the two
    (``effective_grandfathering_cutoff``). A supplier that raises counts as no
    org cutoff. ``load_governance_state`` applies the org cutoff itself, per
    call and on a copy (``_with_org_cutoff``), so the shared cached state keeps
    the deployment cutoff.
    """
    deployment = _resolve_deployment_effective_at(force_reload=force_reload)
    if org_cutoff_supplier is None:
        return deployment
    try:
        org_cutoff = org_cutoff_supplier()
    except Exception:
        logger.warning(
            "org grandfathering cutoff unavailable; using the deployment cutoff",
            exc_info=True,
        )
        return deployment
    return effective_grandfathering_cutoff(deployment, org_cutoff)


def _resolution_degraded(now: float) -> bool:
    """True while a failed mode/effective_at read is waiting to be retried."""
    env_name = os.environ.get("ENVIRONMENT")
    if not env_name:
        return False
    return any(
        retry_after is not None and now < retry_after
        for retry_after in (
            _mode_retry_after.get(env_name),
            _effective_at_retry_after.get(env_name),
        )
    )


def __reset_effective_at_cache_for_test() -> None:
    """Clear the process-local effective_at cache. Test-only helper."""
    _effective_at_cache.clear()
    _effective_at_retry_after.clear()
    _cutoff_missing_emitted_at.clear()


# ---------------------------------------------------------------------------
# Public entry points
# ---------------------------------------------------------------------------


def _finish_load(state: GovernanceState, override: _OrgOverride) -> GovernanceState:
    """Apply the org cutoff to a copy of ``state`` and flag a missing cutoff."""
    result = _with_org_cutoff(state, override)
    _note_cutoff_missing(result)
    return result


def load_governance_state(
    registry_id: str | None = None,
    force_reload: bool = False,
    org_id: str | None = None,
) -> GovernanceState:
    """Load the full governance state from DDB, applying the D2 app filter.

    Args:
        registry_id: When provided, authority units are filtered to those whose
            ``registryId`` matches ``registry_id`` or the ``'*GLOBAL*'`` sentinel.
            The other three collections are always unfiltered.
        force_reload: When ``True``, bypasses the cache entry for this
            ``registry_id`` key and re-scans every table. Also forces a fresh
            resolution of ``enforcement_mode`` and of the org override.
        org_id: The organisation NAME (the tenancy key). When it resolves to
            an override, the state carries the stricter of the deployment and
            org enforcement modes and the earliest of the deployment and org
            grandfathering cutoffs. ``None``, empty or an unknown name uses the
            deployment values (decision 43b0b1bb), as does an unreadable org
            row (see ``_get_org_override``).

    Returns:
        A ``GovernanceState`` snapshot, including the resolved
        ``enforcement_mode`` (see ``_resolve_enforcement_mode``). The result
        may be the shared cached object: callers must not mutate it.
    """
    registry_key = registry_id if registry_id is not None else _CACHE_KEY_ALL
    org_override = _get_org_override(org_id, force_reload=force_reload)

    # Resolve the mode first: the loaders fail closed on defective policy
    # rows only when this resolved mode is 'strict', and it keys the cache.
    # The stricter of the deployment and org mode; the org value is never
    # written into the deployment cache.
    enforcement_mode = effective_enforcement_mode(
        _resolve_enforcement_mode(force_reload=force_reload), org_override.mode
    )
    cache_key = (registry_key, enforcement_mode)
    now = time.time()

    if not force_reload:
        cached = _cache.get(cache_key)
        if cached is not None:
            state, loaded_at = cached
            if now - loaded_at < _cache_ttl_override.get(cache_key, CACHE_TTL_SECONDS):
                return _finish_load(state, org_override)

    # Cache miss (or forced): drop the single entry and re-scan.
    _cache.pop(cache_key, None)

    authority_units = _apply_registry_filter(
        _load_authority_units(enforcement_mode), registry_id
    )
    composition_contracts = _load_composition_contracts(enforcement_mode)
    case_law = _load_case_law(enforcement_mode)
    constitutional_layers = _load_constitutional_layers(enforcement_mode)
    table_tally: PolicyTally = {}
    constitutional_layers.extend(_unset_table_layers(enforcement_mode, table_tally))
    _flush_policy_tally(table_tally)
    # The shared entry holds the DEPLOYMENT cutoff; each caller's org cutoff
    # is applied to a copy on the way out.
    effective_at = _resolve_effective_at(force_reload=force_reload)

    loaded_at = time.time()
    state = GovernanceState(
        authority_units=authority_units,
        composition_contracts=composition_contracts,
        case_law=case_law,
        constitutional_layers=constitutional_layers,
        loaded_at=loaded_at,
        registry_id=registry_id,
        enforcement_mode=enforcement_mode,
        effective_at=effective_at,
    )
    _cache[cache_key] = (state, loaded_at)
    if _resolution_degraded(loaded_at):
        # Do not pin a degraded mode/effective_at for the full state TTL.
        _cache_ttl_override[cache_key] = _MODE_FAILURE_RETRY_TTL_SECONDS
    else:
        _cache_ttl_override.pop(cache_key, None)

    logger.info(
        "Governance state loaded (registry_id=%s, enforcement_mode=%s): "
        "%d units, %d contracts, %d case-law entries, %d layers.",
        registry_id,
        enforcement_mode,
        len(authority_units),
        len(composition_contracts),
        len(case_law),
        len(constitutional_layers),
    )
    return _finish_load(state, org_override)


def __reset_hierarchy_cache_for_test() -> None:
    """Clear the process-local cache.

    Test-only helper. Safe to call from production code — the next request
    will simply re-scan the tables.
    """
    global _org_table_unset_warned  # noqa: PLW0603
    _org_table_unset_warned = False
    _cache.clear()
    _cache_ttl_override.clear()
    _mode_cache.clear()
    _mode_retry_after.clear()
    _effective_at_cache.clear()
    _effective_at_retry_after.clear()
    _cutoff_missing_emitted_at.clear()
    _org_override_cache.clear()
    _org_override_retry_after.clear()
