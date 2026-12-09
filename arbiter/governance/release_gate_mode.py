"""Enforcement mode of the release-aware dispatch gate (CIT-734).

The release gate (``arbiter/supervisor/index.py`` step 5b and
``arbiter/stepRunner/executor.py`` ``_release_gate_refusal``) used to follow the
shared governance mode, ``/citadel/governance/enforce/{env}``. Moving that mode
to ``strict`` therefore also switched the release gate on, before any agent had
a release pointer. The gate now has its own staged mode parameter:

    /citadel/governance/release-gate/{env}

seeded ``shadow`` outside production and ``strict`` in production
(``backend/lib/arbiter-stack.ts``), and flipped by an operator with
``aws ssm put-parameter --overwrite`` (docs/RELEASE_RUNBOOK.md). The Lambda
learns the parameter name from ``RELEASE_GATE_MODE_PARAMETER``.

The reader mirrors ``hierarchy._resolve_deployment_enforcement_mode``: the same
allowed values, the same 300 s cache and 30 s failure retry, the same
last-known-good rule, and an unreadable parameter reads ``strict``. The
effective mode is the stricter of the parameter and the dispatching
organisation's ``enforcementMode`` override, so an organisation can tighten the
gate and never loosen it.

Only the two release decisions read this. Every other gate keeps the shared
mode from ``load_governance_state``.
"""

from __future__ import annotations

import logging
import os
import time
from typing import Any

from . import hierarchy

logger = logging.getLogger(__name__)

# Maps parameter name to (mode, loaded_at). Holds only successfully read
# values, so an entry is always a last-known-good value, even once expired.
_mode_cache: dict[str, tuple[str, float]] = {}

# Maps parameter name to the time before which a failed read is not retried.
_mode_retry_after: dict[str, float] = {}

# One warning per cold start when the parameter name is not configured.
_parameter_unset_warned: bool = False


def _resolve_release_gate_parameter_mode(force_reload: bool = False) -> str:
    """Read ``RELEASE_GATE_MODE_PARAMETER``'s value, failing closed.

    1. Variable unset: ``'strict'`` without an AWS read; one WARNING and one
       ``GovernanceModeUnresolved`` (Reason ``environment_unset``) per cold
       start.
    2. SSM error or a value outside ``permissive|shadow|strict``: the
       last-known-good value if there is one, else ``'strict'``. Emits
       ``GovernanceModeUnresolved`` (Reason ``ssm_error`` | ``invalid_value``)
       and retries after 30 s instead of caching the failure.
    3. Success: cached for 300 s.

    An unreadable parameter must never weaken the gate, so the default is
    ``strict``, the same rule as the shared mode.
    """
    global _parameter_unset_warned  # noqa: PLW0603
    name = os.environ.get("RELEASE_GATE_MODE_PARAMETER")
    if not name:
        if not _parameter_unset_warned:
            _parameter_unset_warned = True
            logger.warning(
                "release gate mode resolved fail-closed to strict: "
                "RELEASE_GATE_MODE_PARAMETER not set",
            )
            hierarchy._emit_unresolved_metric("environment_unset")
        return hierarchy._DEFAULT_ENFORCEMENT_MODE

    now = time.time()
    last_known_good = _mode_cache.get(name)

    if not force_reload:
        if last_known_good is not None:
            mode, loaded_at = last_known_good
            if now - loaded_at < hierarchy._MODE_CACHE_TTL_SECONDS:
                return mode
        retry_after = _mode_retry_after.get(name)
        if retry_after is not None and now < retry_after:
            return (
                last_known_good[0]
                if last_known_good
                else hierarchy._DEFAULT_ENFORCEMENT_MODE
            )

    reason: str | None = None
    error: BaseException | None = None
    raw_value: Any = None
    try:
        response = hierarchy._get_ssm_client().get_parameter(Name=name)
        raw_value = response.get("Parameter", {}).get("Value")
        if raw_value not in hierarchy._VALID_ENFORCEMENT_MODES:
            reason = "invalid_value"
    except Exception as e:  # any SSM failure: missing param, IAM, throttling, network
        reason = "ssm_error"
        error = e

    if reason is None:
        _mode_cache[name] = (raw_value, now)
        _mode_retry_after.pop(name, None)
        return raw_value

    fallback = (
        last_known_good[0] if last_known_good else hierarchy._DEFAULT_ENFORCEMENT_MODE
    )
    _mode_retry_after[name] = now + hierarchy._MODE_FAILURE_RETRY_TTL_SECONDS
    extra = {
        "governance_flag_defaulted": True,
        "governance_flag_defaulted_reason": reason,
    }
    logger.warning(
        "Release gate mode parameter %s is unreadable (%s: %s); using %r (%s); "
        "retrying in %ds.",
        name,
        reason,
        raw_value if reason == "invalid_value" else error,
        fallback,
        "last-known-good" if last_known_good else "fail-closed default",
        hierarchy._MODE_FAILURE_RETRY_TTL_SECONDS,
        extra=extra,
    )
    hierarchy._emit_unresolved_metric(reason)
    return fallback


def resolve_release_gate_mode(
    org_id: str | None = None, force_reload: bool = False
) -> str:
    """The mode the release gate runs in for a dispatch by ``org_id``.

    The stricter of the release-gate parameter and the organisation's
    ``enforcementMode`` override (``permissive`` < ``shadow`` < ``strict``).
    The override can only tighten. ``org_id`` is the organisation NAME the
    dispatch carries; ``None`` or empty means no override. An unreadable
    organisation row reads as no override (``hierarchy._get_org_override``
    never raises), so the parameter is the floor.

    Never raises.
    """
    deployment = _resolve_release_gate_parameter_mode(force_reload=force_reload)
    if deployment == "strict":
        return deployment
    override = hierarchy._get_org_override(org_id, force_reload=force_reload)
    return hierarchy.effective_enforcement_mode(deployment, override.mode)


def __reset_release_gate_mode_cache_for_test() -> None:
    """Clear the process-local caches. Test-only helper."""
    global _parameter_unset_warned  # noqa: PLW0603
    _mode_cache.clear()
    _mode_retry_after.clear()
    _parameter_unset_warned = False
