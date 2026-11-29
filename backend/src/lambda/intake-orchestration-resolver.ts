/**
 * Intake post-fabrication orchestration resolver.
 *
 * Backs the 4 IAM-only AppSync mutations the intake AgentCore runtime calls
 * over SigV4 after a fabrication completes:
 *
 *   intakeActivateProjectAgents(sessionId)                    → activate fabricated agents
 *   intakeCreateApp(sessionId, name, description)             → create the Agent App
 *   intakeCreateBlueprint(sessionId, name, definition)        → create + publish a blueprint
 *   intakeImportBlueprintToApp(sessionId, blueprintId, appId) → import it as an in-app DRAFT workflow
 *
 * This module is a THIN boundary: identity guard, input validation, and
 * server-side org/project derivation only. All substantive governance is
 * delegated to the existing resolver cores (activateProjectAgents, createApp,
 * createWorkflow/publishWorkflow/importBlueprint) so no invariant is
 * re-implemented here.
 *
 * Security model:
 *  - The schema declares the 4 fields `@aws_iam` ONLY; this handler adds a
 *    defence-in-depth identity check so even a misconfigured directive change
 *    cannot leak them to user-pool callers.
 *  - `extractOrgFromEvent` returns null for IAM identities, which makes the
 *    delegated cores' own org guards no-ops. Scoping is therefore enforced
 *    HERE: orgId/sourceProjectId are derived server-side from the session's
 *    conversations→project linkage and never read from client arguments, and
 *    cross-org app/blueprint access is rejected before delegation. When the
 *    linked project row is org-less (project-resolver writes `organization:
 *    userOrganization || undefined`), the org falls back to the project
 *    owner's UserOrgMembership row (the authoritative user↔org link,
 *    decision 00d40a31 — never the Cognito attribute); if neither resolves,
 *    `OrgUnresolvedError` is thrown (fail-closed — see resolveOrgId).
 *  - Logging is restricted to identifiers (field, correlationId, ids) — no
 *    argument payloads are ever logged, so credentials cannot leak by
 *    construction.
 */
import type { AppSyncResolverEvent } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  DeleteCommand,
  GetCommand,
  QueryCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { getUserId } from "../utils/appsync";
import { CrossOrgAccessError, OrgUnresolvedError } from "../utils/auth-event";
import { lookupOwnerOrganization } from "../utils/org-membership";
import { writeAuditRow } from "../utils/governance-ledger-writer";
import { ValidationError, sanitizeString } from "../utils/validation";
import {
  activateProjectAgents,
  type ActivateAgentsResult,
} from "./agent-config-resolver";
import {
  createApp,
  ensureAppAgentBindings,
  findAppBySourceProjectId,
} from "./registry-agent-record-resolver";
import {
  createWorkflow,
  publishWorkflow,
  importBlueprint,
} from "./workflow-resolver";
import {
  ensureAgentConfigRows,
  extractAgentIdsFromDefinition,
} from "./ensure-agent-config-rows";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// Env is read lazily (not at module load) so the values reflect the runtime
// environment at call time and the module can be imported in tests before
// the env is prepared.
function projectsTable(): string {
  return process.env.PROJECTS_TABLE ?? "";
}
function conversationsTable(): string {
  return process.env.CONVERSATIONS_TABLE ?? "";
}
function appsTable(): string {
  return process.env.APPS_TABLE ?? "";
}
function workflowsTable(): string {
  return process.env.WORKFLOWS_TABLE ?? "";
}

/** Merged view of the arguments the 4 intake fields receive. */
interface IntakeOrchestrationArguments {
  sessionId?: unknown;
  name?: unknown;
  description?: unknown;
  definition?: unknown;
  blueprintId?: unknown;
  appId?: unknown;
}

type IntakeOrchestrationEvent =
  AppSyncResolverEvent<IntakeOrchestrationArguments>;

/** ActivateAgentsResult extended with the explicit zero-activated signal. */
interface IntakeActivateAgentsResult extends ActivateAgentsResult {
  matchedBy: "sessionId" | "projectId" | null;
}

interface IntakeBlueprintResult {
  ok: boolean;
  blueprintId: string | null;
  status: "PUBLISHED" | "AGENTS_SYNCING" | "VALIDATION_FAILED";
  nodeCount: number | null;
  missing: string[];
  errors: string[];
}

/**
 * Defence-in-depth IAM identity check (mirrors the publishGovernanceFinding
 * guard). An IAM-authed AppSync invocation surfaces `accountId` and lacks the
 * Cognito/OIDC `sub`/`claims` shape; anything else is rejected even though
 * the `@aws_iam`-only directive should already have kept it out.
 */
function isIamIdentity(identity: unknown): boolean {
  if (!identity || typeof identity !== "object") return false;
  const id = identity as Record<string, unknown>;
  if (id.claims !== undefined) return false;
  if (typeof id.sub === "string") return false;
  return typeof id.accountId === "string" && id.accountId.length > 0;
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(
      `${field} is required and must be a non-empty string`,
      field,
    );
  }
  if (value.length > 256) {
    throw new ValidationError(`${field} must be at most 256 characters`, field);
  }
  return value.trim();
}

/**
 * AWSJSON normalization (RESOLVER_GUIDE §7): AppSync delivers AWSJSON as a
 * parsed object; strings pass through unchanged so they are never
 * double-encoded.
 */
function toJsonString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

interface SessionContext {
  sessionId: string;
  /** Conversations-linked project id; falls back to the sessionId itself. */
  projectId: string;
  /** projects[projectId].organization — null when the attribute is absent. */
  orgId: string | null;
  /** projects[projectId].name — null when the project row is absent. */
  projectName: string | null;
  /** projects[projectId].owner — null when absent; drives the org fallback. */
  owner: string | null;
  /**
   * Server-minted correlation id CARRIED from the linked conversation row
   * (Pass 1, decision f1cbd5ef). This resolver is NOT one of the 4
   * server-mint entry points — the chat entry point (conversation-resolver
   * sendMessage) already minted and stamped `runId` on the conversation
   * row this session links to; this field only ever CARRIES that value
   * through for log correlation, never mints one. Null when the row
   * predates runId or no linked row was found.
   */
  runId: string | null;
}

/**
 * Finds the conversations row carrying `id = sessionId` and returns its
 * projectId (and, additively, its runId when the row carries one — Pass 1,
 * decision f1cbd5ef; this resolver only ever CARRIES a runId already
 * minted at the chat entry point, never mints its own). The table is keyed
 * PK=projectId/SK=timestamp with no GSI on `id` (backend-stack.ts
 * ConversationsTable), so a Query cannot target the session id — a
 * filtered Scan is the only correct read. Scan `Limit` caps items
 * EVALUATED (pre-filter), so a single page routinely misses the row once
 * the table grows: follow LastEvaluatedKey to exhaustion, returning as
 * soon as the linked row is found.
 */
async function findLinkedProjectId(
  sessionId: string,
): Promise<{ projectId: string; runId: string | null } | null> {
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(
      new ScanCommand({
        TableName: conversationsTable(),
        FilterExpression: "#cid = :cid",
        ExpressionAttributeNames: { "#cid": "id" },
        ExpressionAttributeValues: { ":cid": sessionId },
        ProjectionExpression: "projectId, runId",
        ...(exclusiveStartKey && { ExclusiveStartKey: exclusiveStartKey }),
      }),
    );
    const linked = page.Items?.find(
      (item) => typeof item.projectId === "string",
    );
    if (linked) {
      return {
        projectId: linked.projectId as string,
        runId:
          typeof linked.runId === "string" && linked.runId.length > 0
            ? linked.runId
            : null,
      };
    }
    exclusiveStartKey = page.LastEvaluatedKey as
      Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  return null;
}

/**
 * Server-side session→project→org derivation. Mirrors the intake runtime's
 * own linkage (state.py `_update_project_status`): conversations rows carry
 * `id` (the session id) + `projectId`; when no row links the session, the
 * projectId falls back to the sessionId. The org comes from the project
 * record's `organization` attribute (project-resolver `createProject`).
 */
async function deriveSessionContext(
  sessionId: string,
): Promise<SessionContext> {
  const linked = await findLinkedProjectId(sessionId);
  const projectId = linked?.projectId ?? sessionId;
  const runId = linked?.runId ?? null;

  const project = await docClient.send(
    new GetCommand({ TableName: projectsTable(), Key: { id: projectId } }),
  );
  const orgId =
    typeof project.Item?.organization === "string" &&
    project.Item.organization.length > 0
      ? (project.Item.organization as string)
      : null;
  const projectName =
    typeof project.Item?.name === "string"
      ? (project.Item.name as string)
      : null;
  const owner =
    typeof project.Item?.owner === "string" && project.Item.owner.length > 0
      ? (project.Item.owner as string)
      : null;

  return { sessionId, projectId, orgId, projectName, owner, runId };
}

/**
 * Org derivation fallback chain (fail-closed — no 'default' sentinel):
 *  1. `project.organization` when the project row carries it.
 *  2. The project owner's UserOrgMembership row (utils/org-membership.ts,
 *     GetItem by `sub` — `Project.owner` IS the creator's Cognito sub, see
 *     that module's owner-field finding) — project-resolver writes
 *     `organization: userOrganization || undefined`, so users whose token
 *     lacked the claim at project creation produced org-less rows; the
 *     owner is the durable pointer back to the org they belong to today.
 *     Decision 00d40a31: the membership table is authoritative; the Cognito
 *     `custom:organization` attribute is never consulted.
 *  3. Throws `OrgUnresolvedError` — callers must not catch and fall back.
 */
async function resolveOrgId(ctx: SessionContext): Promise<string> {
  if (ctx.orgId) {
    return ctx.orgId;
  }
  if (ctx.owner) {
    const ownerOrg = await lookupOwnerOrganization(ctx.owner);
    if (ownerOrg) {
      log("resolveOrgId", ctx.sessionId, {
        orgSource: "ownerMembership",
      });
      return ownerOrg;
    }
  }
  log("resolveOrgId", ctx.sessionId, { orgSource: "unresolved" });
  throw new OrgUnresolvedError();
}

/**
 * Best-effort OrgUnresolved metric emission (CIT-293). Mirrors the metric
 * in `requireCallerOrg` (auth-event.ts) but under the `Citadel/Intake`
 * namespace with a `fieldName` dimension so the intake-specific deny is
 * distinguishable from general resolver denies. Never throws.
 */
function emitOrgUnresolvedMetric(fieldName: string): void {
  import("@aws-sdk/client-cloudwatch")
    .then(({ CloudWatchClient, PutMetricDataCommand }) =>
      new CloudWatchClient({}).send(
        new PutMetricDataCommand({
          Namespace: "Citadel/Intake",
          MetricData: [
            {
              MetricName: "OrgUnresolved",
              Dimensions: [{ Name: "FieldName", Value: fieldName }],
              Value: 1,
              Unit: "Count",
            },
          ],
        }),
      ),
    )
    .catch(() => {
      // Best effort — metric failure must never block the response path.
    });
}

/**
 * Produces a shallow clone of the IAM event whose identity carries a
 * `custom:organization` claim equal to the server-derived org. Delegated
 * cores (`publishWorkflow`, `importBlueprint`) call `assertRowOrg → extractOrgFromEvent`
 * which reads that claim; an unpatched IAM event carries no claim, so the
 * check fails closed. This helper satisfies the check with the org
 * resolved HERE — the IAM boundary — rather than bypassing it.
 */
function withSessionOrg(
  event: IntakeOrchestrationEvent,
  orgId: string,
): IntakeOrchestrationEvent {
  const identity = event.identity ?? {};
  return {
    ...event,
    identity: {
      ...(identity as Record<string, unknown>),
      "custom:organization": orgId,
    },
  } as unknown as IntakeOrchestrationEvent;
}

function log(
  fieldName: string,
  correlationId: string,
  detail: Record<string, unknown>,
  runId?: string | null,
): void {
  // Identifiers only — never argument payloads (credential sanitization by
  // construction at this boundary).
  console.log(
    JSON.stringify({
      resolver: "intake-orchestration-resolver",
      fieldName,
      correlationId,
      // Additive, nullable (Pass 1, decision f1cbd5ef): carried from the
      // linked conversation row when present; omitted (not null) when
      // absent so pre-runId log shapes are unaffected.
      ...(runId ? { runId } : {}),
      ...detail,
    }),
  );
}

/**
 * Governance-ledger audit row (scope 'intake-privileged-mutation') for one
 * consent-gated mutation. Written AFTER the mutation succeeded and before the
 * response. FAIL-CLOSED: a LedgerWriteError propagates and fails the
 * mutation. The session id is the row's workflowId; the tenant is the
 * server-derived session org; decidedBy is the IAM caller (the intake
 * runtime role) because the consenting human is not visible at this
 * boundary. Idempotent re-returns of an already-completed mutation are
 * recorded too, so a retry after a failed ledger write cannot leave the
 * mutation unaudited.
 */
async function recordIntakeMutation(
  fieldName: string,
  ctx: SessionContext,
  orgId: string,
  userId: string,
  detail: string,
): Promise<void> {
  await writeAuditRow({
    scope: "intake-privileged-mutation",
    decision: "permit",
    requestingAgent: "intake",
    targetAgent: fieldName,
    reason: `Intake ${fieldName} for session ${ctx.sessionId}: ${detail}`,
    orgId,
    decidedBy: userId,
    workflowId: ctx.sessionId,
    ...(ctx.runId ? { runId: ctx.runId } : {}),
  });
}

function isEmptyActivation(result: ActivateAgentsResult): boolean {
  return (
    result.activated.length === 0 &&
    result.failed.length === 0 &&
    result.alreadyActive.length === 0
  );
}

/**
 * Activation with R1-informed matching AND org-scoping (CIT-293 / H15).
 *
 * Fabricated agents carry `sourceProjectId = session_id` (the fabricator
 * threads the SQS `orchestration_id`, which intake sets to the session id,
 * into the registry record's custom metadata), so the sessionId is tried
 * FIRST. When it matches zero records, the conversations-linked projectId
 * is tried as the fallback. Zero matches on both keys is surfaced
 * explicitly via `matchedBy: null`.
 *
 * The session's organisation is derived server-side (same resolveOrgId path
 * as intakeCreateBlueprint) and threaded to activateProjectAgents so that
 * only records belonging to the caller's org (or system-shared / "All
 * Organizations") are considered. When the org cannot be resolved,
 * OrgUnresolvedError is thrown (fail-closed) and an OrgUnresolved metric
 * is emitted.
 */
async function intakeActivateProjectAgents(
  sessionId: string,
  userId: string,
): Promise<IntakeActivateAgentsResult> {
  const ctx = await deriveSessionContext(sessionId);
  let orgId: string;
  try {
    orgId = await resolveOrgId(ctx);
  } catch (err) {
    // Emit the OrgUnresolved metric (best-effort, mirrors the pattern in
    // auth-event.ts requireCallerOrg) so dashboards surface the failure.
    emitOrgUnresolvedMetric("intakeActivateProjectAgents");
    throw err;
  }

  const bySession = await activateProjectAgents(sessionId, orgId);

  // When the registry is throttled, the list was incomplete — refuse to
  // proceed and surface the throttled flag so the UI shows "retry" not
  // "failed". Do NOT fall through to the projectId fallback (which would
  // issue another throttled list call).
  if (bySession.throttled) {
    return { ...bySession, matchedBy: null };
  }

  if (!isEmptyActivation(bySession)) {
    await recordIntakeMutation(
      "intakeActivateProjectAgents",
      ctx,
      orgId,
      userId,
      `activated=${bySession.activated.length} alreadyActive=${bySession.alreadyActive.length} failed=${bySession.failed.length}`,
    );
    return { ...bySession, matchedBy: "sessionId" };
  }

  if (ctx.projectId !== sessionId) {
    const byProject = await activateProjectAgents(ctx.projectId, orgId);
    if (byProject.throttled) {
      return { ...byProject, matchedBy: null };
    }
    if (!isEmptyActivation(byProject)) {
      await recordIntakeMutation(
        "intakeActivateProjectAgents",
        ctx,
        orgId,
        userId,
        `activated=${byProject.activated.length} alreadyActive=${byProject.alreadyActive.length} failed=${byProject.failed.length} matchedBy=projectId`,
      );
      return { ...byProject, matchedBy: "projectId" };
    }
  }

  log(
    "intakeActivateProjectAgents",
    sessionId,
    {
      zeroActivated: true,
      triedProjectFallback: ctx.projectId !== sessionId,
    },
    ctx.runId,
  );
  return { ...bySession, matchedBy: null };
}

async function intakeCreateApp(
  sessionId: string,
  rawName: unknown,
  rawDescription: unknown,
  userId: string,
): Promise<unknown> {
  const name = sanitizeString(requireId(rawName, "name"), 100);
  if (name.length === 0) {
    throw new ValidationError("name must contain visible characters", "name");
  }
  const description =
    rawDescription === null || rawDescription === undefined
      ? undefined
      : sanitizeString(requireId(rawDescription, "description"), 1000);

  const ctx = await deriveSessionContext(sessionId);
  const orgId = await resolveOrgId(ctx);

  // Idempotency guard (triplicate-create fix): a timed-out invocation may
  // already have persisted the app — live incident: the app persisted ~1.2s
  // in, the client gave up at 30s, and each consented retry minted another
  // app (one consent → three apps). The app is findable by the SAME
  // server-stamped sourceProjectId key it is created with below (mirrors the
  // import path's alreadyImported pattern), so a retry returns the existing
  // app instead of creating a duplicate.
  const existing = await findAppBySourceProjectId(sessionId, orgId);
  if (existing) {
    log("intakeCreateApp", sessionId, {
      alreadyCreated: true,
      appId: (existing as { appId?: unknown }).appId,
    });
    await recordIntakeMutation(
      "intakeCreateApp",
      ctx,
      orgId,
      userId,
      `app ${String((existing as { appId?: unknown }).appId)} already existed`,
    );
    return existing;
  }

  // Scoping fields are server-derived only: orgId from the linked project,
  // sourceProjectId from the sessionId (the fabrication orchestration key) so
  // the app can be found again by the same key the fabricated agents carry.
  //
  // Latency contract: NO inline session-agent binding here. Import-time
  // ensureBindingsForDefinition is the binding point (~4.4s live at blueprint
  // import), so this create returns in seconds with zero registry
  // list-scans. Tradeoff, by design: the Agents tab populates at import —
  // minutes later, conversationally — instead of at creation; the inline
  // binding pass previously burned the remaining ~28s of the Lambda's 30s
  // budget, which is what produced the timeout-and-retry duplicates.
  const created = await createApp(
    {
      orgId,
      name,
      ...(description !== undefined && { description }),
      sourceProjectId: sessionId,
    },
    userId,
  );
  await recordIntakeMutation(
    "intakeCreateApp",
    ctx,
    orgId,
    userId,
    `created app ${String((created as { appId?: unknown } | null)?.appId)}`,
  );
  return created;
}

/** Parses the agentIds out of publishWorkflow's missing-agents message. */
function parseMissingAgentIds(message: string): string[] {
  const missing: string[] = [];
  const pattern = /agentId '([^']+)'/g;
  let match = pattern.exec(message);
  while (match !== null) {
    missing.push(match[1]);
    match = pattern.exec(message);
  }
  return missing;
}

function countNodes(definition: string): number | null {
  try {
    const parsed: unknown = JSON.parse(definition);
    if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { nodes?: unknown }).nodes)
    ) {
      return (parsed as { nodes: unknown[] }).nodes.length;
    }
  } catch {
    // Not parseable — node count simply unknown.
  }
  return null;
}

/**
 * Best-effort dual-store healing shared by the blueprint and import paths:
 * ensure an agents-table row exists for every agentId referenced by the
 * definition. Logs counts only; never throws (a failed heal simply leaves
 * the delegated core's own agent-existence failure mode in place).
 */
async function healAgentConfigRows(
  fieldName: string,
  sessionId: string,
  definitionJson: string,
): Promise<void> {
  const agentIds = extractAgentIdsFromDefinition(definitionJson);
  if (agentIds.length === 0) {
    return;
  }
  const healed = await ensureAgentConfigRows(agentIds);
  log(fieldName, sessionId, {
    stage: "ensureAgentConfigRows",
    ensured: healed.ensured.length,
    existing: healed.existing.length,
    failed: healed.failed.length,
  });
}

/**
 * Finds an existing DRAFT blueprint created by the same IAM caller for the
 * same org + name. Used as an idempotency guard so a retry of the intake
 * flow reuses the previously created draft instead of creating a duplicate.
 * Returns the workflowId when found, null otherwise.
 */
async function findExistingDraftBlueprint(
  orgId: string,
  name: string,
  userId: string,
): Promise<string | null> {
  // OrgStatusIndex: PK=orgId, SK=status. Query for DRAFT blueprints,
  // then filter client-side by name + createdBy + isBlueprint.
  const result = await docClient.send(
    new QueryCommand({
      TableName: workflowsTable(),
      IndexName: "OrgStatusIndex",
      KeyConditionExpression: "orgId = :orgId AND #status = :status",
      FilterExpression:
        "isBlueprint = :isBlueprint AND #name = :name AND createdBy = :createdBy",
      ExpressionAttributeNames: { "#status": "status", "#name": "name" },
      ExpressionAttributeValues: {
        ":orgId": orgId,
        ":status": "DRAFT",
        ":isBlueprint": "true",
        ":name": name,
        ":createdBy": userId,
      },
    }),
  );
  const item = result.Items?.[0];
  if (item && typeof item.workflowId === "string") {
    return item.workflowId;
  }
  return null;
}

/**
 * Best-effort compensating delete of a just-created DRAFT blueprint row
 * when publishing fails. Emits a CloudWatch metric and always logs the
 * outcome; never throws (the caller still returns the publish-failure
 * result shape).
 */
async function rollbackDraftBlueprint(
  workflowId: string,
  sessionId: string,
): Promise<void> {
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: workflowsTable(),
        Key: { workflowId },
        // Only delete if still DRAFT — never remove a row that was
        // concurrently published or otherwise advanced.
        ConditionExpression: "#status = :draft",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":draft": "DRAFT" },
      }),
    );
    log("intakeCreateBlueprint", sessionId, {
      stage: "rollback",
      blueprintId: workflowId,
      deleted: true,
    });
  } catch (deleteErr) {
    // ConditionalCheckFailed means the row was already advanced — not an
    // error, just a no-op.
    if (
      deleteErr instanceof Error &&
      deleteErr.name === "ConditionalCheckFailedException"
    ) {
      log("intakeCreateBlueprint", sessionId, {
        stage: "rollback",
        blueprintId: workflowId,
        skipped: true,
        reason: "row_advanced",
      });
      return;
    }
    // Any other error: log ERROR so it is never silent.
    console.error(
      JSON.stringify({
        resolver: "intake-orchestration-resolver",
        fieldName: "intakeCreateBlueprint",
        correlationId: sessionId,
        stage: "rollback",
        blueprintId: workflowId,
        error:
          deleteErr instanceof Error ? deleteErr.message : String(deleteErr),
      }),
    );
  }

  // Emit CloudWatch metric (best-effort — metric failure must never block
  // the response path).
  try {
    const { CloudWatchClient, PutMetricDataCommand } =
      await import("@aws-sdk/client-cloudwatch");
    await new CloudWatchClient({}).send(
      new PutMetricDataCommand({
        Namespace: "Citadel/Intake",
        MetricData: [
          {
            MetricName: "BlueprintRolledBack",
            Value: 1,
            Unit: "Count",
          },
        ],
      }),
    );
  } catch {
    // Best effort — metric failure must never block the response path.
  }
}

async function intakeCreateBlueprint(
  sessionId: string,
  rawName: unknown,
  rawDefinition: unknown,
  userId: string,
  event: IntakeOrchestrationEvent,
): Promise<IntakeBlueprintResult> {
  const name = sanitizeString(requireId(rawName, "name"), 100);
  if (name.length === 0) {
    throw new ValidationError("name must contain visible characters", "name");
  }
  const definition = toJsonString(rawDefinition);
  if (!definition) {
    throw new ValidationError("definition is required", "definition");
  }

  const ctx = await deriveSessionContext(sessionId);
  const orgId = await resolveOrgId(ctx);
  const nodeCount = countNodes(definition);

  // Idempotency guard (CIT-281): on retry, reuse an existing DRAFT
  // blueprint created by this same caller for the same org + name instead
  // of minting a duplicate. Mirrors the intakeCreateApp idempotency
  // pattern (#428).
  let workflowId: string;
  const existingDraft = await findExistingDraftBlueprint(orgId, name, userId);

  if (existingDraft) {
    workflowId = existingDraft;
    log("intakeCreateBlueprint", sessionId, {
      stage: "create",
      reusedDraft: true,
      blueprintId: workflowId,
    });
  } else {
    try {
      const created = (await createWorkflow(
        { orgId, name, isBlueprint: true, definition },
        userId,
      )) as { workflowId: string; orgId?: string };
      workflowId = created.workflowId;

      // Verify the persisted row carries the org we resolved — fail closed if
      // createWorkflow stamped a different org (should never happen, but the
      // publish step below trusts this orgId for the assertRowOrg bypass).
      if (created.orgId !== undefined && created.orgId !== orgId) {
        throw new CrossOrgAccessError(
          "Access denied: created workflow org does not match the session org",
        );
      }
    } catch (err) {
      if (err instanceof CrossOrgAccessError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      log("intakeCreateBlueprint", sessionId, {
        stage: "create",
        failed: true,
      });
      return {
        ok: false,
        blueprintId: null,
        status: "VALIDATION_FAILED",
        nodeCount,
        missing: [],
        errors: [message],
      };
    }
  }

  // Dual-store self-healing: fabricated agents are registry-only (the
  // fabricator never writes the DynamoDB agents cache), so the publish
  // gate's verifyAgentsExist BatchGet would report every node missing.
  // Materialize any absent rows from the live registry records BEFORE the
  // gate reads the table. Best-effort: the gate remains the authority.
  await healAgentConfigRows("intakeCreateBlueprint", sessionId, definition);

  // Inject the server-derived org into the event identity so that
  // publishWorkflow → getWorkflow → assertRowOrg sees a matching
  // `custom:organization` claim instead of the IAM caller's absent one.
  const patchedEvent = withSessionOrg(event, orgId);

  try {
    await publishWorkflow(workflowId, userId, patchedEvent);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const missing = message.includes("do not exist")
      ? parseMissingAgentIds(message)
      : [];

    // CIT-281 compensating action: delete the just-created DRAFT row so
    // failed publishes don't leave orphan blueprints behind. Same pattern
    // as the user-creation compensation in #428.
    await rollbackDraftBlueprint(workflowId, sessionId);

    log("intakeCreateBlueprint", sessionId, {
      stage: "publish",
      failed: true,
      blueprintId: workflowId,
      missingCount: missing.length,
    });
    return {
      ok: false,
      blueprintId: null,
      status: "VALIDATION_FAILED",
      nodeCount,
      missing,
      errors: [message],
    };
  }

  await recordIntakeMutation(
    "intakeCreateBlueprint",
    ctx,
    orgId,
    userId,
    `published blueprint ${workflowId}`,
  );

  return {
    ok: true,
    blueprintId: workflowId,
    status: "PUBLISHED",
    nodeCount,
    missing: [],
    errors: [],
  };
}

/**
 * Extracts the top-level `id` a blueprint definition envelope carries.
 * importBlueprint deep-copies the definition (only node agentIds are
 * rewritten), so the id survives into the imported workflow — durable
 * provenance linking an app workflow back to its source blueprint.
 */
function parseDefinitionId(
  definitionJson: string | null | undefined,
): string | null {
  if (!definitionJson) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(definitionJson);
    const id = (parsed as { id?: unknown } | null)?.id;
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/** Normalizes a workflow row's definition attribute to a JSON string. */
function definitionString(item: Record<string, unknown>): string {
  return typeof item.definition === "string"
    ? item.definition
    : JSON.stringify(item.definition ?? null);
}

/**
 * Finds an app workflow already imported from the blueprint (matched by the
 * preserved definition id). Returns the workflow row, or null when the app
 * has none.
 */
async function findExistingImportedWorkflow(
  appItem: Record<string, unknown>,
  blueprintDefinitionId: string | null,
): Promise<Record<string, unknown> | null> {
  if (!blueprintDefinitionId) {
    return null;
  }
  const workflowIds = Array.isArray(appItem.workflowIds)
    ? appItem.workflowIds
    : [];
  for (const workflowId of workflowIds) {
    if (typeof workflowId !== "string" || workflowId.length === 0) {
      continue;
    }
    const row = await docClient.send(
      new GetCommand({ TableName: workflowsTable(), Key: { workflowId } }),
    );
    if (!row.Item) {
      continue;
    }
    if (
      parseDefinitionId(definitionString(row.Item)) === blueprintDefinitionId
    ) {
      return row.Item;
    }
  }
  return null;
}

/**
 * Best-effort READY-binding ensure for every agent a workflow definition
 * references. Never throws — the import result stands regardless; a missed
 * bind is healed on the next conversational re-trigger.
 */
async function ensureBindingsForDefinition(
  fieldName: string,
  sessionId: string,
  appId: string,
  definitionJson: string,
  userId: string,
): Promise<void> {
  const agentIds = extractAgentIdsFromDefinition(definitionJson);
  if (agentIds.length === 0) {
    return;
  }
  try {
    const outcome = await ensureAppAgentBindings(appId, agentIds, userId);
    log(fieldName, sessionId, {
      stage: "ensureAppAgentBindings",
      bound: outcome.bound.length,
      alreadyBound: outcome.alreadyBound.length,
      failed: outcome.failed.length,
      failedAgentIds: outcome.failed.map((f) => f.agentId),
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        resolver: "intake-orchestration-resolver",
        fieldName,
        correlationId: sessionId,
        stage: "ensureAppAgentBindings",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

async function intakeImportBlueprintToApp(
  sessionId: string,
  rawBlueprintId: unknown,
  rawAppId: unknown,
  rawName: unknown,
  userId: string,
  event: IntakeOrchestrationEvent,
): Promise<unknown> {
  const blueprintId = requireId(rawBlueprintId, "blueprintId");
  const appId = requireId(rawAppId, "appId");
  const name =
    rawName === null || rawName === undefined
      ? undefined
      : sanitizeString(requireId(rawName, "name"), 100);

  const ctx = await deriveSessionContext(sessionId);
  const orgId = await resolveOrgId(ctx);

  // Org enforcement happens HERE: the delegated core's own org guard relies
  // on extractOrgFromEvent, which is null for IAM callers.
  const appRow = await docClient.send(
    new GetCommand({ TableName: appsTable(), Key: { appId } }),
  );
  if (!appRow.Item) {
    throw new Error("App not found");
  }
  if (appRow.Item.orgId !== orgId) {
    throw new Error(
      "Access denied: the app belongs to a different organization",
    );
  }

  const blueprintRow = await docClient.send(
    new GetCommand({
      TableName: workflowsTable(),
      Key: { workflowId: blueprintId },
    }),
  );
  if (!blueprintRow.Item) {
    throw new Error("Blueprint not found");
  }
  if (blueprintRow.Item.orgId !== orgId) {
    throw new Error(
      "Access denied: the blueprint belongs to a different organization",
    );
  }

  // Dual-store self-healing for sessions resuming at the import step: the
  // app's later publish path BatchGets the same agents table, so ensure the
  // blueprint's referenced agents have rows now (best-effort).
  const bpDefinition = definitionString(blueprintRow.Item);
  await healAgentConfigRows(
    "intakeImportBlueprintToApp",
    sessionId,
    bpDefinition,
  );

  // Idempotency: when the blueprint was already imported into this app
  // (conversational re-trigger), return the existing workflow instead of
  // duplicating it — and STILL ensure its agents are bound. This is the
  // healing path for live apps whose workflow predates app-level bindings.
  const existing = await findExistingImportedWorkflow(
    appRow.Item,
    parseDefinitionId(bpDefinition),
  );
  if (existing) {
    log("intakeImportBlueprintToApp", sessionId, {
      alreadyImported: true,
      workflowId: existing.workflowId,
    });
    await ensureBindingsForDefinition(
      "intakeImportBlueprintToApp",
      sessionId,
      appId,
      definitionString(existing),
      userId,
    );
    await recordIntakeMutation(
      "intakeImportBlueprintToApp",
      ctx,
      orgId,
      userId,
      `blueprint ${blueprintId} already imported into app ${appId}`,
    );
    return existing;
  }

  // agentMapping is the identity mapping — intake blueprints are composed
  // with REAL registry recordIds, never placeholders.
  const imported = await importBlueprint(
    blueprintId,
    appId,
    name,
    {},
    userId,
    withSessionOrg(event, orgId),
  );

  // Associate the workflow's agents with the app so the Agents tab and the
  // "All agents are READY" publish precondition see them (best-effort).
  await ensureBindingsForDefinition(
    "intakeImportBlueprintToApp",
    sessionId,
    appId,
    bpDefinition,
    userId,
  );

  await recordIntakeMutation(
    "intakeImportBlueprintToApp",
    ctx,
    orgId,
    userId,
    `imported blueprint ${blueprintId} into app ${appId}`,
  );

  return imported;
}

const KNOWN_FIELDS = new Set([
  "intakeActivateProjectAgents",
  "intakeCreateApp",
  "intakeCreateBlueprint",
  "intakeImportBlueprintToApp",
]);

export const handler = async (
  event: IntakeOrchestrationEvent,
): Promise<unknown> => {
  const fieldName = event.info.fieldName;
  const args = event.arguments ?? {};

  if (!isIamIdentity(event.identity)) {
    throw new Error(`Forbidden: ${fieldName} is IAM-only`);
  }
  if (!KNOWN_FIELDS.has(fieldName)) {
    throw new Error(`Unknown field: ${fieldName}`);
  }

  const userId = getUserId(event.identity);
  const sessionId = requireId(args.sessionId, "sessionId");
  log(fieldName, sessionId, { argKeys: Object.keys(args) });

  try {
    switch (fieldName) {
      case "intakeActivateProjectAgents":
        return await intakeActivateProjectAgents(sessionId, userId);
      case "intakeCreateApp":
        return await intakeCreateApp(
          sessionId,
          args.name,
          args.description,
          userId,
        );
      case "intakeCreateBlueprint":
        return await intakeCreateBlueprint(
          sessionId,
          args.name,
          args.definition,
          userId,
          event,
        );
      default:
        return await intakeImportBlueprintToApp(
          sessionId,
          args.blueprintId,
          args.appId,
          args.name,
          userId,
          event,
        );
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        resolver: "intake-orchestration-resolver",
        fieldName,
        correlationId: sessionId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    throw error;
  }
};
