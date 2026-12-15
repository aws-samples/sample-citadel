/**
 * Read-only report: agents-table rows that are behind the registry (CIT-780).
 *
 * Before the CIT-780 fix, registry-sync dropped the second of two GA events
 * that shared one EventBridge second, so a row could keep PENDING_APPROVAL
 * after the registry approved the record. This report scans the agents table
 * and compares each row's `registryStatus` with the status the registry holds
 * for the record (GetRegistryRecord, one call at a time). It writes nothing:
 * the only DynamoDB command is Scan, the only registry call is a read, and
 * there is no `--apply`.
 *
 * Output: `agentId=<id> row=<status> registry=<status>` per row behind, then
 * a summary. Ids and statuses only. A row keyed by the record id is repaired,
 * one record at a time, by the owner-run
 * `backfill-list-projection.ts --record-id <id>`; do not repair it with the
 * whole-table `--apply`. A row keyed by the agent name is repaired by the
 * owner-run `reconcile-approval-cache.ts --apply`, which copies the approval fields from the record-id row, so run it
 * after that row is current. Any later registry event for the record also
 * repairs both rows.
 *
 * Usage:
 *   npm run report:registry-status-drift -- --table <agents table> --registry-id <id> --region <r>
 *
 * Permissions: `dynamodb:Scan` on the table, `GetRegistryRecord` on the
 * registry. Exit code 1 only when the report itself failed (a lookup error);
 * rows behind exit 0.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { RegistryService } from "../src/services/registry-service";
import { resolveRegionOrExit } from "./lib/resolve-region";

const USAGE =
  "Usage: --table <agents table> --registry-id <id> [--region <r>]\n" +
  "This report is read-only: there is no --apply.";

/** Registry recordIds are 12-char alphanumeric; legacy slug-keyed ids never are. */
const RECORD_ID_SHAPE = /^[A-Za-z0-9]{12}$/;

export interface ReportArgs {
  table: string;
  registryId: string;
}

export function parseArgs(argv: string[]): ReportArgs {
  const fail = (msg: string): never => {
    console.error(`${msg}\n${USAGE}`);
    return process.exit(1);
  };
  const v: Record<string, string | undefined> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply")
      fail("--apply is not supported: this report is read-only");
    if (arg !== "--table" && arg !== "--registry-id")
      fail(`Unknown flag: ${arg}`);
    v[arg] = argv[++i] || undefined;
  }
  const table = v["--table"];
  const registryId = v["--registry-id"];
  if (!table || !registryId) return fail("Pass both --table and --registry-id");
  return { table, registryId };
}

/** The attributes the report reads from an agents-table row. */
export interface AgentRow {
  agentId?: unknown;
  registryRecordId?: unknown;
  registryStatus?: unknown;
  state?: unknown;
}

export interface RowBehind {
  agentId: string;
  recordId: string;
  rowStatus: string | undefined;
  registryStatus: string;
}

export interface DriftResult {
  checked: number;
  skippedLegacy: number;
  missingInRegistry: number;
  errors: number;
  behind: RowBehind[];
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

/**
 * Compares each row's `registryStatus` with `getRegistryStatus(recordId)`
 * (null = the record is not in the registry). A row is looked up by its
 * `registryRecordId`, else by `agentId` when that has the shape of a recordId;
 * any other row is a legacy row with no registry record and is skipped.
 */
export async function findRowsBehindRegistry(
  rows: AgentRow[],
  getRegistryStatus: (recordId: string) => Promise<string | null | undefined>,
): Promise<DriftResult> {
  const result: DriftResult = {
    checked: 0,
    skippedLegacy: 0,
    missingInRegistry: 0,
    errors: 0,
    behind: [],
  };
  for (const row of rows) {
    const agentId = str(row.agentId);
    if (!agentId) continue;
    const recordId =
      str(row.registryRecordId) ??
      (RECORD_ID_SHAPE.test(agentId) ? agentId : undefined);
    if (!recordId) {
      result.skippedLegacy++;
      continue;
    }
    result.checked++;
    let registryStatus: string | null | undefined;
    try {
      registryStatus = await getRegistryStatus(recordId);
    } catch (err) {
      result.errors++;
      console.error(`agentId=${agentId} lookup failed: ${String(err)}`);
      continue;
    }
    if (!registryStatus) {
      result.missingInRegistry++;
      continue;
    }
    const rowStatus = str(row.registryStatus);
    if (rowStatus !== registryStatus) {
      result.behind.push({ agentId, recordId, rowStatus, registryStatus });
    }
  }
  return result;
}

/** The one method of the document client the loader uses. */
export interface ScanClient {
  send(command: ScanCommand): Promise<{
    Items?: Record<string, unknown>[];
    LastEvaluatedKey?: Record<string, unknown>;
  }>;
}

/** Every row of the agents table, following LastEvaluatedKey (read only). */
export async function loadAgentRows(
  client: ScanClient,
  table: string,
): Promise<AgentRow[]> {
  const rows: AgentRow[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const resp = await client.send(
      new ScanCommand({
        TableName: table,
        ProjectionExpression: "#id, #rid, #rs",
        ExpressionAttributeNames: {
          "#id": "agentId",
          "#rid": "registryRecordId",
          "#rs": "registryStatus",
        },
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      }),
    );
    rows.push(...(resp.Items ?? []));
    lastKey = resp.LastEvaluatedKey;
  } while (lastKey);
  return rows;
}

export interface ReportDeps {
  loadRows: (table: string) => Promise<AgentRow[]>;
  getRegistryStatus: (recordId: string) => Promise<string | null | undefined>;
}

export async function runReport(
  args: ReportArgs,
  deps: ReportDeps,
): Promise<DriftResult> {
  const rows = await deps.loadRows(args.table);
  const result = await findRowsBehindRegistry(rows, deps.getRegistryStatus);
  console.log("--- Agent rows behind the registry (read-only) ---");
  console.log(`agents table: ${args.table}`);
  for (const b of result.behind) {
    console.log(
      `agentId=${b.agentId} row=${b.rowStatus ?? "(none)"} registry=${b.registryStatus}`,
    );
  }
  console.log("--- Summary ---");
  console.log(`rows checked:         ${result.checked}`);
  console.log(`legacy rows skipped:  ${result.skippedLegacy}`);
  console.log(`not in registry:      ${result.missingInRegistry}`);
  console.log(`lookup errors:        ${result.errors}`);
  console.log(`rows behind:          ${result.behind.length}`);
  return result;
}

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const args = parseArgs(rest);
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const registry = new RegistryService({
    registryId: args.registryId,
    region,
  });
  const result = await runReport(args, {
    loadRows: (t) => loadAgentRows(client, t),
    getRegistryStatus: async (id) =>
      (await registry.getResource("agent", id))?.status ?? null,
  });
  if (result.errors > 0) process.exit(1);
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
