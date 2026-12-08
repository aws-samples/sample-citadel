"""Grandfathering rule (release-aware dispatch) — Python port.

Byte-for-byte port of the deterministic branches in
``backend/src/utils/is-grandfathered.ts``'s ``isGrandfatheredPure``. This
is deliberately a PORT of the existing rule, not a second rule: the two
functions must always agree given the same two arguments, so any change
to one's branch logic must be mirrored in the other.

Why a port instead of a cross-language call: the TS helper's I/O wrapper
(``isGrandfathered``) reads SSM via a Lambda-only in-process cache and is
not reachable from the long-running Python arbiter processes (supervisor
Lambda and stepRunner Lambda run in a different runtime with their own
SSM-backed mode cache in ``hierarchy.py``). The PURE rule below has no I/O
and is safe to duplicate verbatim; the I/O-bound SSM read for
``effective_at`` lives in ``hierarchy.py`` (see ``_resolve_effective_at``),
mirroring the same parameter path
(``/citadel/governance/effective_at/{ENVIRONMENT}``) the TS
``governance-flag.ts`` reader uses, exactly the same way
``_resolve_enforcement_mode`` already mirrors ``governance-flag.ts``'s
``enforce`` parameter.

Callers supply whatever ``created_at`` signal they actually have. The
release-dispatch gate (``release_resolution.py`` / the supervisor and
stepRunner dispatch call sites) has no reliable per-agent creation
timestamp today — the arbiter's agent config and workflow node dicts carry
no ``createdAt`` field, and org/agent registry lookups are optional
(``REGISTRY_ENABLED``) — so it always calls this with ``created_at=None``.
That is not a special case here: ``created_at=None`` already falls into
the "malformed input -> conservative bypass" branch the TS rule defines
for exactly this situation (missing/absent data must never harden into a
block), so no additional branching is needed to accommodate it.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any

# Returned by ``hierarchy._resolve_effective_at`` when the cutoff could not
# be read (transport error / invalid value) and no last-known-good value
# exists. Distinct from ``None`` (legitimately "no cutoff yet"): the sentinel
# is NOT grandfathered, so an unreadable cutoff never grandfathers everyone.
EFFECTIVE_AT_UNRESOLVED = "__EFFECTIVE_AT_UNRESOLVED__"


def is_grandfathered_pure(
    created_at: Any,
    effective_at: str | None,
) -> bool:
    """Pure implementation of the grandfathering rule.

    Rule (mirrors ``isGrandfatheredPure`` in ``is-grandfathered.ts``):
      - ``effective_at`` is ``None`` or ``''`` -> True (pre-shadow-flip;
        everyone grandfathered).
      - malformed ``created_at`` (not a non-empty string) -> True
        (conservative bypass — a data defect must not become a hard
        failure).
      - ``created_at < effective_at`` (ISO-8601 lexicographic
        comparison) -> True.
      - ``created_at == effective_at`` -> False (the exact cutoff is NOT
        grandfathered).
      - ``created_at > effective_at`` -> False.
    """
    # Unreadable cutoff: fail closed. Handled before the parity-guarded rule
    # because the sentinel is a Python-side degraded-read signal with no TS
    # equivalent (the TS rule only ever sees a real cutoff or null).
    if effective_at == EFFECTIVE_AT_UNRESOLVED:
        return False
    # PARITY-GUARD:BEGIN — mirrored verbatim in
    # backend/src/utils/is-grandfathered.ts's isGrandfatheredPure. If you
    # change the logic between these markers, you MUST update BOTH
    # implementations AND recompute the sha256 in
    # backend/src/utils/grandfathering-parity-cases.json (regionHashes.python),
    # or the parity guard test will fail. See finding 887db42a.
    # Pre-shadow-flip (no cutoff set): everyone is grandfathered.
    if effective_at is None or effective_at == "":
        return True
    # Conservative fallback for malformed/absent created_at data: bypass
    # rather than block.
    if not isinstance(created_at, str) or created_at == "":
        return True
    # ISO-8601 strings compare correctly lexicographically when
    # timezone-normalized, matching the TS side's string comparison.
    return created_at < effective_at
    # PARITY-GUARD:END


# ---------------------------------------------------------------------------
# Mode-aware decision (G27: fail-closed on a missing cutoff)
#
# Lives OUTSIDE the parity-guarded region on purpose, like the
# ``EFFECTIVE_AT_UNRESOLVED`` short-circuit above: it layers a mode-aware
# policy on top of the shared pure rule and never edits that rule, so the
# region hashes in ``grandfathering-parity-cases.json`` do not change. The
# TypeScript twin is ``decideGrandfathered`` in
# ``backend/src/utils/is-grandfathered.ts``; both are pinned to the shared
# ``backend/src/utils/grandfathering-decision-parity-cases.json``.
# ---------------------------------------------------------------------------

# ``GovernanceModeUnresolved`` Reason / decision reason for "the mode is
# shadow or strict but there is no usable grandfathering cutoff".
CUTOFF_MISSING = "cutoff_missing"

# The seeded ``/citadel/governance/effective_at/{env}`` placeholder.
EMPTY_CUTOFF_PLACEHOLDER = "__EMPTY__"

# Modes in which a missing cutoff must not grandfather anyone. ``permissive``
# is telemetry-only and keeps treating "no cutoff" as "grandfather everyone".
CUTOFF_REQUIRED_MODES = frozenset({"shadow", "strict"})


@dataclass(frozen=True)
class GrandfatherDecision:
    """Outcome of :func:`decide_grandfathered`.

    ``reason`` is ``None`` unless the decision was forced by a missing cutoff
    (``CUTOFF_MISSING``); the plain rule outcome carries no reason.
    """

    grandfathered: bool
    reason: str | None = None


def is_cutoff_missing(effective_at: Any) -> bool:
    """True when ``effective_at`` is not a usable cutoff.

    Missing: ``None``, ``''``, the ``'__EMPTY__'`` seed placeholder, the
    ``EFFECTIVE_AT_UNRESOLVED`` sentinel, a non-string, or a string that is
    not an ISO-8601 timestamp (the same ``datetime.fromisoformat`` test the
    SSM reader in ``hierarchy.py`` applies before it accepts a value).
    """
    if not isinstance(effective_at, str):
        return True
    if effective_at in ("", EMPTY_CUTOFF_PLACEHOLDER, EFFECTIVE_AT_UNRESOLVED):
        return True
    try:
        datetime.fromisoformat(effective_at)
    except ValueError:
        return True
    return False


def decide_grandfathered(
    created_at: Any,
    effective_at: str | None,
    mode: str | None,
) -> GrandfatherDecision:
    """Mode-aware grandfathering decision.

    * ``mode`` is ``shadow`` or ``strict`` and the cutoff is missing
      (:func:`is_cutoff_missing`): NOT grandfathered, reason ``cutoff_missing``.
      Strict callers then block; shadow callers record a would-block.
    * Anything else: exactly :func:`is_grandfathered_pure` with no reason, so
      ``permissive`` (and any unknown mode) is unchanged.
    """
    if mode in CUTOFF_REQUIRED_MODES and is_cutoff_missing(effective_at):
        return GrandfatherDecision(grandfathered=False, reason=CUTOFF_MISSING)
    return GrandfatherDecision(
        grandfathered=is_grandfathered_pure(created_at, effective_at)
    )


# ---------------------------------------------------------------------------
# Release dispatch gate: an unreadable creation time grandfathers nobody (CIT-713)
#
# Also OUTSIDE the parity-guarded region. ``is_grandfathered_pure`` treats an
# absent or malformed ``created_at`` as "predates the cutoff" so a data defect
# never becomes a hard failure. The release gate used to feed it a ``created_at``
# that was always absent, which made that bypass the only outcome. Under strict
# the gate must not read "could not tell when this agent was created" as
# "created before the cutoff", so it goes through this wrapper instead.
# ---------------------------------------------------------------------------

# ``grandfather_reason`` on a refusal caused by a ``created_at`` the gate could
# not read from the agent's stored row.
CREATED_AT_UNRESOLVED = "created_at_unresolved"


def decide_release_grandfathered(
    created_at: Any,
    effective_at: str | None,
    mode: str | None,
) -> GrandfatherDecision:
    """:func:`decide_grandfathered`, except that strict refuses an agent whose
    ``created_at`` is not a non-empty string.

    A missing cutoff keeps its own reason (``cutoff_missing``). Permissive and
    shadow are unchanged: the gate only records a would-block there.
    """
    decision = decide_grandfathered(created_at, effective_at, mode)
    if (
        mode == "strict"
        and decision.reason is None
        and (not isinstance(created_at, str) or created_at == "")
    ):
        return GrandfatherDecision(
            grandfathered=False, reason=CREATED_AT_UNRESOLVED
        )
    return decision
