/**
 * Read-only scan: stored cross-account allowlist account entries (CIT-651).
 *
 * Context: the per-organisation cross-account allowlist used to hold whole
 * 12-digit accounts (`trustedCrossAccountIds`), which exempted every role of a
 * listed account from the trust-policy inspection. It now exempts exact role
 * ARNs (`trustedCrossAccountRoleArns`), and a stored account entry exempts
 * nothing. After the deploy, roles in a previously listed account are
 * inspected again, and under strict an unsafe one is refused until it is fixed
 * or registered by ARN. Under strict a data store's role is refused until it is
 * registered, whatever its trust policy says, because the data store resolver cannot
 * assume the analysis role (docs/DATASTORES_INTEGRATIONS.md). Registration
 * needs `setOrganizationTrustedRoleArns`, which ships with this change, so it
 * is possible only after the deploy.
 *
 * This scan lists, per organisation that still stores account entries, those
 * accounts and the cross-account role ARNs the organisation's data stores and
 * imported agents use in them, so an administrator can register them with
 * `setOrganizationTrustedRoleArns` (Team, Manage Organizations, Trusted
 * Roles), and fix an imported agent's role instead where its trust policy is
 * the problem. It is read-only by construction: it has no
 * `--apply`, imports no write command and never calls a write method.
 *
 * Roles read:
 *   data store   `config.crossAccountRoleArn` only (the guard never decides on a
 *                data store's analysis role, so it needs no registration)
 *   imported agent  `invocation.roleArn`, `invocation.analysisRoleArn`
 * A discovery role is typed in at import time and is not stored, so this scan
 * cannot see it; an administrator who imports with one registers it by ARN.
 *
 * Output: organisation names, account ids and role ARNs, which an
 * administrator needs to re-enter them. It prints no credentials, external id,
 * secret ARN or other configuration.
 *
 * Usage:
 *   npm run organizations:scan-trusted-accounts -- --env <env> \
 *     --registry-id <id> [--region <r>] [--delay-ms 250]
 *   npm run organizations:scan-trusted-accounts -- \
 *     --organisations-table <t> --datastores-table <t> --registry-id <id>
 *
 * --env derives `citadel-organisations-<env>` and `citadel-datastores-<env>`;
 * an explicit table flag wins over it.
 *
 * Permissions: `dynamodb:Scan` on the organisations and datastores tables,
 * the registry read permissions of the other registry scans.
 *
 * Exit code: 1 when a registry read failed or an error occurred, else 0.
 * Findings alone do not change the exit code.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { RegistryService } from "../src/services/registry-service";
import {
  isRegistrableRoleArn,
  normalizeAccountIds,
  normalizeRoleArns,
} from "../src/utils/trusted-accounts";
import { readRegistrySequentially } from "./lib/registry-sequential-reader";
import { resolveRegionOrExit } from "./lib/resolve-region";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: (--env <env> | --organisations-table <t> --datastores-table <t>) --registry-id <id> [--region <r>] [--delay-ms <n>]\n" +
  "This scan is read-only: there is no --apply.";

const KNOWN_FLAGS = new Set([
  "--env",
  "--organisations-table",
  "--datastores-table",
  "--registry-id",
  "--delay-ms",
  "--dry-run",
]);

const ENV_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DEFAULT_DELAY_MS = 250;

export interface ScanArgs {
  organisationsTable: string;
  datastoresTable: string;
  registryId: string;
  delayMs: number;
}

export function parseArgs(argv: string[]): ScanArgs {
  let env = "";
  let organisationsTable = "";
  let datastoresTable = "";
  let registryId = "";
  let delayMs = DEFAULT_DELAY_MS;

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
        env = argv[++i] ?? "";
        break;
      case "--organisations-table":
        organisationsTable = argv[++i] ?? "";
        break;
      case "--datastores-table":
        datastoresTable = argv[++i] ?? "";
        break;
      case "--registry-id":
        registryId = argv[++i] ?? "";
        break;
      case "--delay-ms": {
        const raw = argv[++i] ?? "";
        if (!/^\d+$/.test(raw))
          fail("--delay-ms must be a non-negative integer");
        delayMs = Number(raw);
        break;
      }
      case "--dry-run":
        break; // the scan is always a dry run
    }
  }

  if (env && !ENV_PATTERN.test(env))
    fail(`--env must match ${ENV_PATTERN} (got "${env}")`);
  if (env) {
    organisationsTable ||= `citadel-organisations-${env}`;
    datastoresTable ||= `citadel-datastores-${env}`;
  }
  if (!organisationsTable || !datastoresTable)
    fail("Pass --env, or both --organisations-table and --datastores-table");
  if (!registryId) fail("Missing required flag: --registry-id");
  return { organisationsTable, datastoresTable, registryId, delayMs };
}

// ---------------------------------------------------------------------------
// Classification (pure, exported for unit tests)
// ---------------------------------------------------------------------------

/** The attributes the scan reads from an organisations-table row. */
export interface OrganisationRow {
  name?: unknown;
  itemType?: unknown;
  trustedCrossAccountIds?: unknown;
  trustedCrossAccountRoleArns?: unknown;
}

/** The attributes the scan reads from a datastores-table row. */
export interface DataStoreRow {
  dataStoreId?: unknown;
  orgId?: unknown;
  config?: unknown;
}

/** A registry record; the descriptor holds the agent's org and invocation. */
export interface AgentRow {
  recordId: string;
  customDescriptorContent?: string;
}

export interface RoleToRegister {
  roleArn: string;
  /** True when the organisation already registers exactly this ARN. */
  registered: boolean;
  /** `data-store:<id> (<field>)` / `imported-agent:<id> (<field>)`. */
  usedBy: string[];
}

export interface OrganisationReport {
  organisation: string;
  /** The stored account entries (they exempt nothing). */
  accountEntries: string[];
  registeredRoleArns: string[];
  roles: RoleToRegister[];
  /** Stored accounts in which no data store or agent uses a role. */
  accountsWithoutRoles: string[];
  /** Used role ARNs that could never be registered (malformed). */
  unregistrableUses: number;
}

export interface Report {
  organisationsScanned: number;
  organisations: OrganisationReport[];
  errors: number;
}

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function parseJson(raw: unknown): Json {
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string" || raw.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    // intentional-empty-catch: a malformed config or descriptor is treated as
    // empty, as the resolvers' own readers do.
    return {};
  }
}

function accountOf(roleArn: string): string {
  return roleArn.split(":")[4];
}

interface Use {
  organisation: string;
  roleArn: string | undefined; // undefined: present but malformed
  label: string;
}

function dataStoreUses(row: DataStoreRow): Use[] {
  const organisation = str(row.orgId);
  const id = str(row.dataStoreId);
  if (!organisation || !id) return [];
  const config = parseJson(row.config);
  // Only crossAccountRoleArn: the guard decides on it. The data store's
  // analysisRoleArn is read inside the inspection and is never checked against
  // the allowlist, so registering it would exempt nothing for the store.
  const value = config.crossAccountRoleArn;
  if (value === undefined || value === null || value === "") return [];
  return [
    {
      organisation,
      roleArn: isRegistrableRoleArn(value) ? value : undefined,
      label: `data-store:${id} (crossAccountRoleArn)`,
    },
  ];
}

function agentUses(row: AgentRow): Use[] {
  const descriptor = parseJson(row.customDescriptorContent);
  const organisation = str(descriptor.orgId);
  const invocation = descriptor.invocation;
  if (!organisation || !isRecord(invocation)) return [];
  const uses: Use[] = [];
  for (const field of ["roleArn", "analysisRoleArn"]) {
    const value = invocation[field];
    if (value === undefined || value === null || value === "") continue;
    uses.push({
      organisation,
      roleArn: isRegistrableRoleArn(value) ? value : undefined,
      label: `imported-agent:${row.recordId} (invocation.${field})`,
    });
  }
  return uses;
}

/**
 * For every organisation that still stores account entries, lists the role
 * ARNs its data stores and imported agents use in those accounts.
 */
export function buildReport(
  organisations: OrganisationRow[],
  dataStores: DataStoreRow[],
  agents: AgentRow[],
): Report {
  const orgRows = organisations.filter(
    (o) => o.itemType === undefined && str(o.name) !== undefined,
  );
  const uses = [
    ...dataStores.flatMap(dataStoreUses),
    ...agents.flatMap(agentUses),
  ];
  const report: Report = {
    organisationsScanned: orgRows.length,
    organisations: [],
    errors: 0,
  };

  for (const o of orgRows) {
    const accountEntries = normalizeAccountIds(o.trustedCrossAccountIds);
    if (accountEntries.length === 0) continue;
    const name = str(o.name) as string;
    const registered = new Set(
      normalizeRoleArns(o.trustedCrossAccountRoleArns),
    );
    const accounts = new Set(accountEntries);

    const byRole = new Map<string, string[]>();
    let unregistrableUses = 0;
    for (const use of uses) {
      if (use.organisation !== name) continue;
      if (use.roleArn === undefined) {
        unregistrableUses++;
        continue;
      }
      if (!accounts.has(accountOf(use.roleArn))) continue;
      byRole.set(use.roleArn, [...(byRole.get(use.roleArn) ?? []), use.label]);
    }

    const roles = [...byRole.keys()].sort().map((roleArn) => ({
      roleArn,
      registered: registered.has(roleArn),
      usedBy: (byRole.get(roleArn) as string[]).sort(),
    }));
    const covered = new Set(roles.map((r) => accountOf(r.roleArn)));
    report.organisations.push({
      organisation: name,
      accountEntries,
      registeredRoleArns: [...registered],
      roles,
      accountsWithoutRoles: accountEntries.filter((a) => !covered.has(a)),
      unregistrableUses,
    });
  }
  report.organisations.sort((a, b) =>
    a.organisation.localeCompare(b.organisation),
  );
  return report;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface ScanDeps {
  loadOrganisations: () => Promise<OrganisationRow[]>;
  loadDataStores: () => Promise<DataStoreRow[]>;
  /** Imported-agent registry records and the count of failed reads. */
  loadAgents: () => Promise<{ agents: AgentRow[]; errors: number }>;
}

export async function runScanTrustedAccountEntries(
  _args: ScanArgs,
  deps: ScanDeps,
): Promise<Report> {
  const organisations = await deps.loadOrganisations();
  const dataStores = await deps.loadDataStores();
  const { agents, errors } = await deps.loadAgents();
  const report = buildReport(organisations, dataStores, agents);
  report.errors = errors;

  console.log("--- Trusted account entry scan (read-only) ---");
  console.log(
    "A stored account entry exempts nothing. Roles in these accounts are inspected again.",
  );
  for (const o of report.organisations) {
    console.log(
      `[ORG] organisation=${o.organisation} storedAccountEntries=${o.accountEntries.length} registeredRoleArns=${o.registeredRoleArns.length}`,
    );
    for (const account of o.accountEntries) {
      const inUse = o.roles.filter((r) => accountOf(r.roleArn) === account);
      console.log(`  [ACCOUNT] account=${account} rolesInUse=${inUse.length}`);
    }
    for (const r of o.roles) {
      console.log(
        `  [${r.registered ? "REGISTERED" : "REGISTER"}] role=${r.roleArn} usedBy=${r.usedBy.join(", ")}`,
      );
    }
    for (const account of o.accountsWithoutRoles) {
      console.log(
        `  [NO-ROLE-IN-USE] no role in use by a data store or imported agent in account=${account}`,
      );
    }
    if (o.unregistrableUses > 0) {
      console.log(
        `  [SKIPPED] ${o.unregistrableUses} role value(s) in use are not valid role ARNs and cannot be registered`,
      );
    }
  }
  console.log("--- Summary ---");
  console.log(`organisations scanned:     ${report.organisationsScanned}`);
  console.log(`with stored account entries: ${report.organisations.length}`);
  if (report.organisations.length === 0) {
    console.log(
      "no organisation holds a stored account entry: nothing to re-enter",
    );
  }
  console.log(
    "note: a discovery role is typed in at import time and is not stored, so this scan cannot list it",
  );
  console.log(
    "note: this scan is read-only; register roles in Team, Manage Organizations, or with setOrganizationTrustedRoleArns",
  );
  console.log(`errors:            ${report.errors}`);
  return report;
}

async function scanTable<T>(
  region: string,
  table: string,
  projection: string,
  names?: Record<string, string>,
): Promise<T[]> {
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const rows: T[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const resp = await doc.send(
      new ScanCommand({
        TableName: table,
        ProjectionExpression: projection,
        ...(names ? { ExpressionAttributeNames: names } : {}),
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      }),
    );
    rows.push(...((resp.Items ?? []) as T[]));
    lastKey = resp.LastEvaluatedKey;
  } while (lastKey);
  return rows;
}

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const args = parseArgs(rest);
  const registry = new RegistryService({ registryId: args.registryId, region });

  const report = await runScanTrustedAccountEntries(args, {
    loadOrganisations: () =>
      scanTable<OrganisationRow>(
        region,
        args.organisationsTable,
        "#name, itemType, trustedCrossAccountIds, trustedCrossAccountRoleArns",
        { "#name": "name" },
      ),
    loadDataStores: () =>
      scanTable<DataStoreRow>(
        region,
        args.datastoresTable,
        "dataStoreId, orgId, config",
      ),
    loadAgents: async () => {
      const { agents, errors } = await readRegistrySequentially(registry, {
        delayMs: args.delayMs,
        limit: 0,
      });
      return { agents, errors };
    },
  });
  process.exitCode = report.errors > 0 ? 1 : 0;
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
