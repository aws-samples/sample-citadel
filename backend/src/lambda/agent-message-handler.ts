/**
 * Agent Message Handler Lambda
 * Handles "message.sent_to_agent" events from EventBridge
 * Sends messages to the agentCore runtime via SSM parameter lookup
 * Stores responses and triggers AppSync subscriptions
 */

import { EventBridgeEvent } from "aws-lambda";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { SignatureV4 } from "@aws-sdk/signature-v4";
import { Sha256 } from "@aws-crypto/sha256-js";
import { HttpRequest } from "@smithy/protocol-http";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { v4 as uuidv4 } from "uuid";
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from "@aws-sdk/client-bedrock-agentcore";
import { IdempotencyGuard } from "../utils/idempotency";
import { emitMetrics } from "../utils/emf";
import { sanitizeUntrustedAgentOutput } from "../utils/sanitize-agent-output";
import { RegistryService } from "../services/registry-service";
import type {
  AgentCustomMetadata,
  AgentInvocationBlock,
  AgentOrigin,
} from "../services/registry-service";
import { UnknownProtocolError } from "../adapters/agent-source/base";
import type {
  AgentCapabilityDescriptor,
  AgentSourceAdapter,
  AgentSourceAdapterRegistry,
  InvokeRequest,
} from "../adapters/agent-source/base";
import { buildDefaultAgentSourceRegistry } from "../adapters/agent-source/registry-factory";
import { isCrossAccountRoleArn } from "../utils/trust-path";
import { isHttpSigv4Invocation } from "../utils/import-invoke-identity";
import { PolicyManager } from "../utils/policy-manager";
import {
  importRoleContextFromEnv,
  usesPlatformInvokeRole,
  vendImportInvokeCredentials,
} from "../utils/import-invoke-role";
import { hydrateInvocationExternalId } from "../utils/invocation-external-id";
import { ALL_ORGS } from "../utils/org-constants";
import {
  assertImportedAgentDispatchable,
  ImportedAgentNotDispatchableError,
} from "../utils/import-activation-gate";
import {
  vendImportCredentials,
  toInvokeCredentials,
} from "../adapters/agent-source/invoke-support";
import type { InvokeCredentials } from "../adapters/agent-source/invoke-support";
import {
  annotateFromCarried,
  extractCarried,
  logFields,
} from "../utils/trace-context";

const ssmClient = new SSMClient({});
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);

const CONVERSATIONS_TABLE = process.env.CONVERSATIONS_TABLE!;
const APPSYNC_ENDPOINT = process.env.APPSYNC_ENDPOINT!;
const PROJECTS_TABLE = process.env.PROJECTS_TABLE!;
const idempotencyGuard = new IdempotencyGuard(process.env.IDEMPOTENCY_TABLE!);

// ── SSM Cache (persists across warm Lambda invocations) ──────────────
let _agentConfigCache: Record<
  string,
  { config: AgentCoreConfig; cachedAt: number }
> = {};
const SSM_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// ── SigV4 Credential Cache (per invocation) ─────────────────────────
type SigV4Credentials = Awaited<ReturnType<ReturnType<typeof defaultProvider>>>;
let _cachedCredentials: SigV4Credentials | null = null;

/**
 * Build an agent-source registry wired with the invoke-side secret resolver
 * and, optionally, CROSS-ACCOUNT invoke credentials threaded into the AWS-native
 * adapters (AGENTCORE_RUNTIME / LAMBDA_INVOKE / BEDROCK_AGENT).
 *
 * credential-manager is required HERE (not at module load) so its module-scope
 * SDK-client construction stays OFF the legacy AgentCore cold-start path — the
 * legacy path loads it only if/when an imported agent is actually dispatched.
 * The HTTP + MCP adapters use the resolver to turn an invocation `auth.secretRef`
 * (API_KEY / OAUTH2 / COGNITO) into the request Authorization header, run under
 * THIS handler Lambda's identity (secretsmanager:GetSecretValue on
 * /citadel/agents/*). When `credentialProvider` is set (cross-account invoke),
 * the AWS-native adapters build their protocol SDK client with those assumed
 * credentials instead of the handler's identity.
 */
function buildImportRegistry(
  credentialProvider?: InvokeCredentials,
  recordOrgId?: string,
): AgentSourceAdapterRegistry {
  // Lazy require keeps credential-manager out of the cold-start path — hoisting to a
  // top-level import would load it on every invocation. User-approved suppression (2026-07-19).
  const { getAgentInvocationSecret } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    require("../utils/credential-manager") as typeof import("../utils/credential-manager");
  return buildDefaultAgentSourceRegistry({
    // CIT-254 H24: bind secret reads to the owning org's namespace.
    // When recordOrgId is absent (legacy agents without orgId), the
    // assertSecretRefInOrgNamespace guard inside getAgentInvocationSecret
    // will reject — which is correct: a record with no org MUST NOT resolve
    // secrets scoped to any org.
    resolveSecret: (ref: string) =>
      getAgentInvocationSecret(ref, recordOrgId ?? ""),
    credentialProvider,
  });
}

let importRolePolicyManager: PolicyManager | undefined;

/** One PolicyManager per Lambda container, built on first use. */
function getImportRolePolicyManager(): PolicyManager {
  importRolePolicyManager ??= new PolicyManager();
  return importRolePolicyManager;
}

/**
 * Choose the adapter registry for an imported invocation.
 *
 * CROSS-ACCOUNT (invocation.roleArn's account != ACCOUNT_ID): assume the
 * customer-provided invoke role via {@link vendImportCredentials} (externalId-
 * gated) and build a fresh registry whose AWS-native adapters use the assumed
 * credentials. If the assume FAILS (or yields no usable credentials) for a
 * cross-account target, THROW — we must NOT silently fall back to the handler's
 * own identity, which would invoke with the wrong account's credentials. The
 * assumed credentials are NEVER logged.
 *
 * PLATFORM-ACCOUNT TARGET approved by an administrator at import (CIT-218):
 * assume the record's own `citadel-imp-<id>` role, which names that one target,
 * and build the registry with those credentials. A failed assume THROWS.
 *
 * ANY OTHER SAME-ACCOUNT record (or no roleArn): the default registry — the
 * handler's own identity.
 */
async function resolveImportRegistry(
  invocation: AgentInvocationBlock,
  agentId: string,
  recordOrgId?: string,
): Promise<AgentSourceAdapterRegistry> {
  const roleArn = invocation.roleArn;
  // CIT-608: a SIGV4 HTTP record signs as its own role, same-account included,
  // so its role is assumed whatever account it is in.
  const assumeRole =
    roleArn !== undefined &&
    roleArn !== "" &&
    (isCrossAccountRoleArn(roleArn, process.env.ACCOUNT_ID) ||
      isHttpSigv4Invocation(invocation));
  if (!assumeRole) {
    // CIT-218: an approved platform-account target is invoked under the
    // record's own role, scoped to that one target. An assume that fails
    // throws: the handler identity holds no invoke grant for imports, and must
    // never be used in place of the role.
    const roleCtx = importRoleContextFromEnv();
    if (roleCtx && usesPlatformInvokeRole(invocation, roleCtx)) {
      let roleCredentials: InvokeCredentials;
      try {
        roleCredentials = await vendImportInvokeCredentials(
          getImportRolePolicyManager(),
          agentId,
          roleCtx,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          JSON.stringify({
            level: "error",
            msg: "import-dispatch: invoke-role assume failed; not falling back to handler identity",
            agentId,
            protocol: invocation.protocol,
            ...describeError(error),
          }),
        );
        throw new Error(
          `Invoke-role assume failed for imported agent ${agentId}: ${message}`,
        );
      }
      return buildImportRegistry(roleCredentials, recordOrgId);
    }
    // Same-account path: rebuild per-invocation so org-scoping is applied.
    return buildImportRegistry(undefined, recordOrgId);
  }

  let credentialProvider: InvokeCredentials | undefined;
  try {
    // Resolve the stored external id (Secrets Manager first, legacy inline
    // value second); the hydrated copy lives only for this assume.
    const vended = await vendImportCredentials(
      await hydrateInvocationExternalId(
        invocation,
        recordOrgId,
        "import-invoke",
      ),
      { hop: "import-invoke", org: recordOrgId },
    );
    credentialProvider = toInvokeCredentials(vended);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        level: "error",
        msg: "import-dispatch: cross-account invoke-role assume failed; not falling back to handler identity",
        agentId,
        protocol: invocation.protocol,
        ...describeError(error),
      }),
    );
    throw new Error(
      `Cross-account invoke-role assume failed for imported agent ${agentId}: ${message}`,
    );
  }

  if (!credentialProvider) {
    console.error(
      JSON.stringify({
        level: "error",
        msg: "import-dispatch: cross-account invoke-role assume produced no credentials; not falling back to handler identity",
        agentId,
        protocol: invocation.protocol,
      }),
    );
    throw new Error(
      `Cross-account invoke-role assume produced no credentials for imported agent ${agentId}`,
    );
  }

  return buildImportRegistry(credentialProvider, recordOrgId);
}

/** True only when the agent-import dispatcher is explicitly enabled. */
export function isImportEnabled(): boolean {
  return process.env.IMPORT_ENABLED === "true";
}

/**
 * Log-safe description of a caught error: name, string code and HTTP status
 * only. Error messages, stacks and response bodies are never logged because
 * they can echo the customer's prompt, the agent's response or tool payloads.
 */
function describeError(error: unknown): {
  errorName: string;
  errorCode?: string;
  httpStatusCode?: number;
} {
  if (error === null || typeof error !== "object") {
    return { errorName: typeof error };
  }
  const candidate = error as {
    name?: unknown;
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const status = candidate.$metadata?.httpStatusCode;
  return {
    errorName:
      typeof candidate.name === "string"
        ? candidate.name.slice(0, 100)
        : "UnknownError",
    ...(typeof candidate.code === "string" && {
      errorCode: candidate.code.slice(0, 100),
    }),
    ...(typeof status === "number" && { httpStatusCode: status }),
  };
}

export function _resetCaches(): void {
  _agentConfigCache = {};
  _cachedCredentials = null;
}

export async function getCredentials(): Promise<SigV4Credentials> {
  if (!_cachedCredentials) {
    _cachedCredentials = await defaultProvider()();
  }
  return _cachedCredentials;
}

interface MessageSentToAgentEvent {
  projectId: string;
  agentId: string;
  message: string;
  messageId: string;
  userId: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
  /** Additive, optional (design §"Carried-context format decision"). */
  traceContext?: unknown;
}

interface AgentCoreConfig {
  agentRuntimeArn: string;
  region?: string;
}

/**
 * Get agent configuration from SSM Parameter Store
 */
export async function getAgentConfig(
  agentId: string,
): Promise<AgentCoreConfig> {
  // Check cache
  const now = Date.now();
  const cached = _agentConfigCache[agentId];
  if (cached && now - cached.cachedAt < SSM_CACHE_TTL) {
    console.log("SSM cache hit for agent", { agentId });
    return cached.config;
  }

  const environment = process.env.ENVIRONMENT || "dev";
  const parameterName = `/citadel/agents/${agentId}-${environment}`;

  try {
    const command = new GetParameterCommand({
      Name: parameterName,
      WithDecryption: true,
    });

    const response = await ssmClient.send(command);

    if (!response.Parameter?.Value) {
      throw new Error(`No value found for parameter: ${parameterName}`);
    }

    // Parse the parameter value (expecting JSON with agentRuntimeArn)
    const config = JSON.parse(response.Parameter.Value);

    if (!config.agentRuntimeArn) {
      throw new Error(
        `Invalid agent configuration in parameter: ${parameterName}. Missing agentRuntimeArn`,
      );
    }

    _agentConfigCache[agentId] = { config, cachedAt: Date.now() };

    return config;
  } catch (error) {
    console.error("Failed to get agent config:", {
      agentId,
      ...describeError(error),
    });
    throw error;
  }
}

/**
 * Look up the project's organization from the projects table.
 *
 * The handler derives the org SERVER-SIDE from the project record (which
 * `assertProjectAccess` in resolver paths already reads) rather than trusting
 * any client-supplied value.  Returns `undefined` when the project row is
 * missing or carries no organization — callers MUST treat that as a
 * fail-closed condition.
 */
export async function lookupProjectOrganization(
  projectId: string,
): Promise<string | undefined> {
  if (!PROJECTS_TABLE) return undefined;
  const result = await docClient.send(
    new GetCommand({
      TableName: PROJECTS_TABLE,
      Key: { id: projectId },
      ProjectionExpression: "organization",
    }),
  );
  const org = result.Item?.organization as string | undefined;
  return org || undefined;
}

/**
 * Send message to AgentCore Runtime
 * Uses the bedrock-agentcore service API
 *
 * Wave 0 EMF instrumentation (OBSERVABILITY ONLY — response handling is
 * unchanged): captures TimeToFirstToken_ms (just before the
 * InvokeAgentRuntimeCommand send → first chunk observed in the stream loop),
 * AgentTurnTotal_ms (send → stream fully consumed) and — when the caller
 * provides its start time — HandlerOverhead_ms (handler start → invoke
 * start). All three flush as ONE EMF line after the turn completes; the
 * emitter never throws.
 */
async function sendMessageToAgentCore(
  config: AgentCoreConfig,
  message: string,
  sessionId: string,
  sessionAttributes?: Record<string, unknown>,
  timing?: { handlerStartMs: number },
): Promise<string> {
  try {
    const region = config.region || process.env.AWS_REGION || "ap-southeast-2";
    const client = new BedrockAgentCoreClient({ region });

    // Prepare payload for AgentCore - simple format matching Python CLI
    const payload = JSON.stringify({
      prompt: message,
      session_id: sessionId,
      ...(sessionAttributes &&
        Object.keys(sessionAttributes).length > 0 && { sessionAttributes }),
    });

    // Sizes only: the payload carries the customer's prompt.
    const payloadBytes = Buffer.byteLength(payload, "utf-8");
    console.log("Invoking AgentCore:", {
      agentRuntimeArn: config.agentRuntimeArn,
      sessionId: sessionId,
      region: region,
      payloadBytes,
    });

    const command = new InvokeAgentRuntimeCommand({
      agentRuntimeArn: config.agentRuntimeArn,
      runtimeSessionId: sessionId,
      payload: payload,
      qualifier: "DEFAULT",
    });

    // Metric anchor: just before the InvokeAgentRuntimeCommand is sent.
    const invokeStartMs = Date.now();
    let firstChunkAtMs: number | undefined;
    let streamEndAtMs: number | undefined;

    const response = await client.send(command);

    console.log("AgentCore invocation response:", {
      statusCode: response.$metadata.httpStatusCode,
      requestId: response.$metadata.requestId,
      contentType: response.contentType,
    });

    // Handle the streaming response
    let responseText = "";

    if (response.response) {
      // Check if it's a streaming response
      if (
        response.contentType &&
        response.contentType.includes("text/event-stream")
      ) {
        console.log("Processing streaming response...");
        let streamChunkCount = 0;
        let streamBytes = 0;

        // Read the stream
        const chunks: string[] = [];
        const stream =
          response.response as unknown as AsyncIterable<Uint8Array>;

        // Convert stream to string
        for await (const chunk of stream) {
          if (firstChunkAtMs === undefined) {
            firstChunkAtMs = Date.now();
          }
          if (chunk) {
            const chunkStr = Buffer.from(chunk).toString("utf-8");
            chunks.push(chunkStr);
            streamChunkCount += 1;
            streamBytes += chunk.byteLength;
          }
        }
        streamEndAtMs = Date.now();

        const fullResponse = chunks.join("");
        console.log("AgentCore stream consumed:", {
          sessionId,
          chunkCount: streamChunkCount,
          streamBytes,
          streamMs: streamEndAtMs - invokeStartMs,
        });

        // Parse event-stream format
        const lines = fullResponse.split("\n");
        const dataChunks: string[] = [];

        for (const line of lines) {
          if (line.startsWith("data: ")) {
            const data = line.substring(6);
            try {
              // Try to parse as JSON
              const parsed = JSON.parse(data);
              if (typeof parsed === "string") {
                dataChunks.push(parsed);
              } else if (parsed.text) {
                dataChunks.push(parsed.text);
              } else {
                dataChunks.push(JSON.stringify(parsed));
              }
            } catch {
              // If not JSON, use as-is
              dataChunks.push(data);
            }
          }
        }

        responseText = dataChunks.join("");
      } else {
        // Non-streaming response
        const buffer = await response.response.transformToByteArray();
        streamEndAtMs = Date.now();
        responseText = Buffer.from(buffer).toString("utf-8");

        // Try to parse as JSON
        try {
          const parsed = JSON.parse(responseText);
          if (parsed.response) {
            responseText = parsed.response;
          } else if (parsed.output) {
            responseText = parsed.output;
          }
        } catch {
          // Use as-is if not JSON
        }
      }
    }

    if (!responseText) {
      responseText = "Agent processing completed (no response text)";
    }

    console.log("AgentCore invocation completed successfully", {
      sessionId,
      requestId: response.$metadata?.requestId,
      responseChars: responseText.length,
      durationMs: (streamEndAtMs ?? Date.now()) - invokeStartMs,
    });

    // Wave 0 baseline metrics — one EMF flush per completed turn. sessionId
    // and requestId are high-cardinality, so they ride as properties (log
    // fields), never as dimensions. emitMetrics never throws.
    emitMetrics({
      metrics: [
        ...(timing
          ? [
              {
                name: "HandlerOverhead_ms",
                value: invokeStartMs - timing.handlerStartMs,
              },
            ]
          : []),
        ...(firstChunkAtMs !== undefined
          ? [
              {
                name: "TimeToFirstToken_ms",
                value: firstChunkAtMs - invokeStartMs,
              },
            ]
          : []),
        {
          name: "AgentTurnTotal_ms",
          value: (streamEndAtMs ?? Date.now()) - invokeStartMs,
        },
      ],
      properties: { sessionId, requestId: response.$metadata?.requestId },
    });

    return responseText;
  } catch (error) {
    console.error("Failed to send message to AgentCore:", {
      sessionId,
      ...describeError(error),
    });
    throw error;
  }
}

/**
 * Send a progress update message to notify frontend that agent is processing
 */
async function sendProgressUpdate(
  projectId: string,
  agentId: string,
  message: string,
  correlationId: string,
): Promise<void> {
  const messageId = uuidv4();
  const timestamp = new Date().toISOString();

  const progressRecord = {
    projectId,
    timestamp,
    id: messageId,
    agentId,
    message,
    messageType: "PROGRESS_UPDATE",
    correlationId,
  };

  console.log("Progress update stored in DynamoDB:", progressRecord.id);

  // Trigger AppSync mutation to fire subscriptions
  await triggerAppSyncMutation(progressRecord);

  console.log("Progress update sent to frontend");
}

/** Conversation row persisted for an agent response. */
interface StoredAgentMessage {
  projectId: string;
  timestamp: string;
  id: string;
  agentId: string;
  message: string;
  messageType: string;
  correlationId: string;
  metadata?: string;
}

/**
 * Store agent response in DynamoDB
 */
async function storeAgentResponse(
  projectId: string,
  agentId: string,
  message: string,
  correlationId: string,
  metadata?: Record<string, unknown>,
): Promise<StoredAgentMessage> {
  const messageId = uuidv4();
  const timestamp = new Date().toISOString();

  const responseRecord = {
    projectId,
    timestamp,
    id: messageId,
    agentId,
    message,
    messageType: "AGENT_RESPONSE",
    correlationId,
    ...(metadata && { metadata: JSON.stringify(metadata) }),
  };

  await docClient.send(
    new PutCommand({
      TableName: CONVERSATIONS_TABLE,
      Item: responseRecord,
    }),
  );

  console.log("Agent response stored in DynamoDB:", responseRecord.id);
  return responseRecord;
}

/**
 * Trigger AppSync mutation to fire subscriptions
 */
async function triggerAppSyncMutation(
  messageRecord: StoredAgentMessage,
): Promise<void> {
  const mutation = `
    mutation PublishMessage($input: PublishMessageInput!) {
      publishConversationMessage(input: $input) {
        id
        projectId
        agentId
        message
        messageType
        timestamp
      }
    }
  `;

  const variables = {
    input: {
      id: messageRecord.id,
      projectId: messageRecord.projectId,
      agentId: messageRecord.agentId,
      message: messageRecord.message,
      messageType: messageRecord.messageType,
      timestamp: messageRecord.timestamp,
      ...(messageRecord.metadata && { metadata: messageRecord.metadata }),
      ...(messageRecord.correlationId && {
        correlationId: messageRecord.correlationId,
      }),
    },
  };

  const body = JSON.stringify({ query: mutation, variables });
  const url = new URL(APPSYNC_ENDPOINT);

  const request = new HttpRequest({
    hostname: url.hostname,
    path: url.pathname,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      host: url.hostname,
    },
    body,
  });

  const signer = new SignatureV4({
    service: "appsync",
    region: process.env.AWS_REGION || "us-east-1",
    credentials: await getCredentials(),
    sha256: Sha256,
  });

  const signedRequest = await signer.sign(request);

  console.log("Triggering AppSync mutation:", {
    endpoint: APPSYNC_ENDPOINT,
    messageId: messageRecord.id,
  });

  const response = await fetch(APPSYNC_ENDPOINT, {
    method: signedRequest.method,
    headers: signedRequest.headers,
    body: signedRequest.body,
  });

  const result = await response.json();

  if (!response.ok || result.errors) {
    // AppSync error messages can echo the mutation input (the message text),
    // so log only the HTTP status and the GraphQL error types.
    const graphqlErrors: Array<{ errorType?: unknown }> = Array.isArray(
      result?.errors,
    )
      ? result.errors
      : [];
    const errorTypes = graphqlErrors
      .map((e) => (typeof e?.errorType === "string" ? e.errorType : "unknown"))
      .slice(0, 10);
    console.error("AppSync mutation failed:", {
      messageId: messageRecord.id,
      httpStatus: response.status,
      errorCount: graphqlErrors.length,
      errorTypes,
    });
    throw new Error(
      `AppSync mutation failed: ${JSON.stringify(result.errors)}`,
    );
  }

  console.log("AppSync mutation triggered successfully");
}

// ── Imported-invocation dispatch (additive + gated) ───────────────────────
// Safe metadata defaults for deserializing an agent's Registry record. Records
// that predate the import feature carry no `invocation` block and are treated
// as legacy AGENTCORE_RUNTIME agents (back-compat).
const IMPORT_AGENT_META_DEFAULTS: AgentCustomMetadata = {
  categories: [],
  icon: "",
  state: "active",
};

/**
 * Build the minimal capability descriptor an adapter needs to invoke an
 * imported agent. Only the invocation/origin blocks are meaningful here; the
 * descriptive fields are placeholders until describe() is implemented.
 */
function buildImportedDescriptor(
  name: string,
  invocation: AgentInvocationBlock,
  origin: AgentOrigin | undefined,
): AgentCapabilityDescriptor {
  return {
    name,
    description: "",
    version: "1.0.0",
    skills: [],
    categories: [],
    inputSchema: {},
    outputSchema: {},
    invocation,
    origin: origin ?? {
      substrate: invocation.protocol,
      discoveredAt: new Date().toISOString(),
      ownership: "external",
    },
  };
}

/**
 * Additively dispatch a message to an imported agent when (a) IMPORT_ENABLED is
 * on, (b) REGISTRY_ID is configured, and (c) the agent's Registry record
 * carries an `invocation` block. On success it stores + publishes the response
 * exactly as the legacy path does and returns `true`.
 *
 * Returns `false` (caller falls back to the UNCHANGED SSM -> InvokeAgentRuntime
 * path) when import is disabled, REGISTRY_ID is missing, the record/invocation
 * is absent, or the Registry read throws.
 *
 * Throws when the invocation block names an unregistered protocol — an explicit
 * but unknown protocol is a real configuration error, NOT a legacy agent, so it
 * must NOT silently fall through to the legacy path.
 */
async function dispatchImportedInvocation(
  projectId: string,
  agentId: string,
  message: string,
  userId: string,
  messageId: string,
  metadata: Record<string, unknown> | undefined,
): Promise<boolean> {
  if (!isImportEnabled()) return false;

  const registryId = process.env.REGISTRY_ID;
  if (!registryId) return false;

  let invocation: AgentInvocationBlock | undefined;
  let origin: AgentOrigin | undefined;
  let descriptorName = agentId;
  let recordOrgId: string | undefined;
  let gateRegistryService: RegistryService | undefined;
  let recordStatus: string | undefined;
  let recordDescriptorContent: string | undefined;
  try {
    const region = process.env.AWS_REGION || "ap-southeast-2";
    const registryService = new RegistryService({ registryId, region });
    const record = await registryService.getResource("agent", agentId);
    if (!record) return false;
    gateRegistryService = registryService;
    recordStatus = record.status;
    recordDescriptorContent = record.customDescriptorContent;
    const meta = registryService.deserializeCustomMetadata<AgentCustomMetadata>(
      record.customDescriptorContent ?? null,
      IMPORT_AGENT_META_DEFAULTS,
    );
    invocation = meta.invocation;
    origin = meta.origin;
    descriptorName = record.name || agentId;
    recordOrgId = meta.orgId;
  } catch (error) {
    // A Registry read failure must not break an import-unaware agent.
    console.error(
      JSON.stringify({
        level: "warn",
        msg: "import-dispatch: registry read failed; falling back to legacy AgentCore path",
        agentId,
        ...describeError(error),
      }),
    );
    return false;
  }

  // No invocation block => legacy agent. Fall back unchanged.
  if (!invocation) return false;

  // ── Tenancy: the record's organisation must match the project's ─────────
  // The agentId arrives from a client-chosen message, so an imported record
  // belonging to another tenant could otherwise be invoked (and its
  // cross-account role assumed) on behalf of this project. The project's org
  // is read server-side; only an exact match or the explicit system-shared
  // sentinel (ALL_ORGS) is allowed. A blank/absent org on either side fails
  // closed. This runs BEFORE any credential vending, adapter resolution or
  // progress/response event, so nothing is emitted for the other tenant.
  const projectOrg = await lookupProjectOrganization(projectId);
  const recordOrgPermitted =
    !!projectOrg &&
    !!recordOrgId &&
    (recordOrgId === projectOrg || recordOrgId === ALL_ORGS);
  if (!recordOrgPermitted) {
    console.error(
      JSON.stringify({
        level: "error",
        msg: "import-dispatch: refusing to invoke imported agent from a different organisation than the project",
        projectId,
        agentId,
        recordOrgId: recordOrgId ?? null,
        projectOrg: projectOrg ?? null,
      }),
    );
    emitMetrics({
      metrics: [{ name: "ImportedAgentOrgMismatch", value: 1, unit: "Count" }],
      properties: { projectId, agentId },
    });
    throw new Error("Agent is not available to this project's organisation");
  }

  // ── Lifecycle gate (CIT-579) ───────────────────────────────────────────────
  // An imported agent is callable only once its Registry record is APPROVED and
  // its governance attestation passes the same activation gate that guards the
  // APPROVED transition. Before this, a DRAFT or unattested import was invoked
  // like any other. Runs after the tenancy check (so a caller never learns the
  // lifecycle state of another organisation's agent) and before any credential
  // vending, adapter resolution or progress event (so nothing reaches the
  // foreign agent). The error text is stored as the agent's reply, so it names
  // the agent and the state to fix.
  try {
    const gate = await assertImportedAgentDispatchable({
      registryService: gateRegistryService!,
      agentId,
      recordStatus,
      customDescriptorContent: recordDescriptorContent,
      orgId: recordOrgId,
    });
    if (gate.wouldBlock) {
      // Shadow or permissive: dispatch proceeds, but the rollout needs to see
      // how many unattested imports are being invoked before strict is on.
      console.warn(
        JSON.stringify({
          level: "warn",
          msg: "import-dispatch: invoking an unattested imported agent (activation gate would block under strict)",
          projectId,
          agentId,
          mode: gate.mode ?? null,
        }),
      );
      emitMetrics({
        metrics: [
          { name: "ImportedAgentDispatchWouldBlock", value: 1, unit: "Count" },
        ],
        dimensions: {
          Environment: process.env.ENVIRONMENT || "dev",
          Mode: gate.mode ?? "unknown",
        },
        properties: { projectId, agentId },
      });
    }
  } catch (error) {
    if (error instanceof ImportedAgentNotDispatchableError) {
      // Plain locals: the no-content-logging guard allows ids and enums only,
      // and never lets a caught error reach a console call.
      const refusalReason = error.reason;
      const refusedStatus = error.recordStatus ?? null;
      console.error(
        JSON.stringify({
          level: "error",
          msg: "import-dispatch: refusing to invoke imported agent that has not passed approval or attestation",
          projectId,
          agentId,
          reason: refusalReason,
          recordStatus: refusedStatus,
        }),
      );
      emitMetrics({
        metrics: [
          { name: "ImportedAgentDispatchRefused", value: 1, unit: "Count" },
        ],
        dimensions: {
          Environment: process.env.ENVIRONMENT || "dev",
          Reason: refusalReason,
        },
        properties: { projectId, agentId },
      });
    }
    throw error;
  }

  // ── Cross-account invoke selection (Phase 2, agent-import) ────────────────
  // CROSS-ACCOUNT (invocation.roleArn account != ACCOUNT_ID) => assume the
  // invoke role (externalId-gated) and build the AWS-native adapters with the
  // assumed credentials; a failed assume FAILS the invoke (handled by the
  // surrounding catch) rather than silently falling back to the handler
  // identity. SAME-ACCOUNT (or no roleArn) => the cached registry + handler
  // identity, byte-identical to today.
  //
  // TODO(agent-import): only the AWS-native protocol invoke consumes the
  // assumed credentials here. Cross-account wiring for the test-invoke
  // (testImportedAgent), cross-account discovery, and HTTP/MCP SIGV4
  // cross-account signing are deliberate follow-ups.
  const registry = await resolveImportRegistry(
    invocation,
    agentId,
    recordOrgId,
  );

  // Explicit invocation block: resolve the protocol adapter. An unknown
  // protocol is a real configuration error, so log a structured error and
  // rethrow — we must NOT fall back to the legacy path.
  let adapter: AgentSourceAdapter;
  try {
    adapter = registry.resolve(invocation.protocol);
  } catch (error) {
    if (error instanceof UnknownProtocolError) {
      console.error(
        JSON.stringify({
          level: "error",
          msg: "import-dispatch: unknown invocation protocol; not falling back to legacy path",
          agentId,
          protocol: invocation.protocol,
          ...describeError(error),
        }),
      );
    }
    throw error;
  }

  const sessionId = projectId;
  const sessionAttributes: Record<string, unknown> = {
    projectId,
    userId,
    messageId,
    ...(metadata && { metadata }),
  };

  const descriptor = buildImportedDescriptor(
    descriptorName,
    invocation,
    origin,
  );
  const req: InvokeRequest = {
    prompt: message,
    sessionId,
    attributes: sessionAttributes,
  };

  // Notify the frontend, invoke via the adapter, then store + publish exactly
  // as the legacy path does.
  await sendProgressUpdate(
    projectId,
    agentId,
    "Agent is processing your request...",
    messageId,
  );

  const response = await adapter.invoke(req, descriptor);

  // ── Untrusted-output boundary ───────────────────────────────────────────
  // A FOREIGN (imported) agent's response re-enters Citadel orchestration
  // here, so it is untrusted data. Neutralize prompt-injection / instruction-
  // like content BEFORE it is stored or published downstream. The trusted
  // legacy AgentCore path (below) is intentionally NOT sanitized.
  const { sanitized, modified, matches } = sanitizeUntrustedAgentOutput(
    response.output,
  );
  if (modified) {
    // Log the matched pattern IDS only — never the raw (untrusted) payload.
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "import-dispatch: sanitized untrusted imported-agent output before store/publish",
        agentId,
        protocol: invocation.protocol,
        matches,
      }),
    );
  }

  console.log(
    `Imported agent ${agentId} responded via ${invocation.protocol} adapter`,
  );

  const responseRecord = await storeAgentResponse(
    projectId,
    agentId,
    sanitized,
    messageId,
    metadata,
  );
  await triggerAppSyncMutation(responseRecord);

  console.log(
    `Successfully processed imported message for agent ${agentId} for project ${projectId}`,
  );
  return true;
}

/**
 * Lambda handler for EventBridge events
 */
export const handler = async (
  event: EventBridgeEvent<"message.sent_to_agent", MessageSentToAgentEvent>,
): Promise<void> => {
  // Wave 0 metric anchor: handler start (HandlerOverhead_ms = this → invoke start).
  const handlerStartMs = Date.now();
  // Outcome of this invocation, logged once on exit. Ids, sizes and timings
  // only: the event carries the customer's message and metadata.
  let outcome = "error";
  const incomingMessage = event.detail?.message;
  const messageChars =
    typeof incomingMessage === "string" ? incomingMessage.length : 0;
  const hasMetadata = event.detail?.metadata !== undefined;

  // Consumer parse+annotate (design §"Annotation-key contract"): no-op-safe
  // when event.detail carries no traceContext (property-tested).
  const carried = extractCarried(event.detail);
  annotateFromCarried({
    ...carried,
    correlationId: event.detail?.messageId,
  });
  console.log(
    JSON.stringify({
      level: "info",
      message: "agent-message-handler received event",
      projectId: event.detail?.projectId,
      agentId: event.detail?.agentId,
      messageId: event.detail?.messageId,
      messageChars,
      hasMetadata,
      ...logFields(carried),
    }),
  );

  // Idempotency key: prefer the logical message id (deterministic for the
  // document-indexed trigger, a unique uuid for every other producer) so that
  // duplicate emits of the same logical message collapse to one execution.
  // Fall back to the EventBridge envelope id for any producer that omits a
  // messageId (events.ts publishEvent does not set one), preserving today's
  // behaviour for those.
  const idempotencyKey = event.detail?.messageId ?? event.id;

  // Idempotency check using the logical message id (falls back to event.id).
  const { executed } = await idempotencyGuard.withIdempotency(
    idempotencyKey,
    async () => {
      const { projectId, agentId, message, messageId, userId, metadata } =
        event.detail;

      try {
        // Validate required fields
        if (!projectId || !agentId || !message) {
          throw new Error(
            "Missing required fields: projectId, agentId, or message",
          );
        }

        console.log(
          `Processing message for project ${projectId}, agent ${agentId}`,
        );

        // ── Imported-invocation dispatch (additive + gated) ──────────────────
        // When IMPORT_ENABLED and the agent's Registry record carries an
        // `invocation` block, route through the protocol adapter registry and
        // store the response exactly as the legacy path does. Returns false to
        // fall back to the UNCHANGED AgentCore path below (flag off, no
        // REGISTRY_ID, no record/invocation, or a Registry read error). An unknown
        // protocol throws and is handled by the surrounding catch — it must NOT
        // fall through to the legacy path.
        if (
          await dispatchImportedInvocation(
            projectId,
            agentId,
            message,
            userId,
            messageId,
            metadata,
          )
        ) {
          outcome = "imported-responded";
          return;
        }

        // Get agent configuration from SSM
        const agentConfig = await getAgentConfig(agentId);
        console.log("Retrieved agent config:", {
          agentId,
          agentRuntimeArn: agentConfig.agentRuntimeArn,
        });

        // ── Derive the project's organization SERVER-SIDE ────────────────────
        // The org is read from the projects table (the same row
        // assertProjectAccess reads in resolver paths). If the org cannot
        // be determined, we MUST NOT invoke the agent: tenant-scoped tools
        // inside the intake container would see an empty org_id and fail
        // closed, producing an opaque error. Surface a clear message instead.
        const projectOrg = await lookupProjectOrganization(projectId);
        if (!projectOrg) {
          console.error(
            JSON.stringify({
              level: "error",
              msg: "Could not determine organisation for project; not invoking agent",
              projectId,
              agentId,
            }),
          );
          emitMetrics({
            metrics: [{ name: "MissingProjectOrg", value: 1, unit: "Count" }],
            properties: { projectId, agentId },
          });
          const errorMessage =
            "⚠️ Could not determine your organisation for this project. " +
            "Please ensure the project belongs to an organisation and try again.";
          const errorRecord = await storeAgentResponse(
            projectId,
            agentId,
            errorMessage,
            messageId,
            metadata,
          );
          await triggerAppSyncMutation(errorRecord);
          outcome = "missing-project-org";
          return;
        }

        // Use projectId as sessionId to maintain conversation context
        const sessionId = projectId;

        // Prepare session attributes — org and userId are derived
        // server-side, never from client input.
        const sessionAttributes: Record<string, unknown> = {
          projectId: projectId,
          userId: userId,
          org: projectOrg,
          messageId: messageId,
          ...(metadata && { metadata }),
        };

        // Keys only: values include the client-supplied metadata.
        const sessionAttributeKeys = Object.keys(sessionAttributes);
        console.log("Session attributes:", { keys: sessionAttributeKeys });

        // Send progress update to frontend (agent is thinking)
        await sendProgressUpdate(
          projectId,
          agentId,
          "Agent is processing your request...",
          messageId,
        );

        // Send message to AgentCore
        const agentResponse = await sendMessageToAgentCore(
          agentConfig,
          message,
          sessionId,
          sessionAttributes,
          { handlerStartMs },
        );

        console.log("Successfully received response from agent", {
          agentId,
          responseChars: agentResponse.length,
        });

        // Store agent response in DynamoDB
        const responseRecord = await storeAgentResponse(
          projectId,
          agentId,
          agentResponse,
          messageId,
          metadata,
        );

        // Trigger AppSync mutation to fire subscriptions
        await triggerAppSyncMutation(responseRecord);

        console.log(
          `Successfully processed message for agent ${agentId} for project ${projectId}`,
        );
        outcome = "responded";
      } catch (error: unknown) {
        console.error("Error processing message:", {
          projectId,
          agentId,
          messageId,
          ...describeError(error),
        });

        // Store error as agent response so frontend gets notified
        try {
          const errorMessage = `⚠️ Sorry, I encountered an error processing your request. Please try again.\n\n_Error: ${(error instanceof Error ? error.message : "") || "Unknown error"}_`;
          const errorRecord = await storeAgentResponse(
            projectId,
            agentId,
            errorMessage,
            messageId,
            metadata,
          );
          await triggerAppSyncMutation(errorRecord);
        } catch (notifyError) {
          console.error("Failed to notify frontend of error:", {
            projectId,
            agentId,
            messageId,
            ...describeError(notifyError),
          });
        }
      }
    },
  ); // end idempotency guard

  if (!executed) {
    outcome = "duplicate";
    console.log("Skipping duplicate event:", idempotencyKey);
  }

  console.log(
    JSON.stringify({
      level: "info",
      message: "agent-message-handler completed",
      projectId: event.detail?.projectId,
      agentId: event.detail?.agentId,
      messageId: event.detail?.messageId,
      outcome,
      durationMs: Date.now() - handlerStartMs,
    }),
  );
};
