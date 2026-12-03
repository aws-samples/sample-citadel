/**
 * CIT-544 / CIT-517: sweep rows that sit in the wrong table because a
 * registry record's kind was never checked.
 *
 * The registry stores apps and agents under one `agent` resource type. Two
 * writers ignored the kind and left rows behind:
 *
 *   apps-meta : an apps-table `#META` row whose registry record is NOT an app.
 *               listApps reads only these rows, so the agent shows up in
 *               Agent Apps. Written by the reconciler before it checked the
 *               kind and by the fabricator (since removed).
 *   agents    : an agents-table (agent catalogue) row whose registry record IS
 *               an app. registry-sync hard-coded `citadelKind: "agent"` and
 *               projected every record it was given.
 *
 * The code fixes stop new rows. This script removes the existing ones.
 *
 * Kind of a registry record: the explicit `citadelKind` stamp, else the shape
 * inference in `citadel-kind.ts` (`inferKindFromShape`). A hybrid record (an
 * agent that also holds `agentBindings`, or carries a stray top-level `appId`)
 * reads as an app unless it is stamped `citadelKind: "agent"`; stamp it first
 * if its rows must not be touched.
 *
 * Safety:
 *   - Default is a DRY RUN: prints each target (table, key, name, registry
 *     kind, reason) and the counts. Nothing is written.
 *   - A row is a target only when its registry record was read AND the kind
 *     says it is in the wrong table. A row with no registry record (legacy
 *     rows, deleted records) is counted as `no-registry-record` and never
 *     deleted, so a failed or partial registry read can only shrink the plan.
 *   - --apply requires --backup-dir. Each row is written to a JSON file under
 *     `<backup-dir>/sweep-<UTC stamp>/` (created exclusively, mode 0600)
 *     BEFORE it is deleted. A row whose backup fails is not deleted.
 *   - The delete carries a ConditionExpression: `sortId = :meta` for an
 *     apps-table row, the row's `state` for an agents-table row. A row that
 *     changed since the scan is skipped and counted as `changed-since-scan`.
 *   - Idempotent: a second run finds nothing to do.
 *
 * Usage:
 *   npx ts-node --project tsconfig.scripts.json scripts/sweep-kind-mismatches.ts \
 *     --registry-id <id> --apps-table <table> --agents-table <table> \
 *     [--region <r>] [--target all|apps-meta|agents] [--delay-ms 250] \
 *     [--dry-run] [--apply --backup-dir <dir>]
 *
 * Exit code: 1 when any error occurred (registry read, backup or delete), else 0.
 */
import * as fs from "fs";
import * as path from "path";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  ScanCommand,
  type NativeAttributeValue,
} from "@aws-sdk/lib-dynamodb";
import {
  RegistryService,
  type RegistryRecord,
} from "../src/services/registry-service";
import { APP_META_SORT_VALUE } from "../src/utils/apps-table-meta";
import {
  extractCitadelKind,
  inferKindFromShape,
  type CitadelKind,
} from "../src/utils/citadel-kind";
import { readRegistrySequentially } from "./lib/registry-sequential-reader";
import { resolveRegionOrExit } from "./lib/resolve-region";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Row = Record<string, NativeAttributeValue>;

export type SweepTargetName = "all" | "apps-meta" | "agents";

export interface SweepOptions {
  appsTable: string;
  /** Empty when `target` is `apps-meta`. */
  agentsTable: string;
  apply: boolean;
  target: SweepTargetName;
  /** Required with `apply`. */
  backupDir: string | undefined;
}

export interface RegistryKindEntry {
  recordId: string;
  name: string;
  kind: CitadelKind;
  /** True when the kind comes from an explicit `citadelKind` stamp. */
  explicit: boolean;
}

export interface SweepCondition {
  expression: string;
  names?: Record<string, string>;
  values: Record<string, unknown>;
}

export interface SweepTarget {
  table: string;
  keyName: "appId" | "agentId";
  key: string;
  name: string;
  registryKind: CitadelKind;
  explicit: boolean;
  reason: string;
  condition: SweepCondition;
  /** The full row as scanned, written to the backup file. */
  item: Row;
}

export interface SweepPlan {
  targets: SweepTarget[];
  /** Rows examined (for apps-meta: META rows only). */
  scanned: number;
  /** Rows whose registry record is in the right table. */
  kept: number;
  /** Rows with no registry record: reported, never deleted. */
  noRegistryRecord: number;
}

export interface SweepSummary {
  mode: "dry-run" | "apply";
  appsMetaScanned: number;
  agentRowsScanned: number;
  appsMetaTargets: number;
  agentProjectionTargets: number;
  kept: number;
  noRegistryRecord: number;
  deleted: number;
  changedSinceScan: number;
  errors: number;
}

export interface SweepDeps {
  docClient: DynamoDBDocumentClient;
  loadRegistryKinds: () => Promise<{
    kinds: Map<string, RegistryKindEntry>;
    errors: number;
  }>;
  writeBackup: (file: string, content: string) => Promise<void>;
  now: () => Date;
  log: (line: string) => void;
}

// ---------------------------------------------------------------------------
// Kind of a registry record
// ---------------------------------------------------------------------------

/**
 * Kind of a registry record: the explicit stamp, else the shape inference.
 * Unparseable or empty content reads as an agent, never as an app, so a
 * damaged record can only fall out of the app-row sweep and into the
 * agent-row keep list.
 */
export function classifyRegistryRecord(
  record: Pick<RegistryRecord, "recordId" | "name" | "customDescriptorContent">,
): RegistryKindEntry {
  const explicit = extractCitadelKind(record);
  if (explicit) {
    return {
      recordId: record.recordId,
      name: record.name ?? "",
      kind: explicit,
      explicit: true,
    };
  }
  return {
    recordId: record.recordId,
    name: record.name ?? "",
    kind: inferKindFromShape(record),
    explicit: false,
  };
}

const kindSource = (e: RegistryKindEntry): string =>
  e.explicit ? "explicit citadelKind" : "inferred from shape";

// ---------------------------------------------------------------------------
// Planning (pure)
// ---------------------------------------------------------------------------

/**
 * Apps-table `#META` rows whose registry record is not an app. The apps table
 * also holds API-key, component and lock rows; only rows with
 * `sortId = METADATA` are considered.
 */
export function planAppsMetaSweep(
  table: string,
  rows: Row[],
  kinds: Map<string, RegistryKindEntry>,
): SweepPlan {
  const plan: SweepPlan = {
    targets: [],
    scanned: 0,
    kept: 0,
    noRegistryRecord: 0,
  };
  for (const row of rows) {
    if (row.sortId !== APP_META_SORT_VALUE) continue;
    const appId = typeof row.appId === "string" ? row.appId : "";
    if (!appId) continue;
    plan.scanned++;
    const entry = kinds.get(appId);
    if (!entry) {
      plan.noRegistryRecord++;
      continue;
    }
    if (entry.kind === "app") {
      plan.kept++;
      continue;
    }
    plan.targets.push({
      table,
      keyName: "appId",
      key: appId,
      name: typeof row.name === "string" ? row.name : "",
      registryKind: entry.kind,
      explicit: entry.explicit,
      reason: `registry record is kind ${entry.kind} (${kindSource(entry)}); this META row lists it in Agent Apps`,
      condition: {
        expression: "sortId = :meta",
        values: { ":meta": APP_META_SORT_VALUE },
      },
      item: row,
    });
  }
  return plan;
}

/** The registry record id an agents-table row stands for. */
function agentRowRecordId(row: Row): string {
  for (const attr of ["registryRecordId", "_canonicalRecordId", "agentId"]) {
    const v = row[attr];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return "";
}

/**
 * Agents-table rows whose registry record is an app. Rows keyed by name
 * (dual-key rows, pointer rows) are matched through `registryRecordId` or
 * `_canonicalRecordId`.
 */
export function planAgentProjectionSweep(
  table: string,
  rows: Row[],
  kinds: Map<string, RegistryKindEntry>,
): SweepPlan {
  const plan: SweepPlan = {
    targets: [],
    scanned: 0,
    kept: 0,
    noRegistryRecord: 0,
  };
  for (const row of rows) {
    const agentId = typeof row.agentId === "string" ? row.agentId : "";
    if (!agentId) continue;
    plan.scanned++;
    const entry = kinds.get(agentRowRecordId(row));
    if (!entry) {
      plan.noRegistryRecord++;
      continue;
    }
    if (entry.kind !== "app") {
      plan.kept++;
      continue;
    }
    const state = row.state;
    const condition: SweepCondition =
      typeof state === "string"
        ? {
            expression: "#state = :state",
            names: { "#state": "state" },
            values: { ":state": state },
          }
        : {
            expression: "attribute_not_exists(#state)",
            names: { "#state": "state" },
            values: {},
          };
    plan.targets.push({
      table,
      keyName: "agentId",
      key: agentId,
      name: typeof row.name === "string" ? row.name : "",
      registryKind: entry.kind,
      explicit: entry.explicit,
      reason: `registry record is kind app (${kindSource(entry)}); this row projects an app into the agent catalogue`,
      condition,
      item: row,
    });
  }
  return plan;
}

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: --registry-id <id> --apps-table <table> --agents-table <table> [--region <r>]\n" +
  "       [--target all|apps-meta|agents] [--delay-ms <n>] [--dry-run] [--apply --backup-dir <dir>]\n" +
  "Dry run by default. --apply deletes the listed rows and requires --backup-dir.";

const KNOWN_FLAGS = new Set([
  "--registry-id",
  "--apps-table",
  "--agents-table",
  "--target",
  "--delay-ms",
  "--backup-dir",
  "--apply",
  "--dry-run",
]);

const DEFAULT_DELAY_MS = 250;

export type ParsedArgs =
  | {
      ok: true;
      registryId: string;
      delayMs: number;
      options: SweepOptions;
    }
  | { ok: false; error: string };

export function parseArgs(argv: string[]): ParsedArgs {
  let registryId = "";
  let appsTable = "";
  let agentsTable = "";
  let backupDir: string | undefined;
  let apply = false;
  let target: SweepTargetName = "all";
  let delayMs = DEFAULT_DELAY_MS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!KNOWN_FLAGS.has(arg))
      return { ok: false, error: `Unknown flag: ${arg}` };
    switch (arg) {
      case "--registry-id":
        registryId = argv[++i] ?? "";
        break;
      case "--apps-table":
        appsTable = argv[++i] ?? "";
        break;
      case "--agents-table":
        agentsTable = argv[++i] ?? "";
        break;
      case "--backup-dir":
        backupDir = argv[++i] || undefined;
        break;
      case "--apply":
        apply = true;
        break;
      case "--dry-run":
        apply = false;
        break;
      case "--target": {
        const raw = argv[++i] ?? "";
        if (raw !== "all" && raw !== "apps-meta" && raw !== "agents") {
          return {
            ok: false,
            error: "--target must be one of: all, apps-meta, agents",
          };
        }
        target = raw;
        break;
      }
      case "--delay-ms": {
        const raw = argv[++i] ?? "";
        if (!/^\d+$/.test(raw)) {
          return {
            ok: false,
            error: "--delay-ms must be a non-negative integer",
          };
        }
        delayMs = Number(raw);
        break;
      }
    }
  }

  if (!registryId)
    return { ok: false, error: "Missing required flag --registry-id" };
  if (target !== "agents" && !appsTable) {
    return { ok: false, error: "Missing required flag --apps-table" };
  }
  if (target !== "apps-meta" && !agentsTable) {
    return { ok: false, error: "Missing required flag --agents-table" };
  }
  if (apply && !backupDir) {
    return {
      ok: false,
      error:
        "--apply requires --backup-dir (each row is saved there before it is deleted)",
    };
  }
  return {
    ok: true,
    registryId,
    delayMs,
    options: { appsTable, agentsTable, apply, target, backupDir },
  };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

export async function scanAll(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  filter?: { expression: string; values: Record<string, unknown> },
): Promise<Row[]> {
  const rows: Row[] = [];
  let startKey: Record<string, NativeAttributeValue> | undefined;
  do {
    const page: { Items?: Row[]; LastEvaluatedKey?: typeof startKey } =
      await docClient.send(
        new ScanCommand({
          TableName: tableName,
          ...(filter && {
            FilterExpression: filter.expression,
            ExpressionAttributeValues: filter.values,
          }),
          ExclusiveStartKey: startKey,
        }),
      );
    rows.push(...(page.Items ?? []));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

/** What a conditional delete needs: the row's key and the guard. */
export interface ConditionalDeleteTarget {
  table: string;
  keyName: string;
  key: string;
  condition: SweepCondition;
}

/**
 * Deletes one row under its condition. Returns `changed-since-scan` when the
 * condition fails (the row was rewritten after the scan) and rethrows every
 * other error. Shared by the CLI sweep and the scheduled projection sweep.
 */
export async function deleteTargetConditionally(
  docClient: DynamoDBDocumentClient,
  t: ConditionalDeleteTarget,
): Promise<"deleted" | "changed-since-scan"> {
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: t.table,
        Key: { [t.keyName]: t.key },
        ConditionExpression: t.condition.expression,
        ...(t.condition.names && {
          ExpressionAttributeNames: t.condition.names,
        }),
        ...(Object.keys(t.condition.values).length > 0 && {
          ExpressionAttributeValues: t.condition.values,
        }),
      }),
    );
    return "deleted";
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") {
      return "changed-since-scan";
    }
    throw err;
  }
}

function sanitizeForFile(s: string): string {
  return s.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120);
}

function stampOf(d: Date): string {
  return d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

/**
 * Runs the sweep. A dry run reads and prints. With `apply`, each target row
 * is backed up and then deleted under its condition. Throws when `apply` has
 * no backup dir, before any call is made.
 */
export async function runSweep(
  options: SweepOptions,
  deps: SweepDeps,
): Promise<SweepSummary> {
  const { apply, backupDir } = options;
  if (apply && !backupDir) {
    throw new Error("--apply requires a backup directory");
  }
  const { log } = deps;
  const summary: SweepSummary = {
    mode: apply ? "apply" : "dry-run",
    appsMetaScanned: 0,
    agentRowsScanned: 0,
    appsMetaTargets: 0,
    agentProjectionTargets: 0,
    kept: 0,
    noRegistryRecord: 0,
    deleted: 0,
    changedSinceScan: 0,
    errors: 0,
  };
  log(`Mode: ${apply ? "APPLY" : "DRY-RUN"} (target=${options.target})`);

  const { kinds, errors: registryErrors } = await deps.loadRegistryKinds();
  summary.errors += registryErrors;
  if (registryErrors > 0) {
    log(
      `WARN registry read had ${registryErrors} error(s); rows whose record was not read are left alone`,
    );
  }

  const targets: SweepTarget[] = [];
  if (options.target !== "agents") {
    const rows = await scanAll(deps.docClient, options.appsTable, {
      expression: "sortId = :meta",
      values: { ":meta": APP_META_SORT_VALUE },
    });
    const plan = planAppsMetaSweep(options.appsTable, rows, kinds);
    summary.appsMetaScanned = plan.scanned;
    summary.appsMetaTargets = plan.targets.length;
    summary.kept += plan.kept;
    summary.noRegistryRecord += plan.noRegistryRecord;
    targets.push(...plan.targets);
  }
  if (options.target !== "apps-meta") {
    const rows = await scanAll(deps.docClient, options.agentsTable);
    const plan = planAgentProjectionSweep(options.agentsTable, rows, kinds);
    summary.agentRowsScanned = plan.scanned;
    summary.agentProjectionTargets = plan.targets.length;
    summary.kept += plan.kept;
    summary.noRegistryRecord += plan.noRegistryRecord;
    targets.push(...plan.targets);
  }

  log(`--- Targets: ${targets.length} ---`);
  for (const t of targets) {
    // name is quoted through JSON so a control character in a stored name
    // cannot forge a log line.
    log(
      `[target] table=${t.table} key=${t.key} name=${JSON.stringify(t.name)} registryKind=${t.registryKind} reason=${t.reason}`,
    );
  }

  if (apply) {
    const runDir = path.join(
      backupDir as string,
      `sweep-${stampOf(deps.now())}`,
    );
    log(`Backing up each row under ${runDir} before deleting it`);
    let n = 0;
    for (const t of targets) {
      n++;
      const file = path.join(
        runDir,
        `${sanitizeForFile(t.table)}__${sanitizeForFile(t.key)}__${String(n).padStart(3, "0")}.json`,
      );
      try {
        await deps.writeBackup(
          file,
          JSON.stringify(
            {
              table: t.table,
              key: { [t.keyName]: t.key },
              registryKind: t.registryKind,
              explicitKind: t.explicit,
              reason: t.reason,
              backedUpAt: deps.now().toISOString(),
              item: t.item,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        summary.errors++;
        log(
          `ERROR backup failed for table=${t.table} key=${t.key}, row NOT deleted: ${String(err)}`,
        );
        continue;
      }
      try {
        const outcome = await deleteTargetConditionally(deps.docClient, t);
        if (outcome === "deleted") {
          summary.deleted++;
          log(`[deleted] table=${t.table} key=${t.key}`);
        } else {
          summary.changedSinceScan++;
          log(`[skipped] table=${t.table} key=${t.key} changed since the scan`);
        }
      } catch (err) {
        summary.errors++;
        log(
          `ERROR delete failed for table=${t.table} key=${t.key}: ${String(err)}`,
        );
      }
    }
  }

  log("--- Summary ---");
  log(`mode:                    ${summary.mode}`);
  log(`apps-meta scanned:       ${summary.appsMetaScanned}`);
  log(`agent rows scanned:      ${summary.agentRowsScanned}`);
  log(`apps-meta targets:       ${summary.appsMetaTargets}`);
  log(`agent-projection targets: ${summary.agentProjectionTargets}`);
  log(`kept (right table):      ${summary.kept}`);
  log(`no-registry-record:      ${summary.noRegistryRecord}`);
  log(`deleted:                 ${summary.deleted}`);
  log(`changed-since-scan:      ${summary.changedSinceScan}`);
  log(`errors:                  ${summary.errors}`);
  if (!apply) {
    log(
      "dry run: nothing was deleted. Re-run with --apply --backup-dir <dir> to delete the targets above.",
    );
  }
  return summary;
}

export function exitCodeForSummary(
  summary: Pick<SweepSummary, "errors">,
): number {
  return summary.errors > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Real dependencies and entry point
// ---------------------------------------------------------------------------

function realDeps(
  registryId: string,
  region: string,
  delayMs: number,
): SweepDeps {
  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  return {
    docClient,
    loadRegistryKinds: async () => {
      const registry = new RegistryService({ registryId, region });
      const result = await readRegistrySequentially(registry, {
        delayMs,
        limit: 0,
      });
      const kinds = new Map<string, RegistryKindEntry>();
      for (const record of [...result.agents, ...result.tools]) {
        kinds.set(record.recordId, classifyRegistryRecord(record));
      }
      return { kinds, errors: result.errors };
    },
    writeBackup: async (file, content) => {
      await fs.promises.mkdir(path.dirname(file), {
        recursive: true,
        mode: 0o700,
      });
      // "wx": never overwrite an existing backup.
      await fs.promises.writeFile(file, content, { flag: "wx", mode: 0o600 });
    },
    now: () => new Date(),
    log: (line) => console.log(line),
  };
}

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const parsed = parseArgs(rest);
  if (!parsed.ok) {
    console.error(`${parsed.error}\n${USAGE}`);
    process.exit(1);
  }
  const { registryId, delayMs, options } = parsed;
  const summary = await runSweep(
    options,
    realDeps(registryId, region, delayMs),
  );
  process.exitCode = exitCodeForSummary(summary);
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
