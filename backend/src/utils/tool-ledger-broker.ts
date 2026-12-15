/**
 * Names of the tool-execution ledger broker and the smoke fixture (CIT-834).
 *
 * The agent child that runs agent code holds no credential for the ledger
 * table. Its idempotency hook calls a broker function behind an AWS_IAM
 * function URL, signed with the agent's own session, and the broker holds the
 * ledger grants (arbiter/ledgerBroker/index.py). The broker is deliberately
 * outside the `citadel-cap-` family: an integration role may invoke only that
 * family (CIT-782), so no integration can ever be pointed at the ledger.
 *
 * No imports, so the CDK app, the Lambdas and the boundary share one
 * definition.
 */

/** Function-name prefix of the ledger broker (`citadel-tool-ledger-<env>`). */
export const TOOL_LEDGER_BROKER_PREFIX = "citadel-tool-ledger-";

export function toolLedgerBrokerName(environment: string): string {
  return `${TOOL_LEDGER_BROKER_PREFIX}${environment}`;
}

/** Table-name prefix of the non-production idempotency smoke table. */
export const SMOKE_MARKER_TABLE_PREFIX = "citadel-smoke-idempotency-";

export function smokeMarkerTableName(environment: string): string {
  return `${SMOKE_MARKER_TABLE_PREFIX}${environment}`;
}

/**
 * The name of the seeded diagnostic agent whose tool writes the smoke marker.
 * Dispatch passes the agent's registry record id, never this name.
 */
export const SMOKE_FIXTURE_AGENT_ID = "smoke-idempotency-agent";

/** The module the seeder bundles for the smoke agent (its row's `codeKey`). */
export const SMOKE_FIXTURE_MODULE_FILENAME = "smoke_idempotency_agent.py";

/** The `createdBy` the seeder (`arbiter/seedConfig/index.py`) writes on its rows. */
export const SEEDER_CREATED_BY = "seedConfig";
