import { deriveRoles } from "../utils/auth-event";
/**
 * ExecutionSpecification resolver.
 *
 * Implements the create/submit/approve/reject/revise mutations and the
 * get/list queries against the citadel-execution-specifications-{env} table.
 *
 * Lifecycle transitions are validated through LifecycleManager with
 * EXECSPEC_TRANSITIONS — see backend/src/adapters/lifecycle.ts:
 *   DRAFT          -> PENDING_REVIEW | REJECTED
 *   PENDING_REVIEW -> APPROVED | REJECTED
 *   APPROVED       -> (terminal)
 *   REJECTED       -> DRAFT
 *
 * Permission model (auth.ts):
 *   - spec:approve → architect only. Gates create/submit/approve/reject/revise.
 *   - project:read → architect, project_manager, developer. Gates get/list.
 *
 * narrativeS3Uri allowlist (QT2A-9 / QT2B-6): pinned via a single
 * module-level regex. Any URI outside the citadel-governance-transcripts
 * bucket or outside the /projects/{projectId}/ prefix is rejected BEFORE
 * any DDB write.
 *
 * Optimistic concurrency: every mutating write asserts the current DDB
 * version with a ConditionExpression on the `version` attribute, so a
 * concurrent update races to a ConditionalCheckFailedException rather
 * than silent data loss — the invariant required by QT3-2 parity.
 *
 * rejectExecutionSpecification implements audit-before-auth per QT3-3,
 * matching the reopen pattern. Since this story does not
 * provision a dedicated audit table, the audit trail is written to
 * CloudWatch via structured console.log lines (phase='audit' → PENDING,
 * phase='audit-outcome' → ALLOWED | DENIED). Both auth-allowed and
 * auth-denied branches emit governance.specification.rejected so that
 * downstream alerting on denied attempts works identically to.
 *
 * ## Per-operation disposition (finding 2c262386)
 *
 * DEFECT: every op below gated only on hasPermission('spec:approve') and
 * trusted the client-supplied/fetched projectId with NO project-to-
 * organization reconciliation — an architect in org A could approve or
 * rewrite org B's governance execution spec by specId. FIX:
 * `assertProjectOrgAccess` (backend/src/utils/project-org-access.ts, the
 * SAME shared helper landed for adr-resolver in finding 677c1a6c / PR 142,
 * reused verbatim) is threaded through every exported function as an
 * OPTIONAL trailing `event` parameter — additive to hasPermission, never a
 * replacement. `handler` always supplies `event`.
 *
 *  - createExecutionSpecification — GATED. hasPermission('spec:approve')
 *                       unchanged; org check on input.projectId runs
 *                       immediately after and BEFORE the PutCommand.
 *  - submitExecutionSpecification — GATED. Fetch-then-verify: specId is
 *                       the only client-supplied key; the fetched spec's
 *                       projectId is org-checked AFTER the fetch and
 *                       BEFORE the transition-validating UpdateCommand.
 *  - approveExecutionSpecification — GATED (sharpest op — approval changes
 *                       a governance decision's state). Fetch-then-verify,
 *                       same ordering as submit; org check runs BEFORE the
 *                       UpdateCommand AND before the
 *                       governance.specification.approved emission.
 *  - rejectExecutionSpecification — GATED, but placed to PRESERVE the
 *                       existing audit-before-auth ordering: the module's
 *                       own pre-auth audit console.log line and the
 *                       governance.specification.rejected emission (which
 *                       must fire for every attempt, matching adr-
 *                       resolver's reopenADR "audit row exists ∀
 *                       invocation" intent) still run first. The org check
 *                       is inserted AFTER the permission check (step 4)
 *                       and AFTER the emit (step 6), but BEFORE the
 *                       terminal UpdateCommand that flips the spec to
 *                       REJECTED — so a cross-org caller is audited and
 *                       denied loudly, but never gets the write.
 *  - reviseExecutionSpecification — GATED. Fetch-then-verify; org check
 *                       runs BEFORE the UpdateCommand that rewrites
 *                       structuredPayload/narrativeS3Uri.
 *  - getExecutionSpecification — GATED. Fetch-then-verify: the row is read
 *                       from DynamoDB but the org check runs BEFORE the
 *                       spec is returned to the caller.
 *  - listExecutionSpecifications — GATED. org check on the client-supplied
 *                       projectId runs BEFORE the QueryCommand, so a
 *                       cross-org caller never triggers a read of another
 *                       tenant's execution-spec rows at all.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { v4 as uuidv4 } from "uuid";
import { LifecycleManager, EXECSPEC_TRANSITIONS } from "../adapters/lifecycle";
import { emitGovernanceEvent } from "../utils/notifier-base";
import { hasPermission } from "../utils/auth";
import { assertProjectOrgAccess } from "../utils/project-org-access";
import { enforceSeparationOfDuties } from "../utils/separation-of-duties";
import type {
  AuthContext,
  ExecutionSpecification,
  ExecutionSpecificationInput,
  ReviseExecutionSpecificationInput,
  SpecStatusLiteral,
  GovernanceEventIdentity,
  GovernanceResolverEvent,
} from "../types";

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);
const EXECUTION_SPECS_TABLE = process.env.EXECUTION_SPECS_TABLE!;
const execSpecLifecycle = new LifecycleManager(EXECSPEC_TRANSITIONS);

/**
 * Narrative URI allowlist regex (QT2A-9 / QT2B-6).
 *
 * Shape: s3://citadel-governance-transcripts-{env}-{account}-{region}/projects/{projectId}/...
 * where:
 *   - env / region:  [a-z0-9-]+
 *   - account:       [0-9]+  (not strictly 12 digits — the matching regex
 *                             only needs a boundary, not full AWS account
 *                             validation, and tests generate arbitrary
 *                             lengths)
 *   - projectId:     [a-zA-Z0-9-]+
 * The bucket-name portion `[a-z0-9-]+` is coalesced with the account
 * `[0-9]+` section via explicit hyphen separators. Anchors are tight
 * (^ and .* at tail) so a URI containing the allowlisted prefix as a
 * substring but with a different bucket-root does NOT pass.
 */
export const NARRATIVE_URI_ALLOWLIST =
  /^s3:\/\/citadel-governance-transcripts-[a-z0-9-]+-[0-9]+-[a-z0-9-]+\/projects\/[a-zA-Z0-9-]+\/.*/;

export function isNarrativeUriAllowed(uri: unknown): boolean {
  return typeof uri === "string" && NARRATIVE_URI_ALLOWLIST.test(uri);
}

/** Merged view of every argument this resolver's fields receive. */
interface ExecSpecResolverArguments {
  input: ExecutionSpecificationInput & ReviseExecutionSpecificationInput;
  specId: string;
  reason: string;
  projectId: string;
}

type ExecSpecResolverEvent = GovernanceResolverEvent<ExecSpecResolverArguments>;

function authContextFromEvent(event: ExecSpecResolverEvent): AuthContext {
  const identity: GovernanceEventIdentity = event?.identity || {};
  return {
    userId: identity.sub || identity.username || "anonymous",
    username: identity.username,
    groups: identity["cognito:groups"] || [],
    roles: deriveRoles(event),
  };
}

/**
 * Truncate long string values in event.arguments so that error logs cannot
 * be weaponised to exfiltrate long payloads. Non-string values pass through.
 */
function sanitizeForLog(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    out[k] =
      typeof v === "string" && v.length > 200 ? v.slice(0, 200) + "…" : v;
  }
  return out;
}

function requireSpecApprovePermission(
  authContext: AuthContext,
  action: string,
): void {
  if (!hasPermission(authContext, "spec:approve")) {
    throw new Error(
      `UnauthorizedError: spec:approve permission required to ${action}`,
    );
  }
}

function validateNarrativeUri(uri: unknown): void {
  if (!isNarrativeUriAllowed(uri)) {
    throw new Error("ValidationError: narrativeS3Uri does not match allowlist");
  }
}

export async function createExecutionSpecification(
  input: ExecutionSpecificationInput,
  authContext: AuthContext,
  event?: unknown,
): Promise<ExecutionSpecification> {
  requireSpecApprovePermission(authContext, "create execution specifications");

  if (!input.projectId) {
    throw new Error("ValidationError: projectId is required");
  }
  if (event !== undefined) {
    await assertProjectOrgAccess(input.projectId, event, "write");
  }
  if (!Array.isArray(input.sourceAdrIds) || input.sourceAdrIds.length === 0) {
    throw new Error("ValidationError: sourceAdrIds must be a non-empty array");
  }
  if (typeof input.structuredPayload !== "string" || !input.structuredPayload) {
    throw new Error("ValidationError: structuredPayload is required");
  }
  validateNarrativeUri(input.narrativeS3Uri);

  const spec: ExecutionSpecification = {
    specId: uuidv4(),
    projectId: input.projectId,
    sourceAdrIds: input.sourceAdrIds,
    structuredPayload: input.structuredPayload,
    narrativeS3Uri: input.narrativeS3Uri,
    status: "DRAFT",
    version: 1,
    createdAt: new Date().toISOString(),
    createdBy: authContext.userId,
  };

  await docClient.send(
    new PutCommand({
      TableName: EXECUTION_SPECS_TABLE,
      Item: spec,
      ConditionExpression: "attribute_not_exists(specId)",
    }),
  );
  return spec;
}

export async function getExecutionSpecification(
  specId: string,
  event?: unknown,
): Promise<ExecutionSpecification | null> {
  const res = await docClient.send(
    new GetCommand({ TableName: EXECUTION_SPECS_TABLE, Key: { specId } }),
  );
  const spec = (res.Item as ExecutionSpecification | undefined) ?? null;
  if (spec && event !== undefined) {
    await assertProjectOrgAccess(spec.projectId, event, "content-read");
  }
  return spec;
}

export async function listExecutionSpecifications(
  projectId: string,
  event?: unknown,
): Promise<ExecutionSpecification[]> {
  if (event !== undefined) {
    await assertProjectOrgAccess(projectId, event, "content-read");
  }
  const res = await docClient.send(
    new QueryCommand({
      TableName: EXECUTION_SPECS_TABLE,
      IndexName: "project-index",
      KeyConditionExpression: "projectId = :pid",
      ExpressionAttributeValues: { ":pid": projectId },
    }),
  );
  return (res.Items as ExecutionSpecification[] | undefined) ?? [];
}

async function updateStatus(
  specId: string,
  currentVersion: number,
  currentStatus: SpecStatusLiteral,
  nextStatus: SpecStatusLiteral,
  extraSet: Record<string, unknown> = {},
): Promise<ExecutionSpecification> {
  // Build SET expression dynamically so the caller can stamp
  // submittedAt/approvedAt/rejectedAt/etc. without repeating the
  // ConditionExpression boilerplate.
  const setParts: string[] = ["#status = :newStatus", "#version = :newVersion"];
  const exprNames: Record<string, string> = {
    "#status": "status",
    "#version": "version",
  };
  const exprValues: Record<string, unknown> = {
    ":newStatus": nextStatus,
    ":newVersion": currentVersion + 1,
    ":currentVersion": currentVersion,
    ":currentStatus": currentStatus,
  };
  for (const [k, v] of Object.entries(extraSet)) {
    const nameKey = `#${k}`;
    const valueKey = `:${k}`;
    exprNames[nameKey] = k;
    exprValues[valueKey] = v;
    setParts.push(`${nameKey} = ${valueKey}`);
  }
  const res = await docClient.send(
    new UpdateCommand({
      TableName: EXECUTION_SPECS_TABLE,
      Key: { specId },
      UpdateExpression: "SET " + setParts.join(", "),
      ConditionExpression:
        "#version = :currentVersion AND #status = :currentStatus",
      ExpressionAttributeNames: exprNames,
      ExpressionAttributeValues: exprValues,
      ReturnValues: "ALL_NEW",
    }),
  );
  return res.Attributes as ExecutionSpecification;
}

export async function submitExecutionSpecification(
  specId: string,
  authContext: AuthContext,
  event?: unknown,
): Promise<ExecutionSpecification> {
  requireSpecApprovePermission(authContext, "submit execution specifications");
  const spec = await getExecutionSpecification(specId);
  if (!spec) throw new Error(`ExecutionSpecification not found: ${specId}`);
  if (event !== undefined) {
    await assertProjectOrgAccess(spec.projectId, event, "write");
  }
  execSpecLifecycle.validateTransition(spec.status, "PENDING_REVIEW");
  return updateStatus(specId, spec.version, spec.status, "PENDING_REVIEW", {
    submittedAt: new Date().toISOString(),
    // CIT-818: recorded so the approver check can refuse the submitter.
    submittedBy: authContext.userId,
  });
}

export async function approveExecutionSpecification(
  specId: string,
  authContext: AuthContext,
  event?: unknown,
): Promise<ExecutionSpecification> {
  // Permission check FIRST — no DDB access, no event, before any state work.
  requireSpecApprovePermission(authContext, "approve execution specifications");
  const spec = await getExecutionSpecification(specId);
  if (!spec) throw new Error(`ExecutionSpecification not found: ${specId}`);
  // Fetch-then-verify: specId is the only client-supplied key, so the org
  // check runs on the FETCHED spec's projectId, after the fetch and BEFORE
  // the UpdateCommand / governance event below — this is the sharpest op
  // in the module (approval changes a governance decision's state), so
  // nothing state-changing may happen before this gate passes.
  if (event !== undefined) {
    await assertProjectOrgAccess(spec.projectId, event, "write");
  }
  // Strict: an APPROVED spec must not be approved again (that would rewrite
  // approvedAt/approvedBy and re-emit the approval event).
  execSpecLifecycle.validateStrictTransition(spec.status, "APPROVED");
  // CIT-697: the requester of a specification may not approve it. CIT-818: nor
  // may anyone who revised it (a revise rewrites the content) or submitted it.
  // Staged by /citadel/governance/separation-of-duties/<env>; strict refuses
  // here, before any write or event. A row written before CIT-818 has neither
  // attribute and is checked against createdBy alone.
  await enforceSeparationOfDuties({
    path: "execution_spec",
    requesterId: spec.createdBy,
    contributorIds: [
      spec.submittedBy,
      ...(Array.isArray(spec.revisedBy) ? spec.revisedBy : []),
    ],
    approverId: authContext.userId,
    resourceId: spec.specId,
  });
  const now = new Date().toISOString();
  const updated = await updateStatus(
    specId,
    spec.version,
    spec.status,
    "APPROVED",
    {
      approvedAt: now,
      approvedBy: authContext.userId,
    },
  );
  await emitGovernanceEvent("governance.specification.approved", {
    projectId: updated.projectId,
    specId: updated.specId,
    approvedBy: authContext.userId,
    version: updated.version,
  });
  return updated;
}

/**
 * Reject an execution specification with AUDIT-BEFORE-AUTH ordering per QT3-3.
 *
 * Flow:
 *   1. Pre-audit input validation (reason must be non-empty string). Malformed
 *      inputs bypass audit — they represent caller bugs, not user actions
 *      that need non-repudiation.
 *   2. Lookup the spec (projectId stamped onto the audit log even if denied).
 *   3. Structured console.log { phase:'audit', attemptId, specId, attemptedBy,
 *      reason, authResult:'PENDING' } BEFORE the permission check.
 *   4. Permission check.
 *   5. Structured console.log { phase:'audit-outcome', attemptId, authResult:
 *      'ALLOWED' | 'DENIED' } AFTER the check.
 *   6. Emit governance.specification.rejected regardless of outcome so
 *      downstream monitoring on denied attempts works.
 *   6b. Org-reconciliation gate (finding 2c262386): evaluated before the
 *      audit-outcome line and the emit so both carry the real decision
 *      (authResult DENIED for a cross-org caller), but any denial is thrown
 *      only after the emit and BEFORE the terminal UpdateCommand in step 8.
 *      A cross-org caller is audited and denied, but the spec's state is
 *      never mutated.
 *   7. If DENIED → throw UnauthorizedError (audit trail already durable).
 *   8. If ALLOWED → LifecycleManager.validateTransition then DDB update.
 *      A lifecycle-validation failure at this point leaves the audit lines
 *      intact and ALLOWED (auth WAS allowed; only the transition failed).
 */
export async function rejectExecutionSpecification(
  specId: string,
  reason: string,
  authContext: AuthContext,
  event?: unknown,
): Promise<ExecutionSpecification> {
  // Step 1: pre-audit input validation.
  if (typeof reason !== "string" || !reason) {
    throw new Error("ValidationError: reason must be a non-empty string");
  }

  // Step 2: load spec (but do not fail yet — audit the attempt first if
  // missing). If absent, projectId defaults to '' so the audit trail still
  // records who/when.
  const spec = await getExecutionSpecification(specId);
  const projectId = spec?.projectId ?? "";

  // Step 3: pre-auth audit line.
  const attemptId = uuidv4();
  const attemptedAt = new Date().toISOString();
  console.log({
    phase: "audit",
    attemptId,
    specId,
    projectId,
    attemptedBy: authContext.userId,
    attemptedAt,
    reason,
    authResult: "PENDING",
  });

  // Step 4: permission check.
  const authorised = hasPermission(authContext, "spec:approve");

  // Step 4b: org-reconciliation check (finding 2c262386), evaluated BEFORE the
  // audit-outcome line and the event so both record the real decision: a
  // caller who holds spec:approve but belongs to another org is DENIED. The
  // failure is held and re-thrown at step 8b, so the throw order is unchanged.
  let orgAccessError: unknown;
  if (spec && event !== undefined) {
    try {
      await assertProjectOrgAccess(spec.projectId, event, "write");
    } catch (err) {
      orgAccessError = err;
    }
  }
  const allowed = authorised && !!spec && orgAccessError === undefined;
  const authResult = allowed ? "ALLOWED" : "DENIED";

  // Step 5: post-auth audit-outcome line.
  console.log({
    phase: "audit-outcome",
    attemptId,
    specId,
    attemptedBy: authContext.userId,
    authResult,
  });

  // Step 6: emit rejection event regardless of outcome, carrying the decision
  // so consumers can tell a refused attempt from a completed rejection.
  await emitGovernanceEvent("governance.specification.rejected", {
    projectId,
    specId,
    reason,
    rejectedBy: authContext.userId,
    attemptId,
    authResult,
  });

  // Step 7: deny-path throws AFTER audit + emit.
  if (!authorised) {
    throw new Error(
      "UnauthorizedError: spec:approve permission required to reject execution specifications",
    );
  }

  // Step 8: spec must exist for the allowed path.
  if (!spec) {
    throw new Error(`ExecutionSpecification not found: ${specId}`);
  }

  // Step 8b: org-reconciliation gate (finding 2c262386). Placed AFTER the
  // audit-before-auth sequence (steps 3-6) so the audit trail and the
  // governance.specification.rejected emit still fire for every attempt,
  // matching the existing invariant — but BEFORE the terminal
  // UpdateCommand below, so a cross-org caller's REJECTED write never
  // lands even if they somehow pass the spec:approve permission check.
  if (orgAccessError !== undefined) {
    throw orgAccessError;
  }

  execSpecLifecycle.validateTransition(spec.status, "REJECTED");

  return updateStatus(specId, spec.version, spec.status, "REJECTED", {
    rejectedAt: attemptedAt,
    rejectedBy: authContext.userId,
    rejectionReason: reason,
  });
}

export async function reviseExecutionSpecification(
  specId: string,
  input: ReviseExecutionSpecificationInput,
  authContext: AuthContext,
  event?: unknown,
): Promise<ExecutionSpecification> {
  requireSpecApprovePermission(authContext, "revise execution specifications");
  if (typeof input.structuredPayload !== "string" || !input.structuredPayload) {
    throw new Error("ValidationError: structuredPayload is required");
  }
  validateNarrativeUri(input.narrativeS3Uri);

  const spec = await getExecutionSpecification(specId);
  if (!spec) throw new Error(`ExecutionSpecification not found: ${specId}`);
  if (event !== undefined) {
    await assertProjectOrgAccess(spec.projectId, event, "write");
  }
  execSpecLifecycle.validateTransition(spec.status, "DRAFT");

  // CIT-818: every identity that rewrote the content, kept once and in order.
  const earlier = Array.isArray(spec.revisedBy) ? spec.revisedBy : [];
  const revisedBy = earlier.includes(authContext.userId)
    ? earlier
    : [...earlier, authContext.userId];

  return updateStatus(specId, spec.version, spec.status, "DRAFT", {
    structuredPayload: input.structuredPayload,
    narrativeS3Uri: input.narrativeS3Uri,
    revisedBy,
  });
}

export const handler = async (
  event: ExecSpecResolverEvent,
): Promise<unknown> => {
  const fieldName = event?.info?.fieldName;
  const authContext = authContextFromEvent(event);
  try {
    switch (fieldName) {
      case "createExecutionSpecification":
        return await createExecutionSpecification(
          event.arguments.input as ExecutionSpecificationInput,
          authContext,
          event,
        );
      case "submitExecutionSpecification":
        return await submitExecutionSpecification(
          event.arguments.specId,
          authContext,
          event,
        );
      case "approveExecutionSpecification":
        return await approveExecutionSpecification(
          event.arguments.specId,
          authContext,
          event,
        );
      case "rejectExecutionSpecification":
        return await rejectExecutionSpecification(
          event.arguments.specId,
          event.arguments.reason,
          authContext,
          event,
        );
      case "reviseExecutionSpecification":
        return await reviseExecutionSpecification(
          event.arguments.specId,
          event.arguments.input as ReviseExecutionSpecificationInput,
          authContext,
          event,
        );
      case "getExecutionSpecification":
        return await getExecutionSpecification(event.arguments.specId, event);
      case "listExecutionSpecifications":
        return await listExecutionSpecifications(
          event.arguments.projectId,
          event,
        );
      default:
        throw new Error(`Unsupported field: ${fieldName}`);
    }
  } catch (err: unknown) {
    console.error("execspec-resolver error", {
      fieldName,
      message: err instanceof Error ? err.message : undefined,
      args: sanitizeForLog(event?.arguments),
    });
    throw err;
  }
};
