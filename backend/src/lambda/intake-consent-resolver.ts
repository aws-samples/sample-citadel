/**
 * Intake consent gate resolver.
 *
 * Backs the Cognito-auth `recordIntakeConsent(projectId, action)` mutation.
 * Writes a short-lived consent record to the session-memory table that the
 * Python intake tool checks and consumes before performing a privileged
 * post-fabrication mutation.
 *
 * Security model:
 *  - Cognito-auth only (`@aws_cognito_user_pools`): the caller is a real,
 *    authenticated user — never the agent runtime.
 *  - The projectId (== sessionId for the intake path) is cross-checked
 *    against the Cognito caller's org via the same project→org derivation
 *    the intake-orchestration-resolver uses, so a user cannot write consent
 *    records for another org's session.
 *  - Each action needs the role its twin resolver needs (CONSENT_ACTION_RULES):
 *    fabrication actions need an architect or admin, as requestAgentCreation
 *    does; blueprint generation needs the workflow write permission; the rest
 *    stay open to every platform role. The row records who consented.
 *  - The consent record has a 10-minute TTL. The Python tool verifies the
 *    TTL explicitly (DynamoDB TTL has eventual deletion) and deletes the
 *    record on consumption (single-use).
 */
import type { AppSyncResolverEvent } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  requireCallerOrg,
  OrgUnresolvedError,
  isArchitectOrAdminFromEvent,
} from "../utils/auth-event";
import { createAuthContext } from "../utils/auth";
import { selectMembershipRole } from "../utils/membership-role";
import { lookupOwnerOrganization } from "../utils/org-membership";
import { assertWriteAllowed } from "../utils/write-gate";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

function sessionMemoryTable(): string {
  return process.env.SESSION_MEMORY_TABLE ?? "";
}
function projectsTable(): string {
  return process.env.PROJECTS_TABLE ?? "";
}
function conversationsTable(): string {
  return process.env.CONVERSATIONS_TABLE ?? "";
}

/** 10-minute window for the user to confirm and the agent to consume. */
export const CONSENT_TTL_SECONDS = 600;

export const VALID_ACTIONS = new Set([
  "activate_agents",
  "create_agent_app",
  "generate_process_blueprint",
  "import_blueprint_to_app",
  "plan_fabrication",
  "confirm_fabrication_plan",
  "retry_failed_fabrication",
]);

/**
 * Who may record consent for an action (CIT-720). Each rule matches the check
 * of the resolver that does the same work directly, so the intake path never
 * grants more than the direct path:
 *  - "any_platform_role": the conversation gate alone (staged by the role-gate
 *    mode). activate_agents and create_agent_app: their Cognito twins
 *    (activateProjectAgents, createApp) are organisation-gated by design.
 *    import_blueprint_to_app: the consent row has no app id, so the app ACL
 *    cannot be checked here.
 *  - "architect_or_admin": hard check, not staged, the same predicate as
 *    requireArchitectOrAdmin in fabricator-request-resolver.ts.
 *  - "workflow_write": the staged workflow write gate that dispatches
 *    createWorkflow and publishWorkflow (workflow-resolver.ts).
 */
export type ConsentRule =
  "any_platform_role" | "architect_or_admin" | "workflow_write";

export const CONSENT_ACTION_RULES: Readonly<Record<string, ConsentRule>> =
  Object.freeze({
    activate_agents: "any_platform_role",
    create_agent_app: "any_platform_role",
    generate_process_blueprint: "workflow_write",
    import_blueprint_to_app: "any_platform_role",
    plan_fabrication: "architect_or_admin",
    confirm_fabrication_plan: "architect_or_admin",
    retry_failed_fabrication: "architect_or_admin",
  });

/** Fail closed: an action with no entry in the table has no rule to follow. */
export function consentRuleFor(action: string): ConsentRule {
  if (!Object.prototype.hasOwnProperty.call(CONSENT_ACTION_RULES, action)) {
    throw new Error(`no role rule for consent action '${action}'`);
  }
  return CONSENT_ACTION_RULES[action];
}

interface ConsentArgs {
  projectId?: unknown;
  action?: unknown;
}

type ConsentEvent = AppSyncResolverEvent<ConsentArgs>;

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} is required and must be a non-empty string`);
  }
  if (value.length > 256) {
    throw new Error(`${field} must be at most 256 characters`);
  }
  return value.trim();
}

/**
 * Paginated conversations-table scan mirroring
 * intake-orchestration-resolver.ts:findLinkedProjectId.
 */
async function findLinkedProjectId(sessionId: string): Promise<string | null> {
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(
      new ScanCommand({
        TableName: conversationsTable(),
        FilterExpression: "#cid = :cid",
        ExpressionAttributeNames: { "#cid": "id" },
        ExpressionAttributeValues: { ":cid": sessionId },
        ProjectionExpression: "projectId",
        ...(exclusiveStartKey && { ExclusiveStartKey: exclusiveStartKey }),
      }),
    );
    const linked = page.Items?.find(
      (item) => typeof item.projectId === "string",
    );
    if (linked) {
      return linked.projectId as string;
    }
    exclusiveStartKey = page.LastEvaluatedKey as
      Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  return null;
}

/**
 * Resolves the project and org for a given sessionId via project→org
 * derivation, mirroring
 * intake-orchestration-resolver.ts:deriveSessionContext + resolveOrgId.
 * The project id is returned too: the role gate needs the project the session
 * is linked to, which differs from `sessionId` for a linked intake session.
 */
async function resolveSessionOrg(
  sessionId: string,
): Promise<{ projectId: string; orgId: string }> {
  const projectId = (await findLinkedProjectId(sessionId)) ?? sessionId;

  const project = await docClient.send(
    new GetCommand({ TableName: projectsTable(), Key: { id: projectId } }),
  );

  const orgId =
    typeof project.Item?.organization === "string" &&
    project.Item.organization.length > 0
      ? (project.Item.organization as string)
      : null;

  if (orgId) return { projectId, orgId };

  const owner =
    typeof project.Item?.owner === "string" && project.Item.owner.length > 0
      ? (project.Item.owner as string)
      : null;

  if (owner) {
    const ownerOrg = await lookupOwnerOrganization(owner);
    if (ownerOrg) return { projectId, orgId: ownerOrg };
  }

  throw new OrgUnresolvedError();
}

function log(detail: Record<string, unknown>): void {
  console.log(
    JSON.stringify({
      resolver: "intake-consent-resolver",
      ...detail,
    }),
  );
}

export const handler = async (event: ConsentEvent): Promise<unknown> => {
  const args = event.arguments ?? {};
  const projectId = requireString(args.projectId, "projectId");
  const action = requireString(args.action, "action");

  if (!VALID_ACTIONS.has(action)) {
    throw new Error(
      `Invalid action '${action}'. Must be one of: ${[...VALID_ACTIONS].join(", ")}`,
    );
  }

  // Cognito org guard: derive the caller's org from the event identity
  // (fail-closed — org-less callers are denied) and the session's org from
  // the project linkage, then compare.
  const callerOrg = await requireCallerOrg(event, "IntakeConsentResolver");
  const { projectId: resolvedProjectId, orgId: sessionOrg } =
    await resolveSessionOrg(projectId);

  if (callerOrg !== sessionOrg) {
    log({
      action,
      projectId,
      denied: true,
      callerOrg,
      sessionOrg,
    });
    throw new Error(
      "Access denied: session belongs to a different organization",
    );
  }

  // Role gate (utils/write-gate.ts, "conversation" kind): a consent record
  // lets the intake agent run a post-fabrication mutation (activate agents,
  // create an app, import a blueprint). Every platform role (admin,
  // project_manager, architect, developer) may record one; only a caller with
  // none of them is refused. It runs after the org check so a cross-org caller
  // keeps the org denial, and it gets the project the session is linked to for
  // the tenant check. Staged by the role-gate mode: shadow and permissive log
  // and proceed, strict throws.
  await assertWriteAllowed("conversation", event, {
    action: "write",
    projectId: resolvedProjectId,
  });

  // Action role rule (CIT-720), after the org check and the conversation gate.
  const rule = consentRuleFor(action);
  if (rule === "architect_or_admin") {
    if (!isArchitectOrAdminFromEvent(event)) {
      log({
        action,
        projectId,
        denied: true,
        reason: "architect_or_admin_required",
      });
      throw new Error(
        `Access denied: requires architect or admin role to record consent for ${action}`,
      );
    }
  } else if (rule === "workflow_write") {
    // The twins createWorkflow and publishWorkflow of workflow-resolver.ts;
    // the blueprint is created, then published.
    await assertWriteAllowed("workflow", event, {
      action: "create",
      appId: null,
    });
    await assertWriteAllowed("workflow", event, {
      action: "publish",
      appId: null,
    });
  }

  const grantor = createAuthContext(event);
  const now = Math.floor(Date.now() / 1000);
  const ttl = now + CONSENT_TTL_SECONDS;
  const expiresAt = new Date(ttl * 1000).toISOString();

  await docClient.send(
    new PutCommand({
      TableName: sessionMemoryTable(),
      Item: {
        p_key: projectId,
        s_key: `consent#${action}`,
        grantedAt: new Date(now * 1000).toISOString(),
        grantedBy: grantor.userId,
        grantedRole: selectMembershipRole(grantor.roles ?? []) ?? "none",
        ttl,
      },
    }),
  );

  log({ action, projectId, expiresAt, grantedBy: grantor.userId });

  return {
    ok: true,
    action,
    expiresAt,
  };
};
