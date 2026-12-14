/**
 * Backfill: writes projection rows for every agent and tool in the registry
 * so the LIST_FROM_PROJECTION read path has data without waiting for
 * individual EventBridge events.
 *
 * READ-ONLY on the registry — never modifies registry status.
 * Writes projection rows to the DynamoDB cache tables.
 *
 * Throttle-safe: records are read STRICTLY sequentially (one
 * GetRegistryRecord at a time) with a configurable inter-call delay
 * (`--delay-ms`, default 250). Retries use exponential backoff with jitter
 * (base 1 s, max 6 attempts) and honour 'Request rate exceeded' as
 * retryable. See lib/registry-sequential-reader.ts.
 *
 * Usage:
 *   npx ts-node backend/scripts/backfill-list-projection.ts \
 *     --registry-id <id> --table-agents <agents-table> --table-tools <tools-table> \
 *     [--dry-run] [--apply] [--delay-ms 250] [--limit 0]
 *
 * --dry-run (default): reads registry, logs what would be written, no writes.
 * --apply:             writes projection rows to DynamoDB.
 * --delay-ms:          delay between GetRegistryRecord calls (default 250ms).
 * --limit:             max records to process (0 = unlimited, default 0).
 *
 * One lagging row (CIT-806):
 *   npx ts-node --project tsconfig.scripts.json scripts/backfill-list-projection.ts \
 *     --registry-id <id> --table-agents <agents-table> --record-id <recordId> \
 *     --region <region> [--apply]
 *
 * --record-id names exactly one agent record (12 letters or digits). The run
 * reads only that record, and writes only that row, through registry-sync's
 * `handleGaUpsert` (an UpdateItem merge). The whole-table path above replaces
 * each row with a PutItem, which carries no codeKey, codeSha256 or
 * lastRegistryEventAt, so it is not used here. A record that is not in the
 * registry, is not an agent, or whose row is seeder-owned is refused before
 * any write. Dry run is the default. --limit and --seeded-names cannot be
 * combined with it.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  RegistryService,
  type RegistryRecord,
} from "../src/services/registry-service";
import { resolveKind } from "../src/utils/citadel-kind";
import {
  hydrateRecord,
  readRegistrySequentially,
} from "./lib/registry-sequential-reader";
import {
  buildAgentProjectionRow,
  buildFullToolConfig,
  buildGaMergeFields,
  handleGaUpsert,
} from "../src/lambda/registry-sync";
import { ensureAgentCacheRowContract } from "../src/utils/agent-config-contract";
import {
  isSeederOwnedRow,
  mergeOnlySeederRow,
  type SeederContext,
} from "./lib/seeder-owned-row";
import { resolveRegionOrExit } from "./lib/resolve-region";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: --registry-id <id> --table-agents <table> --table-tools <table> [--apply] [--dry-run] [--delay-ms N] [--limit N] [--seeded-names name1,name2]\n" +
  "   or: --registry-id <id> --table-agents <table> --record-id <recordId> [--apply] [--dry-run]";

/** A registry record id: exactly 12 letters or digits. Never a name, list or pattern. */
const RECORD_ID_PATTERN = /^[A-Za-z0-9]{12}$/;

/** A refusal of the record selector; the run ends before any write. */
export class RecordSelectorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordSelectorError";
  }
}

function failUsage(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(1);
}

const KNOWN_FLAGS = new Set([
  "--registry-id",
  "--table-agents",
  "--table-tools",
  "--apply",
  "--dry-run",
  "--delay-ms",
  "--limit",
  "--seeded-names",
  "--record-id",
]);

export function parseArgs(argv: string[]): {
  registryId: string;
  tableAgents: string;
  tableTools: string;
  dryRun: boolean;
  delayMs: number;
  limit: number;
  seededNames: string[] | null;
  recordId: string | null;
} {
  let registryId = "";
  let tableAgents = "";
  let tableTools = "";
  let dryRun = true;
  let delayMs = 250;
  let limit = 0;
  let seededNames: string[] | null = null;
  let recordId: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!KNOWN_FLAGS.has(arg)) {
      console.error(`Unknown flag: ${arg}\n${USAGE}`);
      process.exit(1);
    }
    switch (arg) {
      case "--registry-id":
        registryId = argv[++i];
        break;
      case "--table-agents":
        tableAgents = argv[++i];
        break;
      case "--table-tools":
        tableTools = argv[++i];
        break;
      case "--apply":
        dryRun = false;
        break;
      case "--dry-run":
        // No-op alias — dry run is the default.
        dryRun = true;
        break;
      case "--delay-ms":
        delayMs = Number(argv[++i]);
        break;
      case "--limit":
        limit = Number(argv[++i]);
        break;
      case "--seeded-names":
        seededNames = argv[++i].split(",").map((n) => n.trim());
        break;
      case "--record-id": {
        if (recordId !== null) {
          failUsage("--record-id was given twice: name exactly one record");
        }
        const value = argv[++i];
        if (value === undefined || !RECORD_ID_PATTERN.test(value)) {
          failUsage(
            "--record-id needs exactly one registry record id (12 letters or digits)",
          );
        }
        recordId = value;
        break;
      }
    }
  }

  if (recordId !== null && (limit !== 0 || seededNames !== null)) {
    failUsage("--record-id cannot be combined with --limit or --seeded-names");
  }
  // A single-record repair writes the agents table only.
  if (!registryId || !tableAgents || (recordId === null && !tableTools)) {
    console.error(USAGE);
    process.exit(1);
  }
  return {
    registryId,
    tableAgents,
    tableTools,
    dryRun,
    delayMs,
    limit,
    seededNames,
    recordId,
  };
}

// ---------------------------------------------------------------------------
// Projection row builder (mirrors registry-sync.ts)
// ---------------------------------------------------------------------------

const PROJECTION_VERSION = 1;

function buildProjectionItem(
  record: RegistryRecord,
  kind: "agent" | "tool",
  registryService: RegistryService,
): Record<string, unknown> {
  const meta = registryService.deserializeCustomMetadata<
    Record<string, unknown>
  >(record.customDescriptorContent ?? null, {});
  const now = new Date().toISOString();

  if (kind === "agent") {
    const mapped = registryService.mapToAgentConfig(record);
    const sourceOrgId = mapped.orgId;
    const orgUnknown = sourceOrgId === undefined || sourceOrgId === null;
    const item: Record<string, unknown> = {
      agentId: record.recordId,
      name: mapped.name,
      description: mapped.description,
      config: mapped.config,
      state: mapped.state,
      categories: mapped.categories || [],
      manifest: meta.manifest,
      icon: meta.icon ?? "",
      appId: meta.appId,
      createdBy: meta.createdBy,
      sourceProjectId: meta.sourceProjectId,
      createdAt: record.createdAt?.toISOString() ?? now,
      updatedAt: record.updatedAt?.toISOString() ?? now,
      registryStatus: record.status,
      registryRecordId: record.recordId,
      statusUpdatedAt: now,
      tags: meta.tags,
      citadelKind: "agent",
      projectionVersion: PROJECTION_VERSION,
      projectedAt: now,
      decidedBy: meta.decidedBy,
      decidedAt: meta.decidedAt,
      statusReason: meta.statusReason,
    };
    if (orgUnknown) {
      // Leave orgId absent (do NOT coerce to '') — mark as unknown so
      // readers can fail-closed.
      item.orgUnknown = true;
    } else {
      item.orgId = sourceOrgId;
    }
    // Same row contract as every other agent-cache writer: config/name/state
    // always present, configStatus "incomplete" for an unusable config.
    return ensureAgentCacheRowContract(item);
  }

  // tool — use the shared buildFullToolConfig to produce the same full
  // config JSON that buildToolProjectionRow in registry-sync.ts writes,
  // so rerunning the backfill repairs the 132 sparse rows.
  const fullConfig = buildFullToolConfig(
    meta.config as string | undefined,
    record.description,
    record.name,
  );
  const toolOrgId = meta.orgId as string | undefined;
  const toolOrgUnknown = toolOrgId === undefined;
  const toolItem: Record<string, unknown> = {
    toolId: record.recordId,
    config: fullConfig,
    description: record.description ?? "",
    name: record.name ?? "",
    state: registryService.mapToToolConfig(record).state,
    categories: (meta.categories as string[]) || [],
    integrationBindings: meta.integrationBindings,
    dataStoreBindings: meta.dataStoreBindings,
    icon: (meta.icon as string) ?? "",
    appId: meta.appId,
    createdAt: record.createdAt?.toISOString() ?? now,
    updatedAt: record.updatedAt?.toISOString() ?? now,
    tags: meta.tags,
    citadelKind: "tool",
    projectionVersion: PROJECTION_VERSION,
    projectedAt: now,
    createdBy: meta.createdBy,
    registryStatus: record.status,
    decidedBy: meta.decidedBy,
    decidedAt: meta.decidedAt,
    statusReason: meta.statusReason,
  };
  if (toolOrgUnknown) {
    toolItem.orgUnknown = true;
  } else {
    toolItem.orgId = toolOrgId;
  }
  return toolItem;
}

// ---------------------------------------------------------------------------
// Pointer-index scanner: builds a Set of _canonicalRecordId values from
// pointer rows in the given table. A canonical row whose PK is in this set
// is seeder-owned even if its createdBy attribute was lost.
// ---------------------------------------------------------------------------

async function scanPointerTargetIds(
  docClient: DynamoDBDocumentClient,
  tableName: string,
): Promise<Set<string>> {
  const ids = new Set<string>();
  let exclusiveStartKey: Record<string, unknown> | undefined;

  do {
    const page = await docClient.send(
      new ScanCommand({
        TableName: tableName,
        ProjectionExpression: "#c",
        FilterExpression: "attribute_exists(#c)",
        ExpressionAttributeNames: { "#c": "_canonicalRecordId" },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    for (const item of page.Items ?? []) {
      const target = item._canonicalRecordId as string | undefined;
      if (target) ids.add(target);
    }
    exclusiveStartKey = page.LastEvaluatedKey as
      Record<string, unknown> | undefined;
  } while (exclusiveStartKey);

  return ids;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function runProjectionBackfill(
  registryId: string,
  tableAgents: string,
  tableTools: string,
  dryRun: boolean,
  delayMs: number,
  limit: number,
  seededNames: string[] | null = null,
  region?: string,
): Promise<{ agents: number; tools: number; skipped: number; errors: number }> {
  console.log(
    `Backfill list-projection: registry=${registryId} agents=${tableAgents} tools=${tableTools} dryRun=${dryRun} delayMs=${delayMs} limit=${limit || "unlimited"}`,
  );

  const resolvedRegion = region ?? process.env.AWS_REGION;
  if (!resolvedRegion) {
    throw new Error("Region required: pass --region or set AWS_REGION");
  }

  const registryService = new RegistryService({
    registryId,
    region: resolvedRegion,
  });
  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

  // -----------------------------------------------------------------------
  // Build pointer indexes: scan each cache table for rows that have
  // `_canonicalRecordId`, collecting the set of target IDs. Any canonical
  // row whose primary key is in this set is seeder-owned even if its
  // `createdBy` attribute was lost.
  // -----------------------------------------------------------------------
  const agentPointerTargetIds = await scanPointerTargetIds(
    docClient,
    tableAgents,
  );
  const toolPointerTargetIds = await scanPointerTargetIds(
    docClient,
    tableTools,
  );
  console.log(
    `Pointer indexes: agents=${agentPointerTargetIds.size} tools=${toolPointerTargetIds.size}`,
  );

  const seededNameSet: ReadonlySet<string> | undefined = seededNames
    ? new Set(seededNames)
    : undefined;

  const agentCtx: SeederContext = {
    pointerTargetIds: agentPointerTargetIds,
    seededNames: seededNameSet,
  };
  const toolCtx: SeederContext = {
    pointerTargetIds: toolPointerTargetIds,
    seededNames: seededNameSet,
  };

  // Sequential read — no concurrent N+1 fan-out.
  const {
    agents: agentRecords,
    tools: toolRecords,
    errors: fetchErrors,
  } = await readRegistrySequentially(registryService, { delayMs, limit });

  console.log(
    `Found ${agentRecords.length} agent records, ${toolRecords.length} tool records`,
  );

  const counters = { agents: 0, tools: 0, skipped: 0, errors: fetchErrors };

  // Process agents
  for (const record of agentRecords) {
    const kind = resolveKind(record);
    if (kind !== "agent") {
      counters.skipped++;
      continue;
    }

    try {
      const item = buildProjectionItem(record, "agent", registryService);

      // Seeder-owned guard: check if the existing DDB row was written by
      // seedConfig, or is referenced by a pointer row. If so, only merge
      // non-ownership fields — never overwrite config, orgId, citadelKind,
      // or projectionVersion.
      let existingIsSeederOwned = false;
      try {
        const existing = await docClient.send(
          new GetCommand({
            TableName: tableAgents,
            Key: { agentId: record.recordId },
            ProjectionExpression: "agentId, createdBy, projectionVersion, #n",
            ExpressionAttributeNames: { "#n": "name" },
          }),
        );
        if (
          existing.Item &&
          isSeederOwnedRow(existing.Item as Record<string, unknown>, agentCtx)
        ) {
          existingIsSeederOwned = true;
        }
      } catch {
        // Best-effort: if the check fails, fall through to the standard
        // PutCommand path.
      }

      if (existingIsSeederOwned) {
        const mergeSource = {
          registryStatus: item.registryStatus as string | undefined,
          state: item.state as string | undefined,
          registryRecordId: item.registryRecordId as string | undefined,
          decidedBy: item.decidedBy as string | undefined,
          decidedAt: item.decidedAt as string | undefined,
          statusReason: item.statusReason as string | undefined,
        };
        await mergeOnlySeederRow(
          docClient,
          tableAgents,
          { agentId: record.recordId },
          mergeSource,
          dryRun,
        );
        counters.agents++;
        continue;
      }

      // Defensive orgId mapping: for seeder-owned records in the registry
      // whose orgId is '' in the descriptor, map to 'All Organizations' on
      // the projection row so the read path never sees an empty orgId on a
      // system-shared row.
      if (
        item.createdBy === "seedConfig" &&
        (item.orgId === "" || item.orgId === undefined)
      ) {
        item.orgId = "All Organizations";
        delete item.orgUnknown;
      }

      if (dryRun) {
        console.log(
          `[DRY-RUN] Would write agent projection: ${record.recordId} (${record.name})`,
        );
      } else {
        await docClient.send(
          new PutCommand({ TableName: tableAgents, Item: item }),
        );
        console.log(
          `Wrote agent projection: ${record.recordId} (${record.name})`,
        );
      }
      counters.agents++;
    } catch (err) {
      console.error(`Agent ${record.recordId}: error:`, err);
      counters.errors++;
    }
  }

  // Process tools
  for (const record of toolRecords) {
    try {
      const item = buildProjectionItem(record, "tool", registryService);

      // Seeder-owned guard (tools): same logic as agents, keyed by toolId.
      let existingIsSeederOwned = false;
      try {
        const existing = await docClient.send(
          new GetCommand({
            TableName: tableTools,
            Key: { toolId: record.recordId },
            ProjectionExpression: "toolId, createdBy, projectionVersion, #n",
            ExpressionAttributeNames: { "#n": "name" },
          }),
        );
        if (
          existing.Item &&
          isSeederOwnedRow(existing.Item as Record<string, unknown>, toolCtx)
        ) {
          existingIsSeederOwned = true;
        }
      } catch {
        // Best-effort
      }

      if (existingIsSeederOwned) {
        const mergeSource = {
          registryStatus: item.registryStatus as string | undefined,
          state: item.state as string | undefined,
          registryRecordId: item.registryRecordId as string | undefined,
          decidedBy: item.decidedBy as string | undefined,
          decidedAt: item.decidedAt as string | undefined,
          statusReason: item.statusReason as string | undefined,
        };
        await mergeOnlySeederRow(
          docClient,
          tableTools,
          { toolId: record.recordId },
          mergeSource,
          dryRun,
        );
        counters.tools++;
        continue;
      }

      if (dryRun) {
        console.log(
          `[DRY-RUN] Would write tool projection: ${record.recordId} (${record.name})`,
        );
      } else {
        await docClient.send(
          new PutCommand({ TableName: tableTools, Item: item }),
        );
        console.log(
          `Wrote tool projection: ${record.recordId} (${record.name})`,
        );
      }
      counters.tools++;
    } catch (err) {
      console.error(`Tool ${record.recordId}: error:`, err);
      counters.errors++;
    }
  }

  console.log(
    `Done. agents=${counters.agents} tools=${counters.tools} skipped=${counters.skipped} errors=${counters.errors} dryRun=${dryRun}`,
  );

  return counters;
}

// ---------------------------------------------------------------------------
// One record (CIT-806)
// ---------------------------------------------------------------------------

export interface SingleRecordOptions {
  registryId: string;
  tableAgents: string;
  recordId: string;
  dryRun: boolean;
  region?: string;
  /** Time stamped as lastRegistryEventAt; default now, to the second like EventBridge. */
  eventTime?: string;
}

export interface SingleRecordResult {
  outcome: "dry-run" | "written";
  rowExisted: boolean;
  /** Attributes the write sets to a value the row does not hold now (config is not compared). */
  changedFields: string[];
}

/** Attributes printed with their before and after values (no content). */
const SHOWN_FIELDS = [
  "registryStatus",
  "state",
  "lastRegistryEventAt",
  "registryRecordUpdatedAt",
] as const;

/** The code binding the worker reads from the row; a repair must keep it. */
const CODE_BINDING_FIELDS = ["codeKey", "codeSha256"] as const;

async function readAgentRow(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  agentId: string,
): Promise<Record<string, unknown> | null> {
  const out = await docClient.send(
    new GetCommand({
      TableName: tableName,
      Key: { agentId },
      ConsistentRead: true,
    }),
  );
  return (out.Item as Record<string, unknown> | undefined) ?? null;
}

/**
 * Refuses a row the seeder owns: one stamped createdBy=seedConfig, or one a
 * pointer row names (the seeder keys a pointer by the agent name and points
 * `_canonicalRecordId` at the record id). Those rows keep their own merge path.
 */
async function assertNotSeederOwned(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  record: RegistryRecord,
  existing: Record<string, unknown> | null,
): Promise<void> {
  const refusal = `row ${record.recordId} is seeder-owned: this selector does not write it`;
  if (existing && isSeederOwnedRow(existing)) {
    throw new RecordSelectorError(refusal);
  }
  const pointerKeys = new Set<string>();
  if (record.name) {
    pointerKeys.add(record.name);
    pointerKeys.add(record.name.toLowerCase().replace(/\s+/g, "-"));
  }
  pointerKeys.delete(record.recordId);
  for (const key of pointerKeys) {
    const out = await docClient.send(
      new GetCommand({
        TableName: tableName,
        Key: { agentId: key },
        ProjectionExpression: "#c",
        ExpressionAttributeNames: { "#c": "_canonicalRecordId" },
      }),
    );
    if (out.Item?._canonicalRecordId === record.recordId) {
      throw new RecordSelectorError(refusal);
    }
  }
}

function plannedAgentFields(
  record: RegistryRecord,
  existing: Record<string, unknown> | null,
  eventTime: string,
): Record<string, unknown> {
  const planned: Record<string, unknown> = {
    ...buildGaMergeFields("agent", record, existing),
    ...buildAgentProjectionRow(record),
    lastRegistryEventAt: eventTime,
  };
  if (record.updatedAt instanceof Date && !isNaN(record.updatedAt.getTime())) {
    planned.registryRecordUpdatedAt = record.updatedAt.toISOString();
  }
  // The write keeps a hand-fixed config when the record carries none; the
  // preview does not model that, so it does not compare config.
  delete planned.config;
  return planned;
}

/**
 * Repairs the agents-table row of ONE agent record by the same merge
 * registry-sync applies to a live event (`handleGaUpsert`). Reads only that
 * record and that row. Every refusal happens before the first write.
 */
export async function runSingleRecordRepair(
  opts: SingleRecordOptions,
): Promise<SingleRecordResult> {
  const { registryId, tableAgents, recordId, dryRun } = opts;
  if (!RECORD_ID_PATTERN.test(recordId)) {
    throw new RecordSelectorError(
      "a record id is exactly 12 letters or digits",
    );
  }
  const region = opts.region ?? process.env.AWS_REGION;
  if (!region) {
    throw new Error("Region required: pass --region or set AWS_REGION");
  }
  console.log(
    `Repair one agents row: registry=${registryId} agents=${tableAgents} record=${recordId} dryRun=${dryRun}`,
  );

  const registryService = new RegistryService({ registryId, region });
  let record: RegistryRecord;
  try {
    ({ record } = (await hydrateRecord(registryService, recordId))!);
  } catch (err) {
    if ((err as { name?: string })?.name === "ResourceNotFoundException") {
      throw new RecordSelectorError(
        `record ${recordId} is not in the registry`,
      );
    }
    throw err;
  }
  if (record.recordId !== recordId) {
    throw new RecordSelectorError(
      `the registry answered with record ${record.recordId}, not ${recordId}`,
    );
  }
  const kind = resolveKind(record);
  if (kind !== "agent") {
    throw new RecordSelectorError(
      `record ${recordId} is not an agent record (kind=${kind})`,
    );
  }

  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const existing = await readAgentRow(docClient, tableAgents, recordId);
  await assertNotSeederOwned(docClient, tableAgents, record, existing);

  const eventTime =
    opts.eventTime ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const planned = plannedAgentFields(record, existing, eventTime);
  const changedFields = Object.keys(planned)
    .filter(
      (k) =>
        planned[k] !== undefined &&
        JSON.stringify(planned[k]) !== JSON.stringify(existing?.[k]),
    )
    .sort();

  const prefix = dryRun ? "[DRY-RUN] Would write" : "Writing";
  console.log(
    `${prefix} agents row ${recordId} (${record.name}): ${existing ? "row exists" : "row absent, would be created"}`,
  );
  for (const f of SHOWN_FIELDS) {
    if (changedFields.includes(f)) {
      console.log(`  ${f}: ${existing?.[f] ?? "(absent)"} -> ${planned[f]}`);
    }
  }
  console.log(`  fields set to a different value: ${changedFields.join(", ")}`);
  for (const f of CODE_BINDING_FIELDS) {
    if (existing?.[f] !== undefined) {
      console.log(`  ${f}: kept (the merge never removes it)`);
    }
  }
  console.log(
    "  A name-keyed row, if one exists, is repaired by reconcile-approval-cache.ts afterwards.",
  );

  if (dryRun) {
    return { outcome: "dry-run", rowExisted: existing !== null, changedFields };
  }

  await handleGaUpsert(tableAgents, "agent", recordId, record, eventTime);

  // handleGaUpsert skips a record it does not project, and its projection
  // write is best-effort: read the row back before saying it is repaired.
  const after = await readAgentRow(docClient, tableAgents, recordId);
  if (!after || after.registryStatus !== record.status) {
    throw new Error(
      `row ${recordId} still holds registryStatus=${after?.registryStatus ?? "(no row)"}, the registry holds ${record.status}`,
    );
  }
  for (const f of CODE_BINDING_FIELDS) {
    if (existing?.[f] !== undefined && after[f] === undefined) {
      throw new Error(`row ${recordId} lost ${f} in the repair`);
    }
  }
  console.log(
    `Repaired agents row ${recordId}: registryStatus=${record.status}`,
  );
  return { outcome: "written", rowExisted: existing !== null, changedFields };
}

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const {
    registryId,
    tableAgents,
    tableTools,
    dryRun,
    delayMs,
    limit,
    seededNames,
    recordId,
  } = parseArgs(rest);

  if (recordId !== null) {
    // registry-sync builds its own DynamoDB client; it reads the region from
    // the environment when it first sends, so make --region the one it uses.
    process.env.AWS_REGION = region;
    try {
      await runSingleRecordRepair({
        registryId,
        tableAgents,
        recordId,
        dryRun,
        region,
      });
    } catch (err) {
      if (err instanceof RecordSelectorError) {
        console.error(`Refused: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
    return;
  }

  const counters = await runProjectionBackfill(
    registryId,
    tableAgents,
    tableTools,
    dryRun,
    delayMs,
    limit,
    seededNames,
    region,
  );

  if (counters.errors > 0) process.exit(1);
}

/**
 * Entry-point guard (CommonJS via ts-node or ESM — see
 * backfill-registry-status.ts for full rationale).
 */
const isCjsEntrypoint =
  typeof require !== "undefined" && require.main === module;
const isEsmEntrypoint = typeof require === "undefined";

if (isCjsEntrypoint || isEsmEntrypoint) {
  main().catch((err) => {
    console.error("Fatal:", err);
    process.exit(1);
  });
}
