import { summarizeAppSyncEvent } from "../utils/redact-auth";
import { AppSyncResolverHandler, AppSyncResolverEvent } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { getUserId } from "../utils/appsync";
import { extractOrgFromEvent, isAdminFromEvent } from "../utils/auth-event";
import { adminWriteRefused } from "../utils/platform-admin-confinement";
import { auditCrossOrg } from "../utils/platform-admin-audit";
import { assertWriteAllowed } from "../utils/write-gate";

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);
const eventBridgeClient = new EventBridgeClient({});

const AGENT_STATUS_TABLE = process.env.AGENT_STATUS_TABLE!;
const PROJECTS_TABLE = process.env.PROJECTS_TABLE!;
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME!;

interface AgentStatus {
  agentId: string;
  projectId: string;
  status: string;
  currentTask?: string;
  progress?: number;
  lastUpdate: string;
  metadata?: Record<string, unknown>;
  errorMessage?: string;
}

/** updateAgentStatus mutation input shape. */
interface AgentStatusInputShape {
  status: string;
  currentTask?: string;
  progress?: number;
  metadata?: Record<string, unknown>;
  errorMessage?: string;
}

/** Merged view of every argument this resolver's fields receive. */
interface AgentResolverArguments {
  projectId: string;
  agentId: string;
  status: AgentStatusInputShape;
}

type AgentResolverEvent = AppSyncResolverEvent<AgentResolverArguments>;

export const handler: AppSyncResolverHandler<
  AgentResolverArguments,
  unknown
> = async (event) => {
  console.log(
    "Agent resolver event:",
    JSON.stringify(summarizeAppSyncEvent(event)),
  );

  const { info, arguments: args, identity } = event;
  const fieldName = info.fieldName;
  const userId = getUserId(identity);

  try {
    switch (fieldName) {
      case "getAgentStatus":
        return await getAgentStatus(
          args.projectId,
          args.agentId,
          userId,
          event,
        );
      case "updateAgentStatus":
        return await updateAgentStatus(
          args.projectId,
          args.agentId,
          args.status,
          userId,
          event,
        );
      default:
        throw new Error(`Unknown field: ${fieldName}`);
    }
  } catch (error) {
    console.error("Agent resolver error:", error);
    throw error;
  }
};

async function getAgentStatus(
  projectId: string,
  agentId: string,
  _userId: string,
  event: AgentResolverEvent,
): Promise<AgentStatus | null> {
  // Project-membership check (tenant isolation), fail-closed.
  //
  // AgentStatus rows have no orgId — the tenant boundary lives on the parent
  // Project (`project.organization`, set from the caller's `custom:organization`
  // claim at create time). Load the project ourselves (rather than routing
  // through `assertProjectOrgAccess`, which would re-fetch the same row and
  // cannot distinguish "missing" from "denied" the way this resolver's
  // existing null-vs-throw contract requires) but reconcile the org via the
  // same fail-closed rule the shared helper encodes: deny whenever the
  // caller's org cannot be resolved, deny on mismatch, admin bypass only.
  //
  // The previous inline gate — `if (userOrg && project.organization !==
  // userOrg)` — only ever denied when `userOrg` was truthy, so an org-less
  // caller (unresolvable `custom:organization` claim) sailed through with
  // full access to any project's agent status.
  //
  // Returning null when the project is missing closes the existence-oracle
  // leak the previous default-IDLE path created (a caller could probe
  // arbitrary projectIds and infer existence from the agent-status default).
  const projectResult = await docClient.send(
    new GetCommand({
      TableName: PROJECTS_TABLE,
      Key: { id: projectId },
    }),
  );

  if (!projectResult.Item) {
    return null;
  }

  if (!isAdminFromEvent(event)) {
    const userOrg = await extractOrgFromEvent(event);
    if (!userOrg || projectResult.Item.organization !== userOrg) {
      throw new Error("Access denied");
    }
  }
  auditCrossOrg(
    event,
    "agent-resolver#getAgentStatus",
    "read",
    projectResult.Item.organization,
  );

  const command = new GetCommand({
    TableName: AGENT_STATUS_TABLE,
    Key: {
      projectId,
      agentId,
    },
  });

  const result = await docClient.send(command);

  if (!result.Item) {
    // Return default status if not found
    return {
      agentId,
      projectId,
      status: "IDLE",
      lastUpdate: new Date().toISOString(),
    };
  }

  return result.Item as AgentStatus;
}

async function updateAgentStatus(
  projectId: string,
  agentId: string,
  statusInput: AgentStatusInputShape,
  _userId: string,
  event: AgentResolverEvent,
): Promise<AgentStatus | null> {
  // Role gate (CIT-584, remainder of CIT-427), like the project, document and
  // data store writes. CIT-599 (owner decision 2026-12-05) puts it on the
  // project kind with the update action, as updateProject and the other
  // project-scoped mutations do: project:update is held by project_manager,
  // architect and admin, so a developer is refused under strict. The gate also
  // runs the project access check for `projectId`, so a missing project is
  // denied there under strict. It runs first so a denied caller learns nothing
  // from the project read; the org reconciliation below still decides the
  // tenant boundary. Staged by the role-gate mode: shadow and permissive log
  // and proceed, strict throws.
  await assertWriteAllowed("project", event, {
    action: "update",
    projectId,
  });

  // Project-membership check (tenant isolation) — write path, fail-closed.
  //
  // Mirrors getAgentStatus: load the parent Project, return null if missing
  // (closes the existence-oracle leak — a caller cannot probe arbitrary
  // projectIds via successful writes), then require a resolvable caller org
  // that matches project.organization, admin bypass only. The check MUST
  // precede PutItem to prevent cross-tenant writes into AGENT_STATUS_TABLE.
  const projectResult = await docClient.send(
    new GetCommand({
      TableName: PROJECTS_TABLE,
      Key: { id: projectId },
    }),
  );

  if (!projectResult.Item) {
    return null;
  }

  if (!isAdminFromEvent(event)) {
    const userOrg = await extractOrgFromEvent(event);
    if (!userOrg || projectResult.Item.organization !== userOrg) {
      throw new Error("Access denied");
    }
  } else if (
    // A platform admin's write is confined to its own organisation (CIT-657
    // PR 6), staged by the role-gate mode; refused before the PutItem.
    await adminWriteRefused(
      event,
      "agent-resolver#updateAgentStatus",
      projectResult.Item.organization,
    )
  ) {
    throw new Error("Access denied");
  }
  auditCrossOrg(
    event,
    "agent-resolver#updateAgentStatus",
    "write",
    projectResult.Item.organization,
  );

  const now = new Date().toISOString();

  const agentStatus: AgentStatus = {
    agentId,
    projectId,
    status: statusInput.status,
    currentTask: statusInput.currentTask,
    progress: statusInput.progress,
    lastUpdate: now,
    metadata: statusInput.metadata,
    errorMessage: statusInput.errorMessage,
  };

  const command = new PutCommand({
    TableName: AGENT_STATUS_TABLE,
    Item: agentStatus,
  });

  await docClient.send(command);

  // Emit event for real-time subscriptions
  await emitEvent("agent.status_updated", {
    projectId,
    agentId,
    status: agentStatus,
    userId: _userId,
    orgId: projectResult.Item.organization,
  });

  return agentStatus;
}

async function emitEvent(
  eventType: string,
  detail: Record<string, unknown>,
): Promise<void> {
  const command = new PutEventsCommand({
    Entries: [
      {
        Source: "citadel.backend",
        DetailType: eventType,
        Detail: JSON.stringify(detail),
        EventBusName: EVENT_BUS_NAME,
      },
    ],
  });

  await eventBridgeClient.send(command);
}
