"""Retention of governance ledger rows and approval grants (CIT-569).

One figure for every Python writer into the governance ledger table
(``ledger.write_finding``, ``tool_approval.consume``). Mirrored by
``backend/src/utils/ledger-retention.ts`` for the TypeScript writers; the
two are pinned equal by ``backend/src/utils/__tests__/ledger-retention.test.ts``.

The rows used to expire after 90 days, which is shorter than the audit trail a
regulated tenant needs. The DynamoDB ``ttl`` attribute still deletes rows after
this window; ``arbiter/ledgerExport`` copies every inserted row to a
KMS-encrypted, Object Lock bucket first (docs/RUNBOOKS.md, ``citadel-ledger-export-lag``).
"""

LEDGER_RETENTION_DAYS = 365
