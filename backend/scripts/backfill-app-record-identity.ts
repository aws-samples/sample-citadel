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
 * that lack top-level `orgId`, `createdBy` or both.
 *
 * Skipped (not a candidate):
 *   - non-app records (explicit citadelKind only, no shape inference)
 *   - both top-level fields present and consistent with the manifest
 *
 * Organisation values. Records, #META rows and tokens carry the organisation
 * NAME in `orgId` (decision 228b3cc8). Older apps were written with the name
 * in a different letter case (manifest `default`, #META `Default`). An orgId
 * difference that is only letter case counts as equal, and the value stamped
 * is the canonical name from the organisations table (`--organizations-table`
 * or ORGANIZATIONS_TABLE). The table is read and matched by the shared,
 * tombstone-aware matcher in src/utils/org-identity.ts (CIT-603), the one
 * the resolvers use: organisations are compared by canonical id, and a name
 * whose `NAME#` row is a tombstone belonged to a deleted organisation, so it
 * resolves to nothing and is never mapped onto a live organisation that
 * differs from it only by case. The reconciler compares the top-level orgId
 * with `manifest.orgId` by exact string, so a case-only app also gets
 * `manifest.orgId` rewritten to the canonical name in the same write; every
 * other manifest field is kept. With the table supplied, an organisation
 * that is not in it, or whose name is a deleted organisation's, is refused
 * (`organisation-not-found`), and so is a name that matches two live
 * organisations ignoring case (`organisation-ambiguous`). A #META name that
 * differs from the manifest's by case must denote the same live organisation
 * (`meta-differs-from-manifest` otherwise). Without the table only exactly
 * equal values are accepted; a case-only difference is refused
 * (`organisations-table-required`). createdBy is always compared exactly.
 *
 * Partial identity. When exactly one top-level field is present, only the
 * missing one is written; the present one is never rewritten. It must equal
 * the manifest's value (the organisation: the canonical name), otherwise the
 * app is refused (`top-level-differs-from-manifest`).
 *
 * Refused (nothing written; logged as appId + reason code + a fixed
 * description, never the org/user values):
 *   - top-level-differs-from-manifest   a present top-level field disagrees
 *                                       with the manifest
 *   - non-draft-status                  the registry record's status is not
 *                                       DRAFT (or is unknown); see below
 *   - import-marker-present             top-level origin, invocation or
 *                                       governanceAttestation (imported
 *                                       agent shape; Citadel never stamps
 *                                       identity onto externally-owned data)
 *   - manifest-identity-missing         manifest.orgId or createdBy absent
 *   - meta-row-missing                  no AppsTable #META row
 *   - meta-differs-from-manifest        #META createdBy differs, or #META
 *                                       orgId differs by more than letter case
 *                                       or is not the same live organisation
 *   - organisation-not-found            the organisation is not in the table,
 *                                       or its name is a deleted one's
 *   - organisation-ambiguous            two organisation names match
 *   - organisations-table-required      case-only difference, no table given
 *   - changed-since-plan                the record or #META row changed
 *                                       between the scan and the write
 *
 * Otherwise the script sets the missing top-level field(s) and preserves
 * every other descriptor field (it parses the current descriptor, adds the
 * keys and re-serialises, exactly as writeManifestMutation does in
 * registry-agent-record-resolver.ts). Just before each write it re-reads the
 * registry record and the #META row and refuses unless the plan recomputed
 * from them is identical to the one printed.
 *
 * Approval. The registry treats UpdateRegistryRecord on a non-DRAFT record as
 * a content edit and demotes it to DRAFT (decision df5c0472); there is no
 * status-preserving write path. Without --restore-approval a non-DRAFT app is
 * therefore never written: it is refused with `non-draft-status`, listed in
 * the plan with its registryStatus, counted as refused (exit code 1) and left
 * untouched. As a backstop, a write that still changes a DRAFT app's status
 * is logged as STATUS-CHANGED and counted.
 *
 * --restore-approval lets an APPROVED app be written, following
 * backfill-shared-org-marker.ts --restore-approval and marker-registry-edit.ts:
 * update -> (when the registry demoted it) submitForApproval -> decide
 * (APPROVED) when still PENDING_APPROVAL -> re-read to verify APPROVED, with
 * the --delay-ms pacing between the calls. Only APPROVED apps qualify;
 * PENDING_APPROVAL, REJECTED, DEPRECATED and unknown statuses stay refused. A
 * restoration that does not end APPROVED is counted as needsReapproval (exit
 * code 1) and logged by appId only. Every APPLY run with --restore-approval
 * writes an evidence sidecar (--evidence-out, default
 * ./backfill-app-record-identity.evidence.json) listing the apps still needing
 * re-approval as { id, kind, priorStatus: "APPROVED" }.
 *
 * --restore-from-evidence <file> is the recovery run for such apps: it does
 * not scan. For each entry whose priorStatus is APPROVED it checks that the
 * record is an app with both top-level identity fields stamped and no import
 * marker, then runs submitForApproval -> decide(APPROVED) when the record is
 * DRAFT (or only decide when PENDING_APPROVAL). An app that is already
 * APPROVED is a no-op; any other status is refused. Dry-run by default.
 *
 * Usage:
 *   npx ts-node --project tsconfig.scripts.json \
 *     scripts/backfill-app-record-identity.ts \
 *     --registry-id <id> --apps-table <table> --organizations-table <table> \
 *     [--region <r>] [--dry-run] [--apply] [--restore-approval] \
 *     [--evidence-out <file>] [--delay-ms 250]
 *   npx ts-node --project tsconfig.scripts.json \
 *     scripts/backfill-app-record-identity.ts \
 *     --registry-id <id> --restore-from-evidence <file> [--region <r>] \
 *     [--apply] [--delay-ms 250]
 *
 * --dry-run (default): scans, prints the plan per app (what would be written
 *                      or why it is refused) and a summary; no writes.
 * --apply:             writes the planned set.
 *
 * Exit code: 1 when any record was refused, any restoration is outstanding or
 * any error occurred, else 0. Idempotent: a stamped record is skipped on the
 * next run.
 */
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  RegistryService,
  type RegistryRecord,
} from "../src/services/registry-service";
import { extractCitadelKind } from "../src/utils/citadel-kind";
import {
  canonicalOrgId,
  listOrganisationDirectory,
  normaliseOrgName,
  sameOrganisation,
  type OrgDirectory,
} from "../src/utils/org-identity";
import { readRegistrySequentially } from "./lib/registry-sequential-reader";
import { resolveRegionOrExit } from "./lib/resolve-region";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: --registry-id <id> --apps-table <table> [--organizations-table <table>] [--region <r>] [--apply] [--dry-run] [--delay-ms <n>] [--restore-approval] [--evidence-out <file>]\n" +
  "       --registry-id <id> --restore-from-evidence <file> [--region <r>] [--apply] [--dry-run] [--delay-ms <n>]\n" +
  "Only DRAFT apps are stamped (APPROVED apps too with --restore-approval); other non-DRAFT apps are left untouched and reported as refused (non-draft-status).";

const KNOWN_FLAGS = new Set([
  "--registry-id",
  "--apps-table",
  "--organizations-table",
  "--apply",
  "--dry-run",
  "--delay-ms",
  "--restore-approval",
  "--evidence-out",
  "--restore-from-evidence",
]);

const DEFAULT_DELAY_MS = 250;
const EVIDENCE_FILE_NAME = "backfill-app-record-identity.evidence.json";

export interface ParsedArgs {
  registryId: string;
  /** Empty in --restore-from-evidence mode, which does not scan. */
  appsTable: string;
  organizationsTable?: string;
  dryRun: boolean;
  delayMs: number;
  restoreApproval: boolean;
  evidenceOut: string;
  restoreFromEvidence?: string;
}

export function parseArgs(argv: string[]): ParsedArgs {
  let registryId = "";
  let appsTable = "";
  let organizationsTable: string | undefined =
    process.env.ORGANIZATIONS_TABLE || undefined;
  let dryRun = true;
  let delayMs = DEFAULT_DELAY_MS;
  let restoreApproval = false;
  let evidenceOut = path.join(process.cwd(), EVIDENCE_FILE_NAME);
  let restoreFromEvidence: string | undefined;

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
      case "--organizations-table":
        organizationsTable = argv[++i] || undefined;
        break;
      case "--apply":
        dryRun = false;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--restore-approval":
        restoreApproval = true;
        break;
      case "--evidence-out": {
        const v = argv[++i] ?? "";
        if (!v) fail("--evidence-out requires a file path");
        evidenceOut = v;
        break;
      }
      case "--restore-from-evidence": {
        const v = argv[++i] ?? "";
        if (!v) fail("--restore-from-evidence requires a file path");
        restoreFromEvidence = v;
        break;
      }
      case "--delay-ms": {
        const raw = argv[++i] ?? "";
        if (!/^\d+$/.test(raw))
          fail(`--delay-ms must be a non-negative integer`);
        delayMs = Number(raw);
        break;
      }
    }
  }

  if (!registryId) fail("Missing required flag");
  if (restoreFromEvidence !== undefined && restoreApproval) {
    fail(
      "--restore-from-evidence cannot be combined with --restore-approval (it is a separate recovery run)",
    );
  }
  if (restoreFromEvidence === undefined && !appsTable) {
    fail("Missing required flag");
  }
  return {
    registryId,
    appsTable,
    organizationsTable,
    dryRun,
    delayMs,
    restoreApproval,
    evidenceOut,
    restoreFromEvidence,
  };
}

// ---------------------------------------------------------------------------
// Pure decision logic (exported for unit tests)
// ---------------------------------------------------------------------------

export type RefusalReason =
  | "top-level-differs-from-manifest"
  | "import-marker-present"
  | "non-draft-status"
  | "manifest-identity-missing"
  | "meta-row-missing"
  | "meta-differs-from-manifest"
  | "organisation-not-found"
  | "organisation-ambiguous"
  | "organisations-table-required"
  | "changed-since-plan";

type IdentityField = "orgId" | "createdBy";

export type AppRecordPlan =
  | { action: "skip-non-app" }
  | { action: "skip-already-stamped" }
  | {
      action: "refuse";
      reason: RefusalReason;
      status?: string;
      /** Fixed description of the refusal. Never contains org or user values. */
      detail?: string;
    }
  | {
      action: "stamp";
      orgId: string;
      createdBy: string;
      /** Top-level fields to write. Absent: both. */
      fill?: IdentityField[];
      /** The manifest's orgId (letter-case variant) rewritten to `orgId`. */
      normaliseManifestOrgId?: string;
      /** An APPROVED app: write, then restore approval. */
      restoreApproval?: true;
    };

export interface PlanOptions {
  /**
   * The organisations table as the shared matcher reads it (live
   * organisations and tombstoned names). Absent: only exactly equal
   * organisation values are accepted.
   */
  orgDirectory?: OrgDirectory;
  /** Allow an APPROVED app to be written and then re-approved. */
  restoreApproval?: boolean;
}

/** Result of the record-only checks, before the #META row is consulted. */
type RecordEvaluation =
  | Exclude<AppRecordPlan, { action: "stamp" }>
  | {
      action: "needs-meta";
      manifestOrgId: string;
      createdBy: string;
      /** Top-level orgId already present (partial identity). */
      topOrgId?: string;
      fill?: IdentityField[];
      restoreApproval?: true;
    };

/** Top-level keys that mark an imported (externally-owned) agent record. */
const IMPORT_MARKERS = ["origin", "invocation", "governanceAttestation"];

type Json = Record<string, unknown>;

function hasOwn(obj: Json, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function sameIgnoringCase(a: unknown, b: unknown): boolean {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    a.toLowerCase() === b.toLowerCase()
  );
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

function refusal(
  reason: RefusalReason,
  detail?: string,
): Extract<AppRecordPlan, { action: "refuse" }> {
  return detail
    ? { action: "refuse", reason, detail }
    : { action: "refuse", reason };
}

/**
 * Record-only checks: everything that can be decided without reading the
 * AppsTable. Lets the runner skip the #META read for non-candidates.
 */
function evaluateRecord(
  record: Pick<RegistryRecord, "customDescriptorContent" | "status">,
  options: PlanOptions,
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

  if (hasOrg && hasCreator) {
    // Same disagreement rule the strict reconciler applies: a manifest
    // value that is present must equal the top-level one.
    const orgDiffers =
      manifest.orgId !== undefined && manifest.orgId !== descriptor.orgId;
    const creatorDiffers =
      manifest.createdBy !== undefined &&
      manifest.createdBy !== descriptor.createdBy;
    if (orgDiffers || creatorDiffers) {
      return refusal(
        "top-level-differs-from-manifest",
        "top-level identity and manifest identity differ; this script does not rewrite a stamped record",
      );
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

  // Partial identity: the field that is present is never rewritten, so it
  // must already agree with the manifest (the organisation up to letter case;
  // the canonical comparison follows once #META and the table are known).
  if (hasCreator && descriptor.createdBy !== manifest.createdBy) {
    return refusal(
      "top-level-differs-from-manifest",
      "the top-level createdBy differs from the manifest's",
    );
  }
  if (hasOrg && !sameIgnoringCase(descriptor.orgId, manifest.orgId)) {
    return refusal(
      "top-level-differs-from-manifest",
      "the top-level organisation differs from the manifest's by more than letter case",
    );
  }

  // Only DRAFT records may be rewritten freely: a content edit can demote
  // any other status to DRAFT. An APPROVED app qualifies with restoreApproval
  // (the write is followed by re-approval). A missing status is unknown.
  let restoreApproval: true | undefined;
  if (record.status !== "DRAFT") {
    if (options.restoreApproval && record.status === "APPROVED") {
      restoreApproval = true;
    } else {
      return {
        action: "refuse",
        reason: "non-draft-status",
        status: record.status || "UNKNOWN",
      };
    }
  }

  const ev: RecordEvaluation = {
    action: "needs-meta",
    manifestOrgId: manifest.orgId,
    createdBy: manifest.createdBy,
  };
  if (hasOrg) {
    ev.topOrgId = descriptor.orgId as string;
    ev.fill = ["createdBy"];
  } else if (hasCreator) {
    ev.fill = ["orgId"];
  }
  if (restoreApproval) ev.restoreApproval = true;
  return ev;
}

type OrgResolution =
  | { ok: true; orgId: string }
  | { ok: false; plan: Extract<AppRecordPlan, { action: "refuse" }> };

/**
 * Settles the organisation value to stamp from the manifest's and #META's
 * values, which are equal up to letter case. With the organisations table,
 * the shared tombstone-aware matcher decides which live organisation a name
 * denotes (src/utils/org-identity.ts); the value stamped is that
 * organisation's name.
 */
function resolveOrg(
  manifestOrgId: string,
  metaOrgId: string,
  directory: OrgDirectory | undefined,
): OrgResolution {
  const exact = manifestOrgId === metaOrgId;
  if (!directory) {
    if (exact) return { ok: true, orgId: manifestOrgId };
    return {
      ok: false,
      plan: refusal(
        "organisations-table-required",
        "the manifest and #META organisation differ only in letter case; pass --organizations-table (or set ORGANIZATIONS_TABLE) so the canonical name can be stamped",
      ),
    };
  }

  const id = canonicalOrgId(manifestOrgId, directory);
  if (id === undefined) {
    if (directory.deletedNames.includes(manifestOrgId)) {
      return {
        ok: false,
        plan: refusal(
          "organisation-not-found",
          "the organisation name belongs to a deleted organisation",
        ),
      };
    }
    const key = normaliseOrgName(manifestOrgId);
    const caseMatches = directory.live.filter(
      (org) => normaliseOrgName(org.name) === key,
    );
    return {
      ok: false,
      plan:
        caseMatches.length === 0
          ? refusal(
              "organisation-not-found",
              "the organisation is not in the organisations table",
            )
          : refusal(
              "organisation-ambiguous",
              "more than one organisation name matches ignoring letter case",
            ),
    };
  }

  // A #META name that is only a case variant must denote the same live
  // organisation; a stale (deleted) or different one is not accepted.
  if (!exact && !sameOrganisation(manifestOrgId, metaOrgId, directory)) {
    return {
      ok: false,
      plan: refusal(
        "meta-differs-from-manifest",
        "the #META organisation does not denote the same live organisation as the manifest's",
      ),
    };
  }

  // The canonical name: the exact live name, else the live name that differs
  // only by case (the matcher found exactly one organisation).
  const key = normaliseOrgName(manifestOrgId);
  const live =
    directory.live.find((org) => org.name === manifestOrgId) ??
    directory.live.find((org) => normaliseOrgName(org.name) === key);
  return { ok: true, orgId: (live as { name: string }).name };
}

function checkMeta(
  ev: Extract<RecordEvaluation, { action: "needs-meta" }>,
  metaRow: Json | null | undefined,
  options: PlanOptions,
): AppRecordPlan {
  if (!metaRow) return { action: "refuse", reason: "meta-row-missing" };
  if (metaRow.createdBy !== ev.createdBy) {
    return refusal(
      "meta-differs-from-manifest",
      "the #META createdBy differs from the manifest's",
    );
  }
  if (!sameIgnoringCase(metaRow.orgId, ev.manifestOrgId)) {
    return refusal(
      "meta-differs-from-manifest",
      "the #META organisation differs from the manifest's by more than letter case",
    );
  }
  const org = resolveOrg(
    ev.manifestOrgId,
    metaRow.orgId as string,
    options.orgDirectory,
  );
  if (!org.ok) return org.plan;
  if (ev.topOrgId !== undefined && ev.topOrgId !== org.orgId) {
    return refusal(
      "top-level-differs-from-manifest",
      "the top-level organisation is not the canonical organisation name",
    );
  }
  const plan: Extract<AppRecordPlan, { action: "stamp" }> = {
    action: "stamp",
    orgId: org.orgId,
    createdBy: ev.createdBy,
  };
  if (ev.fill) plan.fill = ev.fill;
  if (ev.manifestOrgId !== org.orgId) {
    plan.normaliseManifestOrgId = ev.manifestOrgId;
  }
  if (ev.restoreApproval) plan.restoreApproval = true;
  return plan;
}

/**
 * Decides what the backfill may do with one registry record, given its
 * AppsTable #META row (null/undefined when absent). Pure: no I/O, no logging.
 */
export function planAppRecord(
  record: Pick<RegistryRecord, "customDescriptorContent" | "status">,
  metaRow: Json | null | undefined,
  options: PlanOptions = {},
): AppRecordPlan {
  const ev = evaluateRecord(record, options);
  if (ev.action !== "needs-meta") return ev;
  return checkMeta(ev, metaRow, options);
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
  /** APPROVED apps brought back to APPROVED by --restore-approval. */
  restored: number;
  /** Apps written whose approval could not be restored. */
  needsReapproval: number;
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
    restored: 0,
    needsReapproval: 0,
    errors: 0,
  };
}

/**
 * Non-zero when any record was refused, any approval is still outstanding or
 * any error was counted.
 */
export function exitCodeForSummary(
  summary: Pick<BackfillSummary, "refused" | "errors"> & {
    needsReapproval?: number;
  },
): number {
  return summary.refused > 0 ||
    summary.errors > 0 ||
    (summary.needsReapproval ?? 0) > 0
    ? 1
    : 0;
}

// ---------------------------------------------------------------------------
// Organisations table
// ---------------------------------------------------------------------------

/**
 * Reads the organisations table through the shared scan (organisation rows
 * and tombstoned names; reservations and external-id rows are ignored).
 * Strongly consistent: this script writes on the strength of the answer.
 */
async function loadOrgDirectory(
  docClient: DynamoDBDocumentClient,
  table: string,
): Promise<OrgDirectory> {
  try {
    return await listOrganisationDirectory(docClient, table, {
      consistentRead: true,
    });
  } catch (err) {
    throw new Error(
      `Could not read the organisations table ${table}: ${String(err)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Approval restoration
// ---------------------------------------------------------------------------

/** Statuses the registry passes through while settling a write. */
const TRANSITIONAL_STATUSES = new Set(["CREATING", "UPDATING"]);

type Pace = () => Promise<void>;

/**
 * submitForApproval, then decide(APPROVED) when the record is still
 * PENDING_APPROVAL, then re-read to verify. DRAFT -> APPROVED directly is
 * not a legal registry transition. Never throws; returns the failure.
 */
async function submitAndDecide(
  registry: RegistryService,
  appId: string,
  startStatus: string,
  pace: Pace,
  reason: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    let status = startStatus;
    if (status !== "PENDING_APPROVAL") {
      await pace();
      const submitted = await registry.submitForApproval(appId);
      status = submitted.status ?? "PENDING_APPROVAL";
    }
    if (status === "PENDING_APPROVAL") {
      await pace();
      const decided = await registry.updateResourceStatus(
        "agent",
        appId,
        "APPROVED",
        reason,
      );
      status = decided.status ?? "APPROVED";
    }
    if (status !== "APPROVED") {
      return {
        ok: false,
        error: `restoration ended at ${status}, not APPROVED`,
      };
    }
    // Verify by re-reading: never trust a mutation response alone.
    await pace();
    const verified = await registry.getResource("agent", appId);
    if (!verified || verified.status !== "APPROVED") {
      return {
        ok: false,
        error: `verification read found status ${verified?.status ?? "<none>"}`,
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// ---------------------------------------------------------------------------
// Evidence sidecar
// ---------------------------------------------------------------------------

export interface NeedsReapprovalEntry {
  id: string;
  kind: "agent";
  priorStatus: string;
}

export interface RunEvidence {
  runId: string;
  mode: "APPLY";
  needsReapproval: NeedsReapprovalEntry[];
}

/** Atomic write (temp file + rename): a killed run never leaves half a file. */
function writeRunEvidence(targetPath: string, evidence: RunEvidence): void {
  const tmp = `${targetPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(evidence, null, 2), "utf8");
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (cleanupErr) {
      console.error(`Could not remove temp evidence file ${tmp}:`, cleanupErr);
    }
    throw err;
  }
}

function readEvidence(evidencePath: string): RunEvidence {
  let raw: string;
  try {
    raw = fs.readFileSync(evidencePath, "utf8");
  } catch (err) {
    throw new Error(
      `Could not read the evidence file "${evidencePath}": ${String(err)}`,
    );
  }
  try {
    return JSON.parse(raw) as RunEvidence;
  } catch (err) {
    throw new Error(
      `The evidence file "${evidencePath}" is not valid JSON: ${String(err)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface RunOptions {
  registryId: string;
  appsTable: string;
  dryRun: boolean;
  region?: string;
  /** Organisations table; read once for the canonical organisation names. */
  organizationsTable?: string;
  /** The organisations directory (tests); skips the table read. */
  orgDirectory?: OrgDirectory;
  /** Write APPROVED apps, then restore their approval. */
  restoreApproval?: boolean;
  /** Evidence sidecar path (APPLY with restoreApproval). */
  evidenceOut?: string;
  /** Delay between per-record AWS calls (ms). Default 250. */
  delayMs?: number;
  /** Injectable sleep for tests. */
  sleepFn?: (ms: number) => Promise<void>;
}

interface PlannedStamp {
  appId: string;
  plan: Extract<AppRecordPlan, { action: "stamp" }>;
  registryStatus: string;
  /** The exact descriptor the plan was derived from. */
  content: string;
}

interface Refusal {
  appId: string;
  reason: RefusalReason;
  status?: string;
  detail?: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function refuse(
  summary: BackfillSummary,
  appId: string,
  reason: RefusalReason,
  status?: string,
  detail?: string,
): void {
  summary.refused++;
  summary.refusedByReason[reason] = (summary.refusedByReason[reason] ?? 0) + 1;
  // Id, reason code, the registry status (non-draft-status) and a fixed
  // description only: never echo org/user values.
  console.error(
    `[REFUSED] appId=${appId} reason=${reason}${status ? ` registryStatus=${status}` : ""}${detail ? ` detail="${detail}"` : ""}`,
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

function planLine(p: PlannedStamp): string {
  const { plan } = p;
  let line = `[plan] appId=${p.appId} orgId=${plan.orgId} createdBy=${plan.createdBy} registryStatus=${p.registryStatus}`;
  line += ` writes=${(plan.fill ?? ["orgId", "createdBy"]).join(",")}`;
  if (plan.normaliseManifestOrgId !== undefined) {
    line += ` manifestOrgId=${plan.normaliseManifestOrgId}->${plan.orgId}`;
  }
  if (plan.restoreApproval) line += " restoreApproval=submit+decide";
  return line;
}

export async function runBackfillAppRecordIdentity(
  options: RunOptions,
): Promise<BackfillSummary> {
  const { registryId, appsTable, dryRun } = options;
  const restoreApproval = options.restoreApproval === true;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const sleep = options.sleepFn ?? defaultSleep;
  const pace: Pace = async () => {
    if (delayMs > 0) await sleep(delayMs);
  };

  const region = options.region ?? process.env.AWS_REGION;
  if (!region) {
    throw new Error("Region required: pass --region or set AWS_REGION");
  }

  console.log(
    `Backfill app record identity: registry=${registryId} appsTable=${appsTable} mode=${dryRun ? "DRY-RUN" : "APPLY"}${restoreApproval ? " restore-approval=on" : ""}`,
  );

  const registry = new RegistryService({ registryId, region });
  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const summary = emptySummary();

  // Read the organisations before anything else: a table that cannot be read
  // stops the run before any scan or write.
  const orgDirectory =
    options.orgDirectory ??
    (options.organizationsTable
      ? await loadOrgDirectory(docClient, options.organizationsTable)
      : undefined);
  const planOptions: PlanOptions = { orgDirectory, restoreApproval };

  // --- Phase 1: scan (read only) -------------------------------------------
  const read = await readRegistrySequentially(registry, {
    delayMs,
    limit: 0,
    sleepFn: sleep,
  });
  summary.errors += read.errors;

  const planned: PlannedStamp[] = [];
  const refusals: Refusal[] = [];
  // Apps are normally in `agents`, but the reader classifies by shape, so a
  // record with an explicit app kind and no manifest lands in `tools`.
  for (const record of [...read.agents, ...read.tools]) {
    summary.scanned++;
    const appId = record.recordId;
    const content = record.customDescriptorContent as string;

    const ev = evaluateRecord(record, planOptions);
    if (ev.action === "skip-non-app") {
      summary.skippedNonApp++;
      continue;
    }
    if (ev.action === "skip-already-stamped") {
      summary.skippedAlreadyStamped++;
      continue;
    }
    if (ev.action === "refuse") {
      refuse(summary, appId, ev.reason, ev.status, ev.detail);
      refusals.push({
        appId,
        reason: ev.reason,
        status: ev.status,
        detail: ev.detail,
      });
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
    await pace();

    const plan = checkMeta(ev, metaRow, planOptions);
    if (plan.action === "refuse") {
      refuse(summary, appId, plan.reason, plan.status, plan.detail);
      refusals.push({
        appId,
        reason: plan.reason,
        status: plan.status,
        detail: plan.detail,
      });
      continue;
    }
    if (plan.action === "stamp") {
      planned.push({
        appId,
        plan,
        registryStatus: record.status as string,
        content,
      });
    }
  }
  summary.planned = planned.length;

  // --- Phase 2: print the whole plan BEFORE any write -----------------------
  console.log(`--- Planned stamps: ${planned.length} ---`);
  for (const p of planned) console.log(planLine(p));

  console.log(`--- Refused, not written: ${refusals.length} ---`);
  for (const r of refusals) {
    console.log(
      `[plan] appId=${r.appId} refused reason=${r.reason}${r.status ? ` registryStatus=${r.status}` : ""}${r.detail ? ` detail="${r.detail}"` : ""}`,
    );
  }

  // --- Phase 3: apply (re-read and compare right before each write) --------
  const outstanding: NeedsReapprovalEntry[] = [];
  if (!dryRun) {
    for (const p of planned) {
      try {
        const fresh = await registry.getResource("agent", p.appId);
        const freshMeta = await getMetaRow(docClient, appsTable, p.appId);
        const again =
          fresh && fresh.customDescriptorContent === p.content
            ? planAppRecord(fresh, freshMeta, planOptions)
            : null;
        if (
          !fresh ||
          !again ||
          again.action !== "stamp" ||
          JSON.stringify(again) !== JSON.stringify(p.plan)
        ) {
          refuse(summary, p.appId, "changed-since-plan");
        } else {
          const descriptor = parseDescriptorObject(
            fresh.customDescriptorContent as string,
          ) as Json;
          const fill = p.plan.fill ?? ["orgId", "createdBy"];
          if (fill.includes("orgId")) descriptor.orgId = p.plan.orgId;
          if (fill.includes("createdBy")) {
            descriptor.createdBy = p.plan.createdBy;
          }
          if (p.plan.normaliseManifestOrgId !== undefined) {
            (descriptor.manifest as Json).orgId = p.plan.orgId;
          }
          const updated = await registry.updateResource("agent", p.appId, {
            customMetadata: JSON.stringify(descriptor),
          });
          summary.stamped++;
          console.log(`Stamped appId=${p.appId}`);

          if (p.plan.restoreApproval) {
            await restoreAfterWrite(
              registry,
              p,
              updated,
              pace,
              summary,
              outstanding,
            );
          } else {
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
        }
      } catch (err) {
        console.error(`[ERROR] appId=${p.appId} stamp failed:`, err);
        summary.errors++;
      }
      await pace();
    }

    if (restoreApproval) {
      const evidencePath =
        options.evidenceOut ?? path.join(process.cwd(), EVIDENCE_FILE_NAME);
      try {
        writeRunEvidence(evidencePath, {
          runId: randomUUID(),
          mode: "APPLY",
          needsReapproval: outstanding,
        });
        console.log(`Evidence written: ${evidencePath}`);
        if (outstanding.length > 0) {
          console.log(
            `Re-approval outstanding for ${outstanding.length} app(s). Retry with: --restore-from-evidence ${evidencePath} --apply`,
          );
        }
      } catch (err) {
        console.error(`[ERROR] could not write evidence ${evidencePath}:`, err);
        summary.errors++;
      }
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
  console.log(`approval-restored:      ${summary.restored}`);
  console.log(`needs-reapproval:       ${summary.needsReapproval}`);
  console.log(`errors:                 ${summary.errors}`);

  return summary;
}

/**
 * After an APPROVED app was written: when the registry demoted it, restore
 * APPROVED (submit, decide, verify); a failure is recorded as needsReapproval.
 */
async function restoreAfterWrite(
  registry: RegistryService,
  p: PlannedStamp,
  updated: RegistryRecord | undefined,
  pace: Pace,
  summary: BackfillSummary,
  outstanding: NeedsReapprovalEntry[],
): Promise<void> {
  let status = updated?.status;
  if (!status || TRANSITIONAL_STATUSES.has(status) || updated?.settleFailed) {
    // The write landed but its settled status is not known: read it.
    try {
      await pace();
      status = (await registry.getResource("agent", p.appId))?.status;
    } catch (err) {
      status = undefined;
      console.error(
        `[ERROR] appId=${p.appId} status read after write failed:`,
        err,
      );
    }
  }
  if (status === "APPROVED") return; // the registry kept the approval

  const result = status
    ? await submitAndDecide(
        registry,
        p.appId,
        status,
        pace,
        "backfill-app-record-identity: identity stamp; restoring prior APPROVED status (read from the registry record immediately before the write)",
      )
    : { ok: false as const, error: "status after the write is unknown" };
  if (result.ok) {
    summary.restored++;
    console.log(`Approval restored appId=${p.appId}`);
    return;
  }
  summary.needsReapproval++;
  outstanding.push({ id: p.appId, kind: "agent", priorStatus: "APPROVED" });
  console.error(
    `[NEEDS-REAPPROVAL] needsReapproval appId=${p.appId} identity written, approval not restored: ${result.error}`,
  );
}

// ---------------------------------------------------------------------------
// Recovery run: --restore-from-evidence
// ---------------------------------------------------------------------------

export interface RestoreOptions {
  registryId: string;
  evidencePath: string;
  dryRun: boolean;
  region?: string;
  delayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface RestoreSummary {
  requested: number;
  planned: number;
  restored: number;
  alreadyApproved: number;
  refused: number;
  needsReapproval: number;
  errors: number;
}

export async function runRestoreFromEvidence(
  options: RestoreOptions,
): Promise<RestoreSummary> {
  const { registryId, evidencePath, dryRun } = options;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const sleep = options.sleepFn ?? defaultSleep;
  const pace: Pace = async () => {
    if (delayMs > 0) await sleep(delayMs);
  };
  const region = options.region ?? process.env.AWS_REGION;
  if (!region) {
    throw new Error("Region required: pass --region or set AWS_REGION");
  }

  // Read the evidence first: a bad file stops the run before any registry call.
  const evidence = readEvidence(evidencePath);
  const entries = Array.isArray(evidence.needsReapproval)
    ? evidence.needsReapproval
    : [];

  console.log(
    `Restore app approval from evidence: registry=${registryId} evidence=${evidencePath} mode=${dryRun ? "DRY-RUN" : "APPLY"}`,
  );

  const registry = new RegistryService({ registryId, region });
  const summary: RestoreSummary = {
    requested: entries.length,
    planned: 0,
    restored: 0,
    alreadyApproved: 0,
    refused: 0,
    needsReapproval: 0,
    errors: 0,
  };
  const refuseRestore = (id: string, reason: string): void => {
    summary.refused++;
    console.error(`[REFUSED] appId=${id} reason=${reason}`);
  };

  for (const entry of entries) {
    const id = entry?.id;
    if (!isNonEmptyString(id)) {
      refuseRestore("<missing>", "evidence-entry-without-id");
      continue;
    }
    if (entry.priorStatus !== "APPROVED") {
      refuseRestore(id, "prior-status-not-approved");
      continue;
    }

    let record: RegistryRecord | null;
    try {
      record = await registry.getResource("agent", id);
    } catch (err) {
      console.error(`[ERROR] appId=${id} read failed:`, err);
      summary.errors++;
      continue;
    }
    if (!record) {
      refuseRestore(id, "record-not-found");
      continue;
    }
    const descriptor =
      extractCitadelKind(record) === "app"
        ? parseDescriptorObject(record.customDescriptorContent as string)
        : null;
    if (!descriptor) {
      refuseRestore(id, "not-an-app");
      continue;
    }
    if (IMPORT_MARKERS.some((m) => hasOwn(descriptor, m))) {
      refuseRestore(id, "import-marker-present");
      continue;
    }
    if (
      !isNonEmptyString(descriptor.orgId) ||
      !isNonEmptyString(descriptor.createdBy)
    ) {
      refuseRestore(id, "identity-not-stamped");
      continue;
    }
    const status = record.status ?? "UNKNOWN";
    if (status === "APPROVED") {
      summary.alreadyApproved++;
      console.log(`[restore] appId=${id} already APPROVED, no-op`);
      continue;
    }
    if (status !== "DRAFT" && status !== "PENDING_APPROVAL") {
      refuseRestore(id, `status-not-restorable registryStatus=${status}`);
      continue;
    }
    if (dryRun) {
      summary.planned++;
      console.log(
        `[restore] PLAN appId=${id} currentStatus=${status} -> ${status === "DRAFT" ? "submitForApproval -> " : ""}decide(APPROVED)`,
      );
      continue;
    }
    const result = await submitAndDecide(
      registry,
      id,
      status,
      pace,
      `backfill-app-record-identity --restore-from-evidence ${evidence.runId ?? "unknown-run"}: restoring prior APPROVED status after the identity stamp`,
    );
    if (result.ok) {
      summary.restored++;
      console.log(`[restore] appId=${id} restored to APPROVED`);
    } else {
      summary.needsReapproval++;
      console.error(
        `[NEEDS-REAPPROVAL] needsReapproval appId=${id} not restored: ${result.error}`,
      );
    }
    await pace();
  }

  console.log("--- Summary ---");
  console.log(`mode:             ${dryRun ? "dry-run" : "apply"}`);
  console.log(`requested:        ${summary.requested}`);
  console.log(`planned:          ${summary.planned}`);
  console.log(`restored:         ${summary.restored}`);
  console.log(`already-approved: ${summary.alreadyApproved}`);
  console.log(`refused:          ${summary.refused}`);
  console.log(`needs-reapproval: ${summary.needsReapproval}`);
  console.log(`errors:           ${summary.errors}`);
  return summary;
}

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const args = parseArgs(rest);

  if (args.restoreFromEvidence !== undefined) {
    const summary = await runRestoreFromEvidence({
      registryId: args.registryId,
      evidencePath: args.restoreFromEvidence,
      dryRun: args.dryRun,
      region,
      delayMs: args.delayMs,
    });
    process.exitCode = exitCodeForSummary(summary);
    return;
  }

  const summary = await runBackfillAppRecordIdentity({
    registryId: args.registryId,
    appsTable: args.appsTable,
    organizationsTable: args.organizationsTable,
    dryRun: args.dryRun,
    restoreApproval: args.restoreApproval,
    evidenceOut: args.evidenceOut,
    region,
    delayMs: args.delayMs,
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
