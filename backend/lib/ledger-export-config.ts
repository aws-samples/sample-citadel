/**
 * Settings of the governance-ledger archive bucket (CIT-569), read from the
 * environment at synth time. Invalid values fail the synth: a silent default
 * on a retention setting would be a surprise nobody sees until an audit.
 *
 *   LEDGER_EXPORT_LOCK_MODE         governance (default) | compliance, in any
 *                                   case; unset or empty means governance
 *   LEDGER_EXPORT_RETENTION_DAYS    positive integer, default 2555 (7 years)
 *
 * Governance mode lets a principal holding s3:BypassGovernanceRetention shorten
 * or remove a lock, so a wrong retention length can still be corrected. It is
 * the initial setting. Compliance mode cannot be shortened or removed by
 * anyone, the account root included, for the whole retention period, so a
 * mistake cannot be undone.
 *
 * Recommendation: start with governance. Once the retention length is settled
 * and the first exports are verified, switch a regulated production
 * environment to compliance, because only compliance makes the archive
 * tamper-proof against a privileged insider or a stolen admin credential.
 * Switching changes the bucket's default retention for new objects only;
 * objects already written keep the mode they were locked with. See
 * docs/DEPLOYMENT.md (Ledger export) and docs/RUNBOOKS.md,
 * citadel-ledger-export-lag.
 */
export type LedgerExportLockMode = "governance" | "compliance";

export interface LedgerExportConfig {
  lockMode: LedgerExportLockMode;
  retentionDays: number;
}

export const DEFAULT_LEDGER_EXPORT_RETENTION_DAYS = 2555;

export function resolveLedgerExportConfig(
  env: Record<string, string | undefined> = process.env,
): LedgerExportConfig {
  // An unset variable and an empty one (a CI variable that was never defined
  // expands to "") both mean the default.
  const configuredMode = env.LEDGER_EXPORT_LOCK_MODE?.trim();
  const rawMode = (configuredMode || "governance").toLowerCase();
  if (rawMode !== "governance" && rawMode !== "compliance") {
    throw new Error(
      `Invalid LEDGER_EXPORT_LOCK_MODE '${env.LEDGER_EXPORT_LOCK_MODE}'. ` +
        "Must be 'governance' or 'compliance'.",
    );
  }

  const rawDays = env.LEDGER_EXPORT_RETENTION_DAYS;
  let retentionDays = DEFAULT_LEDGER_EXPORT_RETENTION_DAYS;
  if (rawDays !== undefined && rawDays !== "") {
    if (!/^[1-9]\d*$/.test(rawDays)) {
      throw new Error(
        `Invalid LEDGER_EXPORT_RETENTION_DAYS '${rawDays}'. ` +
          "Must be a positive integer number of days.",
      );
    }
    retentionDays = Number(rawDays);
  }
  return { lockMode: rawMode, retentionDays };
}
