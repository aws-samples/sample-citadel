/**
 * verify-ledger-export-helpers.js — pure helpers for verify-ledger-export.mjs
 * (CIT-615).
 *
 * CJS so the ESM script and the Jest suite can both load it (same layout as
 * scripts/smoke/smoke-helpers.js). Nothing here touches AWS, the network or
 * the clock unless a `now` is passed in.
 */

"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports -- CJS module, loaded by an ESM script and Jest
const zlib = require("node:zlib");

const DEFAULT_TIMEOUT_MINUTES = 25;
/** The ledger export Lambda starts no INCREMENTAL export inside this window. */
const MIN_INCREMENTAL_WINDOW_SECONDS = 15 * 60;
const DAY_SECONDS = 24 * 60 * 60;

/** CloudFormation outputs of citadel-arbiter-<env> the script reads. */
const REQUIRED_OUTPUTS = [
  "LedgerExportBucketName",
  "LedgerExportKeyArn",
  "LedgerExportStateParameterName",
  "LedgerExportFunctionName",
  "LedgerTableName",
];

const USAGE = `Usage: node scripts/verify-ledger-export.mjs --environment <env> [options]

Verifies the governance ledger export end to end against a deployed
environment. Read-only: it never deletes, puts or modifies anything except
that it invokes the export function (unless --no-invoke).

Options:
  --environment <env>      Required. Resolves stack citadel-arbiter-<env>.
  --region <region>        AWS region (default: the SDK default).
  --profile <profile>      AWS profile (default: the SDK default).
  --timeout-minutes <n>    How long to wait for the export (default ${DEFAULT_TIMEOUT_MINUTES}).
  --no-invoke              Verify the export recorded in the state parameter
                           instead of starting one.
  --incremental            Expect an INCREMENTAL export. Skipped (exit 3) when
                           the watermark is younger than 15 minutes.
  --help                   Show this text.

Exit codes: 0 every check passed; 1 a check failed; 2 bad arguments or
configuration; 3 skipped (--incremental, watermark too young).
`;

class UsageError extends Error {}

/**
 * @param {string[]} argv arguments after the script name
 * @returns {{help: true} | {environment: string, region?: string, profile?: string,
 *   timeoutMinutes: number, invoke: boolean, incremental: boolean, help: false}}
 */
function parseArgs(argv) {
  const out = {
    help: false,
    environment: undefined,
    region: undefined,
    profile: undefined,
    timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
    invoke: true,
    incremental: false,
  };
  const valueOf = (flag, i) => {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`${flag} needs a value`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--help":
      case "-h":
        out.help = true;
        break;
      case "--environment":
        out.environment = valueOf(arg, i++);
        break;
      case "--region":
        out.region = valueOf(arg, i++);
        break;
      case "--profile":
        out.profile = valueOf(arg, i++);
        break;
      case "--timeout-minutes": {
        const raw = valueOf(arg, i++);
        const n = Number(raw);
        if (!/^\d+(\.\d+)?$/.test(raw) || !(n > 0)) {
          throw new UsageError(
            `--timeout-minutes must be a positive number, got "${raw}"`,
          );
        }
        out.timeoutMinutes = n;
        break;
      }
      case "--no-invoke":
        out.invoke = false;
        break;
      case "--incremental":
        out.incremental = true;
        break;
      default:
        throw new UsageError(`unknown argument "${arg}"`);
    }
  }
  if (out.help) return out;
  if (!out.environment) throw new UsageError("--environment is required");
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(out.environment)) {
    throw new UsageError(
      `--environment must be lower-case letters, digits and hyphens, got "${out.environment}"`,
    );
  }
  return out;
}

const arbiterStackName = (environment) => `citadel-arbiter-${environment}`;

/**
 * Pick the required outputs out of a DescribeStacks `Outputs` array.
 * @returns {{outputs: Record<string,string>, missing: string[]}}
 */
function resolveOutputs(stackOutputs) {
  const byKey = new Map(
    (stackOutputs ?? []).map((o) => [o.OutputKey, o.OutputValue]),
  );
  const outputs = {};
  const missing = [];
  for (const key of REQUIRED_OUTPUTS) {
    const value = byKey.get(key);
    if (typeof value === "string" && value) outputs[key] = value;
    else missing.push(key);
  }
  return { outputs, missing };
}

/** `pending.arn` of the state parameter's JSON, or a reason it is unusable. */
function parseState(raw) {
  let state;
  try {
    state = JSON.parse(raw);
  } catch {
    return { error: "state parameter is not valid JSON" };
  }
  if (!state || typeof state !== "object") {
    return { error: "state parameter is not a JSON object" };
  }
  const watermark = Number.isFinite(state.watermark) ? state.watermark : null;
  const pending =
    state.pending && typeof state.pending.arn === "string"
      ? {
          arn: state.pending.arn,
          type: state.pending.type ?? null,
          toTime: state.pending.toTime ?? null,
        }
      : null;
  return { watermark, pending };
}

/** True when --incremental should skip: the watermark is under 15 minutes old. */
function incrementalTooYoung(watermarkEpoch, nowEpoch) {
  return (
    typeof watermarkEpoch === "number" &&
    nowEpoch - watermarkEpoch < MIN_INCREMENTAL_WINDOW_SECONDS
  );
}

/**
 * The `state` check: read the state parameter and require a pending export.
 *
 * One case is not a failure (CIT-727): the invocation finished the export that
 * was pending (the watermark moved to that export's `toTime`) and the exporter
 * then started none because the new watermark is under
 * MIN_INCREMENTAL_WINDOW_SECONDS old. That is "nothing new to export": a pass
 * that verified no export, flagged `value.nothingNew` so the caller stops.
 * Every other missing pending export stays a failure, including a pending
 * export that did not complete (the watermark did not move) and one the
 * exporter should have started (the window had passed).
 *
 * `readState` returns what parseState returns. `before` is the parsed state
 * read before the invocation, or null when it was not read.
 *
 * @returns {Promise<{status: "pass"|"fail", detail: string, value?: object}>}
 */
async function checkExportState({ readState, before, invoked, nowEpoch }) {
  const parsed = await readState();
  if (parsed.error) return { status: "fail", detail: parsed.error };
  if (parsed.pending) {
    return {
      status: "pass",
      detail: `pending ${parsed.pending.type ?? "export"} ${parsed.pending.arn}`,
      value: parsed,
    };
  }
  if (!invoked) {
    return {
      status: "fail",
      detail:
        "no pending export in the state parameter; run without --no-invoke to start one",
    };
  }
  const finishedPending =
    before?.pending &&
    Number.isFinite(before.pending.toTime) &&
    parsed.watermark === before.pending.toTime;
  if (finishedPending && incrementalTooYoung(parsed.watermark, nowEpoch)) {
    return {
      status: "pass",
      detail: `nothing new to export: the invocation finished the pending export ${before.pending.arn}, and the new watermark ${parsed.watermark} is ${nowEpoch - parsed.watermark}s old, under the ${MIN_INCREMENTAL_WINDOW_SECONDS}s the export function waits before an incremental export, so it started none; no export was verified, run again later`,
      value: { ...parsed, nothingNew: true },
    };
  }
  return {
    status: "fail",
    detail: "no pending export in the state parameter after the invocation",
  };
}

/** `01764...-abcdef` out of `arn:aws:dynamodb:r:a:table/T/export/<id>`. */
function exportIdFromArn(arn) {
  const match = /\/export\/([^/]+)$/.exec(arn ?? "");
  return match ? match[1] : null;
}

/** "full" | "incremental" for a FULL_EXPORT / INCREMENTAL_EXPORT type. */
function kindFromType(type) {
  if (type === "FULL_EXPORT") return "full";
  if (type === "INCREMENTAL_EXPORT") return "incremental";
  return null;
}

/** Key prefix an export's objects sit under. */
function exportObjectPrefix(s3Prefix, exportId) {
  const base = (s3Prefix ?? "").replace(/\/*$/, "/");
  return `${base}AWSDynamoDB/${exportId}/`;
}

/**
 * Find the two manifests among the object keys listed under an export prefix.
 * Data objects are deliberately not classified here: a FULL export writes them
 * under `<exportId>/data/`, an INCREMENTAL export writes them to the shared
 * `AWSDynamoDB/data/` folder, so only manifest-files.json knows where they are
 * (see parseManifestFiles).
 * @returns {{summaryKey: string|null, filesKey: string|null}}
 */
function classifyListing(keys, prefix) {
  const result = { summaryKey: null, filesKey: null };
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    if (rest === "manifest-summary.json") result.summaryKey = key;
    else if (rest === "manifest-files.json") result.filesKey = key;
  }
  return result;
}

/**
 * Parse manifest-files.json: one JSON object per line, each naming a data
 * object by its full key (`dataFileS3Key`) and its `itemCount`. An export that
 * wrote no data file has an empty manifest.
 * @returns {{ok: true, files: {key: string, itemCount: number|null}[]}
 *   | {ok: false, reason: string}}
 */
function parseManifestFiles(text) {
  const files = [];
  const lines = String(text ?? "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      return {
        ok: false,
        reason: `manifest-files.json line ${i + 1} is not valid JSON`,
      };
    }
    if (
      !entry ||
      typeof entry.dataFileS3Key !== "string" ||
      entry.dataFileS3Key === ""
    ) {
      return {
        ok: false,
        reason: `manifest-files.json line ${i + 1} has no dataFileS3Key`,
      };
    }
    files.push({
      key: entry.dataFileS3Key,
      itemCount: Number.isInteger(entry.itemCount) ? entry.itemCount : null,
    });
  }
  return { ok: true, files };
}

const HEAD_BATCH = 8;
const MAX_NAMED_KEYS = 5;

/**
 * The `objects` check. Lists the export prefix for the two manifests, then
 * takes the data object keys from manifest-files.json (not from an assumed
 * `<exportId>/data/` prefix) and HeadObjects every one of them.
 *
 * `io` is the S3 access, injected so the check is testable and reusable:
 *   listKeys(prefix) -> string[]; getText(key) -> string;
 *   head(key) -> HeadObject response, or null when the object does not exist.
 *
 * @param {{io: object, bucket: string, prefix: string,
 *   exportType: string|null, itemCount: number|null}} args
 * @returns {Promise<{status: "pass"|"fail", detail: string,
 *   value?: {summaryKey: string, filesKey: string,
 *   files: {key: string, itemCount: number|null, head: object}[]}}>}
 */
async function inspectExportObjects({
  io,
  bucket,
  prefix,
  exportType,
  itemCount,
}) {
  const where = `s3://${bucket}/${prefix}`;
  const found = classifyListing(await io.listKeys(prefix), prefix);
  const lacking = [];
  if (!found.summaryKey) lacking.push("manifest-summary.json");
  if (!found.filesKey) lacking.push("manifest-files.json");
  if (lacking.length > 0) {
    return { status: "fail", detail: `${where} lacks ${lacking.join(", ")}` };
  }

  const parsed = parseManifestFiles(await io.getText(found.filesKey));
  if (!parsed.ok) {
    return { status: "fail", detail: `${where}: ${parsed.reason}` };
  }
  const label = exportType ?? "export of unknown type";
  const items = Number.isInteger(itemCount)
    ? `${itemCount} items`
    : "an unknown number of items";

  if (parsed.files.length === 0) {
    if (itemCount !== 0) {
      return {
        status: "fail",
        detail: `${label}: manifest-files.json lists no data file but the export holds ${items}`,
      };
    }
    return {
      status: "pass",
      detail: `${label}: manifest-summary.json and manifest-files.json under ${where}, 0 data file(s) (the manifest lists none), ${items}`,
      value: {
        summaryKey: found.summaryKey,
        filesKey: found.filesKey,
        files: [],
      },
    };
  }

  const files = [];
  const missing = [];
  for (let i = 0; i < parsed.files.length; i += HEAD_BATCH) {
    const batch = parsed.files.slice(i, i + HEAD_BATCH);
    const heads = await Promise.all(batch.map((f) => io.head(f.key)));
    batch.forEach((f, j) => {
      if (heads[j]) files.push({ ...f, head: heads[j] });
      else missing.push(f.key);
    });
  }
  if (missing.length > 0) {
    const named = missing
      .slice(0, MAX_NAMED_KEYS)
      .map((k) => `s3://${bucket}/${k}`);
    const more =
      missing.length > MAX_NAMED_KEYS
        ? ` and ${missing.length - MAX_NAMED_KEYS} more`
        : "";
    return {
      status: "fail",
      detail: `${label}: ${missing.length} of ${parsed.files.length} data object(s) named in manifest-files.json do not exist: ${named.join(", ")}${more}`,
    };
  }
  return {
    status: "pass",
    detail: `${label}: manifest-summary.json and manifest-files.json under ${where}, ${files.length} data file(s) named in manifest-files.json, ${items}`,
    value: { summaryKey: found.summaryKey, filesKey: found.filesKey, files },
  };
}

/** The data object to read and decrypt: one that holds items, else the first. */
function pickProbeFile(files) {
  if (!files || files.length === 0) return null;
  return files.find((f) => (f.itemCount ?? 0) > 0) ?? files[0];
}

/** SSE check (checkSse) on every data object; the first failure names its key. */
function checkSseAll(files, expectedKeyArn) {
  if (!files || files.length === 0) {
    return { status: "pass", detail: "the export has no data object to check" };
  }
  for (const f of files) {
    const checked = checkSse(f.head, expectedKeyArn);
    if (checked.status !== "pass") {
      return { status: "fail", detail: `${f.key}: ${checked.detail}` };
    }
  }
  return {
    status: "pass",
    detail: `${files.length} data object(s), each ${checkSse(files[0].head, expectedKeyArn).detail}`,
  };
}

/**
 * kms-decrypt check on the bytes read from `file`. An empty gzip stream passes
 * only for a file the manifest says holds no items (DynamoDB writes one, 20
 * bytes, for a zero-item file): it still proves the object was decrypted and is
 * a gzip stream, but an empty file listed with items fails.
 */
function checkDecryptProbe(file, bytes) {
  if (!bytes || bytes.length === 0) {
    return {
      status: "fail",
      detail: `${file.key}: the data object has no bytes`,
    };
  }
  const line = firstExportLine(bytes);
  if (!line.ok)
    return { status: "fail", detail: `${file.key}: ${line.reason}` };
  if (line.empty) {
    if (file.itemCount === 0) {
      return {
        status: "pass",
        detail: `read and gunzipped ${file.key}: an empty gzip stream, as manifest-files.json says it holds 0 items`,
      };
    }
    return {
      status: "fail",
      detail: `${file.key}: the data object is an empty gzip stream but manifest-files.json lists ${file.itemCount ?? "an unknown number of"} items for it`,
    };
  }
  return {
    status: "pass",
    detail: `read and gunzipped the first line of ${file.key}`,
  };
}

/**
 * Parse manifest-summary.json. `exportStatus` is checked when present (the
 * authoritative status is DescribeExport, polled before this).
 * @returns {{ok: true, itemCount: number, exportStatus: string|null, exportType: string|null}
 *   | {ok: false, reason: string}}
 */
function parseManifestSummary(text) {
  let summary;
  try {
    summary = JSON.parse(text);
  } catch {
    return { ok: false, reason: "manifest-summary.json is not valid JSON" };
  }
  if (!summary || typeof summary !== "object") {
    return { ok: false, reason: "manifest-summary.json is not a JSON object" };
  }
  const itemCount = Number(summary.itemCount);
  if (!Number.isInteger(itemCount) || itemCount < 0) {
    return {
      ok: false,
      reason: "manifest-summary.json has no valid itemCount",
    };
  }
  const exportStatus =
    typeof summary.exportStatus === "string" ? summary.exportStatus : null;
  if (exportStatus !== null && exportStatus !== "COMPLETED") {
    return {
      ok: false,
      reason: `manifest-summary.json exportStatus is ${exportStatus}, expected COMPLETED`,
    };
  }
  return {
    ok: true,
    itemCount,
    exportStatus,
    exportType:
      typeof summary.exportType === "string" ? summary.exportType : null,
  };
}

/**
 * Item-count check. Informational, except: a FULL export that holds no items
 * while the table reports some fails. An incremental export legitimately holds
 * zero items when nothing changed, so it never fails here.
 */
function checkItemCount({ summaryItemCount, tableItemCount, kind }) {
  const detail = `manifest itemCount=${summaryItemCount}, DescribeTable ItemCount=${tableItemCount} (DescribeTable lags by up to about 6 hours)`;
  if (kind === "full" && summaryItemCount === 0 && tableItemCount > 0) {
    return { status: "fail", detail: `${detail}; the export is empty` };
  }
  return { status: "pass", detail };
}

/** Key id (the part after `key/`) of a KMS key ARN, or the value itself. */
function kmsKeyId(value) {
  const match = /key\/([^/]+)$/.exec(value ?? "");
  return match ? match[1] : (value ?? "");
}

/**
 * SSE check on a HeadObject response: aws:kms and the export key. An exact ARN
 * match passes; a different spelling of the same key id (alias or bare id)
 * passes with a note.
 */
function checkSse(head, expectedKeyArn) {
  if (head?.ServerSideEncryption !== "aws:kms") {
    return {
      status: "fail",
      detail: `ServerSideEncryption is ${head?.ServerSideEncryption ?? "absent"}, expected aws:kms`,
    };
  }
  const actual = head.SSEKMSKeyId;
  if (!actual) {
    return { status: "fail", detail: "SSEKMSKeyId is absent" };
  }
  if (actual === expectedKeyArn) {
    return { status: "pass", detail: `aws:kms with ${actual}` };
  }
  const expectedId = kmsKeyId(expectedKeyArn);
  if (expectedId && kmsKeyId(actual) === expectedId) {
    return {
      status: "pass",
      detail: `aws:kms with key id ${expectedId} (reported as ${actual})`,
    };
  }
  return {
    status: "fail",
    detail: `SSEKMSKeyId ${actual} is not the export key ${expectedKeyArn}`,
  };
}

/** Default retention of GetObjectLockConfiguration as `{mode, days}`. */
function parseLockConfiguration(config) {
  const lock = config?.ObjectLockConfiguration;
  if (lock?.ObjectLockEnabled !== "Enabled") {
    return { ok: false, reason: "Object Lock is not enabled on the bucket" };
  }
  const rule = lock.Rule?.DefaultRetention;
  if (!rule?.Mode) {
    return { ok: false, reason: "the bucket has no default retention" };
  }
  const days = rule.Days ?? (rule.Years ? rule.Years * 365 : null);
  if (!days) {
    return { ok: false, reason: "the default retention has no Days or Years" };
  }
  return { ok: true, mode: rule.Mode, days };
}

/**
 * Retention check on one object: a Mode is present and RetainUntilDate is at
 * least `reference + retentionDays - 1 day`. `reference` is the object's
 * LastModified, capped at `now` (the lock starts when the object is written, so
 * measuring from `now` would fail a healthy export that is a few days old, as
 * with --no-invoke); for a just-written export it is within minutes of `now`.
 *
 * @param {{Mode?: string, RetainUntilDate?: Date|string}} retention
 * @param {number} retentionDays default retention of the bucket
 * @param {Date} reference
 */
function checkRetention(retention, retentionDays, reference) {
  const mode = retention?.Mode;
  if (!mode)
    return { status: "fail", detail: "the object has no retention Mode" };
  const until = retention.RetainUntilDate
    ? new Date(retention.RetainUntilDate)
    : null;
  if (!until || Number.isNaN(until.getTime())) {
    return {
      status: "fail",
      detail: `${mode} retention has no RetainUntilDate`,
    };
  }
  const floor = new Date(
    reference.getTime() + (retentionDays - 1) * DAY_SECONDS * 1000,
  );
  if (until < floor) {
    return {
      status: "fail",
      detail: `${mode} retains until ${until.toISOString()}, earlier than ${floor.toISOString()} (written ${reference.toISOString()} + ${retentionDays} days - 1)`,
    };
  }
  return {
    status: "pass",
    detail: `${mode} retains until ${until.toISOString()}`,
  };
}

/** Reference time for checkRetention: LastModified, never later than `now`. */
function retentionReference(lastModified, now) {
  const modified = lastModified ? new Date(lastModified) : null;
  if (!modified || Number.isNaN(modified.getTime())) return now;
  return modified < now ? modified : now;
}

/**
 * First line of a gzip stream, tolerating a truncated stream (a ranged GET of
 * the start of a data object). Returns the parsed `{Item: ...}` line, or
 * `{ok: true, empty: true, line: null}` for a valid gzip stream with no line
 * (what DynamoDB writes for a file with zero items).
 */
function firstExportLine(gzipBytes) {
  // An empty buffer is no gzip stream (the tolerant gunzip below would return
  // "" for it); an empty gzip stream is 20 bytes.
  if (!gzipBytes || gzipBytes.length === 0) {
    return { ok: false, reason: "the data object has no bytes" };
  }
  let text;
  try {
    text = zlib
      .gunzipSync(gzipBytes, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
      .toString("utf8");
  } catch (err) {
    return { ok: false, reason: `not a readable gzip stream: ${err.message}` };
  }
  const line = text.split("\n").find((l) => l.trim().length > 0);
  if (line === undefined) return { ok: true, empty: true, line: null };
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, reason: "the first line is not valid JSON" };
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("Item" in parsed || "NewImage" in parsed || "Keys" in parsed)
  ) {
    return {
      ok: false,
      reason: "the first line has no Item, NewImage or Keys",
    };
  }
  return { ok: true, line: parsed };
}

/** Report: passed only when at least one check ran and every check passed. */
function buildReport({ environment, exportArn, kind, checks }) {
  const passed = checks.length > 0 && checks.every((c) => c.status === "pass");
  return {
    environment,
    exportArn: exportArn ?? null,
    kind: kind ?? null,
    checks,
    passed,
  };
}

/** Process exit code for a report: 0 passed, 3 skipped, 1 failed. */
function exitCodeFor(report) {
  if (report.passed) return 0;
  if (report.checks.some((c) => c.status === "fail")) return 1;
  return report.checks.some((c) => c.status === "skip") ? 3 : 1;
}

module.exports = {
  DEFAULT_TIMEOUT_MINUTES,
  MIN_INCREMENTAL_WINDOW_SECONDS,
  REQUIRED_OUTPUTS,
  USAGE,
  UsageError,
  arbiterStackName,
  buildReport,
  checkItemCount,
  checkRetention,
  checkDecryptProbe,
  checkSse,
  checkExportState,
  checkSseAll,
  classifyListing,
  exitCodeFor,
  exportIdFromArn,
  exportObjectPrefix,
  firstExportLine,
  incrementalTooYoung,
  inspectExportObjects,
  kindFromType,
  kmsKeyId,
  parseArgs,
  parseLockConfiguration,
  parseManifestFiles,
  parseManifestSummary,
  parseState,
  pickProbeFile,
  resolveOutputs,
  retentionReference,
};
