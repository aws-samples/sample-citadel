import { isDeepStrictEqual } from "node:util";
import { summarizeAppSyncEvent } from "../utils/redact-auth";
import { AppSyncResolverHandler, AppSyncResolverEvent } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
  DeleteCommand,
  BatchGetCommand,
  QueryCommandInput,
  UpdateCommandInput,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { v4 as uuidv4 } from "uuid";
import { getUserId } from "../utils/appsync";
import {
  extractOrgFromEvent,
  isAdminFromEvent,
  canCallerSeeRow,
  requireCallerOrg,
  CrossOrgAccessError,
} from "../utils/auth-event";
import { assertRowOrg } from "../utils/row-org-access";
import { SYSTEM_ORG } from "../utils/org-constants";
import {
  auditCrossOrg,
  type PlatformAdminAccess,
} from "../utils/platform-admin-audit";
import { assertAppOwner, assertWriteAllowed } from "../utils/write-gate";
import { PermissionError } from "./adapters/errors";
import {
  commitWithAuditRow,
  writeAuditRow,
} from "../utils/governance-ledger-writer";
import {
  assertEnabledCatalogModel,
  ModelCatalogValidationError,
} from "../utils/model-catalog";
import {
  bind as bindingServiceBind,
  unbind as bindingServiceUnbind,
  PublishedAppBindingError,
  type BindingServiceDeps,
} from "../services/app-workflow-binding";

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);
const eventBridgeClient = new EventBridgeClient({});

const WORKFLOWS_TABLE = process.env.WORKFLOWS_TABLE!;
const APPS_TABLE = process.env.APPS_TABLE!;
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME!;

/** Build the deps struct for app-workflow-binding service calls.
 *  NOTE: workflow-resolver does NOT have REGISTRY_ID, so registryService is
 *  undefined — the manifest mirror is skipped and the 6-hourly reconciler +
 *  the registry-agent-record-resolver's bind/unbind (which DO have registry
 *  access) are the backstop. */
function getBindingDeps(): BindingServiceDeps {
  return {
    docClient,
    workflowsTable: WORKFLOWS_TABLE,
    appsTable: APPS_TABLE,
    emitEvent: async (type: string, detail: unknown) => emitEvent(type, detail),
  };
}

export interface CreateWorkflowInput {
  orgId: string;
  name: string;
  description?: string;
  isBlueprint?: boolean;
  definition?: unknown;
  configuration?: unknown;
  metadata?: unknown;
}

interface UpdateWorkflowInput {
  workflowId: string;
  version: number;
  name?: string;
  description?: string;
  definition?: unknown;
  configuration?: unknown;
  metadata?: unknown;
}

interface ImportWorkflowInput {
  orgId: string;
  workflowJson: string;
  name?: string;
}

/**
 * Merged view of every argument shape this resolver's fields receive.
 * AppSync only populates the arguments relevant to the dispatched field.
 */
interface WorkflowResolverArguments {
  workflowId: string;
  orgId?: string;
  status?: string;
  category?: string;
  input: CreateWorkflowInput & UpdateWorkflowInput & ImportWorkflowInput;
  configuration: string;
  version: number;
  blueprintId: string;
  appId: string;
  name?: string;
  agentMapping?: string | Record<string, string>;
}

type WorkflowResolverEvent = AppSyncResolverEvent<WorkflowResolverArguments>;

interface WorkflowVersionHistoryEntry {
  version: number;
  definition: string;
  updatedAt: string;
  updatedBy: string;
}

/** Shape of a workflow item persisted in the workflows table. */
interface WorkflowRecord {
  workflowId: string;
  orgId: string;
  name: string;
  description?: string;
  status: string;
  isBlueprint: string;
  definition: string;
  configuration?: string | Record<string, unknown> | null;
  version: number;
  versionHistory?: WorkflowVersionHistoryEntry[];
  appId?: string | null;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
  metadata?: string | Record<string, unknown> | null;
}

interface WorkflowDefinitionNode {
  id: string;
  agentId?: unknown;
  configuration?: unknown;
}

interface WorkflowDefinitionEdge {
  source: string;
  target: string;
}

interface ParsedWorkflowDefinition {
  nodes?: WorkflowDefinitionNode[];
  edges?: WorkflowDefinitionEdge[];
}

export const handler: AppSyncResolverHandler<
  WorkflowResolverArguments,
  unknown
> = async (event) => {
  console.log(
    "Workflow resolver event:",
    JSON.stringify(summarizeAppSyncEvent(event)),
  );

  const { info, arguments: args, identity } = event;
  const fieldName = info.fieldName;
  const userId = getUserId(identity);

  try {
    await gateWorkflowWrite(fieldName, args, event);
    switch (fieldName) {
      case "getWorkflow":
        return await getWorkflow(args.workflowId, userId, event, "read");
      case "listWorkflows":
        return await listWorkflows(args.orgId, args.status, userId, event);
      case "listBlueprints":
        return await listBlueprints(args.category, event);
      case "createWorkflow":
        return await createWorkflow(args.input, userId, event);
      case "updateWorkflow":
        return await updateWorkflow(args.input, userId, event);
      case "deleteWorkflow":
        return await deleteWorkflow(args.workflowId, userId, event);
      case "publishWorkflow":
        return await publishWorkflow(args.workflowId, userId, event);
      case "unpublishWorkflow":
        return await unpublishWorkflow(args.workflowId, userId, event);
      case "updateWorkflowConfiguration":
        return await updateWorkflowConfiguration(
          args.workflowId,
          args.configuration,
          args.version,
          userId,
          event,
        );
      case "importBlueprint":
        return await importBlueprint(
          args.blueprintId,
          args.appId,
          args.name,
          args.agentMapping,
          userId,
          event,
        );
      case "importWorkflow":
        return await importWorkflowFn(args.input, userId, event);
      case "exportWorkflow":
        return await exportWorkflow(args.workflowId, userId, event);
      case "getWorkflowVersion":
        return await getWorkflowVersion(
          args.workflowId,
          args.version,
          userId,
          event,
        );
      case "listAppWorkflows":
        return await listAppWorkflows(args.appId, userId, event);
      default:
        throw new Error(`Unknown field: ${fieldName}`);
    }
  } catch (error) {
    console.error("Workflow resolver error:", error);
    throw error;
  }
};

/**
 * Reads the app a stored workflow belongs to. Used only to pick the role
 * gate's rule; tenant isolation is still enforced by getWorkflow's
 * assertRowOrg inside each delegate. A missing row yields null and the
 * delegate then raises its own not-found error.
 */
async function storedWorkflowAppId(workflowId: string): Promise<string | null> {
  const result = await docClient.send(
    new GetCommand({ TableName: WORKFLOWS_TABLE, Key: { workflowId } }),
  );
  const appId = result.Item?.appId;
  return typeof appId === "string" && appId !== "" && appId !== "undefined"
    ? appId
    : null;
}

/**
 * Role gate for the client-facing write fields (staged enforcement: see
 * utils/write-gate.ts). Placed at dispatch, not inside the exported
 * delegates, so the intake orchestration callers of createWorkflow,
 * publishWorkflow and importBlueprint are unaffected.
 */
async function gateWorkflowWrite(
  fieldName: string,
  args: WorkflowResolverArguments,
  event: WorkflowResolverEvent,
): Promise<void> {
  switch (fieldName) {
    case "createWorkflow":
      return assertWriteAllowed("workflow", event, {
        action: "create",
        appId: null,
      });
    case "importWorkflow":
      return assertWriteAllowed("workflow", event, {
        action: "import",
        appId: null,
      });
    case "importBlueprint":
      return assertWriteAllowed("workflow", event, {
        action: "import",
        appId: args.appId,
      });
    case "updateWorkflow":
      return assertWriteAllowed("workflow", event, {
        action: "update",
        appId: await storedWorkflowAppId(args.input.workflowId),
      });
    case "updateWorkflowConfiguration":
      return assertWriteAllowed("workflow", event, {
        action: "update",
        appId: await storedWorkflowAppId(args.workflowId),
      });
    case "deleteWorkflow":
      return assertWriteAllowed("workflow", event, {
        action: "delete",
        appId: await storedWorkflowAppId(args.workflowId),
      });
    // unpublishWorkflow shares publishWorkflow's gate category: whoever may
    // publish a workflow may retire it.
    case "unpublishWorkflow":
      return assertWriteAllowed("workflow", event, {
        action: "publish",
        appId: await storedWorkflowAppId(args.workflowId),
      });
    case "publishWorkflow": {
      const boundAppId = await storedWorkflowAppId(args.workflowId);
      await assertWriteAllowed("workflow", event, {
        action: "publish",
        appId: boundAppId,
      });
      // CIT-630: publishing a workflow bound to a PUBLISHED app makes it
      // callable on the live endpoint, which only the app's owner may do.
      // The editor-level publish gate above is staged and weaker, so the owner
      // is required in addition to it, never instead.
      if (boundAppId && (await publishedBoundAppId({ appId: boundAppId }))) {
        await assertAppOwner(boundAppId, event);
      }
      return;
    }
    default:
      return;
  }
}

async function getWorkflow(
  workflowId: string,
  userId: string,
  event: unknown,
  // Required, so a caller cannot report a write as a read: the access is what
  // the platform-admin audit (and its write alarm) records.
  access: PlatformAdminAccess,
): Promise<WorkflowRecord | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: WORKFLOWS_TABLE,
      Key: { workflowId },
    }),
  );

  if (!result.Item) {
    return null;
  }

  // Admin cross-org read bypass (finding 4d69104a), mirroring the shared
  // assertRowOrg gate (row-org-access.ts): admins may read any org's workflow;
  // non-admins are reconciled against their server-derived org and denied
  // (fail-closed) when that org is unresolvable, matching assertRowOrg's
  // own contract rather than this function's previous fail-open behavior
  // for an org-less caller.
  await assertRowOrg(result.Item as { orgId?: unknown }, event, access);

  return result.Item as WorkflowRecord;
}

async function listWorkflows(
  orgId: string | undefined,
  status: string | undefined,
  userId: string,
  event: WorkflowResolverEvent,
): Promise<{ items: unknown[]; nextToken?: string }> {
  // Org scoping: the caller's organisation is ALWAYS derived server-side
  // from the JWT's custom:organization claim.  A client-supplied orgId
  // argument is only honoured for admins; non-admins that pass a
  // mismatching orgId are refused with an opaque error + metric so the
  // attempt is visible in dashboards without leaking tenant details.
  let queryOrgId: string;
  if (isAdminFromEvent(event)) {
    // Admin: prefer the explicit argument so cross-org reads remain
    // possible; fall back to the caller's own org when the argument is
    // absent (schema is now optional).
    if (orgId) {
      queryOrgId = orgId;
      auditCrossOrg(
        event,
        "workflow-resolver#listWorkflows",
        "read",
        queryOrgId,
      );
    } else {
      queryOrgId = await requireCallerOrg(event, "WorkflowResolver");
    }
  } else {
    const callerOrg = await requireCallerOrg(event, "WorkflowResolver");
    if (orgId && orgId !== callerOrg) {
      // Emit an OrgArgMismatch metric (best-effort) so cross-tenant
      // enumeration attempts surface in CloudWatch dashboards.
      try {
        const { CloudWatchClient, PutMetricDataCommand } =
          await import("@aws-sdk/client-cloudwatch");
        await new CloudWatchClient({}).send(
          new PutMetricDataCommand({
            Namespace: "Citadel/Resolvers",
            MetricData: [
              {
                MetricName: "OrgArgMismatch",
                Value: 1,
                Unit: "Count",
                Dimensions: [{ Name: "resolver", Value: "WorkflowResolver" }],
              },
            ],
          }),
        );
      } catch {
        // Best effort — metric failure must never block the deny path.
      }
      throw new PermissionError("Access denied");
    }
    queryOrgId = callerOrg;
  }

  const params: QueryCommandInput = {
    TableName: WORKFLOWS_TABLE,
    IndexName: "OrgStatusIndex",
    KeyConditionExpression: status
      ? "orgId = :orgId AND #status = :status"
      : "orgId = :orgId",
    ExpressionAttributeValues: {
      ":orgId": queryOrgId,
      ":isBlueprintFalse": "false",
      ...(status ? { ":status": status } : {}),
    },
    FilterExpression: "isBlueprint = :isBlueprintFalse",
    ...(status ? { ExpressionAttributeNames: { "#status": "status" } } : {}),
  };

  const result = await docClient.send(new QueryCommand(params));
  return {
    items: result.Items || [],
    nextToken: result.LastEvaluatedKey
      ? JSON.stringify(result.LastEvaluatedKey)
      : undefined,
  };
}

// Org-scoping (finding C19): non-admin callers see only blueprints whose
// orgId matches their own org OR the shared 'system' sentinel. Admin
// callers see all blueprints (unchanged behaviour). The BlueprintIndex
// query is kept as-is; org-filtering is applied server-side after the
// query to avoid a second GSI.
async function listBlueprints(
  category: string | undefined,
  event: unknown,
): Promise<{ items: unknown[]; nextToken?: string }> {
  const params: QueryCommandInput = {
    TableName: WORKFLOWS_TABLE,
    IndexName: "BlueprintIndex",
    KeyConditionExpression: "isBlueprint = :isBlueprint",
    ExpressionAttributeValues: {
      ":isBlueprint": "true",
    },
    ScanIndexForward: false,
  };

  const result = await docClient.send(new QueryCommand(params));
  let items = result.Items || [];

  // Org filter: non-admin callers see only their own org's blueprints plus
  // the shared 'system' blueprints. Admins see everything.
  if (!isAdminFromEvent(event)) {
    const callerOrg = await requireCallerOrg(event, "WorkflowResolver");
    items = items.filter((item) => {
      const rowOrg = typeof item.orgId === "string" ? item.orgId : undefined;
      return rowOrg === callerOrg || rowOrg === SYSTEM_ORG;
    });
  } else {
    auditCrossOrg(event, "workflow-resolver#listBlueprints", "read", () =>
      items.map((item) => item.orgId),
    );
  }

  if (category) {
    items = items.filter((item) => {
      try {
        const meta =
          typeof item.metadata === "string"
            ? JSON.parse(item.metadata)
            : item.metadata;
        return meta?.category === category;
      } catch {
        return false;
      }
    });
  }

  return {
    items,
    nextToken: result.LastEvaluatedKey
      ? JSON.stringify(result.LastEvaluatedKey)
      : undefined,
  };
}

// Exported for reuse by intake-orchestration-resolver (the IAM-only intake
// blueprint mutation delegates here so definition-structure validation and
// the workflow.created event stay in exactly one place). That caller has no
// AppSync identity to extract an org from — it derives orgId itself via its
// own session-based mechanism (resolveOrgId) and is IAM-signed, not a
// client-facing mutation path — so `event` is optional: when omitted, the
// caller-supplied orgId is trusted as-is (server-derived upstream); when an
// `event` IS supplied (the AppSync dispatch path), the caller's identity org
// is derived and a mismatched or unresolvable org is REJECTED (decision
// b5d463f2 mutation convention: reject, don't coerce).
export async function createWorkflow(
  input: CreateWorkflowInput,
  userId: string,
  event?: unknown,
): Promise<unknown> {
  let orgId = input.orgId;
  if (event !== undefined) {
    // Org derivation (finding 2c262386 lower set): createWorkflow previously
    // trusted input.orgId outright on the client-facing dispatch path.
    const callerOrgId = await extractOrgFromEvent(event);
    if (!callerOrgId) {
      throw new Error("Access denied: unable to resolve caller organization");
    }
    if (input.orgId && input.orgId !== callerOrgId) {
      throw new Error(
        "Access denied: orgId does not match caller's organization",
      );
    }
    orgId = callerOrgId;
  }

  const now = new Date().toISOString();
  const workflowId = uuidv4();

  // AppSync delivers AWSJSON as parsed objects — normalize to JSON strings first.
  const definition = toJsonString(input.definition);
  const configuration = toJsonString(input.configuration);
  const metadata = toJsonString(input.metadata);

  // Validate definition structure before persistence (WF-01 AC 12)
  if (definition) {
    const validation = validateDefinitionStructure(definition);
    if (!validation.valid) {
      throw new Error(
        `Invalid workflow definition: ${validation.errors.join("; ")}`,
      );
    }
  }

  // Node modelOverride must reference an enabled catalog model (same check
  // agent-binding overrides get).
  const invalidOverride = await findInvalidNodeModelOverride(definition);
  if (invalidOverride) {
    throw new Error(`Invalid workflow definition: ${invalidOverride}`);
  }

  const workflow = {
    workflowId,
    orgId,
    name: input.name,
    description: input.description || "",
    status: "DRAFT",
    isBlueprint: input.isBlueprint ? "true" : "false",
    definition,
    configuration,
    version: 1,
    versionHistory: [],
    appId: null,
    createdBy: userId,
    createdAt: now,
    updatedAt: now,
    metadata,
  };

  await docClient.send(
    new PutCommand({
      TableName: WORKFLOWS_TABLE,
      Item: workflow,
    }),
  );

  await emitEvent("workflow.created", {
    workflowId,
    orgId,
    userId,
  });

  return workflow;
}

async function updateWorkflow(
  input: UpdateWorkflowInput,
  userId: string,
  event: WorkflowResolverEvent,
): Promise<unknown> {
  // Verify org access first
  const existing = await getWorkflow(input.workflowId, userId, event, "write");
  if (!existing) {
    throw new Error("Workflow not found");
  }

  // CIT-756: everything below (PUBLISHED or not, bound app PUBLISHED or not)
  // is decided from this row, so the write must be conditioned on this row's
  // version and status, not on the version the client sent. A client that
  // read an older or newer row is refused before anything is written.
  if (input.version !== existing.version) {
    throw new Error(
      "Conflict: workflow was modified concurrently. Please retry.",
    );
  }

  const now = new Date().toISOString();
  const updateExpression: string[] = [];
  const expressionAttributeNames: Record<string, string> = {};
  const expressionAttributeValues: NonNullable<
    UpdateCommandInput["ExpressionAttributeValues"]
  > = {};

  // Push current state to versionHistory before updating
  const historyEntry = {
    version: existing.version,
    definition: existing.definition,
    updatedAt: existing.updatedAt,
    updatedBy: existing.createdBy || userId,
  };
  updateExpression.push(
    "#versionHistory = list_append(if_not_exists(#versionHistory, :emptyList), :historyEntry)",
  );
  expressionAttributeNames["#versionHistory"] = "versionHistory";
  expressionAttributeValues[":historyEntry"] = [historyEntry];
  expressionAttributeValues[":emptyList"] = [];

  let resetToDraft = false;
  // What put a PUBLISHED workflow back to DRAFT, for the unpublish ledger row.
  const resetCauses: string[] = [];

  if (input.name !== undefined) {
    updateExpression.push("#name = :name");
    expressionAttributeNames["#name"] = "name";
    expressionAttributeValues[":name"] = input.name;
  }
  if (input.description !== undefined) {
    updateExpression.push("#description = :description");
    expressionAttributeNames["#description"] = "description";
    expressionAttributeValues[":description"] = input.description;
  }
  if (input.definition !== undefined) {
    // AppSync delivers AWSJSON as parsed objects — normalize to a JSON string first.
    const definition = toJsonString(input.definition);
    // Validate definition structure before persistence (WF-01 AC 12)
    const validation = validateDefinitionStructure(definition);
    if (!validation.valid) {
      throw new Error(
        `Invalid workflow definition: ${validation.errors.join("; ")}`,
      );
    }
    // Only NEW or CHANGED node modelOverrides are checked against the
    // catalog; unchanged stored values are grandfathered.
    const invalidOverride = await findInvalidNodeModelOverride(
      definition,
      typeof existing.definition === "string" ? existing.definition : null,
    );
    if (invalidOverride) {
      throw new Error(`Invalid workflow definition: ${invalidOverride}`);
    }
    // CIT-588: publish validation (agents exist, enabled models, structure)
    // ran against the stored definition, so a changed definition on a
    // PUBLISHED workflow must not stay PUBLISHED. It goes back to DRAFT in
    // this same conditional write and has to be published again. A workflow
    // bound to a PUBLISHED app is refused instead, as unpublishWorkflow
    // refuses, so a live endpoint never serves a DRAFT workflow. An
    // identical definition is not a change.
    if (existing.status === "PUBLISHED" && definition !== existing.definition) {
      const publishedAppId = await publishedBoundAppId(existing);
      if (publishedAppId) {
        throw new Error(
          `Cannot change the definition of workflow ${input.workflowId}: it is bound to app ${publishedAppId}, which is PUBLISHED. ` +
            `Unpublish the app first.`,
        );
      }
      resetToDraft = true;
      resetCauses.push("its definition changed");
      updateExpression.push("#status = :draftStatus");
      expressionAttributeValues[":draftStatus"] = "DRAFT";
    }
    updateExpression.push("#definition = :definition");
    expressionAttributeNames["#definition"] = "definition";
    expressionAttributeValues[":definition"] = definition;
  }
  if (input.configuration !== undefined) {
    // CIT-853: the configuration is runtime input too; see
    // gateConfigurationChange for the rule.
    const gate = await gateConfigurationChange(
      existing,
      input.configuration,
      event,
    );
    if (gate.resetToDraft) {
      resetCauses.push(
        `its runtime configuration (${gate.runtimeKeys.join(", ")}) changed`,
      );
      if (!resetToDraft) {
        resetToDraft = true;
        updateExpression.push("#status = :draftStatus");
        expressionAttributeValues[":draftStatus"] = "DRAFT";
      }
    }
    updateExpression.push("#configuration = :configuration");
    expressionAttributeNames["#configuration"] = "configuration";
    expressionAttributeValues[":configuration"] = toJsonString(
      input.configuration,
    );
  }
  if (input.metadata !== undefined) {
    updateExpression.push("#metadata = :metadata");
    expressionAttributeNames["#metadata"] = "metadata";
    expressionAttributeValues[":metadata"] = toJsonString(input.metadata);
  }

  updateExpression.push("#updatedAt = :updatedAt");
  expressionAttributeNames["#updatedAt"] = "updatedAt";
  expressionAttributeValues[":updatedAt"] = now;

  updateExpression.push("#version = :nextVersion");
  expressionAttributeNames["#version"] = "version";
  expressionAttributeValues[":nextVersion"] = existing.version + 1;
  // CIT-756: the condition names the version and status of the row that was
  // read; a publish or unpublish that committed since makes this write fail.
  expressionAttributeNames["#status"] = "status";
  expressionAttributeValues[":existingVersion"] = existing.version;
  expressionAttributeValues[":existingStatus"] = existing.status;

  try {
    const result = await docClient.send(
      new UpdateCommand({
        TableName: WORKFLOWS_TABLE,
        Key: { workflowId: input.workflowId },
        UpdateExpression: `SET ${updateExpression.join(", ")}`,
        ConditionExpression:
          "#version = :existingVersion AND #status = :existingStatus",
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: "ALL_NEW",
      }),
    );

    // orgId (chatter-producer stamping fix): existing.orgId is the
    // workflow's own org, already resolved above via getWorkflow's
    // assertRowOrg gate; chatter-publisher.ts refuses to forward any
    // EventBridge detail lacking orgId, so workflow.updated was being
    // dropped before this fix.
    await emitEvent("workflow.updated", {
      workflowId: input.workflowId,
      userId,
      changes: input,
      orgId: existing.orgId,
    });

    if (resetToDraft) {
      await recordUnpublish(
        input.workflowId,
        existing.orgId,
        userId,
        `Workflow ${input.workflowId} reset to DRAFT by ${userId}: ${resetCauses.join(" and ")} while PUBLISHED, so it must be published again`,
      );
    }

    return result.Attributes;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      throw new Error(
        "Conflict: workflow was modified concurrently. Please retry.",
      );
    }
    throw error;
  }
}

async function deleteWorkflow(
  workflowId: string,
  userId: string,
  event: WorkflowResolverEvent,
): Promise<unknown> {
  const workflow = await getWorkflow(workflowId, userId, event, "write");
  if (!workflow) {
    throw new Error("Workflow not found");
  }

  if (workflow.status === "PUBLISHED") {
    throw new Error("Cannot delete a published workflow. Unpublish it first.");
  }

  // CIT-286: unbind from app before deleting so #META.workflowIds and the
  // registry manifest are cleaned up. Best-effort — if the workflow has a
  // valid appId, call the binding service's unbind.
  if (
    workflow.appId &&
    workflow.appId !== "" &&
    workflow.appId !== "undefined"
  ) {
    try {
      await bindingServiceUnbind(getBindingDeps(), workflow.appId, workflowId, {
        userId,
      });
    } catch (err) {
      // CIT-630: deleting the row while the PUBLISHED app still lists it
      // would leave a dangling id in the live workflow set; refuse instead.
      if (err instanceof PublishedAppBindingError) throw err;
      console.error("deleteWorkflow: unbind failed (non-fatal)", {
        workflowId,
        appId: workflow.appId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await docClient.send(
    new DeleteCommand({
      TableName: WORKFLOWS_TABLE,
      Key: { workflowId },
    }),
  );

  await emitEvent("workflow.deleted", {
    workflowId,
    orgId: workflow.orgId,
    userId,
  });

  return { success: true, message: `Workflow ${workflowId} deleted` };
}

/**
 * Normalizes an AWSJSON argument to a JSON string for persistence.
 * AppSync delivers AWSJSON arguments to Lambda resolvers as parsed OBJECTS,
 * but DynamoDB items (and downstream consumers) expect JSON STRINGS.
 * null/undefined → null; string → as-is (no double-encoding); otherwise JSON.stringify.
 */
function toJsonString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value);
}

//: Delimiter reserved for the arbiter's tool-execution ledger sort key
// (`nodeId#callIndex#toolName#argsHash`, see
// `arbiter/workerWrapper/tool_idempotency.py::build_sort_key`). A workflow
// node id containing this character can derive a ledger key
// indistinguishable from a DIFFERENT node's key (e.g. a node literally
// named 'n1#comp' collides with the compensation pseudo-node derived from
// node id 'n1') — see finding f9ceb38e. The Python message-build path
// (`arbiter/common/workflow_contract.py::_validate_identity`) already
// rejects '#' in execution_id/node_id/workflow_id/agent_id at message BUILD
// time; this constant/check is the TS-side residual so a hostile or
// careless workflow DEFINITION cannot even be STORED with such an id — it
// would otherwise save successfully here and fail later at dispatch time,
// a worse failure mode (breaks at runtime instead of at save time).
// Only `nodes[].id` is checked: that field is the one copied verbatim into
// the ledger key's nodeId segment. `agentId` and edge ids are not ledger
// key segments (agentId is validated for existence elsewhere via
// verifyAgentsExist; edge ids are not used to build ledger keys at all).
const LEDGER_KEY_DELIMITER = "#";

/**
 * Validates workflow definition structure before persistence (WF-01 AC 12).
 * Lightweight check: valid JSON, has nodes array and edges array, and no
 * node id contains the reserved ledger-key delimiter '#' (f9ceb38e TS-side
 * residual — see LEDGER_KEY_DELIMITER doc above).
 * Accepts either a JSON string or an already-parsed object (AppSync AWSJSON).
 * Exported for the intake Python-client contract test (envelope round-trip).
 */
export function validateDefinitionStructure(definitionValue: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  let definition: unknown;
  if (typeof definitionValue === "string") {
    try {
      definition = JSON.parse(definitionValue);
    } catch {
      return { valid: false, errors: ["Invalid JSON in workflow definition"] };
    }
  } else {
    definition = definitionValue;
  }
  if (typeof definition !== "object" || definition === null) {
    errors.push("Workflow definition must be a JSON object");
  } else {
    const candidate = definition as { nodes?: unknown; edges?: unknown };
    if (!Array.isArray(candidate.nodes)) {
      errors.push("Workflow definition must contain a nodes array");
    } else {
      for (const node of candidate.nodes) {
        const nodeId = (node as { id?: unknown } | null)?.id;
        if (
          typeof nodeId === "string" &&
          nodeId.includes(LEDGER_KEY_DELIMITER)
        ) {
          errors.push(
            `Node id '${nodeId}' must not contain the reserved delimiter '${LEDGER_KEY_DELIMITER}'`,
          );
        }
      }
    }
    if (!Array.isArray(candidate.edges)) {
      errors.push("Workflow definition must contain an edges array");
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validates a workflow definition for publishing.
 * Returns { valid: boolean, errors: string[] }
 */
function validateDefinition(definitionJson: string): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  let definition: ParsedWorkflowDefinition;
  try {
    definition = JSON.parse(definitionJson);
  } catch {
    return { valid: false, errors: ["Invalid JSON in workflow definition"] };
  }

  const nodes: WorkflowDefinitionNode[] = definition.nodes || [];
  const edges: WorkflowDefinitionEdge[] = definition.edges || [];

  // Check all nodes have agentId (and reject placeholder template IDs)
  for (const node of nodes) {
    if (!node.agentId) {
      errors.push(`Node "${node.id}" is missing agentId`);
    } else if (
      typeof node.agentId === "string" &&
      node.agentId.startsWith("placeholder-")
    ) {
      errors.push(
        `Workflow contains placeholder agentId '${node.agentId}' in node '${node.id}'. ` +
          `Replace with real agent IDs before publishing. ` +
          `(Blueprint templates contain placeholder agentIds for illustration; clone and re-map.)`,
      );
    }
  }

  // Check no disconnected nodes
  if (nodes.length > 1) {
    const connectedNodeIds = new Set<string>();
    for (const edge of edges) {
      connectedNodeIds.add(edge.source);
      connectedNodeIds.add(edge.target);
    }
    for (const node of nodes) {
      if (!connectedNodeIds.has(node.id)) {
        errors.push(`Node "${node.id}" is disconnected`);
      }
    }
  }

  // Check no cycles (DFS-based)
  if (edges.length > 0) {
    const adjacency = new Map<string, string[]>();
    for (const node of nodes) {
      adjacency.set(node.id, []);
    }
    for (const edge of edges) {
      adjacency.get(edge.source)?.push(edge.target);
    }

    const visited = new Set<string>();
    const inStack = new Set<string>();

    const hasCycle = (nodeId: string): boolean => {
      visited.add(nodeId);
      inStack.add(nodeId);
      for (const neighbor of adjacency.get(nodeId) || []) {
        if (!visited.has(neighbor)) {
          if (hasCycle(neighbor)) return true;
        } else if (inStack.has(neighbor)) {
          return true;
        }
      }
      inStack.delete(nodeId);
      return false;
    };

    for (const node of nodes) {
      if (!visited.has(node.id)) {
        if (hasCycle(node.id)) {
          errors.push("Workflow definition contains circular dependencies");
          break;
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Reads a node's per-node `modelOverride` (`node.configuration.modelOverride`,
 * the key the worker consumes at dispatch). Only a non-empty string counts —
 * the worker applies the same falsy/non-string skip. `configuration` may be a
 * parsed object or a JSON string.
 */
function nodeModelOverride(node: WorkflowDefinitionNode): string | undefined {
  let configuration = node.configuration;
  if (typeof configuration === "string") {
    try {
      configuration = JSON.parse(configuration);
    } catch {
      return undefined;
    }
  }
  if (typeof configuration !== "object" || configuration === null) {
    return undefined;
  }
  const value = (configuration as { modelOverride?: unknown }).modelOverride;
  return typeof value === "string" && value !== "" ? value : undefined;
}

function parseDefinitionNodes(
  definitionJson: string | null | undefined,
): WorkflowDefinitionNode[] {
  if (!definitionJson) {
    return [];
  }
  try {
    const parsed = JSON.parse(definitionJson) as ParsedWorkflowDefinition;
    return Array.isArray(parsed?.nodes) ? parsed.nodes : [];
  } catch {
    // Malformed definitions are caught by the structure/publish validators.
    return [];
  }
}

/**
 * Checks each node's `modelOverride` against the enabled model catalog — the
 * exact check agent-binding model overrides get (utils/model-catalog.ts).
 * Returns a message naming the first offending node, or null when every
 * override is acceptable. Catalog read failures throw unchanged (fail closed).
 *
 * `previousDefinitionJson` grandfathers unchanged values on save: a node whose
 * override equals the one already stored for the same node id is skipped, so
 * legacy workflows stay editable. Publish passes no previous definition and
 * validates every node.
 */
async function findInvalidNodeModelOverride(
  definitionJson: string | null | undefined,
  previousDefinitionJson?: string | null,
): Promise<string | null> {
  const previous = new Map<string, string | undefined>();
  for (const node of parseDefinitionNodes(previousDefinitionJson)) {
    previous.set(node.id, nodeModelOverride(node));
  }
  const checked = new Map<string, Error | null>();
  for (const node of parseDefinitionNodes(definitionJson)) {
    const modelKey = nodeModelOverride(node);
    if (modelKey === undefined || previous.get(node.id) === modelKey) {
      continue;
    }
    if (!checked.has(modelKey)) {
      try {
        await assertEnabledCatalogModel(docClient, modelKey);
        checked.set(modelKey, null);
      } catch (error: unknown) {
        if (!(error instanceof ModelCatalogValidationError)) {
          throw error;
        }
        checked.set(modelKey, error);
      }
    }
    const failure = checked.get(modelKey);
    if (failure) {
      return `node '${node.id}': ${failure.message}`;
    }
  }
  return null;
}

/**
 * Checks the workflow-level `modelOverride` (`configuration.modelOverride`,
 * merged into every node's configuration at run time) against the enabled
 * model catalog, as findInvalidNodeModelOverride does for a node. Returns a
 * message, or null when there is none or it is acceptable. Catalog read
 * failures throw unchanged (fail closed). Used at publish only; saving a
 * changed value resets or gates the workflow first (gateConfigurationChange).
 */
async function findInvalidWorkflowModelOverride(
  configuration: unknown,
): Promise<string | null> {
  const value = parseConfigurationObject(configuration).modelOverride;
  if (typeof value !== "string" || value === "") return null;
  try {
    await assertEnabledCatalogModel(docClient, value);
  } catch (error: unknown) {
    if (!(error instanceof ModelCatalogValidationError)) throw error;
    return `workflow configuration: ${error.message}`;
  }
  return null;
}

/**
 * Verifies that every node's agentId resolves to an existing agent in the
 * agents table AND that the agent belongs to the workflow's org or to the
 * shared 'All Organizations' sentinel.  This is the async companion to
 * validateDefinition's pure checks: validateDefinition rejects
 * missing/placeholder agentIds, while this confirms the referenced agents
 * actually exist and are org-accessible before a workflow may transition to
 * PUBLISHED.
 *
 * Org-scoping (finding H21): agents whose orgId differs from the
 * workflow's orgId AND is not 'All Organizations' are treated as missing
 * (reported as absent rather than foreign to avoid an existence oracle).
 *
 * Returns the list of { nodeId, agentId } references that do NOT resolve.
 * An empty list means every referenced agent exists and is org-accessible.
 */
async function verifyAgentsExist(
  definitionJson: string,
  workflowOrgId: string,
): Promise<{ ok: boolean; missing: { nodeId: string; agentId: string }[] }> {
  let definition: ParsedWorkflowDefinition;
  try {
    definition = JSON.parse(definitionJson);
  } catch {
    // Malformed definitions are caught by the pure validator; nothing to check.
    return { ok: true, missing: [] };
  }

  const nodes: WorkflowDefinitionNode[] = definition.nodes || [];
  const agentIds = Array.from(
    new Set(
      nodes
        .map((n) => n.agentId)
        .filter((a): a is string => typeof a === "string" && a.length > 0),
    ),
  );

  if (agentIds.length === 0) {
    return { ok: true, missing: [] };
  }

  // BatchGetItem against the agents table, chunked to the 100-key limit.
  // Read the table name at call time (module-load env may not be set under test).
  const agentConfigTable = process.env.AGENT_CONFIG_TABLE!;
  const existing = new Set<string>();
  for (let i = 0; i < agentIds.length; i += 100) {
    const chunk = agentIds.slice(i, i + 100);
    const result = await docClient.send(
      new BatchGetCommand({
        RequestItems: {
          [agentConfigTable]: {
            Keys: chunk.map((agentId) => ({ agentId })),
          },
        },
      }),
    );
    for (const item of result.Responses?.[agentConfigTable] || []) {
      if (item && typeof item.agentId === "string") {
        // Org-scoping (finding H21): the agent must belong to the
        // workflow's own org or to the shared 'All Organizations'
        // sentinel.  Agents from a foreign org are treated as missing
        // (no existence oracle).
        const agentOrg =
          typeof item.orgId === "string" ? item.orgId : undefined;
        if (agentOrg === workflowOrgId || agentOrg === "All Organizations") {
          existing.add(item.agentId);
        }
      }
    }
  }

  const missing: { nodeId: string; agentId: string }[] = [];
  for (const node of nodes) {
    if (
      typeof node.agentId === "string" &&
      node.agentId.length > 0 &&
      !existing.has(node.agentId)
    ) {
      missing.push({ nodeId: node.id, agentId: node.agentId });
    }
  }

  return { ok: missing.length === 0, missing };
}

// Exported for reuse by intake-orchestration-resolver (the IAM-only intake
// blueprint mutation delegates here so the definition validator and the
// agent-existence gate stay in exactly one place). The event parameter only
// feeds extractOrgFromEvent(unknown), hence the wide type.
export async function publishWorkflow(
  workflowId: string,
  userId: string,
  event: unknown,
): Promise<unknown> {
  const workflow = await getWorkflow(workflowId, userId, event, "write");
  if (!workflow) {
    throw new Error("Workflow not found");
  }

  const validation = validateDefinition(workflow.definition);
  if (!validation.valid) {
    throw new Error(`Validation failed: ${validation.errors.join("; ")}`);
  }

  // A workflow cannot reach PUBLISHED until every node's agentId resolves to an
  // existing agent. If any reference is unresolved, reject and stay DRAFT.
  const existence = await verifyAgentsExist(
    workflow.definition,
    workflow.orgId,
  );
  if (!existence.ok) {
    const details = existence.missing
      .map((m) => `node '${m.nodeId}' -> agentId '${m.agentId}'`)
      .join("; ");
    throw new Error(
      `Validation failed: workflow references agents that do not exist: ${details}. ` +
        `Map each node to an existing agent before publishing; the workflow remains DRAFT.`,
    );
  }

  // Every node's modelOverride must reference an enabled catalog model at the
  // moment of publish (a model disabled since save blocks publishing).
  const invalidOverride = await findInvalidNodeModelOverride(
    workflow.definition,
  );
  if (invalidOverride) {
    throw new Error(
      `Validation failed: ${invalidOverride}. ` +
        `Choose an enabled model for that node before publishing; the workflow remains DRAFT.`,
    );
  }

  // CIT-853: the workflow-level modelOverride reaches every node (the step
  // runner merges the workflow configuration into each node's), so it must
  // reference an enabled catalog model at publish as a node's does.
  const invalidWorkflowOverride = await findInvalidWorkflowModelOverride(
    workflow.configuration,
  );
  if (invalidWorkflowOverride) {
    throw new Error(
      `Validation failed: ${invalidWorkflowOverride}. ` +
        `Choose an enabled model for the workflow configuration before publishing; the workflow remains DRAFT.`,
    );
  }

  // The checks above validated the definition of the row as read at
  // workflow.version. The write is conditional on that version, so an
  // updateWorkflow that swapped in an unvalidated definition in between makes
  // it fail instead of publishing (and ledgering) a definition nobody checked.
  //
  // Governance-ledger audit row (scope 'workflow-publish-approval'), committed
  // in the SAME TransactWriteItems call as the status write (CIT-698): either
  // the workflow is PUBLISHED and the row exists, or neither was written. A
  // LedgerWriteError fails the mutation and nothing is committed. The tenant is
  // the workflow row's own org (never client input); a blank org is refused by
  // the writer before any write.
  const now = new Date().toISOString();
  const nextVersion = workflow.version + 1;
  try {
    await commitWithAuditRow(
      {
        scope: "workflow-publish-approval",
        decision: "permit",
        requestingAgent: "workflow-publish-approval",
        targetAgent: workflowId,
        reason: `Workflow ${workflowId} published by ${userId}`,
        orgId: workflow.orgId ?? "",
        decidedBy: userId,
        workflowId,
      },
      {
        Update: {
          TableName: WORKFLOWS_TABLE,
          Key: { workflowId },
          UpdateExpression:
            "SET #status = :status, #updatedAt = :updatedAt, #version = :nextVersion",
          ConditionExpression: "#version = :validatedVersion",
          ExpressionAttributeNames: {
            "#status": "status",
            "#updatedAt": "updatedAt",
            "#version": "version",
          },
          ExpressionAttributeValues: {
            ":status": "PUBLISHED",
            ":updatedAt": now,
            ":nextVersion": nextVersion,
            ":validatedVersion": workflow.version,
          },
        },
      },
    );
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      throw new Error(
        "Conflict: workflow was modified concurrently. Please retry.",
      );
    }
    throw error;
  }

  await emitEvent("workflow.published", {
    workflowId,
    orgId: workflow.orgId,
    userId,
  });

  // The transaction returns no item: the response is the row as read, with the
  // three attributes the transaction set.
  return {
    ...workflow,
    status: "PUBLISHED",
    updatedAt: now,
    version: nextVersion,
  };
}

/**
 * The id of the app a workflow is bound to when that app's #META status is
 * PUBLISHED, else null. A workflow with no (or a placeholder) appId, an app
 * row that is gone, or an app in any other status gives null. The app is read
 * with a consistent read, and a failed read rejects, so callers fail closed.
 * Shared by unpublishWorkflow and updateWorkflow, which both refuse to take a
 * workflow out of PUBLISHED underneath a live app.
 */
async function publishedBoundAppId(workflow: {
  appId?: unknown;
}): Promise<string | null> {
  const appId =
    typeof workflow.appId === "string" &&
    workflow.appId !== "" &&
    workflow.appId !== "undefined"
      ? workflow.appId
      : null;
  if (!appId) return null;
  const appResult = await docClient.send(
    new GetCommand({
      TableName: APPS_TABLE,
      Key: { appId },
      ConsistentRead: true,
    }),
  );
  return appResult.Item?.status === "PUBLISHED" ? appId : null;
}

/**
 * The audit trail of a PUBLISHED -> DRAFT move: the workflow.unpublished event
 * and the governance-ledger row (scope 'workflow-unpublish'), the counterpart
 * of publishWorkflow's 'workflow-publish-approval' row. Shared by
 * unpublishWorkflow and by updateWorkflow's reset on a definition change, so
 * both leave the same record. Call it after the workflow is DRAFT, before the
 * response. FAIL-CLOSED: a LedgerWriteError fails the mutation. The tenant is
 * the workflow row's own org (never client input); a blank org is refused by
 * the writer.
 */
async function recordUnpublish(
  workflowId: string,
  orgId: string | undefined,
  userId: string,
  reason: string,
): Promise<void> {
  await emitEvent("workflow.unpublished", {
    workflowId,
    orgId,
    userId,
  });

  await writeAuditRow({
    scope: "workflow-unpublish",
    decision: "permit",
    requestingAgent: "workflow-unpublish",
    targetAgent: workflowId,
    reason,
    orgId: orgId ?? "",
    decidedBy: userId,
    workflowId,
  });
}

/**
 * CIT-853: the keys of a workflow's `configuration` that change what a run
 * does. startExecution and the public app invoke copy the configuration into
 * the run snapshot and the step runner merges it into every node's
 * configuration: the worker reads `modelOverride` and `systemPromptAddition`
 * from it and the step runner reads `compensation`. Any other key is carried
 * through untouched; the frontend writes `agentProperties` (Tool Bindings)
 * and `integrations` through the same mutations.
 */
const RUNTIME_CONFIGURATION_KEYS: ReadonlySet<string> = new Set([
  "modelOverride",
  "systemPromptAddition",
  "compensation",
]);

/**
 * The worker skips a `systemPromptAddition` longer than this
 * (WORKER_MAX_PROMPT_ADDITION_CHARS, default 4000; the UI's
 * MAX_SYSTEM_PROMPT_ADDITION_CHARS mirrors it). Refusing it at save tells the
 * author instead of silently running without it.
 */
const MAX_SYSTEM_PROMPT_ADDITION_CHARS = 4000;

/** A configuration as a plain object; anything else (or bad JSON) is `{}`. */
function parseConfigurationObject(value: unknown): Record<string, unknown> {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return {};
    }
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

/**
 * The rule for a write of the workflow-level configuration (CIT-853), the
 * counterpart of the definition rule in updateWorkflow (CIT-588), split by key.
 * Only keys whose value changed count; a save that repeats the stored values
 * is not a change.
 *
 *  - A changed runtime key (RUNTIME_CONFIGURATION_KEYS) on a PUBLISHED workflow
 *    is refused while the bound app is PUBLISHED, else the workflow goes back
 *    to DRAFT in the same conditional write (`resetToDraft`) and the caller
 *    ledgers the unpublish. It has to be published again, and publishing
 *    checks it (publishWorkflow reads the workflow-level `modelOverride`).
 *  - A changed key that is not a runtime key (`agentProperties`, an unknown
 *    key) needs the owner of the bound app when that app is PUBLISHED, as
 *    publishWorkflow does (CIT-630). In every other case it is unchanged, so
 *    Tool Bindings stay editable.
 *  - A changed `systemPromptAddition` over the worker's cap is refused at save,
 *    whatever the status.
 *
 * Throws before anything is written. The status and version the decision was
 * made from are the caller's to put in its write condition.
 */
async function gateConfigurationChange(
  existing: { status?: unknown; appId?: unknown; configuration?: unknown },
  nextConfiguration: unknown,
  event: WorkflowResolverEvent,
): Promise<{ resetToDraft: boolean; runtimeKeys: string[] }> {
  const before = parseConfigurationObject(existing.configuration);
  const after = parseConfigurationObject(nextConfiguration);
  const changed = [
    ...new Set([...Object.keys(before), ...Object.keys(after)]),
  ].filter((key) => !isDeepStrictEqual(before[key], after[key]));

  const addition = after.systemPromptAddition;
  if (
    changed.includes("systemPromptAddition") &&
    typeof addition === "string" &&
    addition.length > MAX_SYSTEM_PROMPT_ADDITION_CHARS
  ) {
    throw new Error(
      `Invalid workflow configuration: systemPromptAddition is ${addition.length} characters; the limit is ${MAX_SYSTEM_PROMPT_ADDITION_CHARS}`,
    );
  }

  const runtimeKeys = changed.filter((key) =>
    RUNTIME_CONFIGURATION_KEYS.has(key),
  );
  const otherKeys = changed.filter(
    (key) => !RUNTIME_CONFIGURATION_KEYS.has(key),
  );
  const mustRepublish =
    runtimeKeys.length > 0 && existing.status === "PUBLISHED";
  if (!mustRepublish && otherKeys.length === 0) {
    return { resetToDraft: false, runtimeKeys };
  }

  const publishedAppId = await publishedBoundAppId(existing);
  if (mustRepublish && publishedAppId) {
    throw new Error(
      `Cannot change ${runtimeKeys.join(", ")} in the configuration of a published workflow: it is bound to app ${publishedAppId}, which is PUBLISHED. ` +
        `Unpublish the app first.`,
    );
  }
  if (otherKeys.length > 0 && publishedAppId) {
    await assertAppOwner(publishedAppId, event);
  }
  return { resetToDraft: mustRepublish, runtimeKeys };
}

/**
 * Moves a PUBLISHED workflow back to DRAFT so it can be edited or deleted
 * (deleteWorkflow refuses PUBLISHED). Same access and role-gate category as
 * publishWorkflow.
 *
 * Refused while the workflow is still bound to an app whose #META status is
 * PUBLISHED: that app serves the workflow, and unpublishing it underneath
 * the live endpoint would leave a published app with a DRAFT workflow. The
 * app is read with a consistent read, and a failed read fails the call.
 * A dangling appId (the app row is gone) does not block.
 *
 * Idempotent: a workflow that is not PUBLISHED is returned unchanged, with no
 * write, event or ledger row.
 *
 * The status write is conditional on the workflow still being PUBLISHED. The
 * app check and that write are not one transaction, so an app published in
 * between is not caught; the result is a PUBLISHED app with a DRAFT
 * workflow, which is repaired by publishing the workflow again.
 */
async function unpublishWorkflow(
  workflowId: string,
  userId: string,
  event: unknown,
): Promise<unknown> {
  const workflow = await getWorkflow(workflowId, userId, event, "write");
  if (!workflow) {
    throw new Error("Workflow not found");
  }

  if (workflow.status !== "PUBLISHED") {
    return workflow;
  }

  const publishedAppId = await publishedBoundAppId(workflow);
  if (publishedAppId) {
    throw new Error(
      `Cannot unpublish workflow ${workflowId}: it is bound to app ${publishedAppId}, which is PUBLISHED. ` +
        `Unpublish the app first.`,
    );
  }

  const now = new Date().toISOString();
  let updated: Record<string, unknown> | undefined;
  try {
    const result = await docClient.send(
      new UpdateCommand({
        TableName: WORKFLOWS_TABLE,
        Key: { workflowId },
        UpdateExpression:
          "SET #status = :status, #updatedAt = :updatedAt, #version = :nextVersion",
        ConditionExpression:
          "#status = :published AND #version = :validatedVersion",
        ExpressionAttributeNames: {
          "#status": "status",
          "#updatedAt": "updatedAt",
          "#version": "version",
        },
        ExpressionAttributeValues: {
          ":status": "DRAFT",
          ":published": "PUBLISHED",
          ":updatedAt": now,
          ":nextVersion": workflow.version + 1,
          ":validatedVersion": workflow.version,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    updated = result.Attributes;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      throw new Error(
        "Conflict: workflow was modified concurrently. Please retry.",
      );
    }
    throw error;
  }

  await recordUnpublish(
    workflowId,
    workflow.orgId,
    userId,
    `Workflow ${workflowId} unpublished by ${userId}`,
  );

  return updated;
}

async function updateWorkflowConfiguration(
  workflowId: string,
  configurationJson: string,
  version: number,
  userId: string,
  event: WorkflowResolverEvent,
): Promise<unknown> {
  const existing = await getWorkflow(workflowId, userId, event, "write");
  if (!existing) {
    throw new Error("Workflow not found");
  }

  // CIT-756: same rule as updateWorkflow: the client's version must be the
  // version of the row that was read.
  if (version !== existing.version) {
    throw new Error(
      "Conflict: workflow was modified concurrently. Please retry.",
    );
  }

  const existingConfig = existing.configuration
    ? typeof existing.configuration === "string"
      ? JSON.parse(existing.configuration)
      : existing.configuration
    : {};
  const newConfig = JSON.parse(configurationJson);

  // Shallow merge at top-level keys
  const merged = { ...existingConfig, ...newConfig };

  // CIT-853: the configuration is runtime input too; see
  // gateConfigurationChange for the rule. The write below is conditioned on
  // the version and the status of the row this decision was made from.
  const gate = await gateConfigurationChange(existing, merged, event);

  const now = new Date().toISOString();

  try {
    const result = await docClient.send(
      new UpdateCommand({
        TableName: WORKFLOWS_TABLE,
        Key: { workflowId },
        UpdateExpression: `SET #configuration = :configuration, #updatedAt = :updatedAt, #version = :nextVersion${
          gate.resetToDraft ? ", #status = :draftStatus" : ""
        }`,
        ConditionExpression:
          "version = :currentVersion AND #status = :existingStatus",
        ExpressionAttributeNames: {
          "#configuration": "configuration",
          "#updatedAt": "updatedAt",
          "#version": "version",
          "#status": "status",
        },
        ExpressionAttributeValues: {
          ":configuration": JSON.stringify(merged),
          ":updatedAt": now,
          ":nextVersion": version + 1,
          ":currentVersion": version,
          ":existingStatus": existing.status,
          ...(gate.resetToDraft ? { ":draftStatus": "DRAFT" } : {}),
        },
        ReturnValues: "ALL_NEW",
      }),
    );

    // orgId (chatter-producer stamping fix): see call site above.
    await emitEvent("workflow.updated", {
      workflowId,
      userId,
      changes: { configuration: merged },
      orgId: existing.orgId,
    });

    if (gate.resetToDraft) {
      await recordUnpublish(
        workflowId,
        existing.orgId,
        userId,
        `Workflow ${workflowId} reset to DRAFT by ${userId}: its runtime configuration (${gate.runtimeKeys.join(", ")}) changed while PUBLISHED, so it must be published again`,
      );
    }

    return result.Attributes;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      throw new Error(
        "Conflict: workflow was modified concurrently. Please retry.",
      );
    }
    throw error;
  }
}

// Exported for reuse by intake-orchestration-resolver (the IAM-only intake
// import mutation delegates here so the published-only gate, agentMapping
// rewrite, app.workflowIds append and workflow.imported event stay in
// exactly one place). The event parameter only feeds
// extractOrgFromEvent(unknown), hence the wide type.
export async function importBlueprint(
  blueprintId: string,
  appId: string,
  name: string | undefined,
  agentMapping: string | Record<string, string> | undefined,
  userId: string,
  event: unknown,
): Promise<unknown> {
  // Get the blueprint
  const blueprintResult = await docClient.send(
    new GetCommand({
      TableName: WORKFLOWS_TABLE,
      Key: { workflowId: blueprintId },
    }),
  );

  const blueprint = blueprintResult.Item;

  // Org-scoping (finding C17): the source blueprint must exist, be
  // PUBLISHED, and belong to the caller's org OR be a shared 'system'
  // blueprint.  Missing and foreign blueprints return the same
  // CrossOrgAccessError to avoid an existence oracle.  Admin callers
  // bypass the org check (they may import from any org's blueprint).
  if (!blueprint || blueprint.status !== "PUBLISHED") {
    throw new CrossOrgAccessError("Access denied");
  }
  if (!isAdminFromEvent(event)) {
    const callerOrg = await extractOrgFromEvent(event);
    const bpOrg =
      typeof blueprint.orgId === "string" ? blueprint.orgId : undefined;
    if (!callerOrg || !bpOrg || (bpOrg !== callerOrg && bpOrg !== SYSTEM_ORG)) {
      throw new CrossOrgAccessError("Access denied");
    }
  }

  // Get the target app
  const appResult = await docClient.send(
    new GetCommand({
      TableName: APPS_TABLE,
      Key: { appId },
    }),
  );

  const app = appResult.Item;
  if (!app) {
    throw new Error("App not found");
  }

  // Admin cross-org bypass (finding b7ef1a41), mirroring the shared
  // assertRowOrg gate (row-org-access.ts) already used by getWorkflow: admins
  // may import a blueprint into any org's app; non-admins are reconciled
  // against their server-derived org and denied (fail-closed) when that
  // org is unresolvable.
  await assertRowOrg(app as { orgId?: unknown }, event, "write");
  auditCrossOrg(event, "workflow-resolver#importBlueprint", "write", [
    blueprint.orgId,
    app.orgId,
  ]);

  // CIT-630: the workflow set of a PUBLISHED app is frozen. The binding
  // service refuses too, but only after the workflow row below is written, so
  // refuse here first and leave no orphan row behind.
  if (app.status === "PUBLISHED") {
    throw new PublishedAppBindingError(appId);
  }

  const now = new Date().toISOString();
  const workflowId = uuidv4();

  // Deep-copy the definition (stored as JSON string in DynamoDB), then apply the
  // optional agentMapping to rewrite each node's placeholder/slot agentId to the
  // caller-chosen real agentId. Nodes whose agentId is not present in the mapping
  // are left unchanged. Contract: agentMapping = { [placeholderAgentId]: realAgentId }.
  const definitionStr =
    typeof blueprint.definition === "string"
      ? blueprint.definition
      : JSON.stringify(blueprint.definition);
  const parsedDefinition = JSON.parse(definitionStr);

  const mapping: Record<string, string> =
    typeof agentMapping === "string"
      ? agentMapping.trim()
        ? JSON.parse(agentMapping)
        : {}
      : agentMapping || {};

  if (
    parsedDefinition &&
    Array.isArray(parsedDefinition.nodes) &&
    Object.keys(mapping).length > 0
  ) {
    for (const node of parsedDefinition.nodes) {
      if (
        node &&
        typeof node.agentId === "string" &&
        Object.prototype.hasOwnProperty.call(mapping, node.agentId)
      ) {
        node.agentId = mapping[node.agentId];
      }
    }
  }

  const definition = JSON.stringify(parsedDefinition);

  const workflow = {
    workflowId,
    orgId: app.orgId,
    name: name || `${blueprint.name} (Copy)`,
    description: blueprint.description || "",
    status: "DRAFT",
    isBlueprint: "false",
    definition,
    configuration: blueprint.configuration || null,
    version: 1,
    versionHistory: [],
    appId,
    createdBy: userId,
    createdAt: now,
    updatedAt: now,
    metadata: blueprint.metadata || null,
  };

  // Put the new workflow
  await docClient.send(
    new PutCommand({
      TableName: WORKFLOWS_TABLE,
      Item: workflow,
    }),
  );

  // CIT-286: bind via the shared service (atomic TransactWrite +
  // registry mirror when available). The workflow was just created with
  // appId set on the row, so the TransactWrite's condition will pass
  // (appId already equals this app).
  await bindingServiceBind(
    getBindingDeps(),
    appId,
    workflowId,
    { userId },
    { skipWorkflowPreCheck: true },
  );

  await emitEvent("workflow.imported", {
    blueprintId,
    workflowId,
    appId,
    userId,
  });

  return workflow;
}

async function importWorkflowFn(
  input: ImportWorkflowInput,
  userId: string,
  event?: unknown,
): Promise<unknown> {
  const { orgId: inputOrgId, workflowJson, name } = input;

  // Org derivation (finding 2c262386 — primary case): importWorkflow let a
  // caller plant a DRAFT workflow into ANOTHER tenant's workspace by setting
  // orgId=victim. Same reject-not-coerce convention as createWorkflow/
  // decision b5d463f2: derive the caller's org server-side and refuse a
  // mismatched client value BEFORE any DynamoDB write. Fail closed when the
  // caller's org cannot be resolved at all.
  const callerOrgId = await extractOrgFromEvent(event);
  if (!callerOrgId) {
    throw new Error("Access denied: unable to resolve caller organization");
  }
  if (inputOrgId && inputOrgId !== callerOrgId) {
    throw new Error(
      "Access denied: orgId does not match caller's organization",
    );
  }
  const orgId = callerOrgId;

  let parsed: {
    name?: string;
    description?: string;
    definition?: string;
    configuration?: string | null;
    metadata?: string | null;
  };
  try {
    parsed = JSON.parse(workflowJson);
  } catch {
    throw new Error("Invalid JSON in workflow import");
  }

  // Validate the definition exists
  if (!parsed.definition) {
    throw new Error("Imported workflow must contain a definition");
  }

  // Validate definition structure, incl. no reserved ledger-key delimiter
  // in node ids (WF-01 AC 12 / f9ceb38e TS-side residual — this write site
  // previously bypassed validateDefinitionStructure entirely).
  const importValidation = validateDefinitionStructure(parsed.definition);
  if (!importValidation.valid) {
    throw new Error(
      `Invalid workflow definition: ${importValidation.errors.join("; ")}`,
    );
  }

  const now = new Date().toISOString();
  const workflowId = uuidv4();

  const workflow = {
    workflowId,
    orgId,
    name: name || parsed.name || "Imported Workflow",
    description: parsed.description || "",
    status: "DRAFT",
    isBlueprint: "false",
    definition: parsed.definition,
    configuration: parsed.configuration || null,
    version: 1,
    versionHistory: [],
    appId: null,
    createdBy: userId,
    createdAt: now,
    updatedAt: now,
    metadata: parsed.metadata || null,
  };

  await docClient.send(
    new PutCommand({
      TableName: WORKFLOWS_TABLE,
      Item: workflow,
    }),
  );

  return workflow;
}

async function exportWorkflow(
  workflowId: string,
  userId: string,
  event: WorkflowResolverEvent,
): Promise<unknown> {
  const workflow = await getWorkflow(workflowId, userId, event, "read");
  if (!workflow) {
    throw new Error("Workflow not found");
  }

  return JSON.stringify({
    name: workflow.name,
    description: workflow.description,
    definition: workflow.definition,
    configuration: workflow.configuration,
    metadata: workflow.metadata,
    status: workflow.status,
    version: workflow.version,
  });
}

async function getWorkflowVersion(
  workflowId: string,
  version: number,
  userId: string,
  event: WorkflowResolverEvent,
): Promise<unknown> {
  const workflow = await getWorkflow(workflowId, userId, event, "read");
  if (!workflow) {
    throw new Error("Workflow not found");
  }

  // If requesting current version, return as-is
  if (workflow.version === version) {
    return workflow;
  }

  // Look in versionHistory
  const history = workflow.versionHistory || [];
  const entry = history.find((h) => h.version === version);
  if (!entry) {
    throw new Error(`Version ${version} not found`);
  }

  return {
    ...workflow,
    definition: entry.definition,
    version: entry.version,
  };
}

async function listAppWorkflows(
  appId: string,
  userId: string,
  event: WorkflowResolverEvent,
): Promise<unknown[]> {
  // Get the app first
  const appResult = await docClient.send(
    new GetCommand({
      TableName: APPS_TABLE,
      Key: { appId },
    }),
  );

  const app = appResult.Item;
  if (!app) {
    throw new Error("App not found");
  }

  // Admin cross-org read bypass (finding b7ef1a41), mirroring the shared
  // assertRowOrg gate (row-org-access.ts) already used by getWorkflow: admins
  // may list any org's app workflows; non-admins are reconciled against
  // their server-derived org and denied (fail-closed) when that org is
  // unresolvable.
  await assertRowOrg(app as { orgId?: unknown }, event, "read");

  const workflowIds: string[] = app.workflowIds || [];
  if (workflowIds.length === 0) {
    return [];
  }

  // BatchGetItem for workflows
  const keys = workflowIds.map((id) => ({ workflowId: id }));
  const tableName = process.env.WORKFLOWS_TABLE!;
  const result = await docClient.send(
    new BatchGetCommand({
      RequestItems: {
        [tableName]: {
          Keys: keys,
        },
      },
    }),
  );

  // The app's workflowIds list is not proof that each row belongs to the
  // caller's org (a stale or foreign id may sit in it), so every row is
  // filtered individually. Admins see all rows; non-admins need a matching
  // orgId on the row (rows without one are dropped).
  const rows = (result.Responses?.[tableName] || []) as {
    orgId?: unknown;
  }[];
  const visible: unknown[] = [];
  for (const row of rows) {
    if (await canCallerSeeRow(row, event)) visible.push(row);
  }
  return visible;
}

async function emitEvent(eventType: string, detail: unknown): Promise<void> {
  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          Source: "citadel.workflows",
          DetailType: eventType,
          Detail: JSON.stringify(detail),
          EventBusName: EVENT_BUS_NAME,
        },
      ],
    }),
  );
}
