/**
 * Read-only report: Projects without a completed design assessment (CIT-735).
 *
 * A Project passes the C3 phase gate and the fabrication gate only when its
 * AgentDesignAssessment row has `completedAt`. This report counts, per
 * organisation, the Projects without one. It scans the projects and assessments
 * tables and writes nothing: no `--apply`, no write command imported.
 *
 * Output: `organisation=<name> without=<n> of=<total>` per organisation and a
 * total. `--verbose` adds `projectId=<id>` for each Project without a completed
 * assessment. Ids and organisation names only.
 *
 * Usage:
 *   npm run report:projects-without-assessment -- --env <env> --region <r> [--verbose]
 *   npm run report:projects-without-assessment -- --projects-table <t> --assessments-table <t> --region <r>
 *
 * `--env` derives `citadel-projects-<env>` and
 * `citadel-agent-design-assessments-<env>` (lib/backend-stack.ts); an explicit
 * table flag wins. Permissions: `dynamodb:Scan` on both tables. Exit code 1
 * only when the report failed; Projects without an assessment exit 0.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { resolveRegionOrExit } from "./lib/resolve-region";

const USAGE =
  "Usage: --env <env> | --projects-table <t> --assessments-table <t> [--region <r>] [--verbose]\n" +
  "This report is read-only: there is no --apply.";
const KNOWN_FLAGS = new Set([
  "--env",
  "--projects-table",
  "--assessments-table",
  "--verbose",
]);
const ENV_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface ReportArgs {
  projectsTable: string;
  assessmentsTable: string;
  verbose: boolean;
}

export function parseArgs(argv: string[]): ReportArgs {
  const fail = (msg: string): never => {
    console.error(`${msg}\n${USAGE}`);
    return process.exit(1);
  };
  const v: Record<string, string | undefined> = {};
  let verbose = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply")
      fail("--apply is not supported: this report is read-only");
    if (!KNOWN_FLAGS.has(arg)) fail(`Unknown flag: ${arg}`);
    if (arg === "--verbose") verbose = true;
    else v[arg] = argv[++i] || undefined;
  }
  const env = v["--env"];
  if (env && !ENV_PATTERN.test(env))
    fail(`--env must match ${ENV_PATTERN} (got "${env}")`);
  const projectsTable =
    v["--projects-table"] ?? (env && `citadel-projects-${env}`);
  const assessmentsTable =
    v["--assessments-table"] ??
    (env && `citadel-agent-design-assessments-${env}`);
  if (!projectsTable || !assessmentsTable)
    return fail(
      "Pass --env <env>, or both --projects-table and --assessments-table",
    );
  return { projectsTable, assessmentsTable, verbose };
}

/** The attributes the report reads from a projects-table row. */
export interface ProjectRow {
  id?: unknown;
  organization?: unknown;
}

/** The attributes the report reads from an assessments-table row. */
export interface AssessmentRow {
  projectId?: unknown;
  completedAt?: unknown;
}

export interface OrganisationCount {
  organisation: string;
  total: number;
  without: number;
  /** Ids of the Projects without a completed assessment, in scan order. */
  projectIds: string[];
}

export interface ReportResult {
  projectsScanned: number;
  totalWithout: number;
  byOrganisation: OrganisationCount[];
}

/** Label for Projects whose `organization` attribute is missing or empty. */
export const NO_ORGANISATION = "(no organisation)";

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

/** The phase gate's predicate: a row for the Project with a non-empty `completedAt`. */
export function countProjectsWithoutAssessment(
  projects: ProjectRow[],
  assessments: AssessmentRow[],
): ReportResult {
  const completed = new Set<string>();
  for (const a of assessments) {
    const id = str(a.projectId);
    if (id && str(a.completedAt)) completed.add(id);
  }
  const orgs = new Map<string, OrganisationCount>();
  let projectsScanned = 0;
  let totalWithout = 0;
  for (const p of projects) {
    const id = str(p.id);
    if (!id) continue;
    projectsScanned++;
    const organisation = str(p.organization) ?? NO_ORGANISATION;
    let entry = orgs.get(organisation);
    if (!entry) {
      entry = { organisation, total: 0, without: 0, projectIds: [] };
      orgs.set(organisation, entry);
    }
    entry.total++;
    if (!completed.has(id)) {
      entry.without++;
      entry.projectIds.push(id);
      totalWithout++;
    }
  }
  const byOrganisation = [...orgs.values()].sort((a, b) =>
    a.organisation.localeCompare(b.organisation),
  );
  return { projectsScanned, totalWithout, byOrganisation };
}

/** The one method of the document client the loader uses. */
export interface ScanClient {
  send(command: ScanCommand): Promise<{
    Items?: Record<string, unknown>[];
    LastEvaluatedKey?: Record<string, unknown>;
  }>;
}

/** Every row of a table, following LastEvaluatedKey to the last page (read only). */
export async function loadAllRows(
  client: ScanClient,
  table: string,
  projectionExpression: string,
  expressionAttributeNames: Record<string, string>,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const resp = await client.send(
      new ScanCommand({
        TableName: table,
        ProjectionExpression: projectionExpression,
        ExpressionAttributeNames: expressionAttributeNames,
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      }),
    );
    rows.push(...(resp.Items ?? []));
    lastKey = resp.LastEvaluatedKey;
  } while (lastKey);
  return rows;
}

export interface ReportDeps {
  loadProjects: (table: string) => Promise<ProjectRow[]>;
  loadAssessments: (table: string) => Promise<AssessmentRow[]>;
}

export async function runReport(
  args: ReportArgs,
  deps: ReportDeps,
): Promise<ReportResult> {
  const projects = await deps.loadProjects(args.projectsTable);
  const assessments = await deps.loadAssessments(args.assessmentsTable);
  const result = countProjectsWithoutAssessment(projects, assessments);

  console.log(
    "--- Projects without a completed design assessment (read-only) ---",
  );
  console.log(`projects table:    ${args.projectsTable}`);
  console.log(`assessments table: ${args.assessmentsTable}`);
  for (const o of result.byOrganisation) {
    console.log(
      `organisation=${o.organisation} without=${o.without} of=${o.total}`,
    );
    if (args.verbose)
      for (const id of o.projectIds) console.log(`  projectId=${id}`);
  }
  console.log("--- Summary ---");
  console.log(`projects scanned:  ${result.projectsScanned}`);
  console.log(`without completed: ${result.totalWithout}`);
  return result;
}

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const args = parseArgs(rest);
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  await runReport(args, {
    loadProjects: (t) =>
      loadAllRows(client, t, "#id, #org", {
        "#id": "id",
        "#org": "organization",
      }),
    loadAssessments: (t) =>
      loadAllRows(client, t, "#pid, #done", {
        "#pid": "projectId",
        "#done": "completedAt",
      }),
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
