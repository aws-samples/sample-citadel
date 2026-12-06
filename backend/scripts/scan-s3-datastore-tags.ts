/**
 * Read-only scan: S3 buckets whose ownership tags disagree with the datastore
 * records (CIT-624, Continuum 01a2484c4bf6).
 *
 * Context: before the fix, `S3Adapter.preflight` probed the raw (possibly
 * mixed-case) bucket name while `provision` and the IAM policies used the
 * lowercase name. On us-east-1, CreateBucket answers 200 for a bucket the
 * account already owns, and the adapter then replaced the bucket's tags with
 * the caller's `citadel:dataStoreId` / `citadel:orgId`. A bucket whose tags
 * were rewritten this way names a datastore that does not own it. This scan
 * lists those buckets so an owner can decide what to do. It has no `--apply`,
 * imports no write command and never calls a write method.
 *
 * It lists the `citadel-*` buckets of the account in the target region
 * (ListBuckets), reads each bucket's tags (GetBucketTagging) and scans the
 * datastores table (Scan). Findings:
 *
 *   platform-bucket-tagged   a platform bucket (CDK app tags Project=Citadel
 *                            and ManagedBy=cdk) that also carries
 *                            citadel:dataStoreId
 *   tag-unknown-datastore    a datastore tag that names no datastore row
 *   tag-org-mismatch         the tagged org differs from the row's org
 *   tag-bucket-mismatch      the row records a different bucket than the one
 *                            carrying its id
 *   row-bucket-untagged      a datastore row whose bucket carries no
 *                            citadel:dataStoreId tag
 *   row-tag-points-elsewhere a datastore row whose bucket is tagged for a
 *                            different datastore or org
 *   row-bucket-missing       a datastore row whose `citadel-*` bucket is not
 *                            in this region's list
 *   tags-unreadable          GetBucketTagging failed for another reason than
 *                            "no tags"
 *
 * Output is one `[FINDING]` line per finding with the bucket name and the
 * datastore id, then counts. Organisation values and tag values are never
 * printed.
 *
 * Usage:
 *   npm run datastores:scan-s3-tags -- --table <datastores-table> --region <r>
 *   npm run datastores:scan-s3-tags -- --env <env> --region <r>
 *
 * `--env <env>` means the fixed table name `citadel-datastores-<env>`;
 * `--table` wins. `--bucket-prefix` (default `citadel-`) narrows the listing.
 *
 * Permissions: s3:ListAllMyBuckets, s3:GetBucketTagging on the buckets and
 * dynamodb:Scan on the table. Nothing else.
 *
 * Exit code: 1 when there is any finding or a read error, else 0.
 */
import {
  S3Client,
  ListBucketsCommand,
  GetBucketTaggingCommand,
} from "@aws-sdk/client-s3";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { resolveRegionOrExit } from "./lib/resolve-region";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: --table <datastores-table> | --env <env> [--bucket-prefix <prefix>] [--region <r>]\n" +
  "This scan is read-only: there is no --apply.";

const KNOWN_FLAGS = new Set([
  "--table",
  "--env",
  "--bucket-prefix",
  "--dry-run",
]);

const DEFAULT_BUCKET_PREFIX = "citadel-";

export interface ScanArgs {
  table: string;
  bucketPrefix: string;
}

export function parseArgs(argv: string[]): ScanArgs {
  let table = "";
  let env = "";
  let bucketPrefix = DEFAULT_BUCKET_PREFIX;

  const fail = (msg: string): never => {
    console.error(`${msg}\n${USAGE}`);
    return process.exit(1);
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply")
      fail("--apply is not supported: this scan is read-only");
    if (!KNOWN_FLAGS.has(arg)) fail(`Unknown flag: ${arg}`);
    switch (arg) {
      case "--table":
        table = argv[++i] ?? "";
        break;
      case "--env":
        env = argv[++i] ?? "";
        break;
      case "--bucket-prefix":
        bucketPrefix = (argv[++i] ?? "").toLowerCase();
        if (!bucketPrefix) fail("--bucket-prefix must not be empty");
        break;
      case "--dry-run":
        break; // the scan is always a dry run
    }
  }

  if (!table && env) table = `citadel-datastores-${env}`;
  if (!table) fail("Missing required flag: --table or --env");
  return { table, bucketPrefix };
}

// ---------------------------------------------------------------------------
// Classification (pure, exported for unit tests)
// ---------------------------------------------------------------------------

const TAG_DATASTORE_ID = "citadel:dataStoreId";
const TAG_ORG_ID = "citadel:orgId";

/** A listed bucket and its tags; `tags` is null when the read failed. */
export interface BucketTags {
  name: string;
  /** Empty object: the bucket has no tag set (NoSuchTagSet). */
  tags: Record<string, string> | null;
}

/** The fields of an S3 datastore row the scan compares against. */
export interface DataStoreRow {
  dataStoreId: string;
  orgId?: string;
  /** Lowercased bucket name recorded on the row, when it names one. */
  bucketName?: string;
}

export type FindingReason =
  | "platform-bucket-tagged"
  | "tag-unknown-datastore"
  | "tag-org-mismatch"
  | "tag-bucket-mismatch"
  | "row-bucket-untagged"
  | "row-tag-points-elsewhere"
  | "row-bucket-missing"
  | "tags-unreadable";

export interface Finding {
  reason: FindingReason;
  bucketName: string;
  /** Empty when the finding names no datastore. */
  dataStoreId: string;
}

export interface ScanResult {
  bucketsScanned: number;
  datastoresScanned: number;
  counts: Record<FindingReason, number>;
  findings: Finding[];
  errors: number;
}

const REASONS: FindingReason[] = [
  "platform-bucket-tagged",
  "tag-unknown-datastore",
  "tag-org-mismatch",
  "tag-bucket-mismatch",
  "row-bucket-untagged",
  "row-tag-points-elsewhere",
  "row-bucket-missing",
  "tags-unreadable",
];

/**
 * A platform bucket carries the CDK app tags (`bin/app.ts`: Project=Citadel,
 * ManagedBy=cdk). A datastore bucket carries ManagedBy=citadel instead.
 */
export function isPlatformBucket(tags: Record<string, string>): boolean {
  return tags["Project"] === "Citadel" && tags["ManagedBy"] === "cdk";
}

/** The bucket name an S3 row records: config.bucketName, else the ARN. */
export function bucketNameOfRow(item: {
  config?: unknown;
  resourceArn?: unknown;
}): string | undefined {
  let name: unknown;
  try {
    const config =
      typeof item.config === "string" ? JSON.parse(item.config) : item.config;
    if (config && typeof config === "object") {
      name = (config as Record<string, unknown>).bucketName;
    }
  } catch {
    // intentional-empty-catch: an unparseable config falls back to the ARN.
  }
  if (typeof name !== "string" || !name.trim()) {
    const arn = item.resourceArn;
    if (typeof arn === "string" && arn.startsWith("arn:aws:s3:::")) {
      name = arn.slice("arn:aws:s3:::".length);
    }
  }
  return typeof name === "string" && name.trim()
    ? name.trim().toLowerCase()
    : undefined;
}

export function classifyBuckets(
  buckets: BucketTags[],
  rows: DataStoreRow[],
  bucketPrefix: string = DEFAULT_BUCKET_PREFIX,
): ScanResult {
  const result: ScanResult = {
    bucketsScanned: buckets.length,
    datastoresScanned: rows.length,
    counts: Object.fromEntries(REASONS.map((r) => [r, 0])) as Record<
      FindingReason,
      number
    >,
    findings: [],
    errors: 0,
  };
  const add = (
    reason: FindingReason,
    bucketName: string,
    dataStoreId = "",
  ): void => {
    result.counts[reason]++;
    result.findings.push({ reason, bucketName, dataStoreId });
  };

  const rowById = new Map(rows.map((r) => [r.dataStoreId, r]));
  const bucketByName = new Map(buckets.map((b) => [b.name, b]));

  for (const bucket of buckets) {
    if (bucket.tags === null) {
      result.errors++;
      add("tags-unreadable", bucket.name);
      continue;
    }
    const taggedId = bucket.tags[TAG_DATASTORE_ID];
    if (taggedId === undefined) continue;

    if (isPlatformBucket(bucket.tags)) {
      add("platform-bucket-tagged", bucket.name, taggedId);
      continue;
    }
    const row = rowById.get(taggedId);
    if (!row) {
      add("tag-unknown-datastore", bucket.name, taggedId);
    } else if (row.orgId !== bucket.tags[TAG_ORG_ID]) {
      add("tag-org-mismatch", bucket.name, taggedId);
    } else if (row.bucketName && row.bucketName !== bucket.name) {
      add("tag-bucket-mismatch", bucket.name, taggedId);
    }
  }

  for (const row of rows) {
    if (!row.bucketName || !row.bucketName.startsWith(bucketPrefix)) continue;
    const bucket = bucketByName.get(row.bucketName);
    if (!bucket) {
      add("row-bucket-missing", row.bucketName, row.dataStoreId);
      continue;
    }
    if (bucket.tags === null) continue; // already reported as unreadable
    const taggedId = bucket.tags[TAG_DATASTORE_ID];
    if (taggedId === undefined) {
      add("row-bucket-untagged", row.bucketName, row.dataStoreId);
    } else if (
      taggedId !== row.dataStoreId ||
      bucket.tags[TAG_ORG_ID] !== row.orgId
    ) {
      add("row-tag-points-elsewhere", row.bucketName, row.dataStoreId);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface ScanDeps {
  /** `citadel-*` buckets in the region with their tags (null: read failed). */
  loadBuckets: () => Promise<BucketTags[]>;
  /** S3 datastore rows. */
  loadRows: () => Promise<DataStoreRow[]>;
}

export async function runScanS3DatastoreTags(
  args: ScanArgs,
  deps: ScanDeps,
): Promise<ScanResult> {
  const buckets = await deps.loadBuckets();
  const rows = await deps.loadRows();
  const result = classifyBuckets(buckets, rows, args.bucketPrefix);

  console.log("--- S3 datastore bucket tag scan (read-only) ---");
  for (const f of result.findings) {
    console.log(
      `[FINDING] ${f.reason} bucket=${f.bucketName}` +
        (f.dataStoreId ? ` dataStoreId=${f.dataStoreId}` : ""),
    );
  }
  console.log("--- Summary ---");
  console.log(`buckets scanned:    ${result.bucketsScanned}`);
  console.log(`datastores scanned: ${result.datastoresScanned}`);
  for (const [reason, n] of Object.entries(result.counts)) {
    console.log(`${(reason + ":").padEnd(26)} ${n}`);
  }
  console.log(`errors:             ${result.errors}`);
  return result;
}

async function loadBucketsFromS3(
  region: string,
  prefix: string,
): Promise<BucketTags[]> {
  const s3 = new S3Client({ region });
  const names: string[] = [];
  let token: string | undefined;
  do {
    const resp = await s3.send(
      new ListBucketsCommand({
        BucketRegion: region,
        Prefix: prefix,
        ...(token ? { ContinuationToken: token } : {}),
      }),
    );
    for (const b of resp.Buckets ?? []) {
      if (b.Name && b.Name.startsWith(prefix)) names.push(b.Name);
    }
    token = resp.ContinuationToken;
  } while (token);

  const out: BucketTags[] = [];
  for (const name of names) {
    try {
      const resp = await s3.send(new GetBucketTaggingCommand({ Bucket: name }));
      const tags: Record<string, string> = {};
      for (const t of resp.TagSet ?? []) {
        if (t.Key !== undefined) tags[t.Key] = t.Value ?? "";
      }
      out.push({ name, tags });
    } catch (error) {
      if ((error as { name?: string }).name === "NoSuchTagSet") {
        out.push({ name, tags: {} });
      } else {
        console.error(
          `GetBucketTagging failed for ${name}: ${(error as { name?: string }).name ?? "error"}`,
        );
        out.push({ name, tags: null });
      }
    }
  }
  return out;
}

async function loadRowsFromTable(
  region: string,
  table: string,
): Promise<DataStoreRow[]> {
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const rows: DataStoreRow[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const resp = await doc.send(
      new ScanCommand({
        TableName: table,
        ProjectionExpression: "dataStoreId, orgId, #type, config, resourceArn",
        ExpressionAttributeNames: { "#type": "type" },
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      }),
    );
    for (const item of resp.Items ?? []) {
      if (item.type !== "S3" || typeof item.dataStoreId !== "string") continue;
      rows.push({
        dataStoreId: item.dataStoreId,
        orgId: typeof item.orgId === "string" ? item.orgId : undefined,
        bucketName: bucketNameOfRow(item),
      });
    }
    lastKey = resp.LastEvaluatedKey;
  } while (lastKey);
  return rows;
}

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const args = parseArgs(rest);

  const result = await runScanS3DatastoreTags(args, {
    loadBuckets: () => loadBucketsFromS3(region, args.bucketPrefix),
    loadRows: () => loadRowsFromTable(region, args.table),
  });

  process.exitCode = result.findings.length > 0 || result.errors > 0 ? 1 : 0;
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
