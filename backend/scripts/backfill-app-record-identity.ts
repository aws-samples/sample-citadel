/**
 * Owner-run, one-off backfill: stamps top-level `orgId` and `createdBy` on
 * existing app registry records so the strict reconciler
 * (scripts/reconcile-apps-meta.ts) can mirror them.
 *
 * Context (decision 12fac259, option A): the reconciler takes an app's
 * organisation and creator ONLY from the server-stamped TOP-LEVEL descriptor
 * fields and refuses records that lack them. createApp / intake started
 * stamping those fields in eaa3d12c; apps created before that carry the
 * values only inside `manifest` (and in the AppsTable `#META` row). This
 * script copies them up for those apps, and only when three independent
 * sources agree.
 *
 * Candidates: registry records whose top-level `citadelKind` is "app" and
 * that have NEITHER top-level `orgId` NOR `createdBy`.
 *
 * Skipped (not a candidate):
 *   - non-app records (explicit citadelKind only, no shape inference)
 *   - both top-level fields present and consistent with the manifest
 *
 * Refused (nothing written; logged as appId + reason code only, never the
 * org/user values):
 *   - partial-top-level-identity        exactly one of orgId/createdBy present
 *   - top-level-differs-from-manifest   both present, manifest disagrees
 *   - non-draft-status                  the registry record's status is not
 *                                       DRAFT (or is unknown); see below
 *   - import-marker-present             top-level origin, invocation or
 *                                       governanceAttestation (imported
 *                                       agent shape; Citadel never stamps
 *                                       identity onto externally-owned data)
 *   - manifest-identity-missing         manifest.orgId or createdBy absent
 *   - meta-row-missing                  no AppsTable #META row
 *   - meta-differs-from-manifest        #META orgId/createdBy != manifest's
 *   - changed-since-plan                the record or #META row changed
 *                                       between the scan and the write
 *
 * Otherwise the script sets top-level orgId and createdBy to the agreed
 * value and preserves every other descriptor field (it parses the current
 * descriptor, adds the two keys and re-serialises, exactly as
 * writeManifestMutation does in registry-agent-record-resolver.ts). Just
 * before each write it re-reads the registry record and the #META row and
 * refuses unless both still match what was planned.
 *
 * Non-DRAFT apps are never written. The registry treats an
 * UpdateRegistryRecord on a non-DRAFT record as a content edit and may demote
 * it to DRAFT (decision df5c0472), and there is no status-preserving write
 * path. This follows backfill-citadel-kind.ts (reports non-DRAFT records,
 * does not rewrite them) and backfill-record-org.ts (writes registry records
 * only when DRAFT). Each non-DRAFT candidate is refused with
 * `non-draft-status`, listed in the plan with its registryStatus, counted as
 * refused (so the exit code is 1) and left untouched. Apps that need the
 * fields must be handled outside this script. As a backstop, a write that
 * still changes the status is logged as STATUS-CHANGED and counted.
 *
 * Usage:
 *   npx ts-node --project tsconfig.scripts.json \
 *     scripts/backfill-app-record-identity.ts \
 *     --registry-id <id> --apps-table <table> [--region <r>] \
 *     [--dry-run] [--apply] [--delay-ms 250]
 *
 * --dry-run (default): scans, prints the planned set, the refused non-DRAFT
 *                      apps and a summary; no writes.
 * --apply:             stamps the planned set (DRAFT apps only).
 *
 * Exit code: 1 when any record was refused or any error occurred, else 0.
 * Idempotent: a stamped record is skipped on the next run.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  RegistryService,
  type RegistryRecord,
} from "../src/services/registry-service";
import { extractCitadelKind } from "../src/utils/citadel-kind";
import { readRegistrySequentially } from "./lib/registry-sequential-reader";
import { resolveRegionOrExit } from "./lib/resolve-region";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: --registry-id <id> --apps-table <table> [--region <r>] [--apply] [--dry-run] [--delay-ms <n>]\n" +
  "Only DRAFT apps are stamped; non-DRAFT apps are left untouched and reported as refused (non-draft-status).";

const KNOWN_FLAGS = new Set([
  "--registry-id",
  "--apps-table",
  "--apply",
  "--dry-run",
  "--delay-ms",
]);

const DEFAULT_DELAY_MS = 250;

export function parseArgs(argv: string[]): {
  registryId: string;
  appsTable: string;
  dryRun: boolean;
  delayMs: number;
} {
  let registryId = "";
  let appsTable = "";
  let dryRun = true;
  let delayMs = DEFAULT_DELAY_MS;

  const fail = (msg: string): never => {
    console.error(`${msg}\n${USAGE}`);
    return process.exit(1);
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!KNOWN_FLAGS.has(arg)) fail(`Unknown flag: ${arg}`);
    switch (arg) {
      case "--registry-id":
        registryId = argv[++i] ?? "";
        break;
      case "--apps-table":
        appsTable = argv[++i] ?? "";
        break;
      case "--apply":
        dryRun = false;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--delay-ms": {
        const raw = argv[++i] ?? "";
        if (!/^\d+$/.test(raw))
          fail(`--delay-ms must be a non-negative integer`);
        delayMs = Number(raw);
        break;
      }
    }
  }

  if (!registryId || !appsTable) fail("Missing required flag");
  return { registryId, appsTable, dryRun, delayMs };
}

// ---------------------------------------------------------------------------
// Pure decision logic (exported for unit tests)
// ---------------------------------------------------------------------------

export type RefusalReason =
  | "partial-top-level-identity"
  | "top-level-differs-from-manifest"
  | "import-marker-present"
  | "non-draft-status"
  | "manifest-identity-missing"
  | "meta-row-missing"
  | "meta-differs-from-manifest"
  | "changed-since-plan";

export type AppRecordPlan =
  | { action: "skip-non-app" }
  | { action: "skip-already-stamped" }
  | { action: "refuse"; reason: RefusalReason; status?: string }
  | { action: "stamp"; orgId: string; createdBy: string };

/** Result of the record-only checks, before the #META row is consulted. */
type RecordEvaluation =
  | Exclude<AppRecordPlan, { action: "stamp" }>
  | { action: "needs-meta"; orgId: string; createdBy: string };

/** Top-level keys that mark an imported (externally-owned) agent record. */
const IMPORT_MARKERS = ["origin", "invocation", "governanceAttestation"];

type Json = Record<string, unknown>;

function hasOwn(obj: Json, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function parseDescriptorObject(content: string): Json | null {
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Json;
    }
  } catch {
    // intentional-empty-catch: unparseable content is reported as non-app
  }
  return null;
}

/**
 * Record-only checks: everything that can be decided without reading the
 * AppsTable. Lets the runner skip the #META read for non-candidates.
 */
function evaluateRecord(
  record: Pick<RegistryRecord, "customDescriptorContent" | "status">,
): RecordEvaluation {
  // Explicit kind only. extractCitadelKind never infers from shape and
  // returns undefined for malformed JSON.
  if (extractCitadelKind(record) !== "app") return { action: "skip-non-app" };
  const descriptor = parseDescriptorObject(
    record.customDescriptorContent as string,
  );
  if (!descriptor) return { action: "skip-non-app" };

  const manifest: Json =
    descriptor.manifest &&
    typeof descriptor.manifest === "object" &&
    !Array.isArray(descriptor.manifest)
      ? (descriptor.manifest as Json)
      : {};

  const hasOrg = hasOwn(descriptor, "orgId");
  const hasCreator = hasOwn(descriptor, "createdBy");

  if (hasOrg !== hasCreator) {
    return { action: "refuse", reason: "partial-top-level-identity" };
  }
  if (hasOrg && hasCreator) {
    // Same disagreement rule the strict reconciler applies: a manifest
    // value that is present must equal the top-level one.
    const orgDiffers =
      manifest.orgId !== undefined && manifest.orgId !== descriptor.orgId;
    const creatorDiffers =
      manifest.createdBy !== undefined &&
      manifest.createdBy !== descriptor.createdBy;
    if (orgDiffers || creatorDiffers) {
      return { action: "refuse", reason: "top-level-differs-from-manifest" };
    }
    return { action: "skip-already-stamped" };
  }

  if (IMPORT_MARKERS.some((m) => hasOwn(descriptor, m))) {
    return { action: "refuse", reason: "import-marker-present" };
  }
  if (
    !isNonEmptyString(manifest.orgId) ||
    !isNonEmptyString(manifest.createdBy)
  ) {
    return { action: "refuse", reason: "manifest-identity-missing" };
  }
  // Only DRAFT records may be rewritten: a content edit can demote any other
  // status to DRAFT. A missing status is treated as unknown, not DRAFT.
  if (record.status !== "DRAFT") {
    return {
      action: "refuse",
      reason: "non-draft-status",
      status: record.status || "UNKNOWN",
    };
  }
  return {
    action: "needs-meta",
    orgId: manifest.orgId,
    createdBy: manifest.createdBy,
  };
}

function checkMeta(
  agreed: { orgId: string; createdBy: string },
  metaRow: Json | null | undefined,
): AppRecordPlan {
  if (!metaRow) return { action: "refuse", reason: "meta-row-missing" };
  if (
    metaRow.orgId !== agreed.orgId ||
    metaRow.createdBy !== agreed.createdBy
  ) {
    return { action: "refuse", reason: "meta-differs-from-manifest" };
  }
  return {
    action: "stamp",
    orgId: agreed.orgId,
    createdBy: agreed.createdBy,
  };
}

/**
 * Decides what the backfill may do with one registry record, given its
 * AppsTable #META row (null/undefined when absent). Pure: no I/O, no logging.
 */
export function planAppRecord(
  record: Pick<RegistryRecord, "customDescriptorContent" | "status">,
  metaRow: Json | null | undefined,
): AppRecordPlan {
  const ev = evaluateRecord(record);
  if (ev.action !== "needs-meta") return ev;
  return checkMeta(ev, metaRow);
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

export interface BackfillSummary {
  scanned: number;
  skippedNonApp: number;
  skippedAlreadyStamped: number;
  refused: number;
  refusedByReason: Record<string, number>;
  planned: number;
  stamped: number;
  /** Writes after which the registry status differed from before the write. */
  statusChanged: number;
  errors: number;
}

function emptySummary(): BackfillSummary {
  return {
    scanned: 0,
    skippedNonApp: 0,
    skippedAlreadyStamped: 0,
    refused: 0,
    refusedByReason: {},
    planned: 0,
    stamped: 0,
    statusChanged: 0,
    errors: 0,
  };
}

/** Non-zero when any record was refused or any error was counted. */
export function exitCodeForSummary(
  summary: Pick<BackfillSummary, "refused" | "errors">,
): number {
  return summary.refused > 0 || summary.errors > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface RunOptions {
  registryId: string;
  appsTable: string;
  dryRun: boolean;
  region?: string;
  /** Delay between per-record AWS calls (ms). Default 250. */
  delayMs?: number;
  /** Injectable sleep for tests. */
  sleepFn?: (ms: number) => Promise<void>;
}

interface PlannedStamp {
  appId: string;
  orgId: string;
  createdBy: string;
  registryStatus: string;
  /** The exact descriptor the plan was derived from. */
  content: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function refuse(
  summary: BackfillSummary,
  appId: string,
  reason: RefusalReason,
  status?: string,
): void {
  summary.refused++;
  summary.refusedByReason[reason] = (summary.refusedByReason[reason] ?? 0) + 1;
  // Id, reason code and (for non-draft-status) the registry status only:
  // never echo org/user values.
  console.error(
    `[REFUSED] appId=${appId} reason=${reason}${status ? ` registryStatus=${status}` : ""}`,
  );
}

async function getMetaRow(
  docClient: DynamoDBDocumentClient,
  appsTable: string,
  appId: string,
): Promise<Json | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: appsTable,
      Key: { appId },
      ConsistentRead: true,
    }),
  );
  return (result.Item as Json | undefined) ?? null;
}

/** Statuses the registry passes through while settling a write. */
const TRANSITIONAL_STATUSES = new Set(["CREATING", "UPDATING"]);

export async function runBackfillAppRecordIdentity(
  options: RunOptions,
): Promise<BackfillSummary> {
  const { registryId, appsTable, dryRun } = options;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const sleep = options.sleepFn ?? defaultSleep;

  const region = options.region ?? process.env.AWS_REGION;
  if (!region) {
    throw new Error("Region required: pass --region or set AWS_REGION");
  }

  console.log(
    `Backfill app record identity: registry=${registryId} appsTable=${appsTable} mode=${dryRun ? "DRY-RUN" : "APPLY"}`,
  );

  const registry = new RegistryService({ registryId, region });
  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const summary = emptySummary();

  // --- Phase 1: scan (read only) -------------------------------------------
  const read = await readRegistrySequentially(registry, {
    delayMs,
    limit: 0,
    sleepFn: sleep,
  });
  summary.errors += read.errors;

  const planned: PlannedStamp[] = [];
  const refusedNonDraft: { appId: string; status: string }[] = [];
  // Apps are normally in `agents`, but the reader classifies by shape, so a
  // record with an explicit app kind and no manifest lands in `tools`.
  for (const record of [...read.agents, ...read.tools]) {
    summary.scanned++;
    const appId = record.recordId;
    const content = record.customDescriptorContent as string;

    const ev = evaluateRecord(record);
    if (ev.action === "skip-non-app") {
      summary.skippedNonApp++;
      continue;
    }
    if (ev.action === "skip-already-stamped") {
      summary.skippedAlreadyStamped++;
      continue;
    }
    if (ev.action === "refuse") {
      refuse(summary, appId, ev.reason, ev.status);
      if (ev.reason === "non-draft-status") {
        refusedNonDraft.push({ appId, status: ev.status ?? "UNKNOWN" });
      }
      continue;
    }

    let metaRow: Json | null;
    try {
      metaRow = await getMetaRow(docClient, appsTable, appId);
    } catch (err) {
      console.error(`[ERROR] appId=${appId} #META read failed:`, err);
      summary.errors++;
      continue;
    }
    if (delayMs > 0) await sleep(delayMs);

    const plan = checkMeta(ev, metaRow);
    if (plan.action === "refuse") {
      refuse(summary, appId, plan.reason);
      continue;
    }
    if (plan.action === "stamp") {
      planned.push({
        appId,
        orgId: plan.orgId,
        createdBy: plan.createdBy,
        registryStatus: record.status as string,
        content,
      });
    }
  }
  summary.planned = planned.length;

  // --- Phase 2: print the whole planned set BEFORE any write ----------------
  console.log(`--- Planned stamps: ${planned.length} ---`);
  for (const p of planned) {
    console.log(
      `[plan] appId=${p.appId} orgId=${p.orgId} createdBy=${p.createdBy} registryStatus=${p.registryStatus}`,
    );
  }

  console.log(
    `--- Refused, not written (non-DRAFT): ${refusedNonDraft.length} ---`,
  );
  for (const r of refusedNonDraft) {
    console.log(
      `[plan] appId=${r.appId} refused reason=non-draft-status registryStatus=${r.status}`,
    );
  }

  // --- Phase 3: apply (re-read and compare right before each write) --------
  if (!dryRun) {
    for (const p of planned) {
      try {
        const fresh = await registry.getResource("agent", p.appId);
        const freshMeta = await getMetaRow(docClient, appsTable, p.appId);
        const again =
          fresh && fresh.customDescriptorContent === p.content
            ? planAppRecord(fresh, freshMeta)
            : null;
        if (
          !fresh ||
          !again ||
          again.action !== "stamp" ||
          again.orgId !== p.orgId ||
          again.createdBy !== p.createdBy
        ) {
          refuse(summary, p.appId, "changed-since-plan");
        } else {
          const descriptor = parseDescriptorObject(
            fresh.customDescriptorContent as string,
          ) as Json;
          descriptor.orgId = p.orgId;
          descriptor.createdBy = p.createdBy;
          const updated = await registry.updateResource("agent", p.appId, {
            customMetadata: JSON.stringify(descriptor),
          });
          summary.stamped++;
          console.log(`Stamped appId=${p.appId}`);
          const before = fresh.status;
          const after = updated?.status;
          if (
            before &&
            after &&
            !TRANSITIONAL_STATUSES.has(after) &&
            before !== after
          ) {
            summary.statusChanged++;
            console.warn(
              `[WARN] STATUS-CHANGED appId=${p.appId} registryStatus ${before} -> ${after}`,
            );
          }
        }
      } catch (err) {
        console.error(`[ERROR] appId=${p.appId} stamp failed:`, err);
        summary.errors++;
      }
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  const refusedDetail = Object.entries(summary.refusedByReason)
    .map(([r, n]) => `${r}=${n}`)
    .join(" ");
  console.log("--- Summary ---");
  console.log(`mode:                   ${dryRun ? "dry-run" : "apply"}`);
  console.log(`scanned:                ${summary.scanned}`);
  console.log(`skipped-non-app:        ${summary.skippedNonApp}`);
  console.log(`skipped-already-stamped: ${summary.skippedAlreadyStamped}`);
  console.log(
    `refused:                ${summary.refused}${refusedDetail ? ` (${refusedDetail})` : ""}`,
  );
  console.log(`planned:                ${summary.planned}`);
  console.log(`stamped:                ${summary.stamped}`);
  console.log(`status-changed:         ${summary.statusChanged}`);
  console.log(`errors:                 ${summary.errors}`);

  return summary;
}

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const { registryId, appsTable, dryRun, delayMs } = parseArgs(rest);

  const summary = await runBackfillAppRecordIdentity({
    registryId,
    appsTable,
    dryRun,
    region,
    delayMs,
  });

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
