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
import { readRegistrySequentially } from "./lib/registry-sequential-reader";
import { buildFullToolConfig } from "../src/lambda/registry-sync";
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
  "Usage: --registry-id <id> --table-agents <table> --table-tools <table> [--apply] [--dry-run] [--delay-ms N] [--limit N] [--seeded-names name1,name2]";

const KNOWN_FLAGS = new Set([
  "--registry-id",
  "--table-agents",
  "--table-tools",
  "--apply",
  "--dry-run",
  "--delay-ms",
  "--limit",
  "--seeded-names",
]);

export function parseArgs(argv: string[]): {
  registryId: string;
  tableAgents: string;
  tableTools: string;
  dryRun: boolean;
  delayMs: number;
  limit: number;
  seededNames: string[] | null;
} {
  let registryId = "";
  let tableAgents = "";
  let tableTools = "";
  let dryRun = true;
  let delayMs = 250;
  let limit = 0;
  let seededNames: string[] | null = null;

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
    }
  }

  if (!registryId || !tableAgents || !tableTools) {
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
  } = parseArgs(rest);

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
