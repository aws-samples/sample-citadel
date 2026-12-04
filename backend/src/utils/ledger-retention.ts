/**
 * ledger-retention.ts — how long governance ledger rows and approval grants
 * are kept (CIT-569).
 *
 * One figure for every TypeScript writer into the governance ledger table
 * (governance-ledger-writer, the release / rollback / eval-drift finding
 * writers and the tool-approval grant writer). Mirrored by
 * arbiter/governance/retention.py for the Python writers; the two are pinned
 * equal by `__tests__/ledger-retention.test.ts`.
 *
 * Rows used to expire after 90 days, shorter than the audit trail a regulated
 * tenant needs. The DynamoDB `ttl` attribute still deletes rows after this
 * window, so the scheduled ledger export (arbiter/ledgerExport) copies every
 * inserted row to a KMS-encrypted Object Lock bucket first.
 */
export const LEDGER_RETENTION_DAYS = 365;
