/**
 * Projection orphan sweep: removes agents-table and tools-table projection
 * rows whose registry record no longer exists.
 *
 * registry-sync projects each record into the agents or tools table, but the
 * registry sends no delete signal the handler can use: the GA "Registry Record
 * State changed to <State>" detail-types carry no deleted state, so a record
 * deleted in the registry leaves its row behind (tool lJbrQwRvVZcW, deleted
 * 2026-12-01, kept its tools-table row). The scheduled reconciler runs this
 * sweep instead. It reuses the scan, condition and conditional-delete
 * machinery of sweep-kind-mismatches.ts.
 *
 * Safety:
 *   - Dry run unless `apply` is set; a dry run only counts and logs.
 *   - Both tables are scanned BEFORE the registry is listed, so a record
 *     created between the two reads cannot look deleted: a row seen in the
 *     scan was written after its record existed, and the later listing sees
 *     the record unless it was deleted.
 *   - A failed scan or listing counts one error and plans nothing.
 *   - An empty listing next to projection rows is refused, as is a plan
 *     larger than MAX_PROJECTION_ORPHAN_DELETES: both look like a bad read,
 *     not a mass deletion. Refused rows are still counted.
 *   - Only projection rows (projectionVersion present) are targets. An agent
 *     row must be keyed by its own record id (name-keyed dual-key rows and
 *     seeder pointer rows are left alone).
 *   - The delete is conditional on `projectedAt`, which every projection write
 *     rewrites, so a row written since the scan is skipped.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  type NativeAttributeValue,
} from "@aws-sdk/lib-dynamodb";
import { RegistryService } from "../../src/services/registry-service";
import {
  deleteTargetConditionally,
  scanAll,
  type SweepCondition,
} from "../sweep-kind-mismatches";

type Row = Record<string, NativeAttributeValue>;

/** A plan above this many rows is refused under `apply`. */
export const MAX_PROJECTION_ORPHAN_DELETES = 25;

export type ProjectionKind = "agent" | "tool";

export interface ProjectionOrphanTarget {
  table: string;
  kind: ProjectionKind;
  keyName: "agentId" | "toolId";
  key: string;
  name: string;
  condition: SweepCondition;
}

export interface ProjectionOrphanPlan {
  targets: ProjectionOrphanTarget[];
  scanned: number;
  /** Rows whose registry record exists. */
  kept: number;
  /** Rows that are not recordId-keyed projection rows: never targets. */
  notProjection: number;
}

export interface ProjectionOrphanOptions {
  agentsTable: string;
  toolsTable: string;
  apply: boolean;
}

export interface ProjectionOrphanSummary {
  mode: "dry-run" | "apply";
  agentRowsScanned: number;
  toolRowsScanned: number;
  agentOrphans: number;
  toolOrphans: number;
  deleted: number;
  changedSinceScan: number;
  /** Orphans found but left alone by a safety guard. */
  refused: number;
  errors: number;
}

export interface ProjectionOrphanDeps {
  docClient: DynamoDBDocumentClient;
  listRegistryRecordIds: () => Promise<Set<string>>;
  log: (line: string) => void;
}

/**
 * Plans the orphan rows of one table. `registryIds` is the set of record ids
 * the registry listed after the scan.
 */
export function planProjectionOrphanSweep(
  kind: ProjectionKind,
  table: string,
  rows: Row[],
  registryIds: ReadonlySet<string>,
): ProjectionOrphanPlan {
  const keyName = kind === "agent" ? "agentId" : "toolId";
  const plan: ProjectionOrphanPlan = {
    targets: [],
    scanned: 0,
    kept: 0,
    notProjection: 0,
  };
  for (const row of rows) {
    const key =
      typeof row[keyName] === "string" ? (row[keyName] as string) : "";
    if (!key) continue;
    plan.scanned++;
    const isProjection =
      row.projectionVersion != null &&
      (kind === "tool" || row.registryRecordId === key);
    if (!isProjection) {
      plan.notProjection++;
      continue;
    }
    if (registryIds.has(key)) {
      plan.kept++;
      continue;
    }
    const projectedAt = row.projectedAt;
    plan.targets.push({
      table,
      kind,
      keyName,
      key,
      name: typeof row.name === "string" ? row.name : "",
      condition:
        typeof projectedAt === "string"
          ? {
              expression: "#projectedAt = :projectedAt",
              names: { "#projectedAt": "projectedAt" },
              values: { ":projectedAt": projectedAt },
            }
          : {
              expression: "attribute_not_exists(#projectedAt)",
              names: { "#projectedAt": "projectedAt" },
              values: {},
            },
    });
  }
  return plan;
}

/**
 * Runs the sweep. Never throws for a read or delete failure: those count in
 * `errors`, so the scheduled caller can publish them.
 */
export async function runProjectionOrphanSweep(
  options: ProjectionOrphanOptions,
  deps: ProjectionOrphanDeps,
): Promise<ProjectionOrphanSummary> {
  const { log } = deps;
  const summary: ProjectionOrphanSummary = {
    mode: options.apply ? "apply" : "dry-run",
    agentRowsScanned: 0,
    toolRowsScanned: 0,
    agentOrphans: 0,
    toolOrphans: 0,
    deleted: 0,
    changedSinceScan: 0,
    refused: 0,
    errors: 0,
  };
  log(
    `[projection-orphan] mode=${summary.mode} agents=${options.agentsTable} tools=${options.toolsTable}`,
  );

  // Scan first, list the registry second (see the module comment).
  let agentRows: Row[];
  let toolRows: Row[];
  let registryIds: Set<string>;
  try {
    agentRows = await scanAll(deps.docClient, options.agentsTable);
    toolRows = await scanAll(deps.docClient, options.toolsTable);
    registryIds = await deps.listRegistryRecordIds();
  } catch (err) {
    summary.errors++;
    log(
      `[projection-orphan] ERROR read failed, nothing planned: ${String(err)}`,
    );
    return summary;
  }

  const agentPlan = planProjectionOrphanSweep(
    "agent",
    options.agentsTable,
    agentRows,
    registryIds,
  );
  const toolPlan = planProjectionOrphanSweep(
    "tool",
    options.toolsTable,
    toolRows,
    registryIds,
  );
  summary.agentRowsScanned = agentPlan.scanned;
  summary.toolRowsScanned = toolPlan.scanned;
  summary.agentOrphans = agentPlan.targets.length;
  summary.toolOrphans = toolPlan.targets.length;
  const targets = [...agentPlan.targets, ...toolPlan.targets];

  // name is quoted through JSON so a control character in a stored name
  // cannot forge a log line.
  const describe = (t: ProjectionOrphanTarget): string =>
    `table=${t.table} key=${t.key} name=${JSON.stringify(t.name)}`;

  const projectionRows =
    agentPlan.scanned -
    agentPlan.notProjection +
    (toolPlan.scanned - toolPlan.notProjection);
  if (registryIds.size === 0 && projectionRows > 0) {
    summary.refused = targets.length;
    log(
      `[projection-orphan] WARN registry listed no records but ${projectionRows} projection row(s) exist; treating it as a bad read, ${targets.length} row(s) refused`,
    );
    return summary;
  }

  if (!options.apply) {
    for (const t of targets)
      log(`[projection-orphan] would delete ${describe(t)}`);
    log(
      `[projection-orphan] dry run: ${targets.length} orphan row(s), nothing deleted`,
    );
    return summary;
  }

  if (targets.length > MAX_PROJECTION_ORPHAN_DELETES) {
    summary.refused = targets.length;
    log(
      `[projection-orphan] WARN ${targets.length} orphan rows exceed the per-run cap of ${MAX_PROJECTION_ORPHAN_DELETES}; refusing to delete, check the registry listing`,
    );
    return summary;
  }

  for (const t of targets) {
    try {
      const outcome = await deleteTargetConditionally(deps.docClient, t);
      if (outcome === "deleted") {
        summary.deleted++;
        log(`[projection-orphan] [deleted] ${describe(t)}`);
      } else {
        summary.changedSinceScan++;
        log(
          `[projection-orphan] [skipped] ${describe(t)} changed since the scan`,
        );
      }
    } catch (err) {
      summary.errors++;
      log(
        `[projection-orphan] ERROR delete failed ${describe(t)}: ${String(err)}`,
      );
    }
  }
  return summary;
}

/** Lists every registry record id (cheap: summaries only, no per-record GET). */
export function registryRecordIdLister(
  registryId: string,
  region: string,
): () => Promise<Set<string>> {
  return async () => {
    const registry = new RegistryService({ registryId, region });
    const summaries = await registry.listResourceSummaries();
    return new Set(
      summaries
        .map((s) => s.recordId)
        .filter((id): id is string => typeof id === "string" && id !== ""),
    );
  };
}

export function realProjectionOrphanDeps(
  registryId: string,
  region: string,
): ProjectionOrphanDeps {
  return {
    docClient: DynamoDBDocumentClient.from(new DynamoDBClient({ region })),
    listRegistryRecordIds: registryRecordIdLister(registryId, region),
    log: (line) => console.log(line),
  };
}
