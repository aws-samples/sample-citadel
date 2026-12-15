/**
 * governance-ledger-writer.ts — write-once GovernanceFinding rows for human
 * approval decisions and intake privileged mutations.
 *
 * Sibling of lambda/utils/release-promotion-approval-writer.ts and mirrors the
 * row shape produced by arbiter/governance/ledger.py::_serialize_finding
 * (GovernanceFinding, arbiter/governance/models.py), so
 * governance-ui-resolver.ts's `projectFinding` and Ledger.tsx read these rows
 * unmodified:
 *
 *   - key-schema attributes in camelCase ONLY: findingId (table HASH),
 *     workflowId (workflow-index GSI HASH), timestamp (GSI RANGE, epoch
 *     seconds) — decision 2dd461f6;
 *   - dataclass fields in snake_case: decision, requesting_agent,
 *     target_agent, reason, scope_evaluated;
 *   - optional camelCase aliases emitted only when present: orgId, runId,
 *     traceId.
 *
 * Additive attributes `decided_by`, `ttl` and `details` follow the sibling TS
 * writers; projectFinding ignores unknown attributes. `details` is an optional
 * JSON string (ids and counts only, secret-looking keys and values redacted,
 * see sanitizeDetails) that is written only when the caller passes it.
 *
 * Retention is the LEDGER_RETENTION_DAYS setting (365 by default,
 * utils/ledger-retention.ts) unless the scope has a longer entry in
 * RETENTION_DAYS_BY_SCOPE; an entry can only extend the shared figure, never
 * shorten it.
 *
 * `decision` is lowercase `permit` | `deny` (the ArbitrationDecision literals
 * Ledger.tsx filters on). `orgId` is REQUIRED: an org-less row is visible to
 * admins only (listGovernanceFindings), so an approval written without it
 * would be invisible to the org that made the decision.
 *
 * FAIL-CLOSED, same standing decision as the release writers (finding
 * 23971f32): any failure throws LedgerWriteError and the caller must surface
 * it, failing the mutation. Unlike the release writers, a
 * ConditionalCheckFailedException is NOT swallowed: findingId is a fresh uuid
 * per call (a repeated approval is a new decision, not a duplicate), so a
 * collision means something is wrong.
 *
 * ORDER OF THE DECISION AND ITS ROW (CIT-698). A row written after the
 * mutation commits leaves a committed decision with no row when the ledger
 * write fails. Three shapes close that gap:
 *  - the mutation is a DynamoDB write: commitWithAuditRow sends it and the
 *    row in one TransactWriteItems call (both commit or neither does);
 *  - the mutation is not a DynamoDB write (the registry transition):
 *    utils/pending-audit.ts writes a row marked PENDING before it, so a failed
 *    ledger write stops the change, and an outcome row after it. A completed
 *    row that fails to write leaves the pending row, which names the target
 *    and the actor;
 *  - delete paths: recordDeleteAudit before the first destructive write.
 * Every LedgerWriteError raised here also emits a LedgerWriteError metric
 * (namespace Citadel/Governance, dimension Scope), which the telemetry stack
 * alarms on (docs/RUNBOOKS.md#citadel-ledger-write-error).
 */
import { randomUUID } from "crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { ledgerRetentionDays } from "./ledger-retention";
import {
  DIMENSION_SCOPE,
  METRIC_LEDGER_WRITE_ERROR,
  METRIC_NAMESPACE_GOVERNANCE,
  UNIT_COUNT,
} from "./metrics-constants";
import { redactJsonEncodedString } from "./redact-json-string";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/**
 * Per-scope retention overrides. Scopes not listed use the LEDGER_RETENTION_DAYS
 * setting; a listed scope keeps the longer of the two.
 */
const RETENTION_DAYS_BY_SCOPE: Readonly<Partial<Record<string, number>>> = {
  "app-delete": 365,
  "agent-delete": 365,
  // A policy edit changes what a human must approve; keep the record for a
  // year, like the delete scopes.
  "approval-policy-put": 365,
  "approval-policy-delete": 365,
  // Who was given which role in which organisation (CIT-568): an access
  // record, kept a year like the delete scopes.
  "user-role-assignment": 365,
};

/** Upper bound for the serialized `details` JSON string, in UTF-16 units. */
const MAX_DETAILS_CHARS = 8192;
/** Arrays longer than this are cut, with a sibling `<key>Omitted` count. */
const MAX_DETAILS_ARRAY = 50;
const MAX_DETAILS_DEPTH = 5;
const REDACTED = "[REDACTED]";

/** Object keys whose value is replaced wholesale, at any depth. */
const SECRET_KEY_RE =
  /hash|secret|token|passw(or)?d|credential|api[-_]?key|authoriz|bearer|private[-_]?key|signature/i;
/** String values that look like a digest, bearer token or JWT. */
const SECRET_VALUE_RES: readonly RegExp[] = [
  /\b[0-9a-f]{40,}\b/i,
  /\bBearer\s+\S+/i,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/,
];

/** Retention in days for a scope: the shared figure, or its longer override. */
export function retentionDaysForScope(scope: string): number {
  const shared = ledgerRetentionDays();
  return Math.max(shared, RETENTION_DAYS_BY_SCOPE[scope] ?? shared);
}

/** Ledger scopes written by this module (stored as `scope_evaluated`). */
export type AuditScope =
  | "registry-approval"
  | "app-publish-approval"
  | "workflow-publish-approval"
  | "workflow-unpublish"
  | "intake-privileged-mutation"
  | "org-enforcement-mode"
  | "org-trusted-accounts"
  | "app-delete"
  | "agent-delete"
  | "approval-policy-put"
  | "approval-policy-delete"
  | "user-role-assignment"
  | "datastore-delete-trust-refused"
  | "capability-call";

export type AuditDecision = "permit" | "deny";

export interface AuditRowInput {
  scope: AuditScope;
  decision: AuditDecision;
  requestingAgent: string;
  targetAgent: string;
  reason: string;
  /** Server-derived tenant. Required: org-less rows are admin-only. */
  orgId: string;
  /** Server-derived caller identity, never caller-supplied input. */
  decidedBy: string;
  /** Groups rows on the workflow-index GSI. Defaults to AUDIT#{scope}#{target}. */
  workflowId?: string;
  runId?: string;
  traceId?: string;
  /**
   * Optional structured context (ids and counts only). Stored as a JSON
   * string after redaction; never put key hashes or credentials here.
   */
  details?: Record<string, unknown>;
}

/** Raised when an audit row cannot be recorded. Callers must fail the mutation. */
export class LedgerWriteError extends Error {
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "LedgerWriteError";
    this.cause = cause;
  }
}

/**
 * Emits one LedgerWriteError datapoint (EMF on stdout, no PutMetricData call)
 * for a ledger failure and returns the error unchanged. Anything that is not a
 * LedgerWriteError passes through unmeasured. Never throws.
 */
function countLedgerFailure(err: unknown, scope: unknown): unknown {
  if (!(err instanceof LedgerWriteError)) return err;
  try {
    const scopeValue =
      typeof scope === "string" && scope.trim().length > 0
        ? scope.trim()
        : "unknown";
    console.log(
      JSON.stringify({
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            {
              Namespace: METRIC_NAMESPACE_GOVERNANCE,
              Dimensions: [[DIMENSION_SCOPE], []],
              Metrics: [{ Name: METRIC_LEDGER_WRITE_ERROR, Unit: UNIT_COUNT }],
            },
          ],
        },
        [DIMENSION_SCOPE]: scopeValue,
        [METRIC_LEDGER_WRITE_ERROR]: 1,
      }),
    );
  } catch (emitErr) {
    console.error("governance-ledger-writer: metric emit failed", emitErr);
  }
  return err;
}

function isBlank(value: unknown): boolean {
  return typeof value !== "string" || value.trim().length === 0;
}

function validate(input: AuditRowInput): void {
  const label = `scope=${String(input.scope)}`;
  if (isBlank(input.scope)) {
    throw new LedgerWriteError("Ledger audit row refused: scope is required");
  }
  if (input.decision !== "permit" && input.decision !== "deny") {
    throw new LedgerWriteError(
      `Ledger audit row refused (${label}): decision must be permit or deny`,
    );
  }
  for (const field of [
    "requestingAgent",
    "targetAgent",
    "reason",
    "orgId",
    "decidedBy",
  ] as const) {
    if (isBlank(input[field])) {
      throw new LedgerWriteError(
        `Ledger audit row refused (${label}): ${field} is required`,
      );
    }
  }
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null) return null;
  if (typeof value === "string") {
    if (SECRET_VALUE_RES.some((re) => re.test(value))) return REDACTED;
    // A string that holds a JSON document is unwrapped, redacted by key and
    // value, and encoded again; plain text is returned unchanged.
    return (
      redactJsonEncodedString(
        value,
        depth,
        (container, d) => sanitizeValue(container, d),
        REDACTED,
      ) ?? value
    );
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (depth >= MAX_DETAILS_DEPTH) return "[TRUNCATED]";
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_DETAILS_ARRAY)
      .map((entry) => sanitizeValue(entry, depth + 1));
  }
  if (typeof value === "object") {
    return sanitizeObject(value as Record<string, unknown>, depth + 1);
  }
  return "[UNSUPPORTED]";
}

function sanitizeObject(
  obj: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (SECRET_KEY_RE.test(key)) {
      out[key] = REDACTED;
      continue;
    }
    out[key] = sanitizeValue(value, depth);
    if (Array.isArray(value) && value.length > MAX_DETAILS_ARRAY) {
      out[`${key}Omitted`] = value.length - MAX_DETAILS_ARRAY;
    }
  }
  return out;
}

/**
 * Redacts and serializes the optional `details` object. Secret-looking keys
 * and digest/bearer/JWT-looking string values are replaced with "[REDACTED]"
 * at any depth, long arrays are cut, and a result over MAX_DETAILS_CHARS is
 * refused (never truncated, a cut JSON string would not parse).
 */
function sanitizeDetails(details: unknown, label: string): string {
  if (
    details === null ||
    typeof details !== "object" ||
    Array.isArray(details)
  ) {
    throw new LedgerWriteError(
      `Ledger audit row refused (${label}): details must be a plain object`,
    );
  }
  const json = JSON.stringify(
    sanitizeObject(details as Record<string, unknown>, 0),
  );
  if (json.length > MAX_DETAILS_CHARS) {
    throw new LedgerWriteError(
      `Ledger audit row refused (${label}): details exceed ${MAX_DETAILS_CHARS} characters`,
    );
  }
  return json;
}

interface PreparedRow {
  table: string;
  findingId: string;
  item: Record<string, unknown>;
}

/**
 * Validates `input` and builds the ledger item. Throws LedgerWriteError on a
 * refused row or a missing table; writes nothing.
 */
function prepareRow(input: AuditRowInput): PreparedRow {
  validate(input);
  const details =
    input.details === undefined
      ? undefined
      : sanitizeDetails(input.details, `scope=${input.scope}`);

  const table = process.env.GOVERNANCE_LEDGER_TABLE;
  if (!table) {
    throw new LedgerWriteError(
      `Ledger audit row not recorded (scope=${input.scope}): ` +
        "GOVERNANCE_LEDGER_TABLE is not configured",
    );
  }

  const findingId = randomUUID();
  const timestamp = Date.now() / 1000;

  const item: Record<string, unknown> = {
    findingId,
    workflowId: input.workflowId ?? `AUDIT#${input.scope}#${input.targetAgent}`,
    timestamp,
    decision: input.decision,
    requesting_agent: input.requestingAgent,
    target_agent: input.targetAgent,
    reason: input.reason,
    scope_evaluated: input.scope,
    decided_by: input.decidedBy,
    orgId: input.orgId,
    ttl: timestamp + retentionDaysForScope(input.scope) * 86400,
  };
  if (input.runId !== undefined) {
    item.runId = input.runId;
  }
  if (input.traceId !== undefined) {
    item.traceId = input.traceId;
  }
  if (details !== undefined) {
    item.details = details;
  }
  return { table, findingId, item };
}

async function putRow(input: AuditRowInput): Promise<string> {
  const { table, findingId, item } = prepareRow(input);
  try {
    await docClient.send(
      new PutCommand({
        TableName: table,
        Item: item,
        ConditionExpression: "attribute_not_exists(findingId)",
      }),
    );
  } catch (err: unknown) {
    throw new LedgerWriteError(
      `Ledger audit row not recorded (scope=${input.scope}): ` +
        (err instanceof Error ? err.message : String(err)),
      err,
    );
  }
  return findingId;
}

/**
 * Writes one write-once GovernanceFinding row. Resolves to the findingId.
 * Throws LedgerWriteError on any validation or write failure (fail-closed)
 * and counts it in the LedgerWriteError metric.
 */
export async function writeAuditRow(input: AuditRowInput): Promise<string> {
  try {
    return await putRow(input);
  } catch (err: unknown) {
    throw countLedgerFailure(err, input?.scope);
  }
}

/**
 * One item of a TransactWriteItems call that is not the ledger row: the
 * mutation the decision stands for (an Update, Put, Delete or ConditionCheck
 * in the DocumentClient shape).
 */
export type MutationItem = NonNullable<
  TransactWriteCommandInput["TransactItems"]
>[number];

/**
 * Commits a DynamoDB mutation and its ledger row in ONE TransactWriteItems
 * call, so a failed ledger write leaves the mutation uncommitted (CIT-698).
 * Resolves to the findingId.
 *
 * `mutation` is item 0 of the transaction and the ledger Put is item 1. If the
 * mutation's own condition fails the call throws an Error named
 * ConditionalCheckFailedException, which callers already handle for the plain
 * write. Every other failure (the row refused, the ledger put rejected, any
 * transaction error) throws LedgerWriteError, counts in the LedgerWriteError
 * metric, and means nothing was committed. The mutation must name a different
 * item from the ledger row (a transaction cannot touch one item twice).
 */
export async function commitWithAuditRow(
  input: AuditRowInput,
  mutation: MutationItem,
): Promise<string> {
  try {
    const { table, findingId, item } = prepareRow(input);
    try {
      await docClient.send(
        new TransactWriteCommand({
          TransactItems: [
            mutation,
            {
              Put: {
                TableName: table,
                Item: item,
                ConditionExpression: "attribute_not_exists(findingId)",
              },
            },
          ],
        }),
      );
    } catch (err: unknown) {
      const reasons = (err as { CancellationReasons?: { Code?: string }[] })
        ?.CancellationReasons;
      if (
        err instanceof Error &&
        err.name === "TransactionCanceledException" &&
        reasons?.[0]?.Code === "ConditionalCheckFailed"
      ) {
        throw Object.assign(
          new Error("The mutation's condition failed; nothing was committed"),
          { name: "ConditionalCheckFailedException", cause: err },
        );
      }
      throw new LedgerWriteError(
        `Ledger audit row and decision not committed (scope=${input.scope}): ` +
          (err instanceof Error ? err.message : String(err)),
        err,
      );
    }
    return findingId;
  } catch (err: unknown) {
    throw countLedgerFailure(err, input?.scope);
  }
}

export interface DeleteAuditInput {
  kind: "app" | "agent";
  recordId: string;
  /** Server-derived tenant of the record. */
  orgId: string;
  /** Server-derived caller identity and role, never client input. */
  actor: { sub: string; role: string };
  /** Related record ids by label, e.g. boundAgentIds, keyIds. Ids only. */
  ids?: Record<string, string[]>;
  /** Cascade summary counts by label, e.g. workflowsUnbound. Counts only. */
  cascade?: Record<string, number>;
  /** Extra human text appended to the row reason. */
  reason?: string;
  runId?: string;
  traceId?: string;
}

const DELETE_SCOPE: Readonly<Record<DeleteAuditInput["kind"], AuditScope>> = {
  app: "app-delete",
  agent: "agent-delete",
};

function validateDeleteAudit(input: DeleteAuditInput): void {
  const refuse = (what: string): never => {
    throw new LedgerWriteError(
      `Delete audit row refused (kind=${String(input.kind)}): ${what}`,
    );
  };
  if (input.kind !== "app" && input.kind !== "agent") {
    refuse("kind must be app or agent");
  }
  if (isBlank(input.recordId)) refuse("recordId is required");
  if (isBlank(input.orgId)) refuse("orgId is required");
  if (isBlank(input.actor?.sub)) refuse("actor.sub is required");
  if (isBlank(input.actor?.role)) refuse("actor.role is required");
  for (const [label, list] of Object.entries(input.ids ?? {})) {
    if (!Array.isArray(list) || list.some((id) => typeof id !== "string")) {
      refuse(`ids.${label} must be an array of strings`);
    }
  }
  for (const [label, n] of Object.entries(input.cascade ?? {})) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
      refuse(`cascade.${label} must be a non-negative integer`);
    }
  }
}

/**
 * Records that an app or agent record is about to be deleted. Delete paths
 * MUST await this BEFORE their first destructive write: it throws
 * LedgerWriteError on any validation or write failure (fail closed), and the
 * caller must then abort without deleting anything. Resolves to the findingId.
 *
 * A retry after a mid-cascade failure writes another row, so rows mean
 * "delete committed to", not "exactly once". Retention is the longer of the
 * LEDGER_RETENTION_DAYS setting and 365 days (RETENTION_DAYS_BY_SCOPE).
 */
export async function recordDeleteAudit(
  input: DeleteAuditInput,
): Promise<string> {
  try {
    validateDeleteAudit(input);
  } catch (err: unknown) {
    throw countLedgerFailure(err, DELETE_SCOPE[input?.kind] ?? "unknown");
  }
  const scope = DELETE_SCOPE[input.kind];
  const base = `Delete of ${input.kind} ${input.recordId} by ${input.actor.sub} (role: ${input.actor.role})`;
  return writeAuditRow({
    scope,
    decision: "permit",
    requestingAgent: scope,
    targetAgent: input.recordId,
    reason: isBlank(input.reason) ? base : `${base}; ${input.reason}`,
    orgId: input.orgId,
    decidedBy: input.actor.sub,
    runId: input.runId,
    traceId: input.traceId,
    details: {
      kind: input.kind,
      recordId: input.recordId,
      actor: { sub: input.actor.sub, role: input.actor.role },
      ids: input.ids ?? {},
      cascade: input.cascade ?? {},
    },
  });
}
