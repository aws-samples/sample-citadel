/**
 * One-shot backfill of `ttl` onto legacy worker-state tracking rows
 * (CIT-656, decision 17fbff87; remainder of CIT-617).
 *
 * Why this exists: the supervisor watchdog scans the worker-state table every
 * five minutes (arbiter/supervisorWatchdog/index.py). The Scan was kept
 * (decision 534fc2ad, item D9) because the table is TTL-bounded: the
 * supervisor stamps every new tracking row with `ttl`, and the table's TTL
 * setting deletes the row when it passes. Rows written before PR #822 carry no
 * `ttl`, never expire, and are read by every scan. This script gives each of
 * them one, so the bound holds for the whole table. The Scan stays; see
 * docs/adr/0004-watchdog-tracking-table-scan.md.
 *
 * What it does:
 *   - pages through the whole table with a Scan that reads only `requestId`
 *     and `ttl` (never the row payload);
 *   - for every row WITHOUT a `ttl` attribute, sets `ttl = now + 7 days`;
 *   - never touches a row that has a `ttl`, whatever its value or type.
 *
 * Retention: 7 days is TRACKING_ROW_TTL_SECONDS in arbiter/supervisor/index.py,
 * the lifetime the supervisor gives a new tracking row since #822. The constant
 * below is a copy (this file imports no local module, see the end of this
 * header) and a unit test pins the two to the same value.
 *
 * Open rows are not skipped. A legacy row that still has an open node cannot
 * be told apart from a live one by its shape: it has no `createdAt`, which is
 * what the watchdog ages a row by, so the watchdog has never been able to fail
 * it. A new row gets the same 7 days whether it is open, complete or parked,
 * and a parked row that is approved gets a fresh `ttl`. Giving a legacy row
 * `now + 7 days` therefore holds it to the same rule as every other row. The
 * rows that stay for ever are exactly the stuck ones, so skipping open rows
 * would leave the unbounded part of the table where it is.
 *
 * Concurrency: the write is conditional on the row existing and still having
 * no `ttl`. A writer that stamps the row between the scan and the update wins,
 * and the row is counted as skipped. A row deleted in between is not recreated.
 *
 * Usage (from backend/):
 *   npm run backfill:worker-state-ttl -- --environment <env> --region <region>
 *   npm run backfill:worker-state-ttl -- --environment <env> --region <region> --apply
 *
 *   --environment <env>   required; the table is citadel-worker-state-<env>
 *   --region <region>     else AWS_REGION, else AWS_DEFAULT_REGION; no default
 *   --dry-run             explicit alias of the default (reads, writes nothing)
 *   --apply               write the ttl
 *
 * Exit codes:
 *   0  nothing left to do (apply finished with no failure, or dry run found
 *      no row without a ttl)
 *   1  fatal error, or one or more rows failed
 *   3  dry run found rows that --apply would update
 *
 * Output hygiene: the summary holds counts and at most five request ids. No
 * row attribute other than `requestId` is read, so none can be printed.
 *
 * Runbook: docs/RUNBOOKS.md, section "Worker-state ttl backfill".
 *
 * This file deliberately imports no local project module, so it also runs
 * under Node's native TypeScript execution, whose ESM loader cannot resolve
 * extensionless relative imports.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  ScanCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

// ---------------------------------------------------------------------------
// Constants and pure logic (exported for unit tests; no AWS involvement)
// ---------------------------------------------------------------------------

/**
 * Copy of TRACKING_ROW_TTL_SECONDS in arbiter/supervisor/index.py. A test
 * reads that file and fails when the two differ.
 */
export const TRACKING_ROW_TTL_SECONDS = 7 * 24 * 60 * 60;

/** How many request ids the summary lists. */
const SAMPLE_SIZE = 5;

/** Pause between calls, to keep a scan and its writes gentle on the table. */
const DEFAULT_SLEEP_MS = 50;

const ENVIRONMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

const USAGE =
  "Usage: --environment <env> [--region <region>] [--dry-run | --apply]";

/** The fixed name backend/lib/arbiter-stack.ts gives the table. */
export function workerStateTableName(environment: string): string {
  return `citadel-worker-state-${environment}`;
}

export interface CliArgs {
  environment: string;
  table: string;
  region: string;
  apply: boolean;
}

/**
 * Parses argv. Throws on a missing or malformed environment, an unknown flag,
 * `--dry-run` combined with `--apply`, or no region. Nothing is defaulted:
 * the environment names the table and the region names the account's copy.
 */
export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): CliArgs {
  let environment = "";
  let region = "";
  let apply = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--environment":
        environment = argv[++i] ?? "";
        break;
      case "--region":
        region = argv[++i] ?? "";
        break;
      case "--apply":
        apply = true;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      default:
        throw new Error(`Unknown flag: ${arg}\n${USAGE}`);
    }
  }

  if (apply && dryRun) {
    throw new Error("--dry-run and --apply are mutually exclusive");
  }
  if (!environment) {
    throw new Error(`--environment is required.\n${USAGE}`);
  }
  if (!ENVIRONMENT_PATTERN.test(environment)) {
    throw new Error(
      `--environment must be a plain environment name (letters, digits, - and _).\n${USAGE}`,
    );
  }
  const resolvedRegion = region || env.AWS_REGION || env.AWS_DEFAULT_REGION;
  if (!resolvedRegion) {
    throw new Error("Region required: pass --region or set AWS_REGION");
  }

  return {
    environment,
    table: workerStateTableName(environment),
    region: resolvedRegion,
    apply,
  };
}

// ---------------------------------------------------------------------------
// Infrastructure helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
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

function isConditionalCheckFailure(err: unknown): boolean {
  return err instanceof Error && err.name === "ConditionalCheckFailedException";
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface BackfillSummary {
  mode: "dry-run" | "apply";
  table: string;
  /** Rows read by the scan. */
  scanned: number;
  /** Rows with no `ttl` attribute. */
  eligible: number;
  /** Rows given a `ttl` by this run. */
  updated: number;
  /** Eligible rows changed or removed by another writer before our update. */
  skipped: number;
  /** Rows whose update failed, or that could not be keyed. */
  failed: number;
}

export interface BackfillResult {
  exitCode: 0 | 1 | 3;
  summary: BackfillSummary;
  /** Up to five request ids of eligible rows. */
  sample: string[];
}

export interface RunBackfillOptions {
  doc: DynamoDBDocumentClient;
  table: string;
  apply: boolean;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: () => number;
  sleepMs?: number;
}

export async function runBackfill(
  opts: RunBackfillOptions,
): Promise<BackfillResult> {
  const { doc, table, apply } = opts;
  const now = opts.now ?? Date.now;
  const sleepMs = opts.sleepMs ?? DEFAULT_SLEEP_MS;

  const summary: BackfillSummary = {
    mode: apply ? "apply" : "dry-run",
    table,
    scanned: 0,
    eligible: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
  };
  const sample: string[] = [];

  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new ScanCommand({
        TableName: table,
        // Key and ttl only: the row payload is never read.
        ProjectionExpression: "requestId, #ttl",
        ExpressionAttributeNames: { "#ttl": "ttl" },
        ExclusiveStartKey: startKey,
      }),
    );

    for (const item of page.Items ?? []) {
      summary.scanned++;
      // `ttl` present, of any type, means the row is not ours to touch.
      if (Object.prototype.hasOwnProperty.call(item, "ttl")) continue;

      const requestId = item.requestId;
      if (typeof requestId !== "string" || requestId.length === 0) {
        summary.failed++;
        log("error", "a row without a string requestId was left untouched");
        continue;
      }

      summary.eligible++;
      if (sample.length < SAMPLE_SIZE) sample.push(requestId);
      if (!apply) continue;

      try {
        await sleep(sleepMs);
        await doc.send(
          new UpdateCommand({
            TableName: table,
            Key: { requestId },
            UpdateExpression: "SET #ttl = :ttl",
            // Fill the gap only, on a row that still exists: a writer that
            // stamps a ttl first wins, and a deleted row is not recreated.
            ConditionExpression:
              "attribute_exists(requestId) AND attribute_not_exists(#ttl)",
            ExpressionAttributeNames: { "#ttl": "ttl" },
            ExpressionAttributeValues: {
              ":ttl": Math.floor(now() / 1000) + TRACKING_ROW_TTL_SECONDS,
            },
          }),
        );
        summary.updated++;
      } catch (err) {
        if (isConditionalCheckFailure(err)) {
          summary.skipped++;
          continue;
        }
        summary.failed++;
        log("error", `UpdateItem failed for ${requestId}: ${String(err)}`);
      }
    }

    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (startKey) await sleep(sleepMs);
  } while (startKey);

  let exitCode: 0 | 1 | 3 = 0;
  if (summary.failed > 0) exitCode = 1;
  else if (!apply && summary.eligible > 0) exitCode = 3;

  log("info", "--- Backfill summary ---");
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ summary, sample }, null, 2));

  return { exitCode, summary, sample };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main(
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  // Parsed before any client is built: a missing environment stops here.
  const { environment, table, region, apply } = parseArgs(argv);

  log("info", `Mode: ${apply ? "APPLY" : "DRY-RUN"}`);
  log("info", `ENVIRONMENT=${environment} TABLE=${table} REGION=${region}`);

  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const result = await runBackfill({ doc, table, apply });
  return result.exitCode;
}

/**
 * Entry-point guard that works under BOTH module systems this script is
 * invoked with (see backfill-org-ids.ts for the full rationale):
 *   - ts-node / ts-jest (CommonJS): `require.main === module`.
 *   - Node native TypeScript execution (ESM): `require` is undefined.
 */
const isCjsEntrypoint =
  typeof require !== "undefined" && require.main === module;
const isEsmEntrypoint = typeof require === "undefined";

if (isCjsEntrypoint || isEsmEntrypoint) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      log(
        "error",
        `Fatal: ${String(err instanceof Error ? err.message : err)}`,
      );
      process.exitCode = 1;
    });
}
