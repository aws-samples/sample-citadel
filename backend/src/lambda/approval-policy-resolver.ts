/**
 * approval-policy-resolver.ts — AppSync resolver for the organisation's
 * approval policies (CIT-031): `listApprovalPolicies`, `putApprovalPolicy`,
 * `deleteApprovalPolicy`.
 *
 * Policies say which tool calls need a human, are pre-approved, or are
 * refused. The worker reads the rows (arbiter/governance/approval_policy_store.py)
 * with a read-only grant; this Lambda is the only writer. See
 * docs/GOVERNANCE_POLICY_MODEL.md section 9.
 *
 * Governance controls, all server-side:
 *   * ROLE (decision d13e33a0 D4): write is ADMIN-only, read is admin or
 *     architect, both decided from `cognito:groups` alone (isAdminFromEvent /
 *     hasRoleFromEvent). An approver cannot edit the rules that bind them. The
 *     gate runs before any table or ledger call.
 *   * ORGANISATION: derived from the caller's token (extractOrgFromEvent). An
 *     `orgId` in the arguments must EQUAL it, admins included: a policy binds
 *     one tenant's tool calls and is not a platform-wide setting. Rows are
 *     keyed by the derived org, never by the argument.
 *   * SERVER-OWNED FIELDS: version, createdBy/At and updatedBy/At are set
 *     here. validateApprovalPolicyInput copies only the known body fields, so
 *     no input can set them.
 *   * VALIDATION: the same rules as the worker's parser, so a row this API
 *     accepts is a row the worker applies (utils/approval-policy-validation.ts).
 *   * OPTIMISTIC LOCK: an update names `expectedVersion`, and the write is
 *     conditioned on it. A stale version is a ConflictError.
 *   * AUDIT: one governance-ledger row per change, written BEFORE the table
 *     write and fail-closed (a LedgerWriteError aborts the change). A policy
 *     edit can loosen enforcement, so an unaudited change is the worse
 *     failure; the cost is a row that says "requested" for a write that then
 *     lost a race, and that case gets a second `deny` row saying it was not
 *     applied. Argument match VALUES are never put in the row.
 */
import { randomUUID } from "crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  extractOrgFromEvent,
  hasRoleFromEvent,
  isAdminFromEvent,
} from "../utils/auth-event";
import { writeAuditRow } from "../utils/governance-ledger-writer";
import {
  isStoredPolicyValid,
  validateApprovalPolicyInput,
  validatePolicyId,
  type ApprovalPolicyDraft,
} from "./utils/approval-policy-validation";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/**
 * Most policies the API lets one org hold. The worker's loader refuses an org
 * with more than 1000 rows (it will not truncate a rule set and risk dropping
 * a `deny`), and under `strict` that refuses every tool call. Half the hard
 * limit leaves room for concurrent creates that all passed the count.
 */
export const MAX_POLICIES_PER_ORG = 500;

const AUDIT_ACTOR = "approval-policy-admin";

type Row = Record<string, unknown>;

interface ResolverEvent {
  info?: { fieldName?: string };
  identity?: Record<string, unknown> | null;
  arguments?: Record<string, unknown>;
}

function tableName(): string {
  const name = process.env.APPROVAL_POLICIES_TABLE;
  if (!name) throw new Error("APPROVAL_POLICIES_TABLE env var is not set");
  return name;
}

function assertCanRead(event: ResolverEvent): void {
  if (isAdminFromEvent(event) || hasRoleFromEvent(event, "architect")) return;
  throw new Error("Forbidden: admin or architect required");
}

function assertCanWrite(event: ResolverEvent): void {
  if (!isAdminFromEvent(event)) {
    throw new Error("Forbidden: admin required");
  }
}

async function callerOrg(event: ResolverEvent): Promise<string> {
  const org = await extractOrgFromEvent(event);
  if (!org) {
    throw new Error(
      "ValidationError: caller organization could not be determined",
    );
  }
  return org;
}

function assertSameOrg(requested: unknown, callerOrgId: string): void {
  if (requested !== callerOrgId) {
    throw new Error(
      "UnauthorizedError: cannot manage approval policies for a different organization",
    );
  }
}

function actorOf(event: ResolverEvent): string {
  const identity = event.identity ?? {};
  const sub = identity.sub ?? identity.username;
  if (typeof sub !== "string" || sub.length === 0) {
    throw new Error(
      "UnauthorizedError: caller identity could not be determined",
    );
  }
  return sub;
}

function isConditionalFailure(err: unknown): boolean {
  return err instanceof Error && err.name === "ConditionalCheckFailedException";
}

function storedVersion(row: Row): number | null {
  return typeof row.version === "number" && Number.isInteger(row.version)
    ? row.version
    : null;
}

// ---------------------------------------------------------------------------
// Projection (stored row -> GraphQL ApprovalPolicy)
// ---------------------------------------------------------------------------

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

/**
 * Lenient on purpose: a row the worker would ignore is still returned (with
 * `valid: false`) so an admin sees it and can fix or delete it, instead of
 * the page claiming an org has no policy while a broken row sits in the
 * table. argMatch values leave as JSON strings (AWSJSON).
 */
function toApi(row: Row): Row {
  const selector = (
    row.selector && typeof row.selector === "object" ? row.selector : {}
  ) as Row;
  const argMatch = Array.isArray(selector.argMatch)
    ? (selector.argMatch as unknown[])
        .filter((m): m is Row => !!m && typeof m === "object")
        .map((m) => ({
          path: str(m.path),
          op: str(m.op),
          value: JSON.stringify(m.value ?? null),
        }))
    : [];
  return {
    orgId: str(row.orgId),
    policyId: str(row.policyId),
    version: storedVersion(row) ?? 1,
    enabled: row.enabled !== false,
    priority: typeof row.priority === "number" ? row.priority : 500,
    description: str(row.description),
    selector: {
      agentId: str(selector.agentId, "*"),
      toolName: str(selector.toolName, "*"),
      riskClass: str(selector.riskClass, "*"),
      argMatch,
    },
    action: str(row.action),
    cache: str(row.cache, "call"),
    timeoutSeconds:
      typeof row.timeoutSeconds === "number" ? row.timeoutSeconds : null,
    approverRole: str(row.approverRole, "architect"),
    createdBy: str(row.createdBy),
    createdAt: str(row.createdAt),
    updatedBy: str(row.updatedBy),
    updatedAt: str(row.updatedAt),
    valid: isStoredPolicyValid(row),
  };
}

function toItem(
  orgId: string,
  policyId: string,
  draft: ApprovalPolicyDraft,
  meta: {
    version: number;
    createdBy: string;
    createdAt: string;
    updatedBy: string;
    updatedAt: string;
  },
): Row {
  const selector: Row = {
    agentId: draft.selector.agentId,
    toolName: draft.selector.toolName,
    riskClass: draft.selector.riskClass,
  };
  if (draft.selector.argMatch.length > 0) {
    selector.argMatch = draft.selector.argMatch.map((m) => ({
      path: m.path,
      op: m.op,
      value: m.value,
    }));
  }
  const item: Row = {
    orgId,
    policyId,
    version: meta.version,
    enabled: draft.enabled,
    priority: draft.priority,
    description: draft.description,
    selector,
    action: draft.action,
    cache: draft.cache,
    approverRole: draft.approverRole,
    createdBy: meta.createdBy,
    createdAt: meta.createdAt,
    updatedBy: meta.updatedBy,
    updatedAt: meta.updatedAt,
  };
  // DynamoDB's document client rejects undefined, so an unset timeout is
  // omitted rather than stored as one.
  if (draft.timeoutSeconds !== undefined) {
    item.timeoutSeconds = draft.timeoutSeconds;
  }
  return item;
}

// ---------------------------------------------------------------------------
// Table access
// ---------------------------------------------------------------------------

async function getRow(orgId: string, policyId: string): Promise<Row | null> {
  const resp = await docClient.send(
    new GetCommand({
      TableName: tableName(),
      Key: { orgId, policyId },
      ConsistentRead: true,
    }),
  );
  return (resp.Item as Row | undefined) ?? null;
}

async function countRows(orgId: string): Promise<number> {
  let count = 0;
  let startKey: Record<string, unknown> | undefined;
  do {
    const resp = await docClient.send(
      new QueryCommand({
        TableName: tableName(),
        KeyConditionExpression: "orgId = :o",
        ExpressionAttributeValues: { ":o": orgId },
        Select: "COUNT",
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    );
    count += resp.Count ?? 0;
    startKey = resp.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  return count;
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

type Change = "created" | "updated" | "deleted";

function auditDetails(
  policyId: string,
  change: Change,
  row: Row | ApprovalPolicyDraft,
  versions: { before: number | null; after: number | null },
): Record<string, unknown> {
  const selector = (row.selector ?? {}) as Row;
  const argMatch = Array.isArray(selector.argMatch) ? selector.argMatch : [];
  const details: Record<string, unknown> = {
    policyId,
    change,
    enabled: row.enabled,
    action: row.action,
    cache: row.cache,
    approverRole: row.approverRole,
    agentId: selector.agentId,
    toolName: selector.toolName,
    riskClass: selector.riskClass,
    // The number of match entries, never their values.
    argMatchCount: argMatch.length,
  };
  if (versions.before !== null) details.versionBefore = versions.before;
  if (versions.after !== null) details.versionAfter = versions.after;
  return details;
}

function describeForReason(row: Row | ApprovalPolicyDraft): string {
  const s = (row.selector ?? {}) as Row;
  return (
    `${String(row.action)} agent=${String(s.agentId)} tool=${String(s.toolName)} ` +
    `risk=${String(s.riskClass)} enabled=${String(row.enabled)}`
  );
}

async function auditChange(args: {
  scope: "approval-policy-put" | "approval-policy-delete";
  decision: "permit" | "deny";
  orgId: string;
  actor: string;
  policyId: string;
  change: Change;
  row: Row | ApprovalPolicyDraft;
  versions: { before: number | null; after: number | null };
  note: string;
}): Promise<void> {
  await writeAuditRow({
    scope: args.scope,
    decision: args.decision,
    requestingAgent: AUDIT_ACTOR,
    targetAgent: args.policyId,
    reason:
      `approval policy ${args.policyId} ${args.change} (${args.note}) by ` +
      `${args.actor}: ${describeForReason(args.row)}`,
    orgId: args.orgId,
    decidedBy: args.actor,
    workflowId: `AUDIT#approval-policy#${args.orgId}`,
    details: auditDetails(args.policyId, args.change, args.row, args.versions),
  });
}

/**
 * Best-effort second row for a change that was audited as requested but not
 * applied. A failure here is logged, never thrown: the caller is already
 * reporting the conflict, and the first row stays in the ledger.
 */
async function auditNotApplied(
  args: Parameters<typeof auditChange>[0],
  reason: string,
): Promise<void> {
  try {
    await auditChange({
      ...args,
      decision: "deny",
      note: `not applied: ${reason}`,
    });
  } catch (err) {
    console.error(
      "approval-policy-resolver: not-applied audit row failed",
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

async function listApprovalPolicies(event: ResolverEvent): Promise<Row[]> {
  assertCanRead(event);
  const orgId = await callerOrg(event);
  assertSameOrg(event.arguments?.orgId, orgId);

  const rows: Row[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const resp = await docClient.send(
      new QueryCommand({
        TableName: tableName(),
        KeyConditionExpression: "orgId = :o",
        ExpressionAttributeValues: { ":o": orgId },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    );
    for (const item of (resp.Items ?? []) as Row[]) {
      // The key condition already scopes the query; this keeps a surprising
      // row from ever crossing an org boundary.
      if (item.orgId === orgId) rows.push(item);
    }
    startKey = resp.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);

  rows.sort((a, b) => {
    const pa = typeof a.priority === "number" ? a.priority : 500;
    const pb = typeof b.priority === "number" ? b.priority : 500;
    if (pa !== pb) return pa - pb;
    return str(a.policyId) < str(b.policyId) ? -1 : 1;
  });
  return rows.map(toApi);
}

async function putApprovalPolicy(event: ResolverEvent): Promise<Row> {
  assertCanWrite(event);
  const orgId = await callerOrg(event);
  const input = (event.arguments?.input ?? {}) as Row;
  assertSameOrg(input.orgId, orgId);
  const actor = actorOf(event);
  const draft = validateApprovalPolicyInput(input);

  const rawExpected = input.expectedVersion;
  const isUpdate = rawExpected !== undefined && rawExpected !== null;
  let expectedVersion = 0;
  if (isUpdate) {
    if (
      typeof rawExpected !== "number" ||
      !Number.isInteger(rawExpected) ||
      rawExpected < 1
    ) {
      throw new Error(
        "ValidationError: expectedVersion must be an integer >= 1",
      );
    }
    expectedVersion = rawExpected;
    if (!draft.policyId) {
      throw new Error(
        "ValidationError: policyId is required to update a policy",
      );
    }
  }

  const policyId = draft.policyId ?? `pol-${randomUUID()}`;
  const now = new Date().toISOString();
  let current: Row | null = null;

  if (isUpdate) {
    current = await getRow(orgId, policyId);
    if (!current) {
      throw new Error(
        `NotFoundError: approval policy ${policyId} does not exist`,
      );
    }
    const have = storedVersion(current) ?? 1;
    if (have !== expectedVersion) {
      throw new Error(
        `ConflictError: approval policy ${policyId} is at version ${have}, not ${expectedVersion}; reload and retry`,
      );
    }
  } else if ((await countRows(orgId)) >= MAX_POLICIES_PER_ORG) {
    throw new Error(
      `ValidationError: an organization may hold at most ${MAX_POLICIES_PER_ORG} approval policies`,
    );
  }

  const versionBefore = current ? (storedVersion(current) ?? 1) : null;
  const version = (versionBefore ?? 0) + 1;
  const item = toItem(orgId, policyId, draft, {
    version,
    createdBy: current ? str(current.createdBy, actor) : actor,
    createdAt: current ? str(current.createdAt, now) : now,
    updatedBy: actor,
    updatedAt: now,
  });

  const audit = {
    scope: "approval-policy-put" as const,
    decision: "permit" as const,
    orgId,
    actor,
    policyId,
    change: (current ? "updated" : "created") as Change,
    row: draft,
    versions: { before: versionBefore, after: version },
    note: "requested",
  };
  // Audit first, fail closed: a LedgerWriteError aborts the change.
  await auditChange(audit);

  const condition = !current
    ? { ConditionExpression: "attribute_not_exists(policyId)" }
    : storedVersion(current) === null
      ? {
          ConditionExpression:
            "attribute_exists(policyId) AND attribute_not_exists(version)",
        }
      : {
          ConditionExpression: "attribute_exists(policyId) AND version = :ev",
          ExpressionAttributeValues: { ":ev": expectedVersion },
        };
  try {
    await docClient.send(
      new PutCommand({ TableName: tableName(), Item: item, ...condition }),
    );
  } catch (err) {
    if (isConditionalFailure(err)) {
      await auditNotApplied(
        audit,
        current ? "version changed concurrently" : "policy id already exists",
      );
      throw new Error(
        current
          ? `ConflictError: approval policy ${policyId} changed since version ${expectedVersion}; reload and retry`
          : `ConflictError: approval policy ${policyId} already exists`,
      );
    }
    throw err;
  }
  return toApi(item);
}

async function deleteApprovalPolicy(event: ResolverEvent): Promise<Row> {
  assertCanWrite(event);
  const orgId = await callerOrg(event);
  assertSameOrg(event.arguments?.orgId, orgId);
  const actor = actorOf(event);
  const policyId = validatePolicyId(event.arguments?.policyId);

  const current = await getRow(orgId, policyId);
  // Nothing to remove and nothing changed, so nothing to audit: deleting an
  // absent policy is idempotent.
  if (!current) return { orgId, policyId, deleted: false };

  const audit = {
    scope: "approval-policy-delete" as const,
    decision: "permit" as const,
    orgId,
    actor,
    policyId,
    change: "deleted" as Change,
    row: current,
    versions: { before: storedVersion(current) ?? 1, after: null },
    note: "requested",
  };
  await auditChange(audit);

  try {
    await docClient.send(
      new DeleteCommand({
        TableName: tableName(),
        Key: { orgId, policyId },
        ConditionExpression: "attribute_exists(policyId)",
      }),
    );
  } catch (err) {
    if (isConditionalFailure(err)) {
      await auditNotApplied(audit, "policy was already gone");
      return { orgId, policyId, deleted: false };
    }
    throw err;
  }
  return { orgId, policyId, deleted: true };
}

export const handler = async (event: ResolverEvent): Promise<unknown> => {
  const fieldName = event?.info?.fieldName;
  switch (fieldName) {
    case "listApprovalPolicies":
      return listApprovalPolicies(event);
    case "putApprovalPolicy":
      return putApprovalPolicy(event);
    case "deleteApprovalPolicy":
      return deleteApprovalPolicy(event);
    default:
      throw new Error(`Unsupported field: ${fieldName}`);
  }
};
