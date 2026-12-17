/**
 * Phase 3 Step 4: AppsTable `#META` row reconciler.
 *
 * Detects and (optionally) repairs drift between the Registry (source of
 * truth) and the AppsTable `#META` mirror used by `listApps` via the
 * OrgIndex GSI. Steps 1–3 already write the mirror on create / update /
 * delete; this script catches drift caused by failed writes, partial
 * deploys, or out-of-band edits.
 *
 * Drift classification:
 *   - 'missing'  : Registry record exists but no matching `#META` row.
 *   - 'stale'    : `#META` row exists; one of (name, status, orgId,
 *                  version) differs from the Registry projection.
 *   - 'in-sync'  : Registry projection matches the `#META` row on the
 *                  comparison set. Other fields may differ silently.
 *   - 'orphan'   : `#META` row exists but no matching Registry record.
 *   - 'refused'  : `#META` row exists and its Registry record exists but was
 *                  refused (server-stamped orgId/createdBy absent, or the
 *                  manifest disagrees with them). The row is not an orphan:
 *                  it is reported separately and left alone until the
 *                  record's identity fields are fixed.
 *
 * Tenant isolation (trust boundary):
 *   The nested `manifest` inside a registry record's descriptor is
 *   caller-supplied for imported agents, so nothing in it may decide which
 *   organisation or user a mirrored row belongs to. The reconciler therefore:
 *     1. mirrors ONLY records whose explicit, server-stamped top-level
 *        `citadelKind` is "app" (shape inference is never used — shape
 *        hints such as `appId` / `manifest.agentBindings` are forgeable);
 *     2. takes `orgId` and `createdBy` ONLY from the server-stamped
 *        top-level descriptor fields, never from `manifest`;
 *     3. REFUSES a record whose manifest orgId/createdBy disagree with the
 *        server-stamped values, or whose server-stamped values are absent.
 *        Refusals are logged by id and reason code only (no org/user values),
 *        counted in `refused`, and make the CLI exit non-zero;
 *     4. prints the planned write set (appId + orgId) BEFORE any write, in
 *        both --dry-run and --apply.
 *
 * Status rule (CIT-865): the registry record's status is the source for
 * every status except PUBLISHED, which lives on the `#META` row alone (an
 * edit does not unpublish an app). The projection takes the registry status
 * unless the manifest says PUBLISHED; a row that is PUBLISHED is never status
 * drift; and the status of a row is written with a condition that refuses a
 * PUBLISHED row (`setAppMetaStatusUnlessPublished`), so a row that went
 * PUBLISHED between the read and the write is left alone.
 *
 * Repair policy:
 *   - --dry-run (default) : log every drift line, the planned writes and a
 *                           summary; no writes.
 *   - --apply             : write the `#META` row for every 'missing' case
 *                           via `upsertAppMeta` (safe, additive), and
 *                           rewrite the lagging comparison fields of every
 *                           'stale' row via `updateAppMetaFields`, with the
 *                           values of the same projection used for seeding
 *                           (`projectRegistryRecordToMeta`). The Registry is
 *                           the source of truth. Fields outside the
 *                           comparison set are not touched. 'orphan' and
 *                           'refused' are LOGGED ONLY — admins decide
 *                           whether to fix or remove them.
 *
 * Usage:
 *   ts-node backend/scripts/reconcile-apps-meta.ts --dry-run   (default)
 *   ts-node backend/scripts/reconcile-apps-meta.ts --apply
 *
 * Required env (mirrors backfill-org-ids.ts ergonomics):
 *   REGISTRY_ID  – AgentCore Registry id (auto-loaded from cdk-outputs.json)
 *   APPS_TABLE   – AppsTable name (auto-derived as `citadel-apps-${ENVIRONMENT}`)
 *   AWS_REGION   – optional, defaults to us-west-2
 *
 * Constraints:
 *   - Idempotent — re-running --apply reports 0 missing on the second pass.
 *   - Eventually-consistent on writes: `upsertAppMeta` returns boolean;
 *     failures are logged and counted, never thrown.
 *   - Rate-limit friendly: small sleep between Registry GetItem calls so
 *     large registries do not burst the DDB GetItem capacity.
 */
import * as fs from "fs";
import * as path from "path";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
  NativeAttributeValue,
} from "@aws-sdk/lib-dynamodb";

import { bootstrapEnv } from "./backfill-org-ids";
import {
  RegistryService,
  RegistryRecord,
} from "../src/services/registry-service";
import { extractCitadelKind } from "../src/utils/citadel-kind";
import {
  AppMetaRow,
  upsertAppMeta,
  updateAppMetaFields,
  setAppMetaStatusUnlessPublished,
  APP_META_SORT_VALUE,
} from "../src/utils/apps-table-meta";

// ---------------------------------------------------------------------------
// Pure logic helpers (exported for unit tests)
// ---------------------------------------------------------------------------

export type DriftKind = "missing" | "stale" | "in-sync" | "orphan" | "refused";

/**
 * Comparison set: the fields that drive 'stale' classification. Differences
 * in other fields (description, routingConfig, …) are tolerated to keep noise
 * low.
 *
 * `workflowIds` is deliberately NOT compared. The #META row owns an app's
 * workflow list (bind/unbind and deleteWorkflow write it atomically with
 * workflow.appId), and the registry manifest's `workflowIds` is an
 * informational mirror that goes stale, so a difference between the two is
 * not drift. The list is repaired from the workflow rows by
 * `reconcile-legacy-rows --reconcile-bindings`, not from the manifest.
 */
const DRIFT_FIELDS = ["name", "status", "orgId", "version"] as const;
export type DriftField = (typeof DRIFT_FIELDS)[number];

/**
 * The one status the registry does not hold: PUBLISHED lives on the `#META`
 * row alone, and nothing here unpublishes an app.
 */
const PUBLISHED_STATUS = "PUBLISHED";

/**
 * Returns true when two values are equivalent for drift purposes. Numbers
 * are coerced (DDB DocumentClient returns JS numbers; the projection is
 * always a JS number) and null/undefined are normalised to '' so a missing
 * field on either side compares equal to an empty string on the other.
 */
function fieldsEqual(_field: DriftField, a: unknown, b: unknown): boolean {
  if (typeof a === "number" || typeof b === "number") {
    return Number(a) === Number(b);
  }
  return (a ?? "") === (b ?? "");
}

/**
 * The comparison fields on which the row differs from the projection, in
 * DRIFT_FIELDS order. A PUBLISHED row is never status drift (CIT-865): the
 * registry cannot say PUBLISHED, so its status would always differ, and
 * rewriting it would unpublish the app.
 */
function differingFields(
  projection: AppMetaRow,
  metaRow: Partial<AppMetaRow>,
): DriftField[] {
  const out: DriftField[] = [];
  for (const field of DRIFT_FIELDS) {
    if (field === "status" && metaRow.status === PUBLISHED_STATUS) continue;
    const a = (projection as unknown as Record<string, unknown>)[field];
    const b = (metaRow as unknown as Record<string, unknown>)[field];
    if (!fieldsEqual(field, a, b)) out.push(field);
  }
  return out;
}

/**
 * Classifies the drift state of an AppsTable `#META` row relative to the
 * projection derived from the matching Registry record.
 *
 *   - projection=null,  metaRow!=null → 'orphan', or 'refused' when
 *     `registryRefused` is true (the Registry record exists but the
 *     reconciler refused to project it)
 *   - projection!=null, metaRow=null  → 'missing'
 *   - both present, comparison field differs → 'stale'
 *   - both present, all comparison fields match → 'in-sync' (other fields
 *     may differ silently)
 */
export function classifyDrift(
  projection: AppMetaRow | null | undefined,
  metaRow: Partial<AppMetaRow> | null | undefined,
  registryRefused = false,
): DriftKind {
  const haveProjection = projection != null;
  const haveMeta = metaRow != null;

  if (haveProjection && !haveMeta) return "missing";
  if (!haveProjection && haveMeta)
    return registryRefused ? "refused" : "orphan";
  if (!haveProjection && !haveMeta) return "in-sync"; // no-op pathological case

  return differingFields(
    projection as AppMetaRow,
    metaRow as Partial<AppMetaRow>,
  ).length > 0
    ? "stale"
    : "in-sync";
}

/**
 * Returns the first comparison field that differs between projection and
 * meta row, or null if every comparison field matches. Used to format the
 * `field=… registry=… meta=…` portion of the per-record stale log line.
 */
export function firstDifferingField(
  projection: AppMetaRow,
  metaRow: Partial<AppMetaRow>,
): DriftField | null {
  return differingFields(projection, metaRow)[0] ?? null;
}

/** Fields `updateAppMetaFields` can write that are also comparison fields. */
export type StaleFieldUpdates = Partial<
  Pick<AppMetaRow, "name" | "status" | "orgId" | "version" | "workflowIds">
>;

/**
 * Returns the comparison fields on which the `#META` row differs from the
 * projection, with the projection's value for each. Empty when the row is
 * in sync. Only comparison fields are returned, so a repair never rewrites
 * description, routingConfig or the timestamps. Pure.
 */
export function staleFieldUpdates(
  projection: AppMetaRow,
  metaRow: Partial<AppMetaRow>,
): StaleFieldUpdates {
  const updates: Record<string, unknown> = {};
  for (const field of differingFields(projection, metaRow)) {
    updates[field] = (projection as unknown as Record<string, unknown>)[field];
  }
  return updates as StaleFieldUpdates;
}

/**
 * Local, side-effect-free copy of the resolver's human-description
 * extractor. Inlined here rather than imported so the CLI does not pull in
 * the resolver module's Lambda-targeted dependencies (EventBridge, Ajv,
 * AppSync helpers). Behaviour is byte-identical: returns the embedded
 * `description` / `info.description` from a JSON-blob description, or the
 * raw value when not JSON / no nested description is present.
 */
function extractHumanDescription(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return raw;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed?.description === "string" && parsed.description.trim()) {
      return parsed.description;
    }
    if (
      typeof parsed?.info?.description === "string" &&
      parsed.info.description.trim()
    ) {
      return parsed.info.description;
    }
  } catch {
    // not JSON — fall through and return raw
  }
  return raw;
}

/**
 * Projects a Registry record onto the AppMetaRow shape, mirroring the
 * fields the resolvers (registry-agent-record-resolver.ts and
 * app-publish-handler.ts) write on create / update. Defaults match the
 * resolver-side projection so a reconciler-written row is byte-identical
 * to a resolver-written one.
 *
 * Source of each field:
 *   - appId        : record.recordId
 *   - orgId        : descriptor.orgId (server-stamped; NEVER manifest) → ''
 *   - name         : record.name
 *   - description  : extractHumanDescription(record.description)
 *   - status       : 'PUBLISHED' when manifest.status says so, else
 *                    record.status → 'DRAFT'. The registry holds every status
 *                    but PUBLISHED; the manifest's own status goes stale (a
 *                    decision never writes it), so it is not read for the
 *                    others (CIT-865).
 *   - workflowIds  : always [] (the #META row owns the list; the manifest
 *                    mirror is never read, and is not a drift field)
 *   - routingConfig: serialised JSON of manifest.routingConfig (or empty)
 *   - createdBy    : descriptor.createdBy (server-stamped; NEVER manifest) → ''
 *   - createdAt    : record.createdAt.toISOString() → ''
 *   - updatedAt    : record.updatedAt.toISOString() → ''
 *   - version      : manifest.version → descriptor.version → 1
 */
export function projectRegistryRecordToMeta(
  record: Pick<
    RegistryRecord,
    | "recordId"
    | "name"
    | "description"
    | "status"
    | "customDescriptorContent"
    | "createdAt"
    | "updatedAt"
  >,
): AppMetaRow {
  // Pre-existing dynamic-shape typing (predates finding 4d69104a): the
  // descriptor/manifest blob is untyped JSON with dozens of dotted
  // accesses below (manifest.orgId, .status, .createdBy, .version,
  // .routingConfig, …) — narrowing to Record<string,
  // unknown> here would just push an `as` cast onto every one of those
  // accesses with no behavior change. Left as `any` with an explicit
  // suppression rather than a drive-by retype unrelated to this fix.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let descriptor: Record<string, any> = {};
  if (record.customDescriptorContent) {
    try {
      const parsed = JSON.parse(record.customDescriptorContent);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        descriptor = parsed as Record<string, any>;
      }
    } catch {
      descriptor = {};
    }
  }

  const manifest =
    descriptor.manifest && typeof descriptor.manifest === "object"
      ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (descriptor.manifest as Record<string, any>)
      : {};

  // Tenant isolation: identity fields come from the server-stamped
  // top-level descriptor fields only. `manifest` is importer-supplied for
  // imported agents and must never decide org or owner.
  const orgId = readServerString(descriptor.orgId);
  const status =
    manifest.status === PUBLISHED_STATUS
      ? PUBLISHED_STATUS
      : String(record.status ?? "DRAFT");
  const createdBy = readServerString(descriptor.createdBy);

  const version =
    typeof manifest.version === "number"
      ? manifest.version
      : typeof descriptor.version === "number"
        ? descriptor.version
        : 1;

  // The #META row owns an app's workflow list. The manifest's `workflowIds`
  // is an informational mirror and is never read, so a row written for a
  // missing app starts with no ids and `reconcile-legacy-rows
  // --reconcile-bindings` rebuilds the list from the workflow rows.
  const workflowIds: string[] = [];

  // routingConfig is stored as a serialised JSON string in the META row.
  // The manifest may carry it as a structured object; normalise either form.
  const routingConfigRaw = manifest.routingConfig;
  let routingConfig = "";
  if (routingConfigRaw != null) {
    routingConfig =
      typeof routingConfigRaw === "string"
        ? routingConfigRaw
        : JSON.stringify(routingConfigRaw);
  }

  const description = extractHumanDescription(record.description);

  const createdAt =
    record.createdAt instanceof Date
      ? record.createdAt.toISOString()
      : typeof record.createdAt === "string"
        ? record.createdAt
        : "";
  const updatedAt =
    record.updatedAt instanceof Date
      ? record.updatedAt.toISOString()
      : typeof record.updatedAt === "string"
        ? record.updatedAt
        : "";

  return {
    appId: record.recordId,
    orgId,
    name: record.name ?? "",
    description,
    status,
    workflowIds,
    routingConfig,
    createdBy,
    createdAt,
    updatedAt,
    version,
  };
}

/** Returns the value when it is a non-empty string, else ''. */
function readServerString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Reason a record that looks like an app was refused. Safe to log. */
export type RefusalReason = "manifest-mismatch" | "server-fields-missing";

export type RecordPlan =
  | { action: "skip-non-app" }
  | { action: "refuse"; reason: RefusalReason }
  | { action: "mirror"; row: AppMetaRow };

/**
 * Decides what the reconciler may do with one registry record.
 *
 *   - 'skip-non-app' : the server-stamped top-level `citadelKind` is not
 *                      "app" (agent, tool, absent, or unparseable
 *                      descriptor). Never mirrored.
 *   - 'refuse'       : an app whose server-stamped orgId/createdBy are
 *                      absent, or whose nested manifest orgId/createdBy
 *                      disagree with them (forged or corrupted record).
 *   - 'mirror'       : an app whose identity fields are server-stamped and
 *                      consistent; `row` is the projection to write.
 *
 * Pure: no I/O, no logging.
 */
export function planRegistryRecord(
  record: Parameters<typeof projectRegistryRecordToMeta>[0],
): RecordPlan {
  // Explicit kind only. extractCitadelKind never falls back to shape
  // inference, and returns undefined for malformed JSON.
  if (extractCitadelKind(record) !== "app") return { action: "skip-non-app" };

  // extractCitadelKind already proved the content parses to an object.
  const descriptor = JSON.parse(record.customDescriptorContent as string) as {
    orgId?: unknown;
    createdBy?: unknown;
    manifest?: unknown;
  };
  const serverOrgId = readServerString(descriptor.orgId);
  const serverCreatedBy = readServerString(descriptor.createdBy);
  if (!serverOrgId || !serverCreatedBy) {
    return { action: "refuse", reason: "server-fields-missing" };
  }

  const manifest =
    descriptor.manifest &&
    typeof descriptor.manifest === "object" &&
    !Array.isArray(descriptor.manifest)
      ? (descriptor.manifest as { orgId?: unknown; createdBy?: unknown })
      : {};
  if (
    (manifest.orgId !== undefined && manifest.orgId !== serverOrgId) ||
    (manifest.createdBy !== undefined && manifest.createdBy !== serverCreatedBy)
  ) {
    return { action: "refuse", reason: "manifest-mismatch" };
  }

  return { action: "mirror", row: projectRegistryRecordToMeta(record) };
}

// ---------------------------------------------------------------------------
// Env auto-load — APPS_TABLE
// ---------------------------------------------------------------------------

/**
 * Walks up at most `maxDepth` parents from `startDir` looking for
 * `filename`. Mirrors the helper used in backfill-org-ids.ts; duplicated
 * here because that one is private. Trivial enough that re-implementing
 * is cheaper than exporting a second copy from the other script.
 */
function findUpwards(
  startDir: string,
  filename: string,
  maxDepth = 5,
): string | null {
  let dir = startDir;
  for (let i = 0; i < maxDepth; i++) {
    const candidate = path.join(dir, filename);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Populates APPS_TABLE from the nearest `cdk-outputs.json` (under the
 * `citadel-backend-dev` stack key) when unset. Suffix-matches `AppsTable` so
 * the CDK-emitted `ExportsOutputRefAppsTable*` keys resolve correctly.
 * Falls back silently when the file is missing or malformed; the next
 * helper synthesises a deterministic name.
 */
export function loadAppsTableFromCdkOutputs(): void {
  if (process.env.APPS_TABLE) return;
  const outputsPath = findUpwards(process.cwd(), "cdk-outputs.json");
  if (!outputsPath) return;
  let outputs: Record<string, Record<string, unknown>>;
  try {
    outputs = JSON.parse(fs.readFileSync(outputsPath, "utf8"));
  } catch {
    return;
  }
  const backend = (outputs["citadel-backend-dev"] ?? {}) as Record<
    string,
    unknown
  >;
  for (const k of Object.keys(backend)) {
    if (k.includes("AppsTable")) {
      const v = backend[k];
      if (typeof v === "string" && v) {
        process.env.APPS_TABLE = v;
        return;
      }
    }
  }
}

/**
 * Synthesises `APPS_TABLE` from `ENVIRONMENT` when unset, matching the
 * deterministic `citadel-apps-${ENVIRONMENT}` pattern from the CDK stack.
 * Defaults to `citadel-apps-dev` when ENVIRONMENT is unset.
 */
export function deriveAppsTable(): void {
  if (process.env.APPS_TABLE) return;
  const env = process.env.ENVIRONMENT || "dev";
  process.env.APPS_TABLE = `citadel-apps-${env}`;
}

// ---------------------------------------------------------------------------
// Summary accumulation
// ---------------------------------------------------------------------------

interface Summary {
  scannedRegistry: number;
  scannedMeta: number;
  inSync: number;
  missing: number;
  stale: number;
  orphan: number;
  fixed: number; // only mutated under --apply, for 'missing' and 'stale'
  errors: number;
  /** App records refused: forged/mismatched or unstamped identity fields. */
  refused: number;
  /**
   * `#META` rows whose Registry record exists but was refused. Counted here
   * instead of in `orphan`, so a refused record is not also reported as a
   * deleted one. Not added to `refused`, which counts records.
   */
  refusedMeta: number;
  /** Registry records skipped because their server-stamped kind is not app. */
  skippedNonApp: number;
}

function emptySummary(): Summary {
  return {
    scannedRegistry: 0,
    scannedMeta: 0,
    inSync: 0,
    missing: 0,
    stale: 0,
    orphan: 0,
    fixed: 0,
    errors: 0,
    refused: 0,
    refusedMeta: 0,
    skippedNonApp: 0,
  };
}

/**
 * Process exit code for a finished run: non-zero when any record was refused
 * (possible forgery that needs a human) or any error was counted.
 */
export function exitCodeForSummary(
  summary: Pick<Summary, "errors" | "refused">,
): number {
  return summary.refused > 0 || summary.errors > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Infrastructure helpers
// ---------------------------------------------------------------------------

/** Min wait between Registry GetItem calls. Cheap insurance against bursts. */
const REGISTRY_SLEEP_MS = 50;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type LogLevel = "info" | "warn" | "error";

function log(level: LogLevel, msg: string): void {
  const ts = new Date().toISOString();
  const prefix =
    level === "error" ? "ERROR" : level === "warn" ? "WARN" : "INFO";
  const line = `${ts} [${prefix}] ${msg}`;
  if (level === "error") {
    // eslint-disable-next-line no-console
    console.error(line);
  } else {
    // eslint-disable-next-line no-console
    console.log(line);
  }
}

/**
 * Single GetItem on the AppsTable for the `#META` row of the given appId.
 * Returns the raw item or null when absent. Errors are propagated so the
 * caller can count them and continue with the next record.
 */
async function getAppMetaRow(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  appId: string,
): Promise<Record<string, NativeAttributeValue> | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: tableName,
      Key: { appId },
    }),
  );
  return result.Item ?? null;
}

/**
 * Pages through every metadata row in the AppsTable using a Scan with a
 * server-side filter on the `sortId` data attribute. The scan is
 * intentionally tolerant of empty pages and large keyspaces — pagination
 * is via `LastEvaluatedKey` rather than a single shot.
 */
async function* scanMetaRows(
  docClient: DynamoDBDocumentClient,
  tableName: string,
): AsyncGenerator<Record<string, NativeAttributeValue>> {
  let exclusiveStartKey: Record<string, NativeAttributeValue> | undefined;
  do {
    const result = await docClient.send(
      new ScanCommand({
        TableName: tableName,
        FilterExpression: "sortId = :meta",
        ExpressionAttributeValues: { ":meta": APP_META_SORT_VALUE },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    if (result.Items) {
      for (const item of result.Items) {
        yield item;
      }
    }
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);
}

// ---------------------------------------------------------------------------
// Pass 1: walk the Registry, classify each record against its #META row.
// ---------------------------------------------------------------------------

async function reconcileFromRegistry(
  registry: RegistryService,
  docClient: DynamoDBDocumentClient,
  tableName: string,
  apply: boolean,
  summary: Summary,
  seenAppIds: Set<string>,
  refusedAppIds: Set<string>,
): Promise<void> {
  log("info", "--- Pass 1: Registry → AppsTable #META ---");

  let records: RegistryRecord[];
  try {
    records = await registry.listResources("agent");
  } catch (err) {
    log("error", `Failed to list Registry agent records: ${String(err)}`);
    summary.errors++;
    return;
  }

  // Rows to write (kind=app, server-stamped identity, missing from #META).
  // Collected first so the full plan is printed before any write.
  const planned: AppMetaRow[] = [];
  // Stale rows: the lagging comparison fields, taken from the projection.
  const plannedRepairs: Array<{
    appId: string;
    updates: StaleFieldUpdates;
  }> = [];

  for (const record of records) {
    summary.scannedRegistry++;
    const appId = record.recordId;

    let plan: RecordPlan;
    try {
      plan = planRegistryRecord(record);
    } catch (err) {
      log("error", `[agent] appId=${appId} projection failed: ${String(err)}`);
      summary.errors++;
      continue;
    }
    if (plan.action === "skip-non-app") {
      summary.skippedNonApp++;
      continue;
    }
    if (plan.action === "refuse") {
      // Ids and reason code only: never echo caller-supplied org/user values.
      summary.refused++;
      refusedAppIds.add(appId);
      log("error", `[agent] appId=${appId} REFUSED reason=${plan.reason}`);
      continue;
    }
    seenAppIds.add(appId);
    const projection = plan.row;

    let metaRow: Record<string, NativeAttributeValue> | null;
    try {
      metaRow = await getAppMetaRow(docClient, tableName, appId);
    } catch (err) {
      log("error", `[agent] appId=${appId} GetItem failed: ${String(err)}`);
      summary.errors++;
      await sleep(REGISTRY_SLEEP_MS);
      continue;
    }
    await sleep(REGISTRY_SLEEP_MS);

    const drift = classifyDrift(projection, metaRow);
    switch (drift) {
      case "in-sync":
        summary.inSync++;
        // No log for in-sync rows; keep the output focused on drift.
        break;
      case "missing":
        summary.missing++;
        log(
          "info",
          `[agent] appId=${appId} drift=missing  -> mirroring from Registry`,
        );
        planned.push(projection);
        break;
      case "stale": {
        summary.stale++;
        const field = firstDifferingField(projection, metaRow!);
        const registryValue =
          field !== null
            ? (projection as unknown as Record<string, unknown>)[field]
            : "<unknown>";
        const metaValue =
          field !== null
            ? (metaRow as unknown as Record<string, unknown>)[field]
            : "<unknown>";
        log(
          "info",
          `[agent] appId=${appId} drift=stale    field=${field ?? "<none>"} registry=${String(registryValue)} meta=${String(metaValue)}`,
        );
        plannedRepairs.push({
          appId,
          updates: staleFieldUpdates(projection, metaRow!),
        });
        break;
      }
      case "orphan":
        // Pass 1 cannot produce an 'orphan' classification — it always has
        // a Registry projection. Defensive default.
        log(
          "warn",
          `[agent] appId=${appId} drift=orphan  unexpected in registry pass`,
        );
        break;
    }
  }

  // Print the complete write plan (ids + org) BEFORE any write, in both
  // dry-run and apply, so the operator can see exactly what would land.
  log("info", `--- Planned mirror writes: ${planned.length} ---`);
  for (const row of planned) {
    log("info", `[plan] planned mirror appId=${row.appId} orgId=${row.orgId}`);
  }

  // Field names only: the values of identity fields are not echoed.
  log("info", `--- Planned stale repairs: ${plannedRepairs.length} ---`);
  for (const { appId, updates } of plannedRepairs) {
    log(
      "info",
      `[plan] planned stale repair appId=${appId} fields=${Object.keys(updates).join(",")}`,
    );
  }

  if (!apply) return;
  for (const row of planned) {
    const ok = await upsertAppMeta(tableName, row);
    if (ok) {
      summary.fixed++;
    } else {
      summary.errors++;
    }
  }
  for (const { appId, updates } of plannedRepairs) {
    // The status goes through the conditional write, which refuses a row that
    // is PUBLISHED by now; the other fields are plain updates.
    const { status, ...otherFields } = updates;
    const fieldsOk =
      Object.keys(otherFields).length === 0 ||
      (await updateAppMetaFields(tableName, appId, otherFields));
    const statusResult =
      status === undefined
        ? "written"
        : await setAppMetaStatusUnlessPublished(
            tableName,
            appId,
            status,
            new Date().toISOString(),
          );
    if (statusResult === "refused") {
      // The row became PUBLISHED after it was read. Not an error.
      log(
        "info",
        `[agent] appId=${appId} status repair refused (row is PUBLISHED or gone)`,
      );
    }
    if (!fieldsOk || statusResult === "failed") {
      summary.errors++;
    } else if (
      statusResult === "written" ||
      Object.keys(otherFields).length > 0
    ) {
      summary.fixed++;
    }
  }
}

// ---------------------------------------------------------------------------
// Pass 2: walk the AppsTable, flag rows with no matching Registry record.
// ---------------------------------------------------------------------------

async function reconcileFromMeta(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  summary: Summary,
  seenAppIds: Set<string>,
  refusedAppIds: Set<string>,
): Promise<void> {
  log("info", "--- Pass 2: AppsTable #META → Registry ---");

  try {
    for await (const item of scanMetaRows(docClient, tableName)) {
      summary.scannedMeta++;
      const appId = String(item.appId ?? "");
      if (!appId) {
        log("warn", `[agent] appId=<missing> skipping #META row with no appId`);
        continue;
      }
      if (seenAppIds.has(appId)) continue; // matched in Pass 1 already
      // Pass 2 has no projection: the Registry record either does not exist
      // (or is not an app) or was refused in Pass 1.
      const drift = classifyDrift(null, item, refusedAppIds.has(appId));
      if (drift === "refused") {
        summary.refusedMeta++;
        log(
          "info",
          `[agent] appId=${appId} drift=refused  in #META; Registry record exists but was refused (see REFUSED line above), row left as is`,
        );
        continue;
      }
      summary.orphan++;
      log(
        "info",
        `[agent] appId=${appId} drift=orphan   in #META but no mirrorable Registry app record`,
      );
    }
  } catch (err) {
    log("error", `AppsTable scan failed: ${String(err)}`);
    summary.errors++;
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Callable entry point — used by both the CLI `main()` and the
// EventBridge-scheduled Lambda handler.
// ---------------------------------------------------------------------------

export interface ReconciliationOptions {
  apply: boolean;
  // Optional injection points for testing (not used by Lambda or CLI):
  // registryService?: RegistryService;
  // appsTable?: string;
}

export interface ReconciliationSummary {
  mode: "dry-run" | "apply";
  scannedRegistry: number;
  scannedMeta: number;
  inSync: number;
  missing: number;
  stale: number;
  orphan: number;
  fixed: number;
  errors: number;
  refused: number;
  refusedMeta: number;
  skippedNonApp: number;
}

/**
 * Runs the two reconciliation passes (Registry → #META, then #META →
 * Registry) and returns a structured summary. Reads `REGISTRY_ID` and
 * `APPS_TABLE` from `process.env` directly — does NOT call
 * `bootstrapEnv()` (CLI-only env auto-load). Throws when required env
 * vars are absent so callers see the failure clearly.
 *
 * Used by:
 *   - CLI `main()` after it has populated env from cdk-outputs.json / .env.
 *   - EventBridge-scheduled Lambda (`reconcile-apps-meta-scheduled-handler`)
 *     which receives `REGISTRY_ID` / `APPS_TABLE` as Lambda env vars.
 */
export async function runReconciliation(
  options: ReconciliationOptions,
): Promise<ReconciliationSummary> {
  const { apply } = options;
  const dryRun = !apply;

  const registryId = process.env.REGISTRY_ID;
  const region = process.env.AWS_REGION || "us-west-2";
  const appsTable = process.env.APPS_TABLE;

  if (!registryId) throw new Error("REGISTRY_ID env var required");
  if (!appsTable) throw new Error("APPS_TABLE env var required");

  log("info", `Mode: ${dryRun ? "DRY-RUN" : "APPLY"}`);
  log(
    "info",
    `REGISTRY_ID=${registryId} APPS_TABLE=${appsTable} REGION=${region}`,
  );

  const registry = new RegistryService({ registryId, region });
  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));

  const summary = emptySummary();
  const seenAppIds = new Set<string>();
  const refusedAppIds = new Set<string>();

  await reconcileFromRegistry(
    registry,
    docClient,
    appsTable,
    apply,
    summary,
    seenAppIds,
    refusedAppIds,
  );
  await reconcileFromMeta(
    docClient,
    appsTable,
    summary,
    seenAppIds,
    refusedAppIds,
  );

  return {
    mode: dryRun ? "dry-run" : "apply",
    scannedRegistry: summary.scannedRegistry,
    scannedMeta: summary.scannedMeta,
    inSync: summary.inSync,
    missing: summary.missing,
    stale: summary.stale,
    orphan: summary.orphan,
    fixed: summary.fixed,
    errors: summary.errors,
    refused: summary.refused,
    refusedMeta: summary.refusedMeta,
    skippedNonApp: summary.skippedNonApp,
  };
}

/**
 * CLI entry point. Parses args, populates env via the CLI-only auto-loaders
 * (cdk-outputs.json / .env / deterministic defaults), runs the
 * reconciliation, and logs the human-readable summary block to stdout.
 *
 * The summary log lines are intentionally CLI-only — the Lambda handler
 * logs the JSON-stringified summary instead.
 */
export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");

  // Reuse backfill-org-ids' env loaders for REGISTRY_ID / AWS_REGION /
  // ENVIRONMENT, then layer on APPS_TABLE-specific loaders.
  bootstrapEnv();
  loadAppsTableFromCdkOutputs();
  deriveAppsTable();

  const summary = await runReconciliation({ apply });

  log("info", "--- Reconciler summary ---");
  log("info", `mode:             ${summary.mode}`);
  log("info", `scanned-registry: ${summary.scannedRegistry}`);
  log("info", `scanned-meta:     ${summary.scannedMeta}`);
  log("info", `in-sync:          ${summary.inSync}`);
  log("info", `missing:          ${summary.missing}`);
  log("info", `stale:            ${summary.stale}`);
  log("info", `orphan:           ${summary.orphan}`);
  if (apply) {
    log("info", `fixed:            ${summary.fixed}`);
  }
  log("info", `errors:           ${summary.errors}`);
  log("info", `refused:          ${summary.refused}`);
  log("info", `refused-meta:     ${summary.refusedMeta}`);
  log("info", `skipped-non-app:  ${summary.skippedNonApp}`);
  process.exitCode = exitCodeForSummary(summary);
}

if (require.main === module) {
  main().catch((err) => {
    log("error", `Fatal: ${String(err)}`);
    process.exit(1);
  });
}
