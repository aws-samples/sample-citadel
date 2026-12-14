/**
 * Platform check function (CIT-815, decision D15 option A).
 *
 * A read-only check that an operator invokes with IAM (`aws lambda invoke`).
 * It answers two questions that the deploy verification asks through the
 * GraphQL API, which a caller without a live membership row cannot reach under
 * the strict live-membership mode:
 *
 *   - "list-agents": what would the agent list serve? Counts of rows by the
 *     state the list serves (agent-config-resolver.ts toSchemaAgentState), and
 *     of rows the list drops because they have no agent id.
 *   - "code-binding": what would the Code tab's getAgentCode answer for each
 *     agent row? Per row, the same steps as agent-code-resolver.ts: derive the
 *     record-scoped key, read the row's binding, compare the key, read the
 *     object and compare its digest. Only the verdict is kept.
 *
 * The answer holds counts, statuses and fixed labels only. No agent id, name,
 * organisation, code or error text ever reaches the result: every string in it
 * is a literal of this file or the environment name. The function reads the
 * agents table (Scan) and objects under `agents/<recordId>/` (GetObject); it
 * writes nothing. It has no AppSync data source, no function URL and no
 * resource policy, so only an IAM principal that holds lambda:InvokeFunction on
 * it can call it.
 *
 * It reads the agents table's cache rows, as the list does under the
 * projection flag. The registry itself is not read, so a cache row that lags
 * its registry record shows the cache state (the lag report is a separate
 * check).
 *
 * Event: `{"check": "list-agents" | "code-binding" | "all"}`; no `check` means
 * all. Any other value is answered with `{overall: "ERROR", reason:
 * "unknown_check"}` and nothing is read.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  AgentCodeKeyError,
  agentCodeBindingFromFields,
  resolveRecordScopedAgentCodeKey,
  sha256Hex,
} from "../utils/agent-code-key";
import { isSystemOrg } from "../utils/org-constants";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3Client = new S3Client({});

/** Ceiling on Scan pages (1 MB each), so a runaway table cannot run forever. */
const MAX_SCAN_PAGES = 500;
/** Objects read per run unless PLATFORM_CHECK_MAX_OBJECTS says otherwise. */
const DEFAULT_MAX_OBJECTS = 2000;
/** Objects read at the same time. */
const READ_CONCURRENCY = 8;

export type CheckStatus = "PASS" | "FAIL" | "ERROR";

type Row = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Rules shared with the resolvers (kept in step by platform-check.test.ts)
// ---------------------------------------------------------------------------

const ENUM_STATES = ["active", "inactive", "maintenance"] as const;

/** How a stored agent state is read. */
export type StoredStateClass =
  (typeof ENUM_STATES)[number] | "absent" | "pending" | "unmapped";

/**
 * Classifies a stored state the way toSchemaAgentState (agent-config-resolver)
 * reads it: an enum value, an absent value (served active), `pending` (served
 * active), or anything else (served inactive).
 */
export function classifyStoredAgentState(stored: unknown): StoredStateClass {
  if (stored === undefined || stored === null || stored === "") return "absent";
  if (
    typeof stored === "string" &&
    (ENUM_STATES as readonly string[]).includes(stored)
  ) {
    return stored as (typeof ENUM_STATES)[number];
  }
  if (stored === "pending") return "pending";
  return "unmapped";
}

/** The state the agent list serves for a classified stored state. */
export function servedAgentState(
  c: StoredStateClass,
): (typeof ENUM_STATES)[number] {
  switch (c) {
    case "active":
    case "inactive":
    case "maintenance":
      return c;
    case "absent":
    case "pending":
      return "active";
    case "unmapped":
      return "inactive";
  }
}

/** Same rule as isSeedPointerRow in agent-config-resolver.ts. */
export function isSeedPointerRow(
  item: Record<string, unknown> | null | undefined,
): boolean {
  if (!item) return false;
  const canonical = item._canonicalRecordId;
  if (typeof canonical === "string" && canonical.length > 0) return true;
  const registryRecordId = item.registryRecordId;
  const hasRegistryRecordId =
    typeof registryRecordId === "string" && registryRecordId.length > 0;
  const config = item.config;
  const hasConfig = config !== undefined && config !== null && config !== "";
  return hasRegistryRecordId && !hasConfig;
}

// ---------------------------------------------------------------------------
// Result shapes (the whole public output; no free text anywhere)
// ---------------------------------------------------------------------------

interface ListAgentsResult {
  status: CheckStatus;
  reason?: string;
  rows?: number;
  rowsWithoutAgentId?: number;
  stored?: Record<StoredStateClass, number>;
  notRunnable?: number;
}

interface BindingCounts {
  rows: number;
  unbound: number;
  boundOk: number;
  objectMissing: number;
  keyMismatch: number;
  digestMismatch: number;
  invalidKey: number;
  readError: number;
  notChecked: number;
}

type OrgClass = "system" | "tenant" | "unknown";

const KNOWN_STATUSES = [
  "DRAFT",
  "PENDING_APPROVAL",
  "APPROVED",
  "REJECTED",
  "DEPRECATED",
] as const;

type StatusBucket = (typeof KNOWN_STATUSES)[number] | "none" | "other";

interface StatusCounts {
  rows: number;
  bound: number;
  unbound: number;
}

interface CodeBindingResult {
  status: CheckStatus;
  reason?: string;
  totals?: BindingCounts;
  byClass?: Record<OrgClass, BindingCounts>;
  byStatus?: Partial<Record<StatusBucket, StatusCounts>>;
}

export interface PlatformCheckResult {
  version: 1;
  environment: string;
  generatedAt: string;
  overall: CheckStatus;
  reason?: string;
  checks: {
    "list-agents"?: ListAgentsResult;
    "code-binding"?: CodeBindingResult;
  };
}

const emptyCounts = (): BindingCounts => ({
  rows: 0,
  unbound: 0,
  boundOk: 0,
  objectMissing: 0,
  keyMismatch: 0,
  digestMismatch: 0,
  invalidKey: 0,
  readError: 0,
  notChecked: 0,
});

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

const SCAN_NAMES: Record<string, string> = {
  "#id": "agentId",
  "#org": "orgId",
  "#st": "state",
  "#rs": "registryStatus",
  "#cfg": "config",
  "#ck": "codeKey",
  "#cs": "codeSha256",
  "#cr": "_canonicalRecordId",
  "#rr": "registryRecordId",
};

/** Every non-pointer row of the agents table, or a fixed failure reason. */
async function scanAgentRows(
  table: string,
): Promise<{ rows: Row[] } | { reason: "scan_failed" | "scan_incomplete" }> {
  const rows: Row[] = [];
  let startKey: Record<string, unknown> | undefined;
  try {
    for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
      const res = await docClient.send(
        new ScanCommand({
          TableName: table,
          ProjectionExpression: Object.keys(SCAN_NAMES).join(", "),
          ExpressionAttributeNames: SCAN_NAMES,
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of res.Items ?? []) {
        if (!isSeedPointerRow(item)) rows.push(item as Row);
      }
      if (!res.LastEvaluatedKey) return { rows };
      startKey = res.LastEvaluatedKey;
    }
    return { reason: "scan_incomplete" };
  } catch (err) {
    // The error name goes to the log; its message may name a table or a key.
    console.error(
      JSON.stringify({
        msg: "platform_check_scan_failed",
        errorName: err instanceof Error ? err.name : "unknown",
      }),
    );
    return { reason: "scan_failed" };
  }
}

// ---------------------------------------------------------------------------
// list-agents
// ---------------------------------------------------------------------------

const hasAgentId = (r: Row): boolean =>
  typeof r.agentId === "string" && r.agentId.length > 0;

function checkListAgents(rows: Row[]): ListAgentsResult {
  const stored: Record<StoredStateClass, number> = {
    active: 0,
    inactive: 0,
    maintenance: 0,
    absent: 0,
    pending: 0,
    unmapped: 0,
  };
  let rowsWithoutAgentId = 0;
  for (const r of rows) {
    if (!hasAgentId(r)) {
      // toSchemaSafeAgentConfig drops an element with no identity to serve.
      rowsWithoutAgentId += 1;
      continue;
    }
    stored[classifyStoredAgentState(r.state)] += 1;
  }
  return {
    status: rowsWithoutAgentId === 0 ? "PASS" : "FAIL",
    rows: rows.length,
    rowsWithoutAgentId,
    stored,
    notRunnable: stored.unmapped,
  };
}

// ---------------------------------------------------------------------------
// code-binding
// ---------------------------------------------------------------------------

type Verdict =
  | "unbound"
  | "boundOk"
  | "objectMissing"
  | "keyMismatch"
  | "digestMismatch"
  | "invalidKey"
  | "readError"
  | "notChecked";

function orgClassOf(r: Row): OrgClass {
  if (typeof r.orgId !== "string" || r.orgId === "") return "unknown";
  return isSystemOrg(r.orgId) ? "system" : "tenant";
}

function statusBucketOf(r: Row): StatusBucket {
  const s = r.registryStatus;
  if (typeof s !== "string" || s === "") return "none";
  return (KNOWN_STATUSES as readonly string[]).includes(s)
    ? (s as StatusBucket)
    : "other";
}

/** `config.filename` of a row, as getAgentCode reads it. */
function filenameOf(r: Row): string | undefined {
  let config: unknown = r.config;
  if (typeof config === "string") {
    try {
      config = JSON.parse(config);
    } catch {
      return undefined; // intentional: an unparseable config has no filename
    }
  }
  if (typeof config !== "object" || config === null) return undefined;
  const filename = (config as Record<string, unknown>).filename;
  return typeof filename === "string" ? filename : undefined;
}

/** Steps of getAgentCode up to the object read; undefined means read it. */
function verdictBeforeRead(
  r: Row,
): { verdict: Verdict } | { key: string; sha: string } {
  let scopedKey: string;
  try {
    scopedKey = resolveRecordScopedAgentCodeKey(
      r.agentId as string,
      filenameOf(r),
    ).scopedKey;
  } catch (err) {
    if (err instanceof AgentCodeKeyError) return { verdict: "invalidKey" };
    throw err;
  }
  const binding = agentCodeBindingFromFields(r);
  if (!binding) return { verdict: "unbound" };
  if (binding.codeKey !== scopedKey) return { verdict: "keyMismatch" };
  return { key: scopedKey, sha: binding.codeSha256 };
}

async function readVerdict(
  bucket: string,
  key: string,
  sha: string,
): Promise<Verdict> {
  try {
    const res = await s3Client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key }),
    );
    const bytes = await res.Body?.transformToByteArray();
    return sha256Hex(bytes ?? new Uint8Array()) === sha
      ? "boundOk"
      : "digestMismatch";
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return name === "NoSuchKey" || name === "NotFound"
      ? "objectMissing"
      : "readError";
  }
}

/** Runs `fn` over `items` with at most `limit` in flight. */
async function inPool<T>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next;
      next += 1;
      await fn(items[i], i);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
}

function maxObjects(): number {
  const n = Number(process.env.PLATFORM_CHECK_MAX_OBJECTS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_OBJECTS;
}

async function checkCodeBinding(
  rows: Row[],
  bucket: string,
): Promise<CodeBindingResult> {
  const withId = rows.filter(hasAgentId);
  const verdicts: Verdict[] = new Array(withId.length);
  const toRead: Array<{ i: number; key: string; sha: string }> = [];
  withId.forEach((r, i) => {
    const pre = verdictBeforeRead(r);
    if ("verdict" in pre) verdicts[i] = pre.verdict;
    else toRead.push({ i, key: pre.key, sha: pre.sha });
  });

  const cap = maxObjects();
  const reads = toRead.slice(0, cap);
  for (const skipped of toRead.slice(cap)) verdicts[skipped.i] = "notChecked";
  await inPool(reads, READ_CONCURRENCY, async ({ i, key, sha }) => {
    verdicts[i] = await readVerdict(bucket, key, sha);
  });

  const totals = emptyCounts();
  const byClass: Record<OrgClass, BindingCounts> = {
    system: emptyCounts(),
    tenant: emptyCounts(),
    unknown: emptyCounts(),
  };
  const byStatus: Partial<Record<StatusBucket, StatusCounts>> = {};
  withId.forEach((r, i) => {
    const v = verdicts[i];
    for (const c of [totals, byClass[orgClassOf(r)]]) {
      c.rows += 1;
      c[v] += 1;
    }
    const bucketName = statusBucketOf(r);
    const s = (byStatus[bucketName] ??= { rows: 0, bound: 0, unbound: 0 });
    s.rows += 1;
    if (agentCodeBindingFromFields(r)) s.bound += 1;
    else s.unbound += 1;
  });

  // A row whose read would raise an error in getAgentCode fails the check. A
  // missing object (getAgentCode serves the placeholder) and an unbound row
  // are counted, not failed.
  const broken =
    totals.keyMismatch +
    totals.digestMismatch +
    totals.invalidKey +
    totals.readError;
  if (broken > 0) return { status: "FAIL", totals, byClass, byStatus };
  if (totals.notChecked > 0) {
    return {
      status: "ERROR",
      reason: "object_cap_reached",
      totals,
      byClass,
      byStatus,
    };
  }
  return { status: "PASS", totals, byClass, byStatus };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

const CHECKS = ["list-agents", "code-binding", "all"] as const;

function overallOf(statuses: CheckStatus[]): CheckStatus {
  if (statuses.includes("ERROR")) return "ERROR";
  if (statuses.includes("FAIL")) return "FAIL";
  return "PASS";
}

export const handler = async (event: unknown): Promise<PlatformCheckResult> => {
  const environment = process.env.ENVIRONMENT || "unknown";
  const base = {
    version: 1 as const,
    environment,
    generatedAt: new Date().toISOString(),
  };
  const fail = (reason: string): PlatformCheckResult => ({
    ...base,
    overall: "ERROR",
    reason,
    checks: {},
  });

  const requested =
    typeof event === "object" && event !== null && "check" in event
      ? (event as { check?: unknown }).check
      : undefined;
  const check = requested === undefined ? "all" : requested;
  if (
    typeof check !== "string" ||
    !(CHECKS as readonly string[]).includes(check)
  ) {
    return fail("unknown_check");
  }

  const table = process.env.AGENT_CONFIG_TABLE;
  const bucket = process.env.AGENT_BUCKET_NAME;
  const wantList = check === "all" || check === "list-agents";
  const wantCode = check === "all" || check === "code-binding";
  if (!table || (wantCode && !bucket)) return fail("not_configured");

  const scanned = await scanAgentRows(table);
  const checks: PlatformCheckResult["checks"] = {};
  if ("reason" in scanned) {
    if (wantList) {
      checks["list-agents"] = { status: "ERROR", reason: scanned.reason };
    }
    if (wantCode) {
      checks["code-binding"] = { status: "ERROR", reason: scanned.reason };
    }
  } else {
    if (wantList) checks["list-agents"] = checkListAgents(scanned.rows);
    if (wantCode) {
      checks["code-binding"] = await checkCodeBinding(
        scanned.rows,
        bucket as string,
      );
    }
  }

  const result: PlatformCheckResult = {
    ...base,
    overall: overallOf(Object.values(checks).map((c) => c.status)),
    checks,
  };
  console.log(
    JSON.stringify({
      msg: "platform_check_done",
      check,
      overall: result.overall,
    }),
  );
  return result;
};
