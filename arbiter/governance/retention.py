"""Retention of governance ledger rows and approval grants (CIT-569, CIT-649).

One figure for every Python writer into the governance ledger table
(``ledger.write_finding``, ``tool_approval.consume``). Mirrored by
``backend/src/utils/ledger-retention.ts`` for the TypeScript writers; the
two are pinned equal by ``backend/src/utils/__tests__/ledger-retention.test.ts``.

The rows used to expire after 90 days, which is shorter than the audit trail a
regulated tenant needs. The DynamoDB ``ttl`` attribute still deletes rows after
this window; ``arbiter/ledgerExport`` copies every inserted row to a
KMS-encrypted, Object Lock bucket first (docs/RUNBOOKS.md, ``citadel-ledger-export-lag``).

The window is a per-environment setting, the ``LEDGER_RETENTION_DAYS``
environment variable. The stacks read it at synth time, reject a bad value, and
set it on every function that writes a ledger row or an approval grant. A writer
reads it when it stamps a row (:func:`ledger_retention_days`); one that does not
receive it, or receives a value outside the bounds, keeps 365. Changing the
setting does not rewrite the ``ttl`` of rows already written.
"""

import logging
import os

logger = logging.getLogger(__name__)

# The window when the setting is absent: what every environment had before CIT-649.
DEFAULT_LEDGER_RETENTION_DAYS = 365

# Shortest window the setting accepts. It is above every approval wait the
# ledger backs (a tool approval grant is valid for at most 24 hours, the longest
# approval policy timeout is seven days), and leaves 28 days between the export
# lag alarm (36 hours) and the first row expiring. The reasoning is in
# backend/src/utils/ledger-retention.ts.
MIN_LEDGER_RETENTION_DAYS = 30

# Longest window the setting accepts: ten years.
MAX_LEDGER_RETENTION_DAYS = 3650


def ledger_retention_days() -> int:
    """The window a writer stamps on a row, in days.

    Read from the function's environment at call time. The stacks reject a bad
    value at synth, so a writer that sees one keeps the default rather than
    failing a ledger write over configuration.
    """
    raw = os.environ.get("LEDGER_RETENTION_DAYS")
    if raw is None or raw == "":
        return DEFAULT_LEDGER_RETENTION_DAYS
    # str.isdecimal() also accepts non-ASCII digits, so match ASCII explicitly.
    if raw.isascii() and raw.isdecimal() and not raw.startswith("0"):
        days = int(raw)
        if MIN_LEDGER_RETENTION_DAYS <= days <= MAX_LEDGER_RETENTION_DAYS:
            return days
    logger.warning(
        "Invalid LEDGER_RETENTION_DAYS %r (must be an integer from %d to %d); using %d",
        raw,
        MIN_LEDGER_RETENTION_DAYS,
        MAX_LEDGER_RETENTION_DAYS,
        DEFAULT_LEDGER_RETENTION_DAYS,
    )
    return DEFAULT_LEDGER_RETENTION_DAYS
