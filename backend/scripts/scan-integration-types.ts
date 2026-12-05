/**
 * Read-only scan: integration rows whose type has no connector (CIT-574).
 *
 * The GraphQL `IntegrationType` enum used to list SHAREPOINT, SALESFORCE and
 * GITHUB although no connector spec exists for them. They are removed from the
 * enum, so AppSync can no longer serialise a stored row of one of those types
 * (the `integrationType` field of the row becomes an enum error). Run this
 * scan before deploying the schema change: it lists every row in the
 * integrations table whose type is not a connector-registry key, so an owner
 * can decide what to do with them. The scan has no `--apply`, imports no write
 * command and never calls a write method.
 *
 * Output is one `[FINDING]` line per row (`integrationId`, `type`,
 * `organisation`) and a count summary. It prints no credentials, config or
 * secret ARN.
 *
 * Usage:
 *   npm run integrations:scan-types -- --env <env> [--region <r>]
 *   npm run integrations:scan-types -- --table <table-name> [--region <r>]
 *
 * Table name: `--table` wins. Otherwise the script reads the outputs of the
 * `citadel-backend-<env>` stack and takes the first output whose key contains
 * `IntegrationsTable` (CDK emits `ExportsOutputRef...IntegrationsTable...` when
 * another stack consumes the table). When the stack has no such output it
 * falls back to the fixed name `citadel-integrations-<env>` that
 * `backend-stack.ts` gives the table, and says so.
 *
 * Permissions: `dynamodb:Scan` on the table, `cloudformation:DescribeStacks`
 * on the backend stack (not needed with `--table`).
 *
 * Exit code: 1 when any row has an unknown type or the scan failed, else 0.
 */
import {
  CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { isConnectorTypeSupported } from "../src/utils/connector-registry";
import { resolveRegionOrExit } from "./lib/resolve-region";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: --env <env> | --table <table-name> [--region <r>]\n" +
  "This scan is read-only: there is no --apply.";

const KNOWN_FLAGS = new Set(["--env", "--table", "--dry-run"]);
const ENV_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface ScanArgs {
  env: string | undefined;
  table: string | undefined;
}

export function parseArgs(argv: string[]): ScanArgs {
  let env: string | undefined;
  let table: string | undefined;

  const fail = (msg: string): never => {
    console.error(`${msg}\n${USAGE}`);
    return process.exit(1);
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply")
      fail("--apply is not supported: this scan is read-only");
    if (!KNOWN_FLAGS.has(arg)) fail(`Unknown flag: ${arg}`);
    switch (arg) {
      case "--env":
        env = argv[++i] || undefined;
        break;
      case "--table":
        table = argv[++i] || undefined;
        break;
      case "--dry-run":
        break; // the scan is always a dry run
    }
  }

  if (!env && !table) fail("Pass --env <env> or --table <table-name>");
  if (env && !ENV_PATTERN.test(env))
    fail(`--env must match ${ENV_PATTERN} (got "${env}")`);
  return { env, table };
}

// ---------------------------------------------------------------------------
// Classification (pure, exported for unit tests)
// ---------------------------------------------------------------------------

/** The attributes the scan reads from an integrations-table row. */
export interface IntegrationRow {
  PK?: unknown;
  integrationId?: unknown;
  integrationType?: unknown;
  orgId?: unknown;
}

export interface Finding {
  integrationId: string;
  /** The stored type, or `(missing)` when the row has none. */
  type: string;
  /** The row's organisation, `orgId` first, else the `ORG#` partition key. */
  organisation: string;
}

export interface ScanResult {
  rowsScanned: number;
  supported: number;
  findings: Finding[];
  /** Findings grouped by stored type. */
  unknownByType: Record<string, number>;
}

export const MISSING_TYPE = "(missing)";
const UNKNOWN = "(unknown)";

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function organisationOf(row: IntegrationRow): string {
  const orgId = str(row.orgId);
  if (orgId) return orgId;
  const pk = str(row.PK);
  if (pk && pk.startsWith("ORG#") && pk.length > 4) return pk.slice(4);
  return UNKNOWN;
}

/**
 * Lists rows whose `integrationType` is not a connector-registry key.
 * `isSupported` defaults to the registry's own check, so the scan and
 * `createIntegration` accept exactly the same set.
 */
export function classifyIntegrationRows(
  rows: IntegrationRow[],
  isSupported: (type: string) => boolean = isConnectorTypeSupported,
): ScanResult {
  const result: ScanResult = {
    rowsScanned: rows.length,
    supported: 0,
    findings: [],
    unknownByType: {},
  };
  for (const row of rows) {
    const type = str(row.integrationType);
    if (type !== undefined && isSupported(type)) {
      result.supported++;
      continue;
    }
    const shown = type ?? MISSING_TYPE;
    result.findings.push({
      integrationId: str(row.integrationId) ?? UNKNOWN,
      type: shown,
      organisation: organisationOf(row),
    });
    result.unknownByType[shown] = (result.unknownByType[shown] ?? 0) + 1;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Table name resolution (pure, exported for unit tests)
// ---------------------------------------------------------------------------

export interface StackOutput {
  OutputKey?: string;
  OutputValue?: string;
}

export interface ResolvedTable {
  table: string;
  source: "flag" | "stack-output" | "fixed-name";
}

export function resolveTableName(
  args: ScanArgs,
  outputs: StackOutput[],
): ResolvedTable {
  if (args.table) return { table: args.table, source: "flag" };
  const fromOutput = outputs.find(
    (o) => o.OutputKey?.includes("IntegrationsTable") && o.OutputValue,
  );
  if (fromOutput?.OutputValue) {
    return { table: fromOutput.OutputValue, source: "stack-output" };
  }
  return { table: `citadel-integrations-${args.env}`, source: "fixed-name" };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface ScanDeps {
  /** Outputs of `citadel-backend-<env>`; not called when `--table` is given. */
  loadStackOutputs: (stackName: string) => Promise<StackOutput[]>;
  /** Every row of the table (a full scan, read only). */
  loadRows: (table: string) => Promise<IntegrationRow[]>;
}

export async function runScanIntegrationTypes(
  args: ScanArgs,
  deps: ScanDeps,
): Promise<ScanResult> {
  const outputs = args.table
    ? []
    : await deps.loadStackOutputs(`citadel-backend-${args.env}`);
  const { table, source } = resolveTableName(args, outputs);
  const rows = await deps.loadRows(table);
  const result = classifyIntegrationRows(rows);

  console.log("--- Integration type scan (read-only) ---");
  console.log(`table:             ${table} (${source})`);
  for (const f of result.findings) {
    console.log(
      `[FINDING] integrationId=${f.integrationId} type=${f.type} organisation=${f.organisation}`,
    );
  }
  console.log("--- Summary ---");
  console.log(`rows scanned:      ${result.rowsScanned}`);
  console.log(`supported:         ${result.supported}`);
  console.log(`unknown type:      ${result.findings.length}`);
  for (const [type, n] of Object.entries(result.unknownByType)) {
    console.log(`  ${type}: ${n}`);
  }
  if (source === "fixed-name") {
    console.log(
      `note: stack ${`citadel-backend-${args.env}`} has no IntegrationsTable output, so the fixed table name was used; pass --table to override`,
    );
  }
  return result;
}

async function loadStackOutputsFromCloudFormation(
  region: string,
  stackName: string,
): Promise<StackOutput[]> {
  const cfn = new CloudFormationClient({ region });
  const resp = await cfn.send(
    new DescribeStacksCommand({ StackName: stackName }),
  );
  return resp.Stacks?.[0]?.Outputs ?? [];
}

async function loadRowsFromTable(
  region: string,
  table: string,
): Promise<IntegrationRow[]> {
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const rows: IntegrationRow[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const resp = await doc.send(
      new ScanCommand({
        TableName: table,
        ProjectionExpression: "PK, integrationId, integrationType, orgId",
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      }),
    );
    rows.push(...((resp.Items ?? []) as IntegrationRow[]));
    lastKey = resp.LastEvaluatedKey;
  } while (lastKey);
  return rows;
}

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const args = parseArgs(rest);
  const result = await runScanIntegrationTypes(args, {
    loadStackOutputs: (stackName) =>
      loadStackOutputsFromCloudFormation(region, stackName),
    loadRows: (table) => loadRowsFromTable(region, table),
  });
  process.exitCode = result.findings.length > 0 ? 1 : 0;
}

const isCjsEntrypoint =
  typeof require !== "undefined" && require.main === module;
const isEsmEntrypoint = typeof require === "undefined";

if (isCjsEntrypoint || isEsmEntrypoint) {
  main().catch((err) => {
    console.error("Fatal:", err);
    process.exit(1);
  });
}
