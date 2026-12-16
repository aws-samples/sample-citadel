/**
 * Owner-run script: records the code validator's result on existing agent
 * records (CIT-833, owner decision B of 2026-12-16).
 *
 * Why this exists: a Code-tab save records the validator's findings on the
 * agent record, bound to the code's SHA-256, and the approval page shows
 * them. A record whose code was saved before that change has no result and
 * shows "code not checked". This script runs the validator on those records'
 * stored code and writes the result, the way a save would.
 *
 * What it does:
 *   - Selection: registry records of kind agent that carry both `codeKey` and
 *     `codeSha256` (bound code) and whose `codeValidation` is missing or
 *     names another digest. Tools, apps and unbound records are left alone.
 *   - A DRAFT record is filled. A record that is APPROVED or PENDING_APPROVAL
 *     is never written: the registry returns any record to DRAFT on a
 *     metadata edit, so a write would withdraw an approval or a submission.
 *     Those records are counted as `notDraft`; they get a result at their
 *     next save. Whether to fill them anyway, and resubmit, is the owner's
 *     decision, not this script's.
 *   - Per record: read the object at the record's own `codeKey`; its SHA-256
 *     must equal `codeSha256` (else the record is skipped: nothing is
 *     validated that the worker would not run); call the validator function
 *     with those bytes; write `codeValidation` (digest, status, findings,
 *     time) into the record's custom metadata, merged onto what the record
 *     holds when it is re-read just before the write. Nothing else changes:
 *     not the code, the digest, the status or any other field.
 *   - A validator that cannot be reached stops the run (exit 1) without a
 *     write; the next run starts from the current state. A re-run is safe.
 *   - An incomplete registry read changes nothing and exits 1.
 *
 * Usage (from backend/):
 *   npm run agents:backfill-code-validation -- --environment <env> \
 *     --region <region> --registry-id <id> --bucket <code bucket> \
 *     [--function <validator function name>] [--limit <n>]
 *   npm run agents:backfill-code-validation -- ... --apply --ledger <file>
 *
 *   --environment <env>  required. A name that starts with "prod" is refused.
 *   --region <region>    else AWS_REGION, else AWS_DEFAULT_REGION
 *   --registry-id <id>   else REGISTRY_ID
 *   --bucket <name>      else AGENT_BUCKET_NAME (the code bucket)
 *   --function <name>    the validator function; default
 *                        citadel-code-validator-<env>
 *   --limit <n>          read at most n registry records (default: all)
 *   --apply              write; the default is a dry run that reads only and
 *                        does not call the validator
 *   --ledger <file>      required with --apply. Local JSON file, mode 0600:
 *                        record id, digest, status, outcome. No code text.
 *
 * Exit codes:
 *   0  nothing left to fill
 *   1  fatal error, an incomplete read, a failed write, or a validator that
 *      could not be reached
 *   3  dry run found DRAFT records that --apply would fill
 *
 * What the operator's principal needs: registry get, list and update;
 * s3:GetObject on `agents/<recordId>/*`; lambda:InvokeFunction on the
 * validator function. Never run it with production credentials.
 */
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import * as fs from "fs";
import * as path from "path";
import {
  RegistryService,
  type RegistryRecord,
} from "../src/services/registry-service";
import { resolveKind } from "../src/utils/citadel-kind";
import { readAgentCodeBinding, sha256Hex } from "../src/utils/agent-code-key";
import {
  buildStoredCodeValidation,
  type CodeValidatorResult,
} from "../src/utils/code-validation-findings";
import { validateAgentCode } from "../src/utils/code-validator-client";
import { readRegistrySequentially } from "./lib/registry-sequential-reader";

const ENVIRONMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const PRODUCTION_PATTERN = /^prod/i;
const DEFAULT_DELAY_MS = 250;

export class OperatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperatorError";
  }
}

const USAGE =
  "Usage: --environment <env> [--region <region>] [--registry-id <id>] [--bucket <name>] [--function <name>] [--limit <n>] [--apply --ledger <file>]";

export interface CliArgs {
  environment: string;
  region: string;
  registryId: string;
  bucket: string;
  functionName: string;
  limit: number;
  apply: boolean;
  ledger?: string;
}

export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): CliArgs {
  const values: Record<string, string> = {};
  let apply = false;
  const valued = new Set([
    "--environment",
    "--region",
    "--registry-id",
    "--bucket",
    "--function",
    "--limit",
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
  let limit = 0;
  if (values["--limit"] !== undefined) {
    limit = Number(values["--limit"]);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new OperatorError(`--limit must be a positive integer.\n${USAGE}`);
    }
  }
  const ledger = values["--ledger"];
  if (apply && !ledger) {
    throw new OperatorError(`--apply requires --ledger <file>.\n${USAGE}`);
  }
  return {
    environment,
    region,
    registryId,
    bucket,
    functionName:
      values["--function"] || `citadel-code-validator-${environment}`,
    limit,
    apply,
    ledger,
  };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

type Outcome =
  | "would-fill"
  | "filled"
  | "not-draft"
  | "skipped"
  | "unchecked"
  | "failed"
  | "not-attempted";

export interface BackfillSummary {
  mode: "dry-run" | "apply";
  read: number;
  candidates: number;
  wouldFill: number;
  filled: number;
  notDraft: number;
  skipped: number;
  unchecked: number;
  failed: number;
  notAttempted: number;
}

export interface RunBackfillOptions {
  registry: Pick<
    RegistryService,
    "getResource" | "updateResource" | "serializeCustomMetadata"
  >;
  readRecords: () => Promise<{ agents: RegistryRecord[]; errors: number }>;
  /** The object's text, or undefined when it does not exist. */
  readCode: (key: string) => Promise<string | undefined>;
  validate: (code: string) => Promise<CodeValidatorResult>;
  apply: boolean;
  environment: string;
  ledgerPath?: string;
  now?: () => Date;
}

export interface BackfillResult {
  summary: BackfillSummary;
  exitCode: number;
}

function log(level: "info" | "warn" | "error", msg: string): void {
  const line = `[${new Date().toISOString()}] [${level}] ${msg}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

function parseMeta(
  content: string | undefined | null,
): Record<string, unknown> | undefined {
  if (!content) return undefined;
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

interface LedgerEntry {
  recordId: string;
  status: string;
  digest: string;
  outcome: Outcome;
  reason?: string;
}

export async function runBackfill(
  o: RunBackfillOptions,
): Promise<BackfillResult> {
  const now = o.now ?? (() => new Date());
  const summary: BackfillSummary = {
    mode: o.apply ? "apply" : "dry-run",
    read: 0,
    candidates: 0,
    wouldFill: 0,
    filled: 0,
    notDraft: 0,
    skipped: 0,
    unchecked: 0,
    failed: 0,
    notAttempted: 0,
  };
  const entries: LedgerEntry[] = [];
  const flush = (fatal?: string): void => {
    if (!o.ledgerPath) return;
    const tmp = `${o.ledgerPath}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(path.resolve(o.ledgerPath)), { recursive: true });
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          version: 1,
          environment: o.environment,
          mode: summary.mode,
          at: now().toISOString(),
          fatal,
          entries,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    fs.renameSync(tmp, o.ledgerPath);
  };
  const record = (e: LedgerEntry): void => {
    entries.push(e);
    flush();
  };

  const read = await o.readRecords();
  if (read.errors > 0) {
    log(
      "error",
      `The registry read was incomplete (${read.errors} errors): nothing was changed.`,
    );
    flush("incomplete-registry-read");
    return { summary, exitCode: 1 };
  }
  summary.read = read.agents.length;

  // ---- Selection ----------------------------------------------------------
  const candidates: Array<{
    rec: RegistryRecord;
    digest: string;
    key: string;
  }> = [];
  for (const rec of read.agents) {
    if (resolveKind(rec) !== "agent") continue;
    const binding = readAgentCodeBinding(rec.customDescriptorContent);
    if (!binding) continue;
    const meta = parseMeta(rec.customDescriptorContent);
    const held = meta?.codeValidation as
      { codeSha256?: unknown; status?: unknown } | undefined;
    if (
      held &&
      typeof held === "object" &&
      held.codeSha256 === binding.codeSha256 &&
      (held.status === "passed" || held.status === "findings")
    ) {
      continue;
    }
    candidates.push({ rec, digest: binding.codeSha256, key: binding.codeKey });
  }
  candidates.sort((a, b) => a.rec.recordId.localeCompare(b.rec.recordId));
  summary.candidates = candidates.length;

  // ---- Per record ---------------------------------------------------------
  let aborted = false;
  for (const { rec, digest, key } of candidates) {
    const base = { recordId: rec.recordId, status: rec.status, digest };
    if (aborted) {
      summary.notAttempted++;
      record({ ...base, outcome: "not-attempted" });
      continue;
    }
    if (rec.status !== "DRAFT") {
      summary.notDraft++;
      record({
        ...base,
        outcome: "not-draft",
        reason: "a write would return the record to DRAFT",
      });
      continue;
    }
    if (!o.apply) {
      summary.wouldFill++;
      record({ ...base, outcome: "would-fill" });
      continue;
    }

    try {
      const code = await o.readCode(key);
      if (code === undefined) {
        summary.skipped++;
        record({ ...base, outcome: "skipped", reason: "object missing" });
        continue;
      }
      if (sha256Hex(code) !== digest) {
        summary.skipped++;
        record({
          ...base,
          outcome: "skipped",
          reason: "object does not match the record's digest",
        });
        continue;
      }
      const result = await o.validate(code);
      if (result.status === "unchecked") {
        summary.unchecked++;
        record({
          ...base,
          outcome: "unchecked",
          reason: "validator not reachable",
        });
        aborted = true;
        continue;
      }
      // Re-read just before the write: merge onto the latest metadata and
      // confirm the record is still a DRAFT with the same digest.
      const latest = await o.registry.getResource("agent", rec.recordId);
      const latestMeta = parseMeta(latest?.customDescriptorContent);
      if (
        !latest ||
        latest.status !== "DRAFT" ||
        !latestMeta ||
        latestMeta.codeSha256 !== digest
      ) {
        summary.skipped++;
        record({
          ...base,
          outcome: "skipped",
          reason: "record changed since it was read",
        });
        continue;
      }
      await o.registry.updateResource("agent", rec.recordId, {
        customMetadata: o.registry.serializeCustomMetadata({
          ...latestMeta,
          codeValidation: buildStoredCodeValidation(digest, result, now()),
        } as never),
      });
      summary.filled++;
      record({ ...base, outcome: "filled" });
    } catch (err) {
      summary.failed++;
      record({
        ...base,
        outcome: "failed",
        reason: err instanceof Error ? err.name : "error",
      });
      aborted = true;
    }
  }

  flush();
  log("info", `Summary: ${JSON.stringify(summary)}`);
  let exitCode = 0;
  if (summary.failed > 0 || summary.unchecked > 0) exitCode = 1;
  else if (!o.apply && summary.wouldFill > 0) exitCode = 3;
  return { summary, exitCode };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function bodyText(resp: unknown): Promise<string> {
  const body = (
    resp as { Body?: { transformToString?: (e?: string) => Promise<string> } }
  ).Body;
  if (!body?.transformToString) throw new Error("object has no readable body");
  return body.transformToString("utf-8");
}

export async function main(
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const args = parseArgs(argv);
  log("info", `Mode: ${args.apply ? "APPLY" : "DRY-RUN"}`);
  log("info", `ENVIRONMENT=${args.environment} REGION=${args.region}`);
  process.env.CODE_VALIDATOR_FUNCTION = args.functionName;
  process.env.AWS_REGION = process.env.AWS_REGION || args.region;

  const registry = new RegistryService({
    registryId: args.registryId,
    region: args.region,
  });
  const s3 = new S3Client({ region: args.region });
  const result = await runBackfill({
    registry,
    readRecords: async () => {
      const r = await readRegistrySequentially(registry, {
        delayMs: DEFAULT_DELAY_MS,
        limit: args.limit,
      });
      return { agents: r.agents, errors: r.errors };
    },
    readCode: async (key) => {
      try {
        return await bodyText(
          await s3.send(
            new GetObjectCommand({ Bucket: args.bucket, Key: key }),
          ),
        );
      } catch (err) {
        const name = (err as { name?: string }).name;
        if (name === "NoSuchKey" || name === "NotFound") return undefined;
        throw err;
      }
    },
    validate: validateAgentCode,
    apply: args.apply,
    environment: args.environment,
    ledgerPath: args.ledger,
  });
  return result.exitCode;
}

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
