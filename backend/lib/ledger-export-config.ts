/**
 * Settings of the governance-ledger archive bucket (CIT-569), read from the
 * environment at synth time. Invalid values fail the synth: a silent default
 * on a retention setting would be a surprise nobody sees until an audit.
 *
 *   LEDGER_EXPORT_LOCK_MODE         governance (default) | compliance
 *   LEDGER_EXPORT_RETENTION_DAYS    positive integer, default 2555 (7 years)
 *
 * Governance mode lets a principal holding s3:BypassGovernanceRetention shorten
 * or remove a lock, so it is safe to try in a non-production environment.
 * Compliance mode cannot be shortened or removed by anyone, the account root
 * included, for the whole retention period: choose it for production only as
 * an explicit decision with the retention length agreed, because a mistake
 * cannot be undone. See docs/RUNBOOKS.md, citadel-ledger-export-lag.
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
  const rawMode = (env.LEDGER_EXPORT_LOCK_MODE ?? "governance").toLowerCase();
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
