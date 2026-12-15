/**
 * Read-only count: agents a `strict` release gate would refuse (CIT-732).
 *
 * Run it before raising an environment's release gate to `strict`
 * (docs/RELEASE_RUNBOOK.md section 11). It lists the agents whose row
 * `createdAt` is at or after the `/citadel/governance/effective_at/<env>`
 * cutoff, or missing, and that have no release pointer for their organisation
 * and the environment. A seeded platform agent (`orgId` = `All Organizations`)
 * is looked up under that scope, where the seeder writes its pointer
 * (section 19). The script writes nothing: it has no `--apply` and imports no
 * write command. It makes one SSM GetParameter, a paged DynamoDB Scan of the
 * agents table and one GetItem per at-risk agent on the pointers table.
 *
 * The scan projects `_canonicalRecordId` through an attribute-name alias: a
 * name that starts with an underscore is not valid in an expression, so the
 * unaliased projection fails with a ValidationException.
 *
 * An unusable cutoff (absent, `""`, `__EMPTY__`, or not an ISO-8601 timestamp)
 * grandfathers nobody, as in the gate (arbiter/governance/grandfathering.py):
 * every agent row without a pointer is counted and the script says so.
 *
 * Limit: it uses the deployment cutoff, so an organisation with its own cutoff
 * override is not covered.
 *
 * Usage:
 *   npm run release-gate:count-refusals -- --env <env> --region <r>
 *
 * Tables and parameter: `citadel-agents-<env>`,
 * `citadel-environment-release-pointers-<env>`,
 * `/citadel/governance/effective_at/<env>`; `--agents-table` and
 * `--pointers-table` override the names. Permissions: `ssm:GetParameter`,
 * `dynamodb:Scan` on the agents table, `dynamodb:GetItem` on the pointers table.
 *
 * Output is one `[FINDING] agentId=... name=... organisation=... createdAt=...`
 * line per agent and a summary. Exit code 1 only when a read failed; a
 * non-zero count exits 0.
 */
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { ALL_ORGS } from "../src/utils/org-constants";
import { resolveRegionOrExit } from "./lib/resolve-region";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: --env <env> [--agents-table <t>] [--pointers-table <t>] [--region <r>]\n" +
  "This count is read-only: there is no --apply.";
const KNOWN_FLAGS = new Set(["--env", "--agents-table", "--pointers-table"]);
const ENV_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface CountArgs {
  env: string;
  /** The value of RELEASE_DISPATCH_ENVIRONMENT: the env name, upper-cased. */
  environmentLiteral: string;
  agentsTable: string;
  pointersTable: string;
  cutoffParameter: string;
}

export function parseArgs(argv: string[]): CountArgs {
  const fail = (msg: string): never => {
    console.error(`${msg}\n${USAGE}`);
    return process.exit(1);
  };
  const v: Record<string, string | undefined> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply")
      fail("--apply is not supported: this count is read-only");
    if (!KNOWN_FLAGS.has(arg)) fail(`Unknown flag: ${arg}`);
    v[arg] = argv[++i] || undefined;
  }
  const env = v["--env"];
  if (!env) return fail("Pass --env <env>");
  if (!ENV_PATTERN.test(env))
    fail(`--env must match ${ENV_PATTERN} (got "${env}")`);
  return {
    env,
    environmentLiteral: env.toUpperCase(),
    agentsTable: v["--agents-table"] ?? `citadel-agents-${env}`,
    pointersTable:
      v["--pointers-table"] ?? `citadel-environment-release-pointers-${env}`,
    cutoffParameter: `/citadel/governance/effective_at/${env}`,
  };
}

// ---------------------------------------------------------------------------
// Classification (pure apart from the injected pointer lookup)
// ---------------------------------------------------------------------------

/** The attributes the count reads from an agents-table row. */
export interface AgentRow {
  agentId?: unknown;
  name?: unknown;
  orgId?: unknown;
  createdAt?: unknown;
  _canonicalRecordId?: unknown;
}

export interface Finding {
  agentId: string;
  name: string;
  organisation: string;
  /** The row's createdAt, or `(missing)`. */
  createdAt: string;
  why: string;
}

export interface CountResult {
  rowsScanned: number;
  /** Thin name-keyed pointer rows; their canonical row is counted instead. */
  thinSkipped: number;
  /** Agents created at or after the cutoff, or with no createdAt. */
  atRisk: number;
  noCreatedAt: number;
  findings: Finding[];
}

export const MISSING = "(missing)";

const ISO_8601 =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}(:\d{2}(:\d{2}([.,]\d+)?)?)?(Z|[+-]\d{2}(:?\d{2})?)?)?$/;

/**
 * Same rule as `is_cutoff_missing` (arbiter/governance/grandfathering.py): a
 * cutoff that is absent, empty, the `__EMPTY__` seed placeholder, the
 * `__EFFECTIVE_AT_UNRESOLVED__` sentinel or not an ISO-8601 timestamp is not
 * usable. Under shadow or strict the gate then grandfathers nobody.
 */
export function isCutoffUsable(cutoff: unknown): cutoff is string {
  if (typeof cutoff !== "string") return false;
  if (
    cutoff === "" ||
    cutoff === "__EMPTY__" ||
    cutoff === "__EFFECTIVE_AT_UNRESOLVED__"
  )
    return false;
  return ISO_8601.test(cutoff) && !Number.isNaN(Date.parse(cutoff));
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * `pointerExists(orgId, agentId)` reports whether a release pointer exists
 * for that organisation scope and agent record id in the environment.
 */
export async function classifyAgents(
  rows: AgentRow[],
  cutoff: string,
  pointerExists: (orgId: string, agentId: string) => Promise<boolean>,
): Promise<CountResult> {
  const cutoffUsable = isCutoffUsable(cutoff);
  const result: CountResult = {
    rowsScanned: rows.length,
    thinSkipped: 0,
    atRisk: 0,
    noCreatedAt: 0,
    findings: [],
  };
  for (const row of rows) {
    if (row._canonicalRecordId !== undefined) {
      result.thinSkipped++;
      continue;
    }
    const createdAt = str(row.createdAt);
    // Same rule as the gate: a creation time before the cutoff is
    // grandfathered; the exact cutoff and anything later is not, and neither
    // is a row with no readable creation time (strict). With an unusable
    // cutoff nobody is grandfathered, so no row is skipped here.
    if (cutoffUsable && createdAt !== undefined && createdAt < cutoff) continue;
    result.atRisk++;
    if (createdAt === undefined) result.noCreatedAt++;

    const agentId = str(row.agentId) ?? MISSING;
    const org = str(row.orgId);
    const base = {
      agentId,
      name: str(row.name) ?? "",
      organisation: org ?? MISSING,
      createdAt: createdAt ?? MISSING,
    };
    if (org === undefined || agentId === MISSING) {
      result.findings.push({
        ...base,
        why: "no organisation or no agentId on the row: no pointer can match",
      });
      continue;
    }
    if (await pointerExists(org, agentId)) continue;
    result.findings.push({
      ...base,
      why:
        org === ALL_ORGS
          ? "no all-organisations pointer: every organisation is refused"
          : "no pointer",
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface CountDeps {
  loadCutoff: (parameterName: string) => Promise<string>;
  /** Every row of the agents table (a full scan, read only). */
  loadAgentRows: (table: string) => Promise<AgentRow[]>;
  pointerExists: (orgId: string, agentId: string) => Promise<boolean>;
}

export async function runCountReleaseGateRefusals(
  args: CountArgs,
  deps: CountDeps,
): Promise<CountResult> {
  const cutoff = await deps.loadCutoff(args.cutoffParameter);
  const rows = await deps.loadAgentRows(args.agentsTable);
  const result = await classifyAgents(rows, cutoff, deps.pointerExists);

  console.log("--- Release gate refusal count (read-only) ---");
  console.log(`environment:       ${args.environmentLiteral}`);
  console.log(`cutoff:            ${cutoff} (${args.cutoffParameter})`);
  if (!isCutoffUsable(cutoff)) {
    console.log(
      `cutoff unusable (${cutoff}): the gate grandfathers nobody under shadow or strict`,
    );
  }
  for (const f of result.findings) {
    console.log(
      `[FINDING] agentId=${f.agentId} name=${f.name} organisation=${f.organisation} createdAt=${f.createdAt} ${f.why}`,
    );
  }
  console.log("--- Summary ---");
  console.log(`rows scanned:      ${result.rowsScanned}`);
  console.log(`thin rows skipped: ${result.thinSkipped}`);
  console.log(
    `created at or after the cutoff, or with no createdAt: ${result.atRisk} (no createdAt: ${result.noCreatedAt})`,
  );
  console.log(`would be refused:  ${result.findings.length}`);
  console.log(
    "note: the deployment cutoff is used; an organisation-specific cutoff override is not covered",
  );
  return result;
}

async function loadCutoffFromSsm(
  region: string,
  name: string,
): Promise<string> {
  const ssm = new SSMClient({ region });
  const resp = await ssm.send(new GetParameterCommand({ Name: name }));
  const value = resp.Parameter?.Value;
  if (!value) throw new Error(`SSM parameter ${name} has no value`);
  return value;
}

export async function loadAgentRowsFromTable(
  doc: Pick<DynamoDBDocumentClient, "send">,
  table: string,
): Promise<AgentRow[]> {
  const rows: AgentRow[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const resp = await doc.send(
      new ScanCommand({
        TableName: table,
        // `name` is a reserved word and `_canonicalRecordId` starts with an
        // underscore: both need an alias in an expression.
        ProjectionExpression: "agentId, #n, orgId, createdAt, #canon",
        ExpressionAttributeNames: {
          "#n": "name",
          "#canon": "_canonicalRecordId",
        },
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      }),
    );
    rows.push(...((resp.Items ?? []) as AgentRow[]));
    lastKey = resp.LastEvaluatedKey;
  } while (lastKey);
  return rows;
}

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const args = parseArgs(rest);
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  await runCountReleaseGateRefusals(args, {
    loadCutoff: (name) => loadCutoffFromSsm(region, name),
    loadAgentRows: (table) => loadAgentRowsFromTable(doc, table),
    pointerExists: async (orgId, agentId) => {
      const resp = await doc.send(
        new GetCommand({
          TableName: args.pointersTable,
          Key: {
            orgId,
            agentTargetId_environment: `${agentId}#${args.environmentLiteral}`,
          },
        }),
      );
      return resp.Item !== undefined;
    },
  });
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
