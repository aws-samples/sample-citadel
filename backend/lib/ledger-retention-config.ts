/**
 * The governance ledger TTL setting (CIT-649), read from the environment at
 * synth time. An invalid value fails the synth, like the archive settings in
 * ledger-export-config.ts: a silent default on a retention setting would be a
 * surprise nobody sees until an audit.
 *
 *   LEDGER_RETENTION_DAYS   integer from 30 to 3650, default 365
 *
 * The value is the number of days a governance ledger row or an approval grant
 * stays in the ledger table before DynamoDB's TTL deletes it. The scheduled
 * export (ArbiterStack) keeps a copy in the archive bucket for
 * LEDGER_EXPORT_RETENTION_DAYS. The bounds and their reasons are on
 * MIN_LEDGER_RETENTION_DAYS and MAX_LEDGER_RETENTION_DAYS in
 * src/utils/ledger-retention.ts, which the writers share.
 *
 * Every function that writes a ledger row or an approval grant gets the
 * setting as an environment variable through `ledgerRetentionEnv()`. Changing
 * it does not rewrite the `ttl` of rows already written. See
 * docs/DEPLOYMENT.md (Ledger retention).
 */
import { parseLedgerRetentionDays } from "../src/utils/ledger-retention";

export function resolveLedgerRetentionDays(
  env: Record<string, string | undefined> = process.env,
): number {
  return parseLedgerRetentionDays(env.LEDGER_RETENTION_DAYS);
}

/**
 * The environment entry a ledger-writing function carries. Spread it into the
 * function's `environment`, or pass it to `addEnvironment` one key at a time.
 */
export function ledgerRetentionEnv(
  env: Record<string, string | undefined> = process.env,
): { LEDGER_RETENTION_DAYS: string } {
  return { LEDGER_RETENTION_DAYS: String(resolveLedgerRetentionDays(env)) };
}
