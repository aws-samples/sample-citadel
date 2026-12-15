/**
 * Owner-run script: binds the code of unbound tenant agents to their own copy
 * of the shared flat file (CIT-761, decision bf8539cc, option C).
 *
 * Why this exists: CIT-750 (PR #956) makes every tenant agent record that has
 * no code key and no digest fail closed: the worker refuses it and the editor
 * shows a placeholder. In dev, tenant agents made before the binding existed
 * keep their code only in a file directly under `agents/` of the code bucket,
 * a location every record of every organisation could read. This script gives
 * each such record its own copy at `agents/<recordId>/<basename>` and stamps
 * that key and the copy's SHA-256 on the registry record, the way the editor's
 * save does.
 *
 * What it does, for one organisation per run:
 *   - Selection: the canonical agent rows of that organisation (no
 *     `_canonicalRecordId`, not seeder-owned, not the target of a pointer row)
 *     that do not carry both `codeKey` and `codeSha256` (a row with only one of them,
 *     or an empty one, is unbound, as the resolver reads it since CIT-750) and whose `config.filename`
 *     names an existing object directly under `agents/`. A row whose file does
 *     not exist, or that has no file name, is reported as not bindable and left
 *     alone. The registry record is the source of truth for status and binding:
 *     a record the registry already holds bound is skipped.
 *   - Per record, in the order `updateAgentCode` uses
 *     (src/lambda/agent-code-resolver.ts):
 *       (i)   an APPROVED or PENDING_APPROVAL record goes back to DRAFT through
 *             `invalidateApprovalForCodeChange` (the editor's save); the record
 *             is left alone if the registry still reports it approved;
 *       (ii)  CopyObject `agents/<basename>` -> `agents/<recordId>/<basename>`;
 *             a target with the same bytes needs no copy, a target with other
 *             bytes makes the script skip the record (decided before step (i),
 *             so a skipped record is never demoted);
 *       (iii) SHA-256 of the copied object's bytes, stamped with the key on the
 *             registry record through `stampCodeBinding` (the editor's save);
 *       (iv)  read the record back: status DRAFT, key and digest as written.
 *   - It never deletes or changes a flat object and never writes the agents
 *     table: registry-sync mirrors the stamped record into the row. Those two
 *     functions are imported, not copied.
 *   - A re-run is safe. A record the registry holds bound is skipped; a record
 *     left DRAFT with a copy and no stamp is finished (the same bytes need no
 *     second copy). The first write-phase failure stops the run, and the next
 *     run starts from the current state.
 *
 * Usage (from backend/):
 *   npm run agents:bind-flat-code -- --environment <env> --org <orgId> \
 *     --region <region> --registry-id <id> --bucket <code bucket> \
 *     [--ledger <file>]
 *   npm run agents:bind-flat-code -- ... --apply --ledger <file>
 *
 *   --environment <env>   required; the table is citadel-agents-<env>.
 *                         A name that starts with "prod" is refused.
 *   --org <orgId>         required; one organisation per run. The
 *                         all-organisations sentinel is refused.
 *   --region <region>     else AWS_REGION, else AWS_DEFAULT_REGION; no default
 *   --registry-id <id>    else REGISTRY_ID
 *   --bucket <name>       else AGENT_BUCKET_NAME (the code bucket)
 *   --apply               write; the default is a dry run that reads only
 *   --ledger <file>       local JSON file; required with --apply. Each run
 *                         appends one run object. Mode 0600.
 *
 * The ledger holds, per record: record id, basename, digest, status before and
 * after, what was done (`steps`) and why a record was skipped. The console
 * shows counts only: no record id, file name, digest or bucket name.
 *
 * Exit codes:
 *   0  nothing left to do
 *   1  fatal error, a write-phase failure, a registry or S3 read failure, or
 *      a target that holds other bytes
 *   3  dry run found records that --apply would bind
 *
 * What the operator's principal needs: s3:GetObject on the flat keys and
 * s3:PutObject on `agents/<recordId>/*`; registry get and update (the record
 * is read and written); dynamodb:Scan on the agents table. No delete right.
 * Never run it with production credentials.
 *
 * Runbook: docs/RUNBOOKS.md, section "Binding unbound agent code".
 */
import { S3Client } from "@aws-sdk/client-s3";
import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import * as fs from "fs";
import * as path from "path";
import {
  invalidateApprovalForCodeChange,
  stampCodeBinding,
  type CodeBindingRegistry,
} from "../src/lambda/agent-code-resolver";
import { RegistryService } from "../src/services/registry-service";
import { resolveKind } from "../src/utils/citadel-kind";
import { ALL_ORGS } from "../src/utils/org-constants";
import {
  AgentCodeKeyError,
  agentCodeBindingFromFields,
  readAgentCodeBinding,
  resolveRecordScopedAgentCodeKey,
  sha256Hex,
} from "../src/utils/agent-code-key";
import { isSeederOwnedRow } from "./lib/seeder-owned-row";

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const ENVIRONMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const PRODUCTION_PATTERN = /^prod/i;
const DEFAULT_SLEEP_MS = 250;
const MAX_ERROR_TEXT = 200;

/**
 * An error whose message was written for the operator and holds no AWS
 * detail: a bad argument or an unusable ledger file. Only these messages are
 * printed as they are; any other error is reduced to its name on the console.
 */
export class OperatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperatorError";
  }
}

const USAGE =
  "Usage: --environment <env> --org <orgId> [--region <region>] [--registry-id <id>] [--bucket <name>] [--apply --ledger <file>]";

export interface CliArgs {
  environment: string;
  organisation: string;
  region: string;
  registryId: string;
  bucket: string;
  table: string;
  apply: boolean;
  ledger?: string;
}

/**
 * Parses argv. Throws on a missing or malformed value, an unknown flag, a
 * production environment name, the all-organisations sentinel, or `--apply`
 * without `--ledger`. Nothing is defaulted that names a target.
 */
export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): CliArgs {
  const values: Record<string, string> = {};
  let apply = false;

  const valued = new Set([
    "--environment",
    "--org",
    "--region",
    "--registry-id",
    "--bucket",
    "--ledger",
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") {
      apply = true;
    } else if (valued.has(arg)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) {
        throw new OperatorError(`${arg} needs a value.\n${USAGE}`);
      }
      values[arg] = v;
      i++;
    } else {
      throw new OperatorError(`Unknown flag: ${arg}\n${USAGE}`);
    }
  }

  const environment = values["--environment"] ?? "";
  if (!environment) {
    throw new OperatorError(`--environment is required.\n${USAGE}`);
  }
  if (!ENVIRONMENT_PATTERN.test(environment)) {
    throw new OperatorError(
      `--environment must be a plain environment name (letters, digits, - and _).\n${USAGE}`,
    );
  }
  if (PRODUCTION_PATTERN.test(environment)) {
    throw new OperatorError(
      "Refusing a production environment: this script is for non-production environments only.",
    );
  }

  const organisation = values["--org"] ?? "";
  if (!organisation) {
    throw new OperatorError(
      `--org is required (one organisation per run).\n${USAGE}`,
    );
  }
  if (organisation !== organisation.trim()) {
    throw new OperatorError("--org must not have leading or trailing spaces.");
  }
  if (organisation.toLowerCase() === ALL_ORGS.toLowerCase()) {
    throw new OperatorError(
      "--org names the all-organisations sentinel: bind one organisation per run.",
    );
  }

  const region = values["--region"] || env.AWS_REGION || env.AWS_DEFAULT_REGION;
  if (!region) {
    throw new OperatorError("Region required: pass --region or set AWS_REGION");
  }
  const registryId = values["--registry-id"] || env.REGISTRY_ID;
  if (!registryId) {
    throw new OperatorError(
      `Registry id required: pass --registry-id or set REGISTRY_ID.\n${USAGE}`,
    );
  }
  const bucket = values["--bucket"] || env.AGENT_BUCKET_NAME;
  if (!bucket) {
    throw new OperatorError(
      `Code bucket required: pass --bucket or set AGENT_BUCKET_NAME.\n${USAGE}`,
    );
  }
  const ledger = values["--ledger"];
  if (apply && !ledger) {
    throw new OperatorError(`--apply requires --ledger <file>.\n${USAGE}`);
  }

  return {
    environment,
    organisation,
    region,
    registryId,
    bucket,
    table: `citadel-agents-${environment}`,
    apply,
    ledger,
  };
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export type RecordAction =
  "would-bind" | "started" | "bound" | "skipped" | "not-bindable" | "failed";

export interface LedgerRecord {
  recordId: string;
  basename?: string;
  digest?: string;
  statusBefore?: string;
  statusAfter?: string;
  action: RecordAction;
  reason?: string;
  steps: string[];
}

export interface LedgerRun {
  startedAt: string;
  finishedAt?: string;
  environment?: string;
  mode: "dry-run" | "apply";
  records: LedgerRecord[];
  /** Why the run stopped before it finished; may hold AWS detail. */
  fatal?: string;
}

interface LedgerFile {
  version: 1;
  runs: LedgerRun[];
}

function loadLedger(file: string): LedgerFile {
  if (!fs.existsSync(file)) return { version: 1, runs: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new OperatorError(
      "The ledger file exists but is not valid JSON: move it aside or pass another --ledger.",
    );
  }
  const runs = (parsed as { runs?: unknown } | null)?.runs;
  if (!Array.isArray(runs)) {
    throw new OperatorError(
      "The ledger file exists but has no runs list: move it aside or pass another --ledger.",
    );
  }
  return { version: 1, runs: runs as LedgerRun[] };
}

/** Atomic write: temp file in the same directory, then rename. Mode 0600. */
function writeLedger(file: string, data: LedgerFile): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface BindSummary {
  mode: "dry-run" | "apply";
  /** Rows of the organisation read from the table. */
  scanned: number;
  /** Rows left out: seeded, pointer, pointer target, or already bound. */
  excluded: number;
  /** Unbound canonical rows of the organisation. */
  candidates: number;
  wouldBind: number;
  bound: number;
  /** Row has no file name, or its flat object does not exist. */
  notBindable: number;
  skipped: number;
  failed: number;
  /** Candidates after the first write-phase failure. */
  notAttempted: number;
}

export interface BindResult {
  exitCode: 0 | 1 | 3;
  summary: BindSummary;
}

export interface RunBindOptions {
  doc: Pick<DynamoDBDocumentClient, "send">;
  s3: Pick<S3Client, "send">;
  registry: CodeBindingRegistry & Pick<RegistryService, "mapToAgentConfig">;
  table: string;
  bucket: string;
  organisation: string;
  apply: boolean;
  ledgerPath?: string;
  environment?: string;
  now?: () => Date;
  sleepMs?: number;
}

type Row = Record<string, unknown>;

const DEMOTED_STATUSES = new Set(["APPROVED", "PENDING_APPROVAL"]);
const HANDLED_STATUSES = new Set(["DRAFT", "APPROVED", "PENDING_APPROVAL"]);

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

type LogLevel = "info" | "error";

function log(level: LogLevel, msg: string): void {
  const line = `${new Date().toISOString()} [${level === "error" ? "ERROR" : "INFO"}] ${msg}`;
  if (level === "error") {
    // eslint-disable-next-line no-console
    console.error(line);
  } else {
    // eslint-disable-next-line no-console
    console.log(line);
  }
}

function errText(err: unknown): string {
  const name = err instanceof Error ? err.name : "Error";
  const msg = err instanceof Error ? err.message : String(err);
  return `${name}: ${msg}`.slice(0, MAX_ERROR_TEXT);
}

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e?.name === "NotFound" ||
    e?.name === "NoSuchKey" ||
    e?.$metadata?.httpStatusCode === 404
  );
}

function filenameOf(config: unknown): string | undefined {
  let c = config;
  if (typeof c === "string") {
    try {
      c = JSON.parse(c);
    } catch {
      return undefined;
    }
  }
  if (typeof c !== "object" || c === null) return undefined;
  const f = (c as { filename?: unknown }).filename;
  return typeof f === "string" && f.length > 0 ? f : undefined;
}

function encodeCopySource(bucket: string, key: string): string {
  return `${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

async function bodyBytes(resp: unknown): Promise<Uint8Array> {
  const body = (
    resp as { Body?: { transformToByteArray?: () => Promise<Uint8Array> } }
  ).Body;
  if (!body?.transformToByteArray) {
    throw new Error("S3 returned no readable body");
  }
  return body.transformToByteArray();
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
}

async function scanRows(o: RunBindOptions): Promise<Row[]> {
  const rows: Row[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await o.doc.send(
      new ScanCommand({
        TableName: o.table,
        ProjectionExpression: "#a, #o, #c, #ck, #cs, #cr, #rr, #cb, #pv",
        ExpressionAttributeNames: {
          "#a": "agentId",
          "#o": "orgId",
          "#c": "config",
          "#ck": "codeKey",
          "#cs": "codeSha256",
          "#cr": "_canonicalRecordId",
          "#rr": "registryRecordId",
          "#cb": "createdBy",
          "#pv": "projectionVersion",
        },
        ExclusiveStartKey: startKey,
      }),
    );
    rows.push(...((page.Items ?? []) as Row[]));
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  return rows;
}

export async function runBind(o: RunBindOptions): Promise<BindResult> {
  const now = o.now ?? (() => new Date());
  const sleepMs = o.sleepMs ?? DEFAULT_SLEEP_MS;

  const summary: BindSummary = {
    mode: o.apply ? "apply" : "dry-run",
    scanned: 0,
    excluded: 0,
    candidates: 0,
    wouldBind: 0,
    bound: 0,
    notBindable: 0,
    skipped: 0,
    failed: 0,
    notAttempted: 0,
  };
  let attention = 0;

  // The ledger is read before any other call: an unreadable file stops the
  // run before it can change anything.
  let ledgerFile: LedgerFile | undefined;
  const run: LedgerRun = {
    startedAt: now().toISOString(),
    environment: o.environment,
    mode: summary.mode,
    records: [],
  };
  if (o.ledgerPath) {
    ledgerFile = loadLedger(o.ledgerPath);
    ledgerFile.runs.push(run);
  }
  const flush = (): void => {
    if (o.ledgerPath && ledgerFile) writeLedger(o.ledgerPath, ledgerFile);
  };
  const addRecord = (rec: LedgerRecord): LedgerRecord => {
    run.records.push(rec);
    flush();
    return rec;
  };
  flush();

  // ---- Selection ----------------------------------------------------------
  let all: Row[];
  try {
    all = await scanRows(o);
  } catch (err) {
    // The SDK message can hold an account id and ARNs: it goes to the ledger
    // only, never to the console or the thrown message.
    run.fatal = `table-scan-failed ${errText(err)}`;
    run.finishedAt = now().toISOString();
    flush();
    throw new OperatorError(
      o.ledgerPath
        ? "the table scan failed; see the ledger"
        : "the table scan failed; run again with --ledger <file> to record the cause",
    );
  }
  const pointerTargets = new Set<string>();
  for (const r of all) {
    if (typeof r._canonicalRecordId === "string") {
      pointerTargets.add(r._canonicalRecordId);
    }
  }

  const candidates: Row[] = [];
  for (const r of all) {
    if (r.orgId !== o.organisation) continue;
    if (typeof r.agentId !== "string" || r.agentId.length === 0) continue;
    summary.scanned++;
    if (
      r._canonicalRecordId !== undefined ||
      isSeederOwnedRow(r, { pointerTargetIds: pointerTargets }) ||
      agentCodeBindingFromFields(r) !== undefined
    ) {
      summary.excluded++;
      continue;
    }
    candidates.push(r);
  }
  candidates.sort((a, b) => String(a.agentId).localeCompare(String(b.agentId)));
  summary.candidates = candidates.length;

  // ---- Per record ---------------------------------------------------------
  let aborted = false;
  for (const row of candidates) {
    if (aborted) {
      summary.notAttempted++;
      continue;
    }
    const recordId = row.agentId as string;
    const entry: LedgerRecord = { recordId, action: "skipped", steps: [] };

    const skip = (reason: string, needsAttention = false): void => {
      entry.action = "skipped";
      entry.reason = reason;
      summary.skipped++;
      if (needsAttention) attention++;
      addRecord(entry);
    };
    const notBindable = (reason: string): void => {
      entry.action = "not-bindable";
      entry.reason = reason;
      summary.notBindable++;
      addRecord(entry);
    };

    // The file the row names.
    if (
      typeof row.registryRecordId === "string" &&
      row.registryRecordId !== recordId
    ) {
      notBindable("record-id-mismatch");
      continue;
    }
    const filename = filenameOf(row.config);
    if (!filename) {
      notBindable("no-file-name");
      continue;
    }
    let keys;
    try {
      keys = resolveRecordScopedAgentCodeKey(recordId, filename);
    } catch (err) {
      if (err instanceof AgentCodeKeyError) {
        notBindable("invalid-file-name");
        continue;
      }
      throw err;
    }
    entry.basename = keys.basename;
    // The shared flat key. The resolver no longer has a name for it (CIT-750
    // removed `legacyKey`); it is `agents/<basename>`, directly under the prefix.
    const flatKey = `agents/${keys.basename}`;
    const targetKey = keys.scopedKey;

    // Read-only preflight: flat object, registry record, existing target.
    let flatEtag: string | undefined;
    let flatBytes: Uint8Array;
    try {
      const head = await o.s3.send(
        new HeadObjectCommand({ Bucket: o.bucket, Key: flatKey }),
      );
      flatEtag = head.ETag;
      flatBytes = await bodyBytes(
        await o.s3.send(
          new GetObjectCommand({ Bucket: o.bucket, Key: flatKey }),
        ),
      );
    } catch (err) {
      if (isNotFound(err)) {
        notBindable("flat-object-missing");
      } else {
        skip(`s3-read-failed ${errText(err)}`, true);
      }
      continue;
    }

    let rec;
    try {
      rec = await o.registry.getResource("agent", recordId);
    } catch (err) {
      skip(`registry-read-failed ${errText(err)}`, true);
      continue;
    }
    if (!rec) {
      skip("registry-record-not-found");
      continue;
    }
    entry.statusBefore = rec.status;
    if (o.registry.mapToAgentConfig(rec).orgId !== o.organisation) {
      skip("registry-organisation-mismatch");
      continue;
    }
    if (resolveKind(rec) !== "agent") {
      skip("not-an-agent");
      continue;
    }
    if (readAgentCodeBinding(rec.customDescriptorContent) !== undefined) {
      skip("already-bound-in-registry");
      continue;
    }
    if (!HANDLED_STATUSES.has(rec.status)) {
      skip(`status-not-handled ${rec.status}`);
      continue;
    }

    let copyNeeded = true;
    try {
      let targetBytes: Uint8Array | undefined;
      try {
        await o.s3.send(
          new HeadObjectCommand({ Bucket: o.bucket, Key: targetKey }),
        );
        targetBytes = await bodyBytes(
          await o.s3.send(
            new GetObjectCommand({ Bucket: o.bucket, Key: targetKey }),
          ),
        );
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      if (targetBytes !== undefined) {
        if (!sameBytes(targetBytes, flatBytes)) {
          skip("target-exists-with-other-bytes", true);
          continue;
        }
        copyNeeded = false;
      }
    } catch (err) {
      skip(`s3-read-failed ${errText(err)}`, true);
      continue;
    }

    if (!o.apply) {
      entry.action = "would-bind";
      entry.digest = sha256Hex(flatBytes);
      summary.wouldBind++;
      addRecord(entry);
      continue;
    }

    // ---- Writes, in the order updateAgentCode uses ------------------------
    await sleep(sleepMs);
    entry.action = "started";
    addRecord(entry);
    try {
      // (i) approval back to DRAFT, through the editor's own function.
      if (DEMOTED_STATUSES.has(rec.status)) {
        // The editor's function logs the record id on console.info; the
        // console of this script shows counts only.
        const info = console.info;
        console.info = () => undefined;
        try {
          await invalidateApprovalForCodeChange(recordId, rec, o.registry);
        } finally {
          console.info = info;
        }
        entry.steps.push("demoted");
        flush();
        const after = await o.registry.getResource("agent", recordId);
        if (!after || DEMOTED_STATUSES.has(after.status)) {
          throw new Error("the registry still reports the approval as live");
        }
      }

      // (ii) the copy; the flat object is only read.
      if (copyNeeded) {
        await o.s3.send(
          new CopyObjectCommand({
            Bucket: o.bucket,
            Key: targetKey,
            CopySource: encodeCopySource(o.bucket, flatKey),
            CopySourceIfMatch: flatEtag,
          }),
        );
        entry.steps.push("copied");
      } else {
        entry.steps.push("copy-skipped-identical");
      }
      flush();

      // (iii) digest of the copied bytes, stamped through the editor's function.
      const copied = await bodyBytes(
        await o.s3.send(
          new GetObjectCommand({ Bucket: o.bucket, Key: targetKey }),
        ),
      );
      const digest = sha256Hex(copied);
      entry.digest = digest;
      await stampCodeBinding(recordId, targetKey, digest, o.registry);
      entry.steps.push("stamped");
      flush();

      // (iv) read back.
      const back = await o.registry.getResource("agent", recordId);
      const binding = readAgentCodeBinding(back?.customDescriptorContent);
      entry.statusAfter = back?.status;
      if (
        !back ||
        back.status !== "DRAFT" ||
        binding === undefined ||
        binding.codeKey !== targetKey ||
        binding.codeSha256 !== digest
      ) {
        throw new Error(
          "read-back does not show DRAFT with the written key and digest",
        );
      }
      entry.steps.push("verified");
      entry.action = "bound";
      summary.bound++;
      flush();
    } catch (err) {
      entry.action = "failed";
      entry.reason = errText(err);
      summary.failed++;
      aborted = true;
      flush();
      log("error", "a write step failed; the run stops here (see the ledger)");
    }
  }

  run.finishedAt = now().toISOString();
  flush();

  let exitCode: 0 | 1 | 3 = 0;
  if (summary.failed > 0 || attention > 0) exitCode = 1;
  else if (!o.apply && summary.wouldBind > 0) exitCode = 3;

  log("info", "--- Bind summary (counts only; details are in the ledger) ---");
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(summary, null, 2));
  return { exitCode, summary };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main(
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  // Parsed before any client is built: a refusal stops here.
  const args = parseArgs(argv);

  log("info", `Mode: ${args.apply ? "APPLY" : "DRY-RUN"}`);
  log("info", `ENVIRONMENT=${args.environment} REGION=${args.region}`);

  const registry = new RegistryService({
    registryId: args.registryId,
    region: args.region,
  });
  const result = await runBind({
    doc: DynamoDBDocumentClient.from(
      new DynamoDBClient({ region: args.region }),
    ),
    s3: new S3Client({ region: args.region }),
    registry,
    table: args.table,
    bucket: args.bucket,
    organisation: args.organisation,
    apply: args.apply,
    ledgerPath: args.ledger,
    environment: args.environment,
  });
  return result.exitCode;
}

/**
 * Prints the reason for an abnormal end and returns the exit code. A message
 * is printed only when it was written for the operator (OperatorError); an
 * SDK error is reduced to its name because its message can hold an account id
 * and ARNs.
 */
export function reportFatal(err: unknown): 1 {
  const text =
    err instanceof OperatorError
      ? err.message
      : `${err instanceof Error ? err.name : "Error"} (details withheld)`;
  log("error", `Fatal: ${text}`);
  return 1;
}

if (typeof require !== "undefined" && require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.exitCode = reportFatal(err);
    });
}
