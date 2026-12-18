/**
 * App Publish Handler — Orchestrates the full publishing flow.
 *
 * Validates preconditions, provisions API Gateway HTTP API via SDK,
 * creates default API key, updates app status, and emits EventBridge event.
 *
 * Requirements: 1.1-1.11, 2.1-2.10
 */
import { summarizeAppSyncEvent } from "../utils/redact-auth";
import {
  ConfigSchemaRefusedError,
  validateConfigValues,
} from "../utils/app-config-validator";
import { randomBytes } from "crypto";
import { v4 as uuidv4 } from "uuid";
import {
  ApiGatewayV2Client,
  CreateApiCommand,
  CreateStageCommand,
  UpdateStageCommand,
  CreateIntegrationCommand,
  CreateRouteCommand,
  CreateAuthorizerCommand,
  DeleteApiCommand,
} from "@aws-sdk/client-apigatewayv2";
import {
  CloudWatchLogsClient,
  CreateLogGroupCommand,
  DescribeLogGroupsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { PolicyManager } from "../utils/policy-manager";
import type { RoleTagInput } from "../utils/policy-manager";
import { updateAppMetaFields } from "../utils/apps-table-meta";
import { hashApiKey, getApiKeyPepper, HASH_ALG } from "../utils/api-key-hash";
import {
  RegistryService,
  TypeMismatchError,
  RecordResolutionTimeoutError,
  type RecordResolutionScope,
} from "../services/registry-service";
import {
  appResolutionScope,
  assertAgentBindableToApp,
  assertManifestAccess,
  getLegacyAgentRow,
} from "./registry-agent-record-resolver";
import { resolveKind } from "../utils/citadel-kind";
import { getGovernanceEnforce } from "../utils/governance-flag";
import { assertRecordApprovedForAction } from "./record-approval-check";
import { REGISTRY_STATUS_FIELD } from "./approval-cache-fields";
import { enforceTagPolicy } from "./tag-policy-check";
import { writeAuditRow } from "../utils/governance-ledger-writer";
import { resolveInvokeThrottle } from "../utils/app-api-throttle";
import { APP_AUTHORIZER_RESULT_TTL_SECONDS } from "../utils/app-authorizer-ttl";

// ── Types ───────────────────────────────────────────────────

export interface AppMetadata {
  appId: string;
  name: string;
  status: string;
  workflowIds: string[];
  orgId?: string;
  endpointUrl?: string;
  apiId?: string;
  version?: number;
  /** Intake linkage: the originating intake session/project id, when the app
   * was created by the intake flow (intakeCreateApp). Optional — apps created
   * through the UI have no linkage. */
  sourceProjectId?: string;
  [key: string]: unknown;
}

export interface ComponentItem {
  sortId: string;
  agentId?: string;
  status?: string;
  schema?: Record<string, unknown>;
  values?: Record<string, unknown>;
  actions?: string[];
  resources?: string[];
  [key: string]: unknown;
}

export interface PublishResult {
  app: AppMetadata;
  endpointUrl: string;
  apiKey: string;
  apiKeyId: string;
}

export interface ApiKeyGenResult {
  plaintext: string;
  hashed: string;
  hashAlg: string;
  prefix: string;
  keyId: string;
}

// ── Pure Utility Functions ──────────────────────────────────

/**
 * Derives the API Gateway name for an app.
 * Pattern: citadel-app-{appId}-{env}
 */
export function deriveApiGatewayName(appId: string, env: string): string {
  return `citadel-app-${appId}-${env}`;
}

/**
 * Derives the endpoint URL from an API Gateway ID and region.
 * Pattern: https://{apiId}.execute-api.{region}.amazonaws.com
 */
export function deriveEndpointUrl(apiId: string, region: string): string {
  return `https://${apiId}.execute-api.${region}.amazonaws.com`;
}

/**
 * Generates a cryptographically random API key.
 * - 32 random bytes → base64url plaintext
 * - HMAC-SHA-256 (server-side pepper) hex hash for storage
 * - First 8 chars of plaintext as prefix for identification
 */
export async function generateApiKey(): Promise<ApiKeyGenResult> {
  const keyBytes = randomBytes(32);
  const plaintext = keyBytes.toString("base64url");
  const pepper = await getApiKeyPepper();
  const hashed = hashApiKey(plaintext, pepper);
  const prefix = plaintext.substring(0, 8);
  const keyId = uuidv4();
  return { plaintext, hashed, hashAlg: HASH_ALG, prefix, keyId };
}

/**
 * Builds the EventBridge event for a status transition.
 */
export function buildStatusTransitionEvent(
  fromStatus: string,
  toStatus: string,
  detail: Record<string, unknown>,
): { detailType: string; source: string; detail: Record<string, unknown> } {
  const detailType = `app.status.${fromStatus.toLowerCase()}_to_${toStatus.toLowerCase()}`;
  return {
    detailType,
    source: "citadel.apps",
    detail: {
      ...detail,
      timestamp: detail.timestamp || new Date().toISOString(),
    },
  };
}

/**
 * Validates all publish preconditions for transitioning an app to PUBLISHED status.
 *
 * Checks performed:
 * 1. All agent bindings must have status = READY
 * 2. At least one workflow must be bound to the app
 * 3. If a config schema exists, config values must exist and validate against it
 * 4. Admin email must be present in config values
 *
 * @param metadata - The app metadata item
 * @param componentItems - All component items from the GroupIndex query
 * @returns An array of error strings. Empty array means all preconditions pass.
 */
export function validatePublishPreconditions(
  metadata: AppMetadata,
  componentItems: ComponentItem[],
): string[] {
  const errors: string[] = [];

  const agentBindings = componentItems.filter((i) =>
    i.sortId?.startsWith("AGENT#"),
  );
  const configSchema = componentItems.find((i) => i.sortId === "CONFIG#schema");
  const configValues = componentItems.find((i) => i.sortId === "CONFIG#values");

  // Check 0 (finding 01a1ed59): fail closed when no agent bindings exist.
  // Previously, zero bindings caused all agent gates (readiness, approval,
  // tag-policy) to pass vacuously via empty-array iteration.
  if (agentBindings.length === 0) {
    errors.push("At least one agent binding is required to publish an app");
  }

  // Check 1: All agent bindings must have status=READY
  const notReadyAgents = agentBindings.filter((b) => b.status !== "READY");
  if (notReadyAgents.length > 0) {
    const agentIds = notReadyAgents.map((b) => b.agentId).join(", ");
    errors.push(`Agents not ready: ${agentIds}`);
  }

  // Check 2: Workflow required only for multi-agent apps
  const workflowIds = metadata.workflowIds || [];
  if (workflowIds.length < 1 && agentBindings.length > 1) {
    errors.push(
      "Multi-agent apps require at least one workflow to define orchestration",
    );
  }

  // Check 3: If configSchema exists, configValues must exist and validate
  if (configSchema?.schema) {
    if (!configValues?.values) {
      errors.push(
        "Configuration values are required when a config schema is defined",
      );
    } else {
      // One shared helper (backend/src/utils/app-config-validator.ts): it
      // refuses regex keywords and oversized schemas before compiling.
      try {
        const validationErrors = validateConfigValues(
          configSchema.schema,
          configValues.values,
        );
        if (validationErrors !== null) {
          errors.push(`Config validation failed: ${validationErrors}`);
        }
      } catch (err) {
        if (!(err instanceof ConfigSchemaRefusedError)) throw err;
        errors.push(err.message);
      }
    }
  }

  // Admin email is optional — not a publish blocker

  return errors;
}

// ── Access Log Format ───────────────────────────────────────

/**
 * Structured JSON access log format for API Gateway.
 * Includes all fields required by Requirement 2.9.
 */
export const ACCESS_LOG_FORMAT = JSON.stringify({
  requestId: "$context.requestId",
  appId: "$context.authorizer.appId",
  apiKeyId: "$context.authorizer.apiKeyId",
  status: "$context.status",
  latency: "$context.responseLatency",
  timestamp: "$context.requestTime",
  ip: "$context.identity.sourceIp",
  method: "$context.httpMethod",
  path: "$context.path",
});

// ── SDK Client Defaults (lazy-initialized) ──────────────────

const APPS_TABLE = process.env.APPS_TABLE || "citadel-apps-dev";
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME || "citadel-agents-dev";
const ENVIRONMENT = process.env.ENVIRONMENT || "dev";
const AUTHORIZER_FUNCTION_ARN = process.env.AUTHORIZER_FUNCTION_ARN || "";
const REGION = process.env.AWS_REGION || "us-east-1";

let _docClient: DynamoDBDocumentClient | undefined;
let _apiGwClient: ApiGatewayV2Client | undefined;
let _eventBridgeClient: EventBridgeClient | undefined;
let _cwLogsClient: CloudWatchLogsClient | undefined;
let _policyManager: PolicyManager | undefined;
let _registryService: RegistryService | undefined;

function getDocClient(): DynamoDBDocumentClient {
  if (!_docClient)
    _docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return _docClient;
}
function getApiGwClient(): ApiGatewayV2Client {
  if (!_apiGwClient) _apiGwClient = new ApiGatewayV2Client({});
  return _apiGwClient;
}
function getEventBridgeClient(): EventBridgeClient {
  if (!_eventBridgeClient) _eventBridgeClient = new EventBridgeClient({});
  return _eventBridgeClient;
}
function getCwLogsClient(): CloudWatchLogsClient {
  if (!_cwLogsClient) _cwLogsClient = new CloudWatchLogsClient({});
  return _cwLogsClient;
}
function getPolicyManager(): PolicyManager {
  if (!_policyManager) _policyManager = new PolicyManager();
  return _policyManager;
}

/**
 * Lazy RegistryService singleton, mirroring the same pattern used by
 * registry-agent-record-resolver.ts. Read-only usage here: this handler
 * ONLY calls getResource to fetch the manifest for the owner gate
 * (finding 13a58234) — it must never write to the Registry.
 */
function getRegistryService(): RegistryService {
  if (!_registryService) {
    const registryId = process.env.REGISTRY_ID;
    if (!registryId) {
      throw new Error(
        "REGISTRY_ID environment variable is required by app-publish-handler",
      );
    }
    _registryService = new RegistryService({
      registryId,
      region: REGION,
    });
  }
  return _registryService;
}

// ── Provision API Gateway ───────────────────────────────────

/**
 * Creates a CloudWatch Logs log group for API Gateway access logging.
 * Handles ResourceAlreadyExistsException gracefully (idempotent).
 * Returns the log group ARN.
 */
async function ensureAccessLogGroup(
  logGroupName: string,
  region: string,
  cwLogsClient: CloudWatchLogsClient = getCwLogsClient(),
): Promise<string> {
  try {
    await cwLogsClient.send(new CreateLogGroupCommand({ logGroupName }));
  } catch (error: unknown) {
    if (
      !(error instanceof Error) ||
      error.name !== "ResourceAlreadyExistsException"
    ) {
      throw error;
    }
  }

  // Retrieve the ARN for the log group
  const describeResult = await cwLogsClient.send(
    new DescribeLogGroupsCommand({
      logGroupNamePrefix: logGroupName,
      limit: 1,
    }),
  );
  const logGroup = describeResult.logGroups?.find(
    (lg) => lg.logGroupName === logGroupName,
  );
  if (logGroup?.arn) {
    return logGroup.arn;
  }
  // Fallback: construct ARN from convention
  return `arn:aws:logs:${region}:*:log-group:${logGroupName}:*`;
}

/** The one public route on every per-app API; its stage throttle is keyed by it. */
const INVOKE_ROUTE_KEY = "POST /invoke";

/**
 * Provisions a per-app API Gateway HTTP API with EventBridge integration.
 * Returns the apiId and endpointUrl on success.
 * On failure, attempts rollback by deleting the partially created API.
 */
export async function provisionApiGateway(
  appId: string,
  env: string,
  authorizerFnArn: string,
  eventBusName: string,
  region: string,
  client: ApiGatewayV2Client = getApiGwClient(),
  cwLogsClient: CloudWatchLogsClient = getCwLogsClient(),
): Promise<{ apiId: string; endpointUrl: string }> {
  const apiName = deriveApiGatewayName(appId, env);
  const invokeThrottle = resolveInvokeThrottle();
  const invokeRouteSettings = {
    ThrottlingRateLimit: invokeThrottle.rateLimit,
    ThrottlingBurstLimit: invokeThrottle.burstLimit,
  };
  let apiId: string | undefined;

  try {
    // Step 1: Create HTTP API
    const createApiResult = await client.send(
      new CreateApiCommand({
        Name: apiName,
        ProtocolType: "HTTP",
        Description: `API Gateway for Citadel app ${appId}`,
      }),
    );
    apiId = createApiResult.ApiId!;

    // Step 1.5: Ensure CloudWatch log group for access logging
    const logGroupName = `/aws/apigateway/${apiName}`;
    const logGroupArn = await ensureAccessLogGroup(
      logGroupName,
      region,
      cwLogsClient,
    );

    // Step 2: Create $default stage with auto-deploy, throttling, access
    // logging, and the trusted appId as a stage variable (consumed by the
    // Lambda authorizer via $context.authorizer.appId, and — indirectly, via
    // the RequestParameters.Resources expression below — by the
    // app-invoke-handler EventBridge consumer as the sole trusted appId
    // source).
    await client.send(
      new CreateStageCommand({
        ApiId: apiId,
        StageName: "$default",
        AutoDeploy: true,
        StageVariables: { appId },
        // Throttling (CIT-570): AWS WAF cannot attach to an HTTP API, so the
        // limits are the per-app protection for the public POST /invoke. The
        // default carries them so a route added later is never unthrottled.
        // The route's own settings follow in step 6: API Gateway refuses a
        // RouteSettings key for a route that does not exist yet, and the route
        // is created in step 5 (CIT-874).
        DefaultRouteSettings: invokeRouteSettings,
        AccessLogSettings: {
          DestinationArn: logGroupArn,
          Format: ACCESS_LOG_FORMAT,
        },
      }),
    );

    // Step 3: Create EventBridge integration. Resources carries the
    // AUTHORIZER-RESOLVED appId ($context.authorizer.appId) onto
    // event.resources[0] — the app-invoke-handler consumer trusts ONLY this
    // field and never the client-supplied request body.
    const credentialsArn = process.env.APIGW_EVENTBRIDGE_ROLE_ARN || "";
    const integrationResult = await client.send(
      new CreateIntegrationCommand({
        ApiId: apiId,
        IntegrationType: "AWS_PROXY",
        IntegrationSubtype: "EventBridge-PutEvents",
        CredentialsArn: credentialsArn,
        PayloadFormatVersion: "1.0",
        RequestParameters: {
          Source: "citadel.app.invoke",
          DetailType: "app.invoke.requested",
          Detail: "$request.body",
          EventBusName: eventBusName,
          Resources: "$context.authorizer.appId",
        },
      }),
    );
    const integrationId = integrationResult.IntegrationId!;

    // Step 4: Create Lambda authorizer
    const authorizerResult = await client.send(
      new CreateAuthorizerCommand({
        ApiId: apiId,
        AuthorizerType: "REQUEST",
        AuthorizerUri: `arn:aws:apigateway:${region}:lambda:path/2015-03-31/functions/${authorizerFnArn}/invocations`,
        IdentitySource: ["$request.header.x-api-key"],
        Name: `${apiName}-authorizer`,
        AuthorizerResultTtlInSeconds: APP_AUTHORIZER_RESULT_TTL_SECONDS,
        AuthorizerPayloadFormatVersion: "2.0",
        EnableSimpleResponses: true,
      }),
    );
    const authorizerId = authorizerResult.AuthorizerId!;

    // Step 5: Create POST /invoke route with authorizer
    await client.send(
      new CreateRouteCommand({
        ApiId: apiId,
        RouteKey: INVOKE_ROUTE_KEY,
        Target: `integrations/${integrationId}`,
        AuthorizationType: "CUSTOM",
        AuthorizerId: authorizerId,
      }),
    );

    // Step 6: Set the route-level throttle now that POST /invoke exists
    // (CIT-570, CIT-874). Inside the try: a failure rolls the API back.
    await client.send(
      new UpdateStageCommand({
        ApiId: apiId,
        StageName: "$default",
        RouteSettings: { [INVOKE_ROUTE_KEY]: invokeRouteSettings },
      }),
    );

    const endpointUrl = deriveEndpointUrl(apiId!, region);
    return { apiId: apiId!, endpointUrl };
  } catch (error) {
    // Rollback: delete partially created API
    if (apiId) {
      try {
        await client.send(new DeleteApiCommand({ ApiId: apiId }));
      } catch {
        // Best-effort rollback — log but don't throw
      }
    }
    throw error;
  }
}

// ── Publish App Flow ────────────────────────────────────────

/**
 * True only when the project exists and its `organization` equals `orgId`.
 * Fails closed (false) on a missing table, empty org, lookup error, absent
 * project, or a project with no organization.
 */
async function projectBelongsToOrg(
  docClient: DynamoDBDocumentClient,
  projectsTable: string | undefined,
  projectId: string,
  orgId: string,
): Promise<boolean> {
  if (!projectsTable || !orgId) return false;
  try {
    const result = await docClient.send(
      new GetCommand({ TableName: projectsTable, Key: { id: projectId } }),
    );
    const projectOrg = (result.Item as { organization?: unknown } | undefined)
      ?.organization;
    return (
      typeof projectOrg === "string" &&
      projectOrg.length > 0 &&
      projectOrg === orgId
    );
  } catch (err) {
    console.error("publishApp: project org lookup failed", {
      projectId,
      err: String(err),
    });
    return false;
  }
}

/**
 * Full publish flow orchestrator.
 * Called by the Lambda handler for the publishApp mutation.
 */
export async function publishApp(
  appId: string,
  userId: string,
  resolverEvent: unknown,
  deps: {
    docClient: DynamoDBDocumentClient;
    apiGwClient: ApiGatewayV2Client;
    eventBridgeClient: EventBridgeClient;
    policyManager: PolicyManager;
    appsTable: string;
    eventBusName: string;
    environment: string;
    authorizerFnArn: string;
    region: string;
    /** Projects table used to verify the source project's organisation before
     * emitting intake progress. Falls back to the PROJECTS_TABLE env var. */
    projectsTable?: string;
  } = {
    docClient: getDocClient(),
    apiGwClient: getApiGwClient(),
    eventBridgeClient: getEventBridgeClient(),
    policyManager: getPolicyManager(),
    appsTable: APPS_TABLE,
    eventBusName: EVENT_BUS_NAME,
    environment: ENVIRONMENT,
    authorizerFnArn: AUTHORIZER_FUNCTION_ARN,
    region: REGION,
  },
): Promise<PublishResult> {
  const correlationId = uuidv4();

  // 0. Owner gate (finding 13a58234) — BEFORE any provisioning, key
  // generation, IAM change, EventBridge publish, or status write. Reuses
  // the SAME shared manifest-access gate as grantAppAccess/revokeAppAccess
  // and deleteApp (PR 134), pinned at requiredRole='owner': publish/
  // unpublish provision or tear down billable, externally-reachable
  // infrastructure and mint/revoke plaintext API keys, so they are
  // owner-reserved, not editor-reserved. Fails closed on any missing
  // identity, unresolvable org, missing record, or a record with no
  // owner/createdBy (assertManifestAccess's own fail-closed contract).
  const registryRecord = await getRegistryService().getResource("agent", appId);
  if (!registryRecord) {
    throw new Error(`App not found: ${appId}`);
  }
  // Kind guard (CIT-856, remainder of CIT-854): agents, apps and tools share
  // the registry's `agent` record type and recordId space, and an agent
  // record's manifest is caller-written, so its `access` map must not make
  // the record publishable. The gate below reads that map.
  if (resolveKind(registryRecord) !== "app") {
    throw new Error(`App not found: ${appId}`);
  }
  await assertManifestAccess(appId, registryRecord, resolverEvent, "owner");

  // 1. Fetch app metadata and components
  const componentsResult = await deps.docClient.send(
    new QueryCommand({
      TableName: deps.appsTable,
      IndexName: "GroupIndex",
      KeyConditionExpression: "groupId = :gid",
      ExpressionAttributeValues: { ":gid": `APP#${appId}` },
    }),
  );

  const items = componentsResult.Items || [];
  const metadata = items.find((i) => i.sortId === "METADATA") as
    AppMetadata | undefined;

  if (!metadata) {
    throw new Error(`App not found: ${appId}`);
  }

  // 2. Idempotency check: if already PUBLISHED, return current state
  if (metadata.status === "PUBLISHED") {
    // Find existing API key for the response
    const existingKey = items.find((i) => i.sortId?.startsWith("APIKEY#"));
    return {
      app: metadata,
      endpointUrl: metadata.endpointUrl || "",
      apiKey: "", // Never return plaintext after initial creation
      apiKeyId: existingKey?.keyId || "",
    };
  }

  // 2b. App approval gate (CIT-481) — the app's OWN registry record must be
  // APPROVED before anything is provisioned. Without it a DRAFT or
  // PENDING_APPROVAL app got a public endpoint and API key as soon as its
  // bound agents were approved (step 3b checks the agents, not the app).
  // APPROVED is the publish-ready status in the registry lifecycle (see
  // docs/AGENT_APPS.md: Activate -> PENDING_APPROVAL -> APPROVED -> Publish);
  // PUBLISHED lives only on the AppsTable metadata, never on the record.
  // Unconditional (not governance-mode dependent) and fail-closed: an absent
  // or non-string status is refused. Logs ids and the status value only.
  const appRecordStatus: unknown = registryRecord.status;
  if (typeof appRecordStatus !== "string" || appRecordStatus.length === 0) {
    console.error("publishApp: app registry status unavailable, refusing", {
      appId,
      correlationId,
    });
    throw new Error(
      `App ${appId} cannot be published: registry status unavailable`,
    );
  }
  if (appRecordStatus !== "APPROVED") {
    console.warn("publishApp: app registry record not approved, refusing", {
      appId,
      status: appRecordStatus,
      correlationId,
    });
    // The guidance names the way out; the console reloads the app on this
    // refusal (frontend AppDetailView), so keep the leading phrase stable.
    throw new Error(
      `App ${appId} is not approved for publish (status: ${appRecordStatus}). ` +
        "Submit it for review from the app page and have an administrator approve it, then publish.",
    );
  }

  // 3. Validate preconditions — derive agent bindings from the AUTHORITATIVE
  // source: the registry manifest (customDescriptorContent). The legacy
  // AppsTable AGENT# rows are never written by the canonical mutation paths
  // (addAppComponent, updateAgentBinding) — only the fabrication EventBridge
  // handler writes them, and it never transitions status to READY. Reading
  // them caused: (a) UI-created apps: zero AGENT# rows → all agent gates
  // passed vacuously; (b) Fabricated apps: AGENT# rows stuck at DESIGN →
  // publish blocked. Fix (finding 01a1ed59): derive component items from
  // the manifest already fetched for the owner gate.
  interface ManifestBinding {
    agentId: string;
    status?: string;
    [key: string]: unknown;
  }
  let manifestDescriptor: Record<string, unknown> = {};
  try {
    if (registryRecord.customDescriptorContent) {
      manifestDescriptor = JSON.parse(registryRecord.customDescriptorContent);
    }
  } catch {
    // Malformed customDescriptorContent — treat as empty manifest.
  }
  const manifest =
    manifestDescriptor.manifest &&
    typeof manifestDescriptor.manifest === "object" &&
    !Array.isArray(manifestDescriptor.manifest)
      ? (manifestDescriptor.manifest as Record<string, unknown>)
      : {};
  const manifestAgentBindings: ComponentItem[] = (
    (Array.isArray(manifest.agentBindings)
      ? manifest.agentBindings
      : []) as ManifestBinding[]
  ).map((b) => ({
    sortId: `AGENT#${b.agentId}`,
    agentId: b.agentId,
    status: b.status ?? "DESIGN",
  }));

  const errors = validatePublishPreconditions(metadata, manifestAgentBindings);
  if (errors.length > 0) {
    throw new Error(`Publish preconditions not met: ${errors.join("; ")}`);
  }

  // 3a. Bound-agent organisation guard (CIT-486). The bind-time guard only
  // covers bindings made after it shipped; a binding created earlier can point
  // at an agent in another organisation. Re-run the same check for every
  // binding before anything is provisioned: each bound agent must be a
  // readable agent record in the app's organisation (or shared with ALL_ORGS),
  // and the check fails closed. The refusal names the agent id only, never the
  // other organisation, matching assertAgentBindableToApp's not-found answer.
  for (const binding of manifestAgentBindings) {
    try {
      await assertAgentBindableToApp(binding.agentId, registryRecord);
    } catch (err) {
      if (err instanceof RecordResolutionTimeoutError) {
        throw err;
      }
      console.warn("publishApp: bound agent failed the organisation guard", {
        appId,
        agentId: binding.agentId,
        correlationId,
      });
      throw new Error(
        `Publish refused: bound agent ${binding.agentId} cannot be used by this app (${err instanceof Error ? err.message : "check failed"})`,
      );
    }
  }

  // 3b. Record-approval dispatch gate (governance). Checked for every agent
  // record being published (the bound agents, not the app's own record
  // already fetched above for the owner gate). New checkpoint — not
  // grandfathered for in-flight bindings; see record-approval-check.ts.
  const enforcementMode = await getGovernanceEnforce(deps.environment);
  const agentBindingItems = manifestAgentBindings;
  // A bound NAME resolves inside the app's organisation only (CIT-737), the
  // same scope the guard above used, so another organisation's record of that
  // name cannot supply the approval decision for a legacy agent.
  // Built on first use: an app with no bindings needs no organisation here.
  let resolutionScope: RecordResolutionScope | undefined;
  for (const binding of agentBindingItems) {
    const boundAgentId = binding.agentId as string | undefined;
    if (!boundAgentId) continue;
    // Bindings may carry a human-readable agentId (legacy DynamoDB agents)
    // OR a 12-char Registry recordId — the Registry SDK's GetRegistryRecord
    // rejects anything that isn't a recordId. Resolve first, mirroring
    // updateAgentBinding's READY-transition gate (registry-agent-record-
    // resolver.ts ~L2150+), so a legacy id doesn't surface an unrelated SDK
    // regex error, and so a genuine resolution failure falls back to the
    // legacy cache's denormalized status instead of being fail-open
    // (verify feedback, loop 1: skip null here was inconsistent with
    // updateAgentBinding's fail-closed legacy fallback).
    let boundAgentRecord;
    let notFoundInRegistry = false;
    try {
      const boundRecordId = await getRegistryService().resolveRecordId(
        "agent",
        boundAgentId,
        (resolutionScope ??= appResolutionScope(registryRecord)),
      );
      boundAgentRecord = await getRegistryService().getResource(
        "agent",
        boundRecordId,
      );
      if (!boundAgentRecord) {
        notFoundInRegistry = true;
      }
    } catch (err) {
      if (err instanceof TypeMismatchError) {
        // Record exists but is the wrong type — not an approval signal;
        // preserve prior behavior (skip) rather than inventing a status.
        continue;
      }
      if (err instanceof RecordResolutionTimeoutError) {
        throw err;
      }
      if (err instanceof Error && /not found/i.test(err.message)) {
        notFoundInRegistry = true;
      } else {
        throw err;
      }
    }
    if (notFoundInRegistry) {
      // No Registry record resolved. Legacy agents live only in the
      // DynamoDB agents table and therefore never have a Registry record —
      // derive approval from the denormalized registryStatus field there
      // (may be undefined -> approval_absent_missing_status in strict).
      const legacyRow = await getLegacyAgentRow(boundAgentId);
      if (!legacyRow) continue;
      assertRecordApprovedForAction(
        { [REGISTRY_STATUS_FIELD]: legacyRow.registryStatus },
        "publish",
        enforcementMode,
      );
      // Legacy agents have no tag metadata — skip tag policy enforcement.
    } else {
      assertRecordApprovedForAction(
        boundAgentRecord!,
        "publish",
        enforcementMode,
      );

      // 3c. Tag-policy enforcement (CIT-042 PR2): validate each bound
      // agent's tags against the org's tag policy. Tags live inside the
      // agent's customDescriptorContent JSON. Legacy agents (handled
      // above) have no tag metadata and are skipped.
      if (metadata.orgId) {
        let agentTags: Record<string, string> | undefined;
        try {
          const agentMeta = boundAgentRecord!.customDescriptorContent
            ? JSON.parse(boundAgentRecord!.customDescriptorContent)
            : {};
          agentTags = agentMeta.tags;
        } catch {
          // Malformed customDescriptorContent — treat as no tags.
        }
        if (agentTags && Object.keys(agentTags).length > 0) {
          await enforceTagPolicy({
            orgId: metadata.orgId,
            tags: agentTags,
            action: "publish",
            subjectId: boundAgentId,
          });
        }
      }
    }
  }

  // 4. Aggregate permissions and ensure IAM role (skip if no permissions declared)
  const permissionItems = items
    .filter((i) => i.sortId?.startsWith("PERMISSION#"))
    .map((i) => ({ actions: i.actions || [], resources: i.resources || [] }))
    .filter((p) => p.actions.length > 0 && p.resources.length > 0);

  const { accountId } = await deps.policyManager.getAccountContext();

  if (permissionItems.length > 0) {
    const roleTagInput: RoleTagInput = {
      orgId: metadata.orgId,
      agentId: appId,
    };
    await deps.policyManager.ensureRole(
      appId,
      permissionItems,
      accountId,
      "agent",
      undefined,
      undefined,
      undefined,
      roleTagInput,
    );
  }

  // 5. Provision API Gateway
  const { apiId, endpointUrl } = await provisionApiGateway(
    appId,
    deps.environment,
    deps.authorizerFnArn,
    deps.eventBusName,
    deps.region,
    deps.apiGwClient,
  );

  // 6. Generate default API key
  const apiKey = await generateApiKey();
  await deps.docClient.send(
    new PutCommand({
      TableName: deps.appsTable,
      Item: {
        appId: `${appId}#APIKEY#${apiKey.keyId}`,
        groupId: `APP#${appId}`,
        sortId: `APIKEY#${apiKey.keyId}`,
        keyId: apiKey.keyId,
        name: "default",
        hashedKey: apiKey.hashed,
        hashAlg: apiKey.hashAlg,
        prefix: apiKey.prefix,
        status: "ACTIVE",
        createdAt: new Date().toISOString(),
      },
    }),
  );

  // 7. Update app metadata: status=PUBLISHED, endpointUrl, apiId
  await deps.docClient.send(
    new UpdateCommand({
      TableName: deps.appsTable,
      Key: { appId },
      UpdateExpression:
        "SET #status = :published, endpointUrl = :url, apiId = :apiId, updatedAt = :now",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":published": "PUBLISHED",
        ":url": endpointUrl,
        ":apiId": apiId,
        ":now": new Date().toISOString(),
      },
    }),
  );

  // Eventually-consistent mirror to AppsTable.#META so OrgIndex sees the new
  // PUBLISHED status. Helper logs and returns false on failure; never throws.
  await updateAppMetaFields(deps.appsTable, appId, {
    status: "PUBLISHED",
    updatedAt: new Date().toISOString(),
  });

  // 8. Emit EventBridge event
  const event = buildStatusTransitionEvent("active", "published", {
    appId,
    orgId: metadata.orgId || "",
    endpointUrl,
    apiKeyId: apiKey.keyId,
    userId,
    correlationId,
  });

  await deps.eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          Source: event.source,
          DetailType: event.detailType,
          Detail: JSON.stringify(event.detail),
          EventBusName: deps.eventBusName,
        },
      ],
    }),
  );

  // 8b. Build-segment completion (app published → implementation = 100).
  // When the app originated from an intake project (sourceProjectId stamped
  // by intakeCreateApp), emit the standard intake progress event. The
  // existing citadel-progress-update rule routes it to
  // project-progress-updater, whose monotonic + idempotent write finishes
  // the project header's Build segment. Best-effort: progress telemetry must
  // never fail the publish. Duplicate publishes cannot re-emit — the
  // already-PUBLISHED idempotency check above returns before reaching here.
  const sourceProjectId =
    typeof metadata.sourceProjectId === "string" &&
    metadata.sourceProjectId.length > 0
      ? metadata.sourceProjectId
      : null;
  // The stamped sourceProjectId is caller-influenced (createApp/updateApp
  // validate it, but rows written before that gate may carry any id), so the
  // emit is tenant-fenced here too: the project must exist and belong to the
  // app's own organisation, else a tenant could write another org's project
  // progress. Fail closed — a missing table, lookup error, absent project, or
  // org-less project all skip the emit (never the publish).
  const appOrgId =
    typeof manifest.orgId === "string" && manifest.orgId.length > 0
      ? manifest.orgId
      : (metadata.orgId ?? "");
  if (
    sourceProjectId &&
    !(await projectBelongsToOrg(
      deps.docClient,
      deps.projectsTable ?? process.env.PROJECTS_TABLE,
      sourceProjectId,
      appOrgId,
    ))
  ) {
    // IDs only — never project/app content.
    console.warn("publishApp: intake progress skipped (project org mismatch)", {
      appId,
      sourceProjectId,
    });
  } else if (sourceProjectId) {
    try {
      await deps.eventBridgeClient.send(
        new PutEventsCommand({
          Entries: [
            {
              Source: "agent_intake.implementation",
              DetailType: "intake.progress.updated",
              Detail: JSON.stringify({
                sessionId: sourceProjectId,
                phase: "implementation",
                completionPercentage: 100,
                changeSummary: "App published",
                timestamp: new Date().toISOString(),
              }),
              EventBusName: deps.eventBusName,
            },
          ],
        }),
      );
    } catch (err) {
      console.error("publishApp: intake progress emission failed", {
        appId,
        err: String(err),
      });
    }
  }

  // 8c. Governance-ledger audit row (scope 'app-publish-approval'). Written
  // after the publish fully succeeded, before the response. FAIL-CLOSED: a
  // LedgerWriteError fails the mutation (the app is already PUBLISHED, so a
  // retry takes the idempotent path above and cannot return the one-time
  // key). The tenant is the app's own org (manifest, then metadata), never
  // the caller's: an admin publishing across orgs still audits the owner org.
  await writeAuditRow({
    scope: "app-publish-approval",
    decision: "permit",
    requestingAgent: "app-publish-approval",
    targetAgent: appId,
    reason: `App ${appId} published by ${userId} at ${endpointUrl}`,
    orgId:
      typeof manifest.orgId === "string" && manifest.orgId.length > 0
        ? manifest.orgId
        : (metadata.orgId ?? ""),
    decidedBy: userId,
  });

  // 9. Return PublishResult
  const updatedApp: AppMetadata = {
    ...metadata,
    status: "PUBLISHED",
    endpointUrl,
    apiId,
  };

  return {
    app: updatedApp,
    endpointUrl,
    apiKey: apiKey.plaintext,
    apiKeyId: apiKey.keyId,
  };
}

// ── Unpublish App Flow ──────────────────────────────────────

export interface UnpublishResult {
  app: AppMetadata;
  warnings?: string[];
}

/**
 * Unpublish flow orchestrator.
 * Called by the Lambda handler for the unpublishApp mutation.
 *
 * Idempotency: if app is not PUBLISHED, returns current state without
 * performing any teardown operations.
 *
 * Best-effort teardown: deletes API Gateway, revokes all active keys,
 * deletes scoped IAM role, updates status to DRAFT, emits EventBridge event.
 * Continues on individual step failures and collects warnings.
 *
 * Requirements: 8.1-8.9
 */
export async function unpublishApp(
  appId: string,
  userId: string,
  resolverEvent: unknown,
  deps: {
    docClient: DynamoDBDocumentClient;
    apiGwClient: ApiGatewayV2Client;
    eventBridgeClient: EventBridgeClient;
    policyManager: PolicyManager;
    appsTable: string;
    eventBusName: string;
    environment: string;
    authorizerFnArn: string;
    region: string;
  } = {
    docClient: getDocClient(),
    apiGwClient: getApiGwClient(),
    eventBridgeClient: getEventBridgeClient(),
    policyManager: getPolicyManager(),
    appsTable: APPS_TABLE,
    eventBusName: EVENT_BUS_NAME,
    environment: ENVIRONMENT,
    authorizerFnArn: AUTHORIZER_FUNCTION_ARN,
    region: REGION,
  },
): Promise<UnpublishResult> {
  const correlationId = uuidv4();
  const warnings: string[] = [];

  // 0. Owner gate (finding 13a58234) — BEFORE any teardown (API Gateway
  // delete, key revocation, IAM role delete, status write). Same shared
  // gate as publishApp above; see that function's comment for rationale.
  const registryRecord = await getRegistryService().getResource("agent", appId);
  if (!registryRecord) {
    throw new Error(`App not found: ${appId}`);
  }
  // Kind guard (CIT-856, remainder of CIT-854): agents, apps and tools share
  // the registry's `agent` record type and recordId space, and an agent
  // record's manifest is caller-written, so its `access` map must not make
  // the record publishable. The gate below reads that map.
  if (resolveKind(registryRecord) !== "app") {
    throw new Error(`App not found: ${appId}`);
  }
  await assertManifestAccess(appId, registryRecord, resolverEvent, "owner");

  // 1. Fetch app metadata and components
  const componentsResult = await deps.docClient.send(
    new QueryCommand({
      TableName: deps.appsTable,
      IndexName: "GroupIndex",
      KeyConditionExpression: "groupId = :gid",
      ExpressionAttributeValues: { ":gid": `APP#${appId}` },
    }),
  );

  const items = componentsResult.Items || [];
  const metadata = items.find((i) => i.sortId === "METADATA") as
    AppMetadata | undefined;

  if (!metadata) {
    throw new Error(`App not found: ${appId}`);
  }

  // 2. Idempotency check: if not PUBLISHED, return current state
  if (metadata.status !== "PUBLISHED") {
    return { app: metadata };
  }

  // 3. Best-effort teardown: delete API Gateway
  if (metadata.apiId) {
    try {
      await deps.apiGwClient.send(
        new DeleteApiCommand({ ApiId: metadata.apiId }),
      );
    } catch (error: unknown) {
      warnings.push(
        `Failed to delete API Gateway: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // 4. Best-effort teardown: revoke all active APIKEY# items
  const activeKeys = items.filter(
    (i) => i.sortId?.startsWith("APIKEY#") && i.status === "ACTIVE",
  );
  for (const key of activeKeys) {
    try {
      await deps.docClient.send(
        new UpdateCommand({
          TableName: deps.appsTable,
          Key: { appId: `${appId}#APIKEY#${key.keyId}` },
          UpdateExpression: "SET #status = :REVOKED, updatedAt = :now",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":REVOKED": "REVOKED",
            ":now": new Date().toISOString(),
          },
        }),
      );
    } catch (error: unknown) {
      warnings.push(
        `Failed to revoke key ${key.keyId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // 5. Best-effort teardown: delete scoped IAM role
  try {
    await deps.policyManager.deleteRole(appId, "agent");
  } catch (error: unknown) {
    warnings.push(
      `Failed to delete IAM role: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // 6. Update app metadata: status=DRAFT, remove endpointUrl and apiId
  await deps.docClient.send(
    new UpdateCommand({
      TableName: deps.appsTable,
      Key: { appId },
      UpdateExpression:
        "SET #status = :draft, updatedAt = :now REMOVE endpointUrl, apiId",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":draft": "DRAFT",
        ":now": new Date().toISOString(),
      },
    }),
  );

  // Eventually-consistent mirror to AppsTable.#META so OrgIndex sees the
  // unpublish (status=DRAFT). Helper never throws.
  await updateAppMetaFields(deps.appsTable, appId, {
    status: "DRAFT",
    updatedAt: new Date().toISOString(),
  });

  // 7. Emit EventBridge event
  const event = buildStatusTransitionEvent("published", "draft", {
    appId,
    orgId: metadata.orgId || "",
    userId,
    correlationId,
  });

  await deps.eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          Source: event.source,
          DetailType: event.detailType,
          Detail: JSON.stringify(event.detail),
          EventBusName: deps.eventBusName,
        },
      ],
    }),
  );

  // 8. Return result
  const updatedApp: AppMetadata = {
    ...metadata,
    status: "DRAFT",
  };
  delete updatedApp.endpointUrl;
  delete updatedApp.apiId;

  return {
    app: updatedApp,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

// ── Lambda Handler ──────────────────────────────────────────

/** AppSync event slice this handler reads. */
interface AppPublishResolverEvent {
  info?: { fieldName?: string };
  arguments: { appId: string };
  /**
   * Broadened beyond {sub, claims.sub} to carry the full Cognito claims bag
   * (custom:organization, custom:role, cognito:groups, or the nested
   * claims.* equivalents) — assertManifestAccess's extractOrgFromEvent /
   * isAdminFromEvent (auth-event.ts) read these directly off `identity`,
   * mirroring every other AppSync resolver event shape in this codebase.
   */
  identity?: {
    sub?: string;
    username?: string;
    claims?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

export const handler = async (
  event: AppPublishResolverEvent,
): Promise<unknown> => {
  console.log(
    "Publish handler event:",
    JSON.stringify(summarizeAppSyncEvent(event)),
  );

  const { info, arguments: args, identity } = event;
  const fieldName = info?.fieldName;
  const userId =
    identity?.sub || (identity?.claims?.sub as string | undefined) || "unknown";

  switch (fieldName) {
    case "publishApp":
      return await publishApp(args.appId, userId, event);
    case "unpublishApp": {
      const unpublishResult = await unpublishApp(args.appId, userId, event);
      return unpublishResult.app;
    }
    default:
      throw new Error(`Unknown field: ${fieldName}`);
  }
};
