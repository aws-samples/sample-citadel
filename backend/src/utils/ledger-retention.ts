/**
 * ledger-retention.ts — how long governance ledger rows and approval grants
 * are kept (CIT-569, CIT-649).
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
 *
 * The window is a per-environment setting, `LEDGER_RETENTION_DAYS`. The stacks
 * read it at synth time, reject a bad value (`parseLedgerRetentionDays`), and
 * set it on every function that writes a ledger row or an approval grant. A
 * writer reads it when it stamps a row (`ledgerRetentionDays`); one that does
 * not receive it keeps 365. Changing the setting does not rewrite the `ttl` of
 * rows already written.
 */

/** The window when the setting is absent: what every environment had before CIT-649. */
export const DEFAULT_LEDGER_RETENTION_DAYS = 365;

/**
 * Shortest window the setting accepts. It is above every approval wait the
 * ledger backs: a tool approval grant is valid for at most 24 hours
 * (`clampValidity` in lambda/utils/tool-approval-grant-writer.ts) and the
 * longest approval policy timeout is seven days (`maxTimeoutSeconds` in
 * lambda/utils/approval-policy-validation.ts). A grant or its single-use
 * consumption marker therefore never expires while the approval can still be
 * open. It also leaves 28 days between the export lag alarm (36 hours) and the
 * first row expiring, for an operator to repair a stalled export before
 * DynamoDB deletes rows the archive does not hold yet.
 */
export const MIN_LEDGER_RETENTION_DAYS = 30;

/**
 * Longest window the setting accepts: ten years. It keeps the `ttl` a sane
 * epoch. An audit trail kept longer than the table needs belongs in the
 * archive bucket (LEDGER_EXPORT_RETENTION_DAYS, default 2555), not in hot
 * storage.
 */
export const MAX_LEDGER_RETENTION_DAYS = 3650;

/**
 * Parses the setting strictly, for the synth: unset or empty means the
 * default; anything but an integer from MIN to MAX throws.
 */
export function parseLedgerRetentionDays(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_LEDGER_RETENTION_DAYS;
  const days = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
  if (
    !Number.isInteger(days) ||
    days < MIN_LEDGER_RETENTION_DAYS ||
    days > MAX_LEDGER_RETENTION_DAYS
  ) {
    throw new Error(
      `Invalid LEDGER_RETENTION_DAYS '${raw}'. Must be an integer number of ` +
        `days from ${MIN_LEDGER_RETENTION_DAYS} to ${MAX_LEDGER_RETENTION_DAYS}.`,
    );
  }
  return days;
}

/**
 * The window a writer stamps on a row, read from the function's environment
 * at call time. The stacks reject a bad value at synth, so a writer that sees
 * one keeps the default rather than failing a ledger write over configuration.
 */
export function ledgerRetentionDays(): number {
  try {
    return parseLedgerRetentionDays(process.env.LEDGER_RETENTION_DAYS);
  } catch (err) {
    console.warn(
      JSON.stringify({
        level: "WARN",
        component: "ledger-retention",
        message: `${(err as Error).message} Using ${DEFAULT_LEDGER_RETENTION_DAYS}.`,
      }),
    );
    return DEFAULT_LEDGER_RETENTION_DAYS;
  }
}
