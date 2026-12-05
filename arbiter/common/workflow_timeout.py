"""Workflow timeout contract shared by the step runner and the timeout watchdog.

The workflow's own ``timeout`` field (seconds) is author-controlled. It is
clamped to ``MAX_WORKFLOW_TIMEOUT_SECONDS`` so an author cannot set it so high
that the watchdog never fails a looping run.

CIT-601: the step runner pins the resolved value on the execution row at start
(``PINNED_TIMEOUT_ATTR``), so editing the blueprint afterwards does not move the
deadline of a run already in flight. ``0`` is the pinned form of "the workflow
had no usable timeout": the deployment default applies.
"""

import math
from decimal import Decimal, InvalidOperation

# Upper bound for a workflow's own ``timeout`` field (24 hours, equal to the
# approval-pause default).
MAX_WORKFLOW_TIMEOUT_SECONDS = 86400

# Execution-row attribute holding the pinned timeout in whole seconds.
PINNED_TIMEOUT_ATTR = 'workflowTimeoutSnapshot'


def resolve_workflow_timeout(raw, default: int) -> int:
    """Resolve a workflow's ``timeout`` field (seconds) to the execution timeout.

    A positive number is used (fractions round down, at least 1 s) and clamped
    to ``MAX_WORKFLOW_TIMEOUT_SECONDS``. Anything else (absent, zero, negative,
    NaN, a bool, a string) returns ``default``, so a malformed field can
    neither disable the timeout nor fail runs at once.
    """
    if isinstance(raw, bool):
        return default
    try:
        number = float(raw) if isinstance(raw, (int, float, Decimal)) else None
    except OverflowError:
        number = math.inf if raw > 0 else -math.inf
    except (InvalidOperation, ValueError):
        number = None
    if number is None or math.isnan(number) or number < 1:
        return default
    if number >= MAX_WORKFLOW_TIMEOUT_SECONDS:
        return MAX_WORKFLOW_TIMEOUT_SECONDS
    return int(number)


def pinned_timeout_seconds(raw) -> int:
    """The value stored at ``PINNED_TIMEOUT_ATTR``: the clamped workflow timeout,
    or ``0`` when the workflow has no usable timeout."""
    return resolve_workflow_timeout(raw, 0)
