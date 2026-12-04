/**
 * Read-only scan: app agent bindings that cross an organisation boundary.
 *
 * Context (CIT-486): `addAppComponent` and `updateAgentBinding` check that a
 * bound record is an agent in the app's organisation (or shared with
 * `ALL_ORGS`), and `publishApp` re-checks it for every binding. Bindings made
 * before the bind-time guard shipped were never checked, so an app can still
 * point at another tenant's agent. This scan lists them so an owner can decide
 * what to do. It is read-only by construction: it has no `--apply`, imports no
 * write command and never calls a write method on the registry.
 *
 * For every app record (explicit `citadelKind: "app"`, else shape-inferred) it
 * walks `manifest.agentBindings` and classifies each binding with the same
 * rules as `assertAgentBindableToApp`:
 *
 *   ok                 agent record in the app's org, or shared with ALL_ORGS
 *   cross-org          agent record in a different org
 *   agent-no-org       agent record that carries no org (the guard fails closed)
 *   not-agent          the bound record is an app or a tool
 *   ambiguous          the binding is a name that matches several records
 *   legacy-cross-org   no registry record; legacy agents-table row in another org
 *   legacy-no-org      no registry record; legacy agents-table row without an org
 *   unresolved         no registry record and no legacy row (or no --agents-table)
 *   app-org-unknown    the app itself has no org, so its bindings cannot be judged
 *
 * Output is counts plus `appId` / `agentId` pairs. Organisation values are
 * never printed.
 *
 * Usage:
 *   npx ts-node --project tsconfig.scripts.json \
 *     scripts/scan-cross-org-agent-bindings.ts \
 *     --registry-id <id> [--agents-table <table>] \
 *     [--organisations-table <table>] [--region <r>] [--delay-ms 250]
 *
 * --agents-table: optional legacy agents table (agentId, orgId). Without it,
 *                 bindings with no registry record are reported as `unresolved`.
 * --organisations-table: optional organisations table. Without it, ids that
 *                 differ only by letter case ("default" and "Default") are
 *                 reported as `cross-org`; with it they count as one
 *                 organisation when the table proves it, the same rule the
 *                 bind guard applies (utils/org-identity.ts).
 *
 * Exit code: 1 when a registry read failed or an error occurred, else 0.
 * Findings alone do not change the exit code.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import {
  RegistryService,
  type RegistryRecord,
} from "../src/services/registry-service";
import {
  extractCitadelKind,
  inferKindFromParsed,
} from "../src/utils/citadel-kind";
import { isSystemOrg } from "../src/utils/org-constants";
import {
  listOrganisationDirectory,
  sameOrganisation,
  type OrgDirectory,
} from "../src/utils/org-identity";
import { readRegistrySequentially } from "./lib/registry-sequential-reader";
import { resolveRegionOrExit } from "./lib/resolve-region";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: --registry-id <id> [--agents-table <table>] [--organisations-table <table>] [--region <r>] [--delay-ms <n>]\n" +
  "This scan is read-only: there is no --apply.";

const KNOWN_FLAGS = new Set([
  "--registry-id",
  "--agents-table",
  "--organisations-table",
  "--delay-ms",
  "--dry-run",
]);

const DEFAULT_DELAY_MS = 250;

export interface ScanArgs {
  registryId: string;
  agentsTable: string | undefined;
  organisationsTable?: string;
  delayMs: number;
}

export function parseArgs(argv: string[]): ScanArgs {
  let registryId = "";
  let agentsTable: string | undefined;
  let organisationsTable: string | undefined;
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
      case "--registry-id":
        registryId = argv[++i] ?? "";
        break;
      case "--agents-table":
        agentsTable = argv[++i] || undefined;
        break;
      case "--organisations-table":
        organisationsTable = argv[++i] || undefined;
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

  if (!registryId) fail("Missing required flag: --registry-id");
  return { registryId, agentsTable, organisationsTable, delayMs };
}

// ---------------------------------------------------------------------------
// Classification (pure, exported for unit tests)
// ---------------------------------------------------------------------------

export type ScanRecord = Pick<
  RegistryRecord,
  "recordId" | "name" | "customDescriptorContent"
>;

export type BindingReason =
  | "ok"
  | "cross-org"
  | "agent-no-org"
  | "not-agent"
  | "ambiguous"
  | "legacy-cross-org"
  | "legacy-no-org"
  | "unresolved"
  | "app-org-unknown";

export interface Finding {
  appId: string;
  /** Empty for `app-org-unknown`, which concerns the whole app. */
  agentId: string;
  reason: Exclude<BindingReason, "ok">;
}

export interface ScanResult {
  appsScanned: number;
  bindingsScanned: number;
  counts: Record<BindingReason, number>;
  findings: Finding[];
  errors: number;
}

type Json = Record<string, unknown>;

function parseDescriptor(record: ScanRecord): Json {
  if (!record.customDescriptorContent) return {};
  try {
    const parsed: unknown = JSON.parse(record.customDescriptorContent);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Json;
    }
  } catch {
    // intentional-empty-catch: a malformed descriptor is treated as empty,
    // exactly as the resolver's parseDescriptor does.
  }
  return {};
}

function kindOf(descriptor: Json): "agent" | "app" | "tool" {
  const explicit = extractCitadelKind({
    customDescriptorContent: JSON.stringify(descriptor),
  });
  return explicit ?? inferKindFromParsed(descriptor);
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function manifestOf(descriptor: Json): Json {
  const m = descriptor.manifest;
  return m && typeof m === "object" && !Array.isArray(m) ? (m as Json) : {};
}

/** The app's org: manifest first, then the descriptor (as readAppOrgId). */
function appOrgOf(descriptor: Json): string | undefined {
  return (
    nonEmptyString(manifestOf(descriptor).orgId) ??
    nonEmptyString(descriptor.orgId)
  );
}

function emptyCounts(): Record<BindingReason, number> {
  return {
    ok: 0,
    "cross-org": 0,
    "agent-no-org": 0,
    "not-agent": 0,
    ambiguous: 0,
    "legacy-cross-org": 0,
    "legacy-no-org": 0,
    unresolved: 0,
    "app-org-unknown": 0,
  };
}

/**
 * Classifies every agent binding of every app in `records`.
 *
 * @param records     registry records (apps, agents and tools together)
 * @param legacyOrgs  legacy agents-table rows: agentId -> orgId (undefined when
 *                    the row has no org)
 * @param orgDirectory the live organisations and the deleted names, used only
 *                    to decide whether ids that differ by letter case are one
 *                    organisation (a deleted organisation's name never is).
 *                    Empty: exact comparison only.
 */
export function classifyBindings(
  records: ScanRecord[],
  legacyOrgs: Map<string, string | undefined>,
  orgDirectory: OrgDirectory = { live: [], deletedNames: [] },
): ScanResult {
  const parsed = records.map((record) => {
    const descriptor = parseDescriptor(record);
    return { record, descriptor, kind: kindOf(descriptor) };
  });

  const byId = new Map<string, (typeof parsed)[number]>();
  const byName = new Map<string, (typeof parsed)[number][]>();
  for (const p of parsed) {
    byId.set(p.record.recordId, p);
    if (p.record.name) {
      const list = byName.get(p.record.name) ?? [];
      list.push(p);
      byName.set(p.record.name, list);
    }
  }

  const result: ScanResult = {
    appsScanned: 0,
    bindingsScanned: 0,
    counts: emptyCounts(),
    findings: [],
    errors: 0,
  };
  const record = (
    appId: string,
    agentId: string,
    reason: BindingReason,
  ): void => {
    result.counts[reason]++;
    if (reason !== "ok") result.findings.push({ appId, agentId, reason });
  };

  for (const app of parsed) {
    if (app.kind !== "app") continue;
    result.appsScanned++;
    const appId = app.record.recordId;
    const bindings = manifestOf(app.descriptor).agentBindings;
    if (!Array.isArray(bindings) || bindings.length === 0) continue;

    const appOrg = appOrgOf(app.descriptor);
    if (!appOrg) {
      record(appId, "", "app-org-unknown");
      continue;
    }
    const allowed = (agentOrg: string | undefined): boolean =>
      agentOrg === appOrg ||
      isSystemOrg(agentOrg) ||
      sameOrganisation(agentOrg, appOrg, orgDirectory);

    for (const binding of bindings) {
      result.bindingsScanned++;
      const agentId =
        binding && typeof binding === "object"
          ? nonEmptyString((binding as Json).agentId)
          : undefined;
      if (!agentId) {
        record(appId, "", "unresolved");
        continue;
      }

      let target = byId.get(agentId);
      if (!target) {
        const named = byName.get(agentId) ?? [];
        if (named.length > 1) {
          record(appId, agentId, "ambiguous");
          continue;
        }
        target = named[0];
      }

      if (target) {
        if (target.kind !== "agent") {
          record(appId, agentId, "not-agent");
        } else {
          const agentOrg = nonEmptyString(target.descriptor.orgId);
          if (agentOrg === undefined) record(appId, agentId, "agent-no-org");
          else if (!allowed(agentOrg)) record(appId, agentId, "cross-org");
          else record(appId, agentId, "ok");
        }
        continue;
      }

      if (legacyOrgs.has(agentId)) {
        const legacyOrg = nonEmptyString(legacyOrgs.get(agentId));
        if (legacyOrg === undefined) record(appId, agentId, "legacy-no-org");
        else if (!allowed(legacyOrg))
          record(appId, agentId, "legacy-cross-org");
        else record(appId, agentId, "ok");
        continue;
      }
      record(appId, agentId, "unresolved");
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface ScanDeps {
  /** All registry records (apps, agents, tools) and the count of failed reads. */
  loadRecords: () => Promise<{ records: ScanRecord[]; errors: number }>;
  /** Legacy agents-table rows: agentId -> orgId. */
  loadLegacyOrgs: () => Promise<Map<string, string | undefined>>;
  /** Live organisations and deleted names; omitted when no organisations table is given. */
  loadOrgDirectory?: () => Promise<OrgDirectory>;
}

export async function runScanCrossOrgAgentBindings(
  args: ScanArgs,
  deps: ScanDeps,
): Promise<ScanResult> {
  const { records, errors } = await deps.loadRecords();
  const legacyOrgs = await deps.loadLegacyOrgs();
  const orgDirectory = deps.loadOrgDirectory
    ? await deps.loadOrgDirectory()
    : undefined;
  const result = classifyBindings(records, legacyOrgs, orgDirectory);
  result.errors = errors;

  console.log("--- Cross-organisation agent binding scan (read-only) ---");
  for (const f of result.findings) {
    console.log(
      f.reason === "app-org-unknown"
        ? `[FINDING] appId=${f.appId} ${f.reason}`
        : `[FINDING] appId=${f.appId} agentId=${f.agentId} ${f.reason}`,
    );
  }
  console.log("--- Summary ---");
  console.log(`apps scanned:      ${result.appsScanned}`);
  console.log(`bindings scanned:  ${result.bindingsScanned}`);
  for (const [reason, n] of Object.entries(result.counts)) {
    console.log(`${(reason + ":").padEnd(18)} ${n}`);
  }
  if (!args.agentsTable) {
    console.log(
      "note: no --agents-table given, so bindings to legacy agents are reported as unresolved",
    );
  }
  if (!args.organisationsTable) {
    console.log(
      "note: no --organisations-table given, so ids that differ only by letter case are reported as cross-org",
    );
  }
  console.log(`errors:            ${result.errors}`);
  return result;
}

async function loadLegacyOrgsFromTable(
  region: string,
  table: string,
): Promise<Map<string, string | undefined>> {
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const out = new Map<string, string | undefined>();
  let lastKey: Record<string, unknown> | undefined;
  do {
    const resp = await doc.send(
      new ScanCommand({
        TableName: table,
        ProjectionExpression: "agentId, orgId",
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      }),
    );
    for (const item of resp.Items ?? []) {
      if (typeof item.agentId === "string") {
        out.set(
          item.agentId,
          typeof item.orgId === "string" ? item.orgId : undefined,
        );
      }
    }
    lastKey = resp.LastEvaluatedKey;
  } while (lastKey);
  return out;
}

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const args = parseArgs(rest);
  const registry = new RegistryService({ registryId: args.registryId, region });

  const result = await runScanCrossOrgAgentBindings(args, {
    loadRecords: async () => {
      const { agents, tools, errors } = await readRegistrySequentially(
        registry,
        { delayMs: args.delayMs, limit: 0 },
      );
      return { records: [...agents, ...tools], errors };
    },
    loadLegacyOrgs: async () =>
      args.agentsTable
        ? loadLegacyOrgsFromTable(region, args.agentsTable)
        : new Map(),
    loadOrgDirectory: args.organisationsTable
      ? () =>
          listOrganisationDirectory(
            DynamoDBDocumentClient.from(new DynamoDBClient({ region })),
            args.organisationsTable!,
          )
      : undefined,
  });

  process.exitCode = result.errors > 0 ? 1 : 0;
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
