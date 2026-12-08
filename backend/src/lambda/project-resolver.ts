import { summarizeAppSyncEvent } from "../utils/redact-auth";
import { AppSyncResolverEvent, AppSyncResolverHandler } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  ScanCommand,
  QueryCommand,
  type NativeAttributeValue,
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
  requireCallerOrg,
} from "../utils/auth-event";
import { auditCrossOrg } from "../utils/platform-admin-audit";
import { assertWriteAllowed } from "../utils/write-gate";
import { LifecycleManager, PROJECT_TRANSITIONS } from "../adapters/lifecycle";
import { projectAccessAllowed } from "../utils/project-access-policy";
import {
  isGrandfatheredDecision,
  emitGrandfatheredBypass,
} from "../utils/is-grandfathered";
import { decideGateOutcome } from "../utils/governance-gate-decision";
import { emitMetrics } from "../utils/emf";
import {
  METRIC_NAMESPACE,
  METRIC_PROJECT_PHASE_GATE_WOULD_BLOCK,
  DIMENSION_GATE,
} from "../utils/metrics-constants";
import { listADRsForProject } from "./adr-resolver";
import { listExecutionSpecifications } from "./execspec-resolver";
import { getAgentDesignAssessment } from "./agent-design-assessment-resolver";

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);
const eventBridgeClient = new EventBridgeClient({});

const PROJECTS_TABLE = process.env.PROJECTS_TABLE!;
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME!;
interface Project {
  id: string;
  name: string;
  status: string;
  currentModule: {
    id: string;
    name: string;
    description: string;
    status: string;
    agentId: string;
  };
  progress: {
    overall: number;
    assessment: number;
    design: number;
    planning: number;
    implementation: number;
    currentPhase: string;
    estimatedCompletion?: string;
  };
  createdAt: string;
  updatedAt: string;
  owner: string;
  description?: string;
  requirements?: string;
  /** Tenant the project belongs to — persisted on create, used for org-scoped access checks. */
  organization?: string;
  /** D-02 optimistic-locking counter — absent on rows written before locking landed. */
  version?: number;
  // governance archetype classification.
  // archetypeStatus defaults to PENDING when absent; normaliseArchetype
  // handles grandfathering for DDB rows written before this story.
  archetype?: "MONOLITHIC_DB" | "ENTERPRISE_APP_SPRAWL" | "HYBRID_IT_OT";
  archetypeConfidence?: number;
  archetypeStatus?: "PENDING" | "CLASSIFIED" | "PENDING_ESCALATION";
}

/** Filter accepted by listProjects — mirrors the GraphQL ProjectFilter input. */
interface ProjectFilter {
  status?: string;
  createdAfter?: string;
  createdBefore?: string;
}

/** Input accepted by createProject — mirrors the GraphQL CreateProjectInput. */
interface CreateProjectInput {
  name: string;
  description?: string;
  requirements?: string;
}

/** Input accepted by updateProject — mirrors the GraphQL UpdateProjectInput. */
interface UpdateProjectInput {
  name?: string;
  description?: string;
  requirements?: string;
  status?: string;
  archetype?: "MONOLITHIC_DB" | "ENTERPRISE_APP_SPRAWL" | "HYBRID_IT_OT";
  archetypeConfidence?: number;
  archetypeStatus?: "PENDING" | "CLASSIFIED" | "PENDING_ESCALATION";
}

/** File descriptor accepted by uploadDocument. */
interface UploadDocumentFile {
  bucket?: string;
  key?: string;
  [key: string]: unknown;
}

/**
 * Union of the arguments AppSync passes for the fields this resolver serves.
 * Compile-time shape only — AppSync populates just the fields relevant to
 * each GraphQL operation at runtime.
 */
interface HandlerArgs {
  id: string;
  filter?: ProjectFilter;
  nextToken?: string;
  input: CreateProjectInput & UpdateProjectInput;
  projectId: string;
  file: UploadDocumentFile;
}

type ResolverEvent = AppSyncResolverEvent<HandlerArgs>;

/**
 * Normalises archetype attributes on a Project read from DynamoDB.
 *
 * DynamoDB is schemaless, so projects created before archetype
 * classification was introduced do not
 * carry any archetype* attributes. We treat missing archetypeStatus as
 * PENDING so clients see a consistent, non-null value without any
 * backfill migration.
 */
function normaliseArchetype<T extends Partial<Project> | null | undefined>(
  project: T,
): T {
  if (!project) return project;
  if (!(project as Project).archetypeStatus) {
    (project as Project).archetypeStatus = "PENDING";
  }
  return project;
}

export const handler: AppSyncResolverHandler<HandlerArgs, unknown> = async (
  event,
) => {
  console.log(
    "Project resolver event:",
    JSON.stringify(summarizeAppSyncEvent(event)),
  );

  const { info, arguments: args, identity } = event;
  const fieldName = info.fieldName;
  const userId = getUserId(identity);

  try {
    await gateProjectWrite(fieldName, args, event);
    switch (fieldName) {
      case "getProject":
        return await getProject(args.id, userId, event);
      case "listProjects":
        return await listProjects(args.filter, userId, event, args.nextToken);
      case "createProject":
        return await createProject(args.input, userId, event);
      case "updateProject":
        return await updateProject(args.id, args.input, userId, event);
      case "uploadDocument":
        return await uploadDocument(args.projectId, args.file, userId, event);
      default:
        throw new Error(`Unknown field: ${fieldName}`);
    }
  } catch (error) {
    console.error("Project resolver error:", error);
    throw error;
  }
};

/**
 * Role gate for the client-facing write fields (staged enforcement: see
 * utils/write-gate.ts). Runs before any DynamoDB access; read fields pass.
 */
async function gateProjectWrite(
  fieldName: string,
  args: HandlerArgs,
  event: ResolverEvent,
): Promise<void> {
  if (fieldName === "createProject") {
    await assertWriteAllowed("project", event, { action: "create" });
  } else if (fieldName === "updateProject") {
    await assertWriteAllowed("project", event, {
      action: "update",
      projectId: args.id,
    });
  } else if (fieldName === "uploadDocument") {
    await assertWriteAllowed("project", event, {
      action: "upload",
      projectId: args.projectId,
    });
  }
}

async function getProject(
  id: string,
  userId: string,
  event: ResolverEvent,
): Promise<Project | null> {
  const command = new GetCommand({
    TableName: PROJECTS_TABLE,
    Key: { id },
  });

  const result = await docClient.send(command);

  if (!result.Item) {
    return null;
  }

  const project = result.Item as Project;

  // Admins can open any project regardless of org — mirrors the listProjects
  // admin bypass (full scan, no org filter). Without this, admins could see
  // cross-org projects in listProjects but not open them individually.
  if (isAdminFromEvent(event)) {
    auditCrossOrg(
      event,
      "project-resolver#getProject",
      "read",
      project.organization,
    );
    return normaliseArchetype(project) as Project;
  }

  // Check if user has access to this project
  // Allow access if the user is in the project's organization; the owner is
  // trusted only for a legacy project that carries no organization.
  const userOrganization = await extractOrgFromEvent(event);

  const hasAccess = projectAccessAllowed(project, userId, userOrganization);

  if (!hasAccess) {
    throw new Error("Access denied");
  }

  return normaliseArchetype(project) as Project;
}

async function listProjects(
  filter: ProjectFilter | undefined,
  _userId: string,
  event: ResolverEvent,
  nextToken?: string,
): Promise<{ items: Project[]; nextToken?: string }> {
  // Admins see every project across every org — full table scan, no
  // organization filter, with the same status/createdAfter/createdBefore
  // filters applied as the non-admin path and pagination support.
  if (isAdminFromEvent(event)) {
    const command = new ScanCommand({
      TableName: PROJECTS_TABLE,
      ExclusiveStartKey: nextToken
        ? (JSON.parse(nextToken) as Record<string, NativeAttributeValue>)
        : undefined,
    });

    const result = await docClient.send(command);

    let items = (result.Items || []) as Project[];
    items = applyProjectFilters(items, filter);
    auditCrossOrg(event, "project-resolver#listProjects", "read", () =>
      items.map((p) => p.organization),
    );

    return {
      items: items.map((p) => normaliseArchetype(p)!),
      nextToken: result.LastEvaluatedKey
        ? JSON.stringify(result.LastEvaluatedKey)
        : undefined,
    };
  }

  // Non-admins are scoped to their own organization. Missing/empty org
  // claims now DENY the request (CIT-252 C15, fail-closed) instead of
  // pooling the caller into a shared "Default" org — requireCallerOrg
  // throws OrgUnresolvedError when the claim is absent.
  const userOrganization = await requireCallerOrg(event, "ProjectResolver");

  const command = new QueryCommand({
    TableName: PROJECTS_TABLE,
    IndexName: "OrganizationIndex",
    KeyConditionExpression: "organization = :org",
    ExpressionAttributeValues: {
      ":org": userOrganization,
    },
    ScanIndexForward: false, // Sort by createdAt descending (newest first)
    ExclusiveStartKey: nextToken
      ? (JSON.parse(nextToken) as Record<string, NativeAttributeValue>)
      : undefined,
  });

  const result = await docClient.send(command);

  const items = applyProjectFilters((result.Items || []) as Project[], filter);

  return {
    items: items.map((p) => normaliseArchetype(p)!),
    nextToken: result.LastEvaluatedKey
      ? JSON.stringify(result.LastEvaluatedKey)
      : undefined,
  };
}

/** Applies the optional status/createdAfter/createdBefore filters shared by every listProjects path. */
function applyProjectFilters(
  items: Project[],
  filter: ProjectFilter | undefined,
): Project[] {
  if (!filter) return items;

  let filtered = items;
  if (filter.status) {
    filtered = filtered.filter((item) => item.status === filter.status);
  }
  if (filter.createdAfter) {
    filtered = filtered.filter(
      (item) => item.createdAt >= filter.createdAfter!,
    );
  }
  if (filter.createdBefore) {
    filtered = filtered.filter(
      (item) => item.createdAt <= filter.createdBefore!,
    );
  }
  return filtered;
}

async function createProject(
  input: CreateProjectInput,
  userId: string,
  event: ResolverEvent,
): Promise<Project> {
  const now = new Date().toISOString();
  const projectId = uuidv4();

  // Get user's organization — fail closed (CIT-252 C15). An org-less
  // caller is refused with OrgUnresolvedError instead of having the project
  // stamped with a shared "Default" org.
  const userOrganization = await requireCallerOrg(event, "ProjectResolver");

  const project: Project = {
    id: projectId,
    name: input.name,
    description: input.description || "",
    requirements: input.requirements || "",
    status: "CREATED",
    currentModule: {
      id: "assessment",
      name: "Document Assessment",
      description: "Initial document review and analysis",
      status: "PENDING",
      agentId: "agent1",
    },
    progress: {
      overall: 0,
      assessment: 0,
      design: 0,
      planning: 0,
      implementation: 0,
      currentPhase: "CREATED",
    },
    createdAt: now,
    updatedAt: now,
    owner: userId,
    organization: userOrganization,
    // new projects start PENDING; archetype/archetypeConfidence
    // stay absent until an archetype classifier populates them.
    archetypeStatus: "PENDING",
  };

  const command = new PutCommand({
    TableName: PROJECTS_TABLE,
    Item: project,
  });

  await docClient.send(command);

  // Emit project created event
  await emitEvent("project.created", {
    projectId,
    userId,
    project,
  });

  return project;
}

/**
 * phase-transition guard (mode-aware and org-aware, CIT-623).
 *
 * Runs governance preconditions on project status changes:
 *   - CREATED → IN_PROGRESS                     requires completed AgentDesignAssessment (C3)
 *   - DESIGN_COMPLETE → PLANNING_COMPLETE       requires ≥1 LOCKED ADR (C7)
 *   - PLANNING_COMPLETE → IMPLEMENTATION_READY  requires ≥1 APPROVED ExecutionSpecification (C10)
 *
 * Grandfathered projects (createdAt < effective cutoff) bypass the gate
 * and emit `governance.grandfathered.bypass` for telemetry (QT2B-10). For
 * anyone else the outcome depends on the effective enforcement mode (the
 * stricter of the deployment mode and the project's organisation override;
 * see `runPhaseGate`): strict throws `ValidationError: …`, shadow allows and
 * records `ProjectPhaseGateWouldBlock`, permissive allows without reading
 * the artefact. The LifecycleManager transition-map check runs first, so
 * invalid transitions throw BEFORE the governance hook is consulted.
 */
async function projectPhaseGuard(
  currentStatus: string,
  nextStatus: string,
  project: Project,
  userId: string,
  event: ResolverEvent,
): Promise<void> {
  const lifecycle = new LifecycleManager(PROJECT_TRANSITIONS);
  await lifecycle.validateTransitionWithHook(
    currentStatus,
    nextStatus,
    async (_current, next, _context) => {
      // Only the three governance-gated next-statuses trigger a check.
      // Other transitions (ASSESSMENT_COMPLETE, COMPLETED, ERROR, …) pass through.
      if (next === "IN_PROGRESS") {
        await checkC3Assessment(project, event);
      } else if (next === "PLANNING_COMPLETE") {
        await checkC7Adr(project, event);
      } else if (next === "IMPLEMENTATION_READY") {
        await checkC10Spec(project, event);
      }
    },
    { projectId: project.id, actorUserId: userId },
  );
}

type PhaseGate =
  "C3_assessment_required" | "C7_adr_required" | "C10_spec_required";

const PHASE_GATE_MESSAGES: Record<PhaseGate, string> = {
  C3_assessment_required:
    "ValidationError: IN_PROGRESS requires a completed AgentDesignAssessment",
  C7_adr_required:
    "ValidationError: PLANNING_COMPLETE requires at least one LOCKED ADR",
  C10_spec_required:
    "ValidationError: IMPLEMENTATION_READY requires at least one APPROVED ExecutionSpecification",
};

/**
 * Shared body of the C3/C7/C10 gates.
 *
 * The organisation is `project.organization` (the org NAME), falling back to
 * the caller's `custom:organization` claim; a failed claim read leaves the
 * deployment mode and cutoff in force. Flow:
 *   grandfathered         ⇒ emit the bypass event and allow
 *   permissive            ⇒ allow, artefact not read
 *   requirement met       ⇒ allow
 *   strict                ⇒ throw ValidationError
 *   shadow                ⇒ allow and record `ProjectPhaseGateWouldBlock`
 */
async function runPhaseGate(
  project: Project,
  gate: PhaseGate,
  event: ResolverEvent,
  requirementMet: () => Promise<boolean>,
): Promise<void> {
  let orgName: string | undefined = project.organization || undefined;
  if (!orgName) {
    try {
      orgName = (await extractOrgFromEvent(event)) || undefined;
    } catch (err) {
      console.warn("project-phase-gate: org claim unreadable", err);
    }
  }
  const decision = await isGrandfatheredDecision(
    project,
    process.env.ENVIRONMENT ?? "dev",
    { orgName },
  );
  if (decision.grandfathered) {
    await emitBypass(project, gate);
    return;
  }
  const outcome = decideGateOutcome(decision.mode, false);
  if (outcome === "allow") return;
  if (await requirementMet()) return;
  if (outcome === "reject") throw new Error(PHASE_GATE_MESSAGES[gate]);
  const reason = decision.reason ?? "requirement_unmet";
  console.warn(
    JSON.stringify({
      level: "warn",
      msg: "project-phase-gate: would_block",
      projectId: project.id,
      gate,
      mode: decision.mode,
      reason,
    }),
  );
  emitMetrics({
    namespace: METRIC_NAMESPACE,
    metrics: [
      {
        name: METRIC_PROJECT_PHASE_GATE_WOULD_BLOCK,
        value: 1,
        unit: "Count",
      },
    ],
    dimensions: { [DIMENSION_GATE]: gate, Mode: decision.mode },
    properties: { projectId: project.id, reason },
  });
}

async function checkC3Assessment(
  project: Project,
  event: ResolverEvent,
): Promise<void> {
  await runPhaseGate(project, "C3_assessment_required", event, async () => {
    const assessment = await getAgentDesignAssessment(project.id);
    return Boolean(assessment && assessment.completedAt);
  });
}

async function checkC7Adr(
  project: Project,
  event: ResolverEvent,
): Promise<void> {
  await runPhaseGate(project, "C7_adr_required", event, async () => {
    const adrs = await listADRsForProject(project.id);
    return adrs.some((a) => a.status === "LOCKED");
  });
}

async function checkC10Spec(
  project: Project,
  event: ResolverEvent,
): Promise<void> {
  await runPhaseGate(project, "C10_spec_required", event, async () => {
    const specs = await listExecutionSpecifications(project.id);
    return specs.some((s) => s.status === "APPROVED");
  });
}

async function emitBypass(
  project: Project,
  bypassedGate:
    "C3_assessment_required" | "C7_adr_required" | "C10_spec_required",
): Promise<void> {
  // Read the live effective_at from SSM (cached 60 min by governance-flag.ts).
  // Fire-and-forget: bypass telemetry must not fail the underlying transition.
  try {
    const { getGovernanceEffectiveAt } =
      await import("../utils/governance-flag");
    const env = process.env.ENVIRONMENT ?? "dev";
    const effectiveAt = (await getGovernanceEffectiveAt(env)) ?? "";
    await emitGrandfatheredBypass(
      project.id,
      bypassedGate,
      project.createdAt,
      effectiveAt,
    );
  } catch (err) {
    console.warn("Failed to emit governance.grandfathered.bypass", err);
  }
}

async function updateProject(
  id: string,
  input: UpdateProjectInput,
  userId: string,
  event: ResolverEvent,
): Promise<Project> {
  // First check if project exists and user has access
  const existingProject = await getProject(id, userId, event);
  if (!existingProject) {
    throw new Error("Project not found or access denied");
  }

  const now = new Date().toISOString();
  const updateExpression: string[] = [];
  const expressionAttributeNames: Record<string, string> = {};
  const expressionAttributeValues: Record<string, NativeAttributeValue> = {};

  if (input.name) {
    updateExpression.push("#name = :name");
    expressionAttributeNames["#name"] = "name";
    expressionAttributeValues[":name"] = input.name;
  }

  if (input.description !== undefined) {
    updateExpression.push("#description = :description");
    expressionAttributeNames["#description"] = "description";
    expressionAttributeValues[":description"] = input.description;
  }

  if (input.requirements !== undefined) {
    updateExpression.push("#requirements = :requirements");
    expressionAttributeNames["#requirements"] = "requirements";
    expressionAttributeValues[":requirements"] = input.requirements;
  }

  // governance phase-transition gates.
  // When status is changing (not same-status write), route through the
  // LifecycleManager hook so C3/C7/C10 governance preconditions are
  // enforced (or bypassed + telemetry-logged for grandfathered projects).
  if (input.status && input.status !== existingProject.status) {
    await projectPhaseGuard(
      existingProject.status,
      input.status,
      existingProject as Project,
      userId,
      event,
    );
    updateExpression.push("#status = :status");
    expressionAttributeNames["#status"] = "status";
    expressionAttributeValues[":status"] = input.status;
  } else if (input.status) {
    // Same-status write — no gate. Preserve existing behaviour.
    updateExpression.push("#status = :status");
    expressionAttributeNames["#status"] = "status";
    expressionAttributeValues[":status"] = input.status;
  }

  // archetype passthrough. No transition validation — gate logic
  // is deferred to. GraphQL enum parsing guarantees valid values
  // reach the resolver.
  if (input.archetype !== undefined) {
    updateExpression.push("#archetype = :archetype");
    expressionAttributeNames["#archetype"] = "archetype";
    expressionAttributeValues[":archetype"] = input.archetype;
  }

  if (input.archetypeConfidence !== undefined) {
    updateExpression.push("#archetypeConfidence = :archetypeConfidence");
    expressionAttributeNames["#archetypeConfidence"] = "archetypeConfidence";
    expressionAttributeValues[":archetypeConfidence"] =
      input.archetypeConfidence;
  }

  if (input.archetypeStatus !== undefined) {
    updateExpression.push("#archetypeStatus = :archetypeStatus");
    expressionAttributeNames["#archetypeStatus"] = "archetypeStatus";
    expressionAttributeValues[":archetypeStatus"] = input.archetypeStatus;
  }

  updateExpression.push("#updatedAt = :updatedAt");
  expressionAttributeNames["#updatedAt"] = "updatedAt";
  expressionAttributeValues[":updatedAt"] = now;

  // D-02: Optimistic locking — increment version with conditional write
  const currentVersion = existingProject.version || 0;
  updateExpression.push("#version = :nextVersion");
  expressionAttributeNames["#version"] = "version";
  expressionAttributeValues[":nextVersion"] = currentVersion + 1;
  expressionAttributeValues[":currentVersion"] = currentVersion;

  const conditionExpression =
    currentVersion === 0
      ? "(attribute_not_exists(version) OR version = :currentVersion)"
      : "version = :currentVersion";

  try {
    const command = new UpdateCommand({
      TableName: PROJECTS_TABLE,
      Key: { id },
      UpdateExpression: `SET ${updateExpression.join(", ")}`,
      ConditionExpression: conditionExpression,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
      ReturnValues: "ALL_NEW",
    });

    const result = await docClient.send(command);

    // Emit project updated event
    await emitEvent("project.updated", {
      projectId: id,
      userId,
      changes: input,
    });

    return normaliseArchetype(result.Attributes as Project) as Project;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      throw new Error(
        `Conflict: project ${id} was modified concurrently. Please retry.`,
      );
    }
    throw error;
  }
}

async function uploadDocument(
  projectId: string,
  file: UploadDocumentFile,
  userId: string,
  event: ResolverEvent,
): Promise<unknown> {
  // Check if user has access to this project
  const project = await getProject(projectId, userId, event);
  if (!project) {
    throw new Error("Project not found or access denied");
  }

  // In a real implementation, you would handle S3 upload here
  // For now, we'll just return a success response
  const documentId = uuidv4();

  // Emit document uploaded event
  await emitEvent("document.uploaded", {
    projectId,
    documentId,
    userId,
    file,
  });

  return {
    success: true,
    documentId,
    url: `https://s3.amazonaws.com/${file.bucket}/${file.key}`,
    message: "Document uploaded successfully",
  };
}

async function emitEvent(eventType: string, detail: unknown): Promise<void> {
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
