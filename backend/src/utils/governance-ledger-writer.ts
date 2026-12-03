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
 * Additive attributes `decided_by` and `ttl` follow the sibling TS writers;
 * projectFinding ignores unknown attributes.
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
 */
import { randomUUID } from "crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const TTL_DAYS = 90; // Same default retention as the sibling writers.

/** Ledger scopes written by this module (stored as `scope_evaluated`). */
export type AuditScope =
  | "registry-approval"
  | "app-publish-approval"
  | "workflow-publish-approval"
  | "workflow-unpublish"
  | "intake-privileged-mutation"
  | "org-enforcement-mode";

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

/**
 * Writes one write-once GovernanceFinding row. Resolves to the findingId.
 * Throws LedgerWriteError on any validation or write failure (fail-closed).
 */
export async function writeAuditRow(input: AuditRowInput): Promise<string> {
  validate(input);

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
    ttl: timestamp + TTL_DAYS * 86400,
  };
  if (input.runId !== undefined) {
    item.runId = input.runId;
  }
  if (input.traceId !== undefined) {
    item.traceId = input.traceId;
  }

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
