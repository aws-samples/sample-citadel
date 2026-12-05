"""Retry module — pure functions for exponential backoff and retry decisions.

Provides backoff calculation with full jitter and retry eligibility checks
for workflow node execution retry policies.
All functions are pure (no side effects, no AWS calls).

Platform limits (CIT-582 / CIT-594). ``retryPolicy`` is written by the workflow
author, so every number in it is clamped before the step runner uses it:

* ``MAX_RETRIES_PLATFORM_CAP`` (5): the most retries any node gets, whatever
  ``retryPolicy.maxRetries`` says. A malformed or negative value means no
  retries. The cap bounds how long a failing node can keep a run alive.
* ``MAX_BACKOFF_SECONDS_PLATFORM_CAP`` (900): the longest backoff the step
  runner applies. The backoff is applied as the ``DelaySeconds`` of the
  worker-queue message, and SQS accepts at most 900. It is also kept below
  the node stall threshold (``NODE_STALL_TIMEOUT_SECONDS`` x
  ``NODE_STALL_FACTOR``, 1800 s by default) so a delayed retry is never taken
  for a stalled node.

Raise a cap only together with the documentation in
``docs/BLUEPRINTS_WORKFLOWS.md`` (Per-Node Retry Policies).
"""

import math
import random
from decimal import Decimal, InvalidOperation

from common.failure_taxonomy import is_retry_forbidden_by_taxonomy

MAX_RETRIES_PLATFORM_CAP = 5
MAX_BACKOFF_SECONDS_PLATFORM_CAP = 900

DEFAULT_BACKOFF_BASE_SECONDS = 1.0
DEFAULT_BACKOFF_MAX_SECONDS = 60.0


def _as_finite_float(value):
    """Return ``value`` as a float when it is a real number (int, float or
    Decimal, not bool), else ``None``. NaN is rejected; infinities are kept so
    the caller can clamp them."""
    if isinstance(value, bool):
        return None
    if isinstance(value, Decimal):
        try:
            value = float(value)
        except (InvalidOperation, ValueError, OverflowError):
            return None
    if isinstance(value, int):
        try:
            return float(value)
        except OverflowError:
            return float('inf') if value > 0 else float('-inf')
    if isinstance(value, float) and not math.isnan(value):
        return value
    return None


def effective_max_retries(value) -> int:
    """Clamp an author-supplied ``maxRetries`` to ``0..MAX_RETRIES_PLATFORM_CAP``.

    Non-numbers, NaN, booleans and negative values mean no retries. Fractions
    round down.
    """
    number = _as_finite_float(value)
    if number is None or number < 1:
        return 0
    if number >= MAX_RETRIES_PLATFORM_CAP:
        return MAX_RETRIES_PLATFORM_CAP
    return int(number)


def effective_backoff_seconds(value, default: float) -> float:
    """Clamp an author-supplied ``backoffBase`` / ``backoffMax`` to a finite
    value in ``(0, MAX_BACKOFF_SECONDS_PLATFORM_CAP]``. Anything that is not a
    positive number falls back to ``default`` (itself clamped)."""
    cap = float(MAX_BACKOFF_SECONDS_PLATFORM_CAP)
    number = _as_finite_float(value)
    if number is None or number <= 0:
        number = _as_finite_float(default)
        if number is None or number <= 0:
            number = DEFAULT_BACKOFF_BASE_SECONDS
    return min(number, cap)


def backoff_delay_seconds(backoff) -> int:
    """Whole seconds to delay a retry for a computed ``backoff``.

    Rounds up, so the wait is never shorter than computed, and clamps to the
    SQS ``DelaySeconds`` range ``0..MAX_BACKOFF_SECONDS_PLATFORM_CAP``.
    """
    number = _as_finite_float(backoff)
    if number is None or number <= 0:
        return 0
    if number >= MAX_BACKOFF_SECONDS_PLATFORM_CAP:
        return MAX_BACKOFF_SECONDS_PLATFORM_CAP
    return int(math.ceil(number))


def calculate_backoff(attempt: int, base: float, max_delay: float) -> float:
    """Exponential backoff with full jitter: uniform(0, min(base * 2^attempt, max_delay)).

    Args:
        attempt: Zero-based attempt number (0 = first retry).
        base: Base delay in seconds (must be > 0).
        max_delay: Maximum delay cap in seconds (must be > 0).

    Returns:
        A random float in [0, min(base * 2^attempt, max_delay)].
    """
    ceiling = min(base * (2 ** attempt), max_delay)
    return random.uniform(0, ceiling)


def should_retry(error_type: str, retryable_errors: list[str], attempt: int, max_retries: int) -> bool:
    """Determine whether a failed node should be retried.

    Args:
        error_type: The error type string from the failed node.
        retryable_errors: List of error type strings eligible for retry.
        attempt: Current attempt number (zero-based).
        max_retries: Maximum number of retries the author asked for; clamped
            to ``MAX_RETRIES_PLATFORM_CAP`` (malformed values mean none).

    Returns:
        True if the error is retryable and attempts are not exhausted.

    Authority (843a959e): the unified failure taxonomy is AUTHORITATIVE over the
    author-supplied ``retryable_errors`` list. If ``error_type`` classifies to a
    recognised never-retry class (validation / policy-denied / authz /
    indeterminate / approval-absent), retry is refused REGARDLESS of the list —
    a stored definition can NARROW retries but can never WIDEN a never-retry
    class. An unrecognised error is not vetoed here, so the list still governs
    it (see ``failure_taxonomy.is_retry_forbidden_by_taxonomy``).
    """
    # The platform cap applies on top of the author's limit (CIT-582).
    if attempt >= effective_max_retries(max_retries):
        return False
    if is_retry_forbidden_by_taxonomy(error_type):
        return False
    return error_type in retryable_errors
