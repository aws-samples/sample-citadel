"""Pure validators for governance policy rows.

No I/O, no logging, no AWS. The hierarchy loader decides what to do with a
defect (skip / deny in strict mode, warn + metric otherwise) and the engine
shares ``RULE_OPERATORS`` so the two cannot disagree on what a valid rule is.

Every validator returns a list of problem strings of the form ``code`` or
``code: detail``. The part before the first ``:`` is the stable machine code
(used as the ``Reason`` metric dimension); an empty list means the row is
valid. Explicit wildcard values (``'*'``) are valid everywhere: only a
*missing* or malformed value is a defect.
"""

from __future__ import annotations

import json
import math
from numbers import Number
from typing import Any

from .models import ConflictResolution

# Operators the constitutional review (engine.py ``_constitutional_review``)
# evaluates. Anything else is an unknown operator.
RULE_OPERATORS: tuple[str, ...] = ("eq", "neq", "exists", "not_exists", "gt", "lt")
NUMERIC_OPERATORS: tuple[str, ...] = ("gt", "lt")

# Case-law pattern keys the engine can match (``GovernanceEngine._matches_pattern``
# reads each key off the ``DispatchRequest`` first, then off ``request.context``).
#
# * ``DISPATCH_PATTERN_KEYS``: the scalar ``DispatchRequest`` fields
#   (``arbiter/governance/models.py``). ``context`` and ``agent_input`` are
#   dicts, so a scalar pattern value can never equal them.
# * ``CONTEXT_PATTERN_KEYS``: the only keys the two dispatch sites put in
#   ``DispatchRequest.context`` (``supervisor/index.py::_audit_evidence_context``
#   and ``workerWrapper/constitution_gate.py::build_context``). Add a key here
#   when a dispatch site starts emitting a new one.
#
# Any other key can never equal a request value, so a row that carries one
# never fires. ``UNKNOWN_PATTERN_KEY`` is the stable problem code for it.
DISPATCH_PATTERN_KEYS: frozenset[str] = frozenset(
    {
        "requesting_agent_id",
        "target_agent_id",
        "action_type",
        "domain",
        "workflow_id",
        "agent_use_id",
    }
)
CONTEXT_PATTERN_KEYS: frozenset[str] = frozenset(
    {
        "audit.record_produced",
        "scope.expansion_under_unconfirmed_state",
        "audit_record_type",
        "audit_record_id",
        "run_id",
        "trace_id",
    }
)
ENGINE_PATTERN_KEYS: frozenset[str] = DISPATCH_PATTERN_KEYS | CONTEXT_PATTERN_KEYS
UNKNOWN_PATTERN_KEY = "unknown_pattern_key"

# Keys the case-law admin CLI wrote before CIT-465. They name no request
# field, so rows carrying them never fired. Maps each to the engine key.
LEGACY_PATTERN_KEYS: dict[str, str] = {
    "agent": "requesting_agent_id",
    "target": "target_agent_id",
}

# Key the loader sets on a defective rule in strict mode; the engine treats a
# flagged rule that still fails validation as a violation (deny).
FAIL_CLOSED_KEY = "_fail_closed"


def problem_code(problem: str) -> str:
    """Return the stable ``code`` part of a problem string."""
    return problem.split(":", 1)[0].strip()


def _is_number(value: Any) -> bool:
    # bool is an int subclass but is never a meaningful numeric bound.
    return isinstance(value, Number) and not isinstance(value, bool)


def _parse_json_object(raw: Any) -> tuple[Any, str | None]:
    """Return ``(value, error_code)``; a JSON string is decoded, else as-is."""
    if isinstance(raw, str):
        try:
            return json.loads(raw), None
        except (json.JSONDecodeError, TypeError, ValueError):
            return None, "unparsable"
    return raw, None


def validate_rule(rule: Any) -> list[str]:
    """Problems with one constitutional-layer rule (empty list when valid)."""
    if not isinstance(rule, dict):
        return ["rule_not_object"]
    problems: list[str] = []
    field = rule.get("field")
    if not isinstance(field, str) or not field:
        problems.append("missing_field")
    operator = rule.get("operator", "eq")
    if not isinstance(operator, str) or operator not in RULE_OPERATORS:
        problems.append(f"unknown_operator: {operator!r}")
    elif operator in NUMERIC_OPERATORS and not _is_number(rule.get("value")):
        problems.append(f"non_numeric_operand: {operator}")
    return problems


def validate_layer_rules(raw_rules: Any) -> list[str]:
    """Problems with a layer's raw ``rules`` attribute (JSON string or list).

    A missing or null attribute is a defect (``rules_missing``): it used to
    load as "no rules", which the constitutional review treats as a pass. An
    explicit empty list is valid and means "this layer has no rules".
    """
    if raw_rules is None:
        return ["rules_missing"]
    value, err = _parse_json_object(raw_rules)
    if err is not None:
        return ["rules_unparsable"]
    if not isinstance(value, list):
        return ["rules_not_list"]
    return []


def validate_unit_scope(raw_scope: Any) -> list[str]:
    """Problems with an authority unit's raw ``scope`` attribute.

    ``decision_type`` and ``domain`` must be present with a non-empty string
    value (an explicit ``'*'`` is fine; an absent key is not, because the
    loader would otherwise default it to the wildcard and grant everything).
    ``conditions`` / ``limits`` are optional objects; every limit must be
    numeric.
    """
    if raw_scope is None:
        return ["scope_missing"]
    scope, err = _parse_json_object(raw_scope)
    if err is not None:
        return ["scope_unparsable"]
    if not isinstance(scope, dict):
        return ["scope_not_object"]
    problems: list[str] = []
    for key in ("decision_type", "domain"):
        if key not in scope:
            problems.append(f"missing_{key}")
        elif not isinstance(scope[key], str) or not scope[key]:
            problems.append(f"invalid_{key}")
    conditions = scope.get("conditions")
    if conditions is not None and not isinstance(conditions, dict):
        problems.append("conditions_not_object")
    limits = scope.get("limits")
    if limits is not None:
        if not isinstance(limits, dict):
            problems.append("limits_not_object")
        else:
            for name, bound in limits.items():
                if not _is_number(bound):
                    problems.append(f"non_numeric_limit: {name}")
    return problems


EXPIRY_NOT_NUMERIC = "expiry_not_numeric"


def parse_expiry(raw: Any) -> float | None:
    """Return an authority unit's expiry as epoch seconds, or ``None``.

    ``None`` means the attribute is absent or null (the unit never expires by
    design). Anything else must be a finite number or a numeric string;
    otherwise ``ValueError`` is raised. A NaN would never compare as expired
    and an infinity never expires, so both are refused like text.
    """
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, (Number, str)):
        raise ValueError(f"expiryTimestamp is not numeric: {raw!r}")
    value = float(raw)  # ValueError for text such as "never" or ""
    if not math.isfinite(value):
        raise ValueError(f"expiryTimestamp is not finite: {raw!r}")
    return value


def validate_expiry(raw: Any) -> list[str]:
    """Problems with an authority unit's raw ``expiryTimestamp`` attribute."""
    try:
        parse_expiry(raw)
    except (TypeError, ValueError, OverflowError):
        return [EXPIRY_NOT_NUMERIC]
    return []


def validate_unit_row(item: Any) -> list[str]:
    """Problems with a whole authority-unit row: agent, registry, scope, expiry."""
    if not isinstance(item, dict):
        return ["unit_not_object"]
    problems: list[str] = []
    for attr, code in (("agentId", "missing_agent"), ("registryId", "missing_registry")):
        value = item.get(attr)
        if not isinstance(value, str) or not value:
            problems.append(code)
    problems.extend(validate_unit_scope(item.get("scope")))
    problems.extend(validate_expiry(item.get("expiryTimestamp")))
    return problems


def unknown_pattern_keys(pattern: Any) -> list[str]:
    """Sorted keys of ``pattern`` the engine can never match (empty when none)."""
    if not isinstance(pattern, dict):
        return []
    return sorted(str(k) for k in pattern if k not in ENGINE_PATTERN_KEYS)


def _describe_pattern_key(key: str) -> str:
    replacement = LEGACY_PATTERN_KEYS.get(key)
    return f"{key} (legacy; use {replacement})" if replacement else key


def validate_case_law(row: Any) -> list[str]:
    """Problems with a raw case-law row.

    An empty pattern matches every request. A pattern with a key the engine
    cannot match (``unknown_pattern_key``) never fires.
    """
    if not isinstance(row, dict):
        return ["case_law_not_object"]
    pattern, err = _parse_json_object(row.get("pattern"))
    if err is not None:
        return ["pattern_unparsable"]
    if pattern is None or pattern == {}:
        return ["empty_pattern"]
    if not isinstance(pattern, dict):
        return ["pattern_not_object"]
    unknown = unknown_pattern_keys(pattern)
    if unknown:
        detail = ", ".join(_describe_pattern_key(k) for k in unknown)
        return [f"{UNKNOWN_PATTERN_KEY}: {detail}"]
    return []


# Problem codes ``validate_contract`` reports. A party defect makes the row
# inert (see ``INERT_CONTRACT_CODES``); the others leave a row the engine can
# still match, so strict mode flags it instead of dropping it.
UNKNOWN_CONFLICT_RESOLUTION = "unknown_conflict_resolution"
INVALID_PARTY_PREFIX = "invalid_party_"
INERT_CONTRACT_CODES: frozenset[str] = frozenset(
    {"contract_not_object", "invalid_party_a", "invalid_party_b"}
)
CONFLICT_RESOLUTION_VALUES: tuple[str, ...] = tuple(m.value for m in ConflictResolution)


def _list_problems(row: dict, key: str, code: str) -> list[str]:
    """Problems with an optional list attribute (list, or JSON string of one).

    Absent and null are valid: the loader reads them as an empty list.
    """
    raw = row.get(key)
    if raw is None:
        return []
    value, err = _parse_json_object(raw)
    if err is not None:
        return [f"{code}_unparsable"]
    if not isinstance(value, list):
        return [f"{code}_not_list"]
    return []


def validate_contract(row: Any) -> list[str]:
    """Problems with a raw composition-contract row (empty list when valid).

    * ``partyA`` / ``partyB`` must be non-empty strings (``invalid_party_a``,
      ``invalid_party_b``). A row with another type can never match a request,
      and a list or dict party is unhashable, which breaks the engine's index.
    * ``conflictResolution``, when present, must be one of
      ``CONFLICT_RESOLUTION_VALUES`` (``unknown_conflict_resolution``). The
      loader reads an unknown value as ``default_deny``. An absent key is
      valid and takes that same default.
    * ``invariants`` and ``stopRights``, when present and not null, must be a
      list or a JSON string of one. The check runs on the raw row: the loaded
      contract no longer carries either field and the engine does not read
      them, but a malformed value stays a visible defect.
    """
    if not isinstance(row, dict):
        return ["contract_not_object"]
    problems: list[str] = []
    for key, code in (("partyA", "invalid_party_a"), ("partyB", "invalid_party_b")):
        value = row.get(key)
        if not isinstance(value, str) or not value:
            problems.append(code)
    if "conflictResolution" in row:
        value = row["conflictResolution"]
        if not isinstance(value, str) or value not in CONFLICT_RESOLUTION_VALUES:
            problems.append(f"{UNKNOWN_CONFLICT_RESOLUTION}: {value!r}")
    problems.extend(_list_problems(row, "invariants", "invariants"))
    problems.extend(_list_problems(row, "stopRights", "stop_rights"))
    return problems
