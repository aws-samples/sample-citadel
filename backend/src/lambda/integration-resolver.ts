import { AppSyncResolverEvent } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  SecretsManagerClient,
  GetSecretValueCommand,
  UpdateSecretCommand,
  UpdateSecretVersionStageCommand,
  DeleteSecretCommand,
} from "@aws-sdk/client-secrets-manager";
import {
  SSMClient,
  PutParameterCommand,
  GetParameterCommand,
  DeleteParameterCommand,
} from "@aws-sdk/client-ssm";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { v4 as uuidv4 } from "uuid";
import {
  getConnectorSpec,
  validateCredentials,
  validateConfiguration,
  validateBrokerConfiguration,
} from "../utils/connector-registry";
import {
  testConnection,
  testBrokerConnection,
} from "../utils/connection-tester";
import {
  validateTransition,
  getStatusAfterSuccessfulTest,
  getStatusAfterFailedTest,
  canTest,
  canConnect,
  canDisconnect,
  type IntegrationStatus,
} from "../utils/lifecycle-validator";
import { storeCredentials } from "../utils/credential-manager";
import {
  extractOrgFromEvent,
  isAdminFromEvent,
  deriveRoles,
} from "../utils/auth-event";
import { assertRowOrg } from "../utils/row-org-access";
import { auditCrossOrg } from "../utils/platform-admin-audit";
import { adminWriteRefused } from "../utils/platform-admin-confinement";
import { hasPermission } from "../utils/auth";
import { redactAuth } from "../utils/redact-auth";
import {
  MAX_REDACT_DEPTH,
  redactJsonEncodedString,
} from "../utils/redact-json-string";
import { parseProvisioningTags } from "../utils/tag-policy";
import { enforceTagPolicy } from "./tag-policy-check";
import {
  provisionCredentialProvider,
  deprovisionCredentialProvider,
  buildMCPServerTargetPayload,
  buildConfluenceTargetPayload,
  confluenceSchemaUri,
  updateGatewayTarget,
} from "../utils/gateway-target-manager";
import { PermissionError } from "./adapters/errors";
import { PolicyManager } from "../utils/policy-manager";
import {
  capabilityBrokerArn,
  isBrokerIntegrationRow,
  mintIntegrationRole,
  removeIntegrationRole,
  syncIntegrationRole,
  type BrokerContext,
} from "../utils/integration-role";
import {
  parseAndEnforceUrl,
  emitUrlRefused,
  UrlRejectedError,
} from "../utils/url-safety";

const dynamodb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secretsManager = new SecretsManagerClient({});
const ssm = new SSMClient({});
const eventBridge = new EventBridgeClient({});
const policyManager = new PolicyManager();

const INTEGRATIONS_TABLE = process.env.INTEGRATIONS_TABLE!;
const ENVIRONMENT = process.env.ENVIRONMENT || "dev";
const REGION = process.env.AWS_REGION || "ap-southeast-2";
const ACCOUNT_ID = process.env.ACCOUNT_ID || "";
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME || "citadel-agents-test";
const EVENT_SOURCE = "citadel.integrations";

// AgentCore connector types — the AgentCore Gateway / IAM-role variants
// (Lambda + Smithy use GATEWAY_IAM_ROLE; MCP_SERVER uses API_KEY/OAUTH2/CUSTOM).
const AGENTCORE_INTEGRATION_TYPES = new Set([
  "AWS_LAMBDA",
  "AWS_SMITHY",
  "MCP_SERVER",
]);

/**
 * Where this stack's capability brokers live (CIT-782). An AWS_LAMBDA
 * integration gets a `citadel-int-<id>` role only when its `lambdaArn` names
 * a broker in this account, region and environment.
 */
function brokerContext(): BrokerContext {
  return { accountId: ACCOUNT_ID, region: REGION, environment: ENVIRONMENT };
}

function isAgentCoreType(integrationType: string): boolean {
  return AGENTCORE_INTEGRATION_TYPES.has(integrationType);
}

/**
 * A capability broker integration (CIT-813) is an AWS_LAMBDA integration
 * whose `lambdaArn` names a broker of this account, region and environment
 * (the same test that decides whether it gets a citadel-int role). Brokers are
 * called through their function URL with a signed request, never through the
 * AgentCore gateway, so a broker integration skips the gateway path: no
 * secret, no parameters, no connect event, no gateway target.
 */
function namesCapabilityBroker(config: unknown): boolean {
  if (config === null || typeof config !== "object") return false;
  return (
    capabilityBrokerArn(
      (config as Record<string, unknown>).lambdaArn,
      brokerContext(),
    ) !== undefined
  );
}

const BROKER_ONLY_MESSAGE =
  "A capability broker integration must name a capability broker of this platform; create a new integration for another function";

/** The longest description an integration may carry (CIT-846). */
export const MAX_DESCRIPTION_LENGTH = 500;

/**
 * An integration's description as it is stored: trimmed text, or `undefined`
 * when the caller sent none (or only blanks). Anything but a string, or text
 * over {@link MAX_DESCRIPTION_LENGTH} characters, throws, so a request is
 * refused before its first write.
 */
function normalizeDescription(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error("Invalid description: it must be text");
  }
  const text = value.trim();
  if (text.length > MAX_DESCRIPTION_LENGTH) {
    throw new Error(
      `Invalid description: at most ${MAX_DESCRIPTION_LENGTH} characters`,
    );
  }
  return text;
}

/**
 * The configuration of a broker row after an update, checked as a create is
 * (CIT-846). The request's config must be an object; the stored keys merged
 * with it must still name the broker. Throws before any write.
 */
function assertBrokerUpdateConfig(stored: unknown, incoming: unknown): void {
  if (
    incoming === null ||
    typeof incoming !== "object" ||
    Array.isArray(incoming)
  ) {
    throw new Error(
      "Invalid configuration: the configuration must be a JSON object",
    );
  }
  const merged = {
    ...(stored && typeof stored === "object" ? stored : {}),
    ...(incoming as Record<string, unknown>),
  };
  const validation = validateBrokerConfiguration(merged);
  if (!validation.valid) {
    throw new Error(`Invalid configuration: ${validation.errors.join(", ")}`);
  }
}

/**
 * Connector types that need a synchronously-provisioned AgentCore Identity
 * credential provider at create time, so the unified
 * `gateway-registration-handler` can build a target payload with a real
 * `credentialProviderArn`. P3.A: this set adds CONFLUENCE — see gap 9 fix.
 *
 * For AWS_LAMBDA / AWS_SMITHY this returns `undefined` (they use
 * GATEWAY_IAM_ROLE and need no provider provisioning).
 */
/**
 * Loose credential payload as supplied by GraphQL input (AWSJSON-parsed).
 * Field presence is validated at runtime per connector spec.
 */
interface IntegrationCredentialsInput {
  authMethod?: string;
  email?: string;
  apiToken?: string;
  apiKey?: string;
  [field: string]: unknown;
}

function getCredentialProviderType(
  integrationType: string,
  credentials: IntegrationCredentialsInput | undefined,
): "API_KEY" | "OAUTH2" | undefined {
  if (integrationType === "CONFLUENCE") return "API_KEY";
  if (integrationType !== "MCP_SERVER") return undefined;
  if (credentials?.authMethod === "API_KEY") return "API_KEY";
  if (credentials?.authMethod === "OAUTH2") return "OAUTH2";
  return undefined;
}

/**
 * Recover the credential-provider type from a stored integration record.
 * Used by deleteIntegration where we no longer have the original credentials
 * in memory. Reads the explicitly persisted `credentialProviderType` (new
 * format), falling back to ARN-pattern inference for defensive recovery.
 */
function inferCredentialProviderType(
  integration:
    | { credentialProviderArn?: unknown; credentialProviderType?: unknown }
    | undefined,
): "API_KEY" | "OAUTH2" | undefined {
  if (!integration?.credentialProviderArn) return undefined;
  if (
    integration.credentialProviderType === "API_KEY" ||
    integration.credentialProviderType === "OAUTH2"
  ) {
    return integration.credentialProviderType;
  }
  const arn = String(integration.credentialProviderArn);
  if (arn.includes("api-key-credential-provider")) return "API_KEY";
  if (arn.includes("oauth2-credential-provider")) return "OAUTH2";
  return undefined;
}

/**
 * Build the `apiKey` value that AgentCore Identity will inject into the
 * outbound request. For CONFLUENCE this is a Basic-auth-encoded
 * `email:apiToken` pair (the gateway target-builder sets `credentialPrefix:
 * 'Basic'` so AgentCore prepends `Basic ` to this value at request time).
 */
function buildCredentialProviderApiKey(
  integrationType: string,
  credentials: IntegrationCredentialsInput | undefined,
): string {
  if (integrationType === "CONFLUENCE") {
    const email = credentials?.email;
    const apiToken = credentials?.apiToken;
    if (!email || !apiToken) {
      throw new Error("CONFLUENCE credentials require email and apiToken");
    }
    return Buffer.from(`${email}:${apiToken}`).toString("base64");
  }
  // MCP_SERVER + API_KEY uses the raw apiKey value.
  if (typeof credentials?.apiKey !== "string") {
    throw new Error("API_KEY credentials require an apiKey field");
  }
  return credentials.apiKey;
}

/**
 * Result of the synchronous credential-provider provisioning step that
 * runs inside `createIntegration` before the EventBridge handoff.
 */
interface ProvisionResult {
  credentialProviderArn?: string;
  credentialProviderType?: "API_KEY" | "OAUTH2";
  agentCoreCallbackUrl?: string;
}

/**
 * P3.A: synchronously provision the credential provider (when applicable).
 * Returns the fields the resolver persists on the integration record before
 * publishing the EventBridge `integration.connect.requested` event. Target
 * creation is deferred to `gateway-registration-handler`.
 *
 * For OAUTH2 we pass the validated config object directly; the manager
 * consumes its `tokenUrl` / `discoveryUrl` / `scopes` / `grantType` fields.
 * For API_KEY (CONFLUENCE + MCP_SERVER) we pass the synthesised `apiKey`.
 */
async function provisionProviderForIntegration(
  integrationId: string,
  integrationType: string,
  credentials: IntegrationCredentialsInput | undefined,
): Promise<ProvisionResult> {
  const providerType = getCredentialProviderType(integrationType, credentials);
  if (!providerType) return {};

  if (providerType === "OAUTH2") {
    const provider = await provisionCredentialProvider(
      integrationId,
      "OAUTH2",
      credentials,
    );
    const result: ProvisionResult = {
      credentialProviderArn: provider.credentialProviderArn,
      credentialProviderType: "OAUTH2",
    };
    if (provider.callbackUrl)
      result.agentCoreCallbackUrl = provider.callbackUrl;
    return result;
  }

  // API_KEY (CONFLUENCE basic-auth or MCP_SERVER raw API key).
  const apiKey = buildCredentialProviderApiKey(integrationType, credentials);
  const provider = await provisionCredentialProvider(integrationId, "API_KEY", {
    apiKey,
  });
  return {
    credentialProviderArn: provider.credentialProviderArn,
    credentialProviderType: "API_KEY",
  };
}

/**
 * Publish an EventBridge event to drive the unified async target lifecycle
 * (P3.A). Detail-types `integration.connect.requested` and
 * `integration.disconnect.requested` are handled by
 * `gateway-registration-handler`.
 */
async function emitIntegrationEvent(
  detailType:
    "integration.connect.requested" | "integration.disconnect.requested",
  detail: Record<string, unknown>,
): Promise<void> {
  await eventBridge.send(
    new PutEventsCommand({
      Entries: [
        {
          Source: EVENT_SOURCE,
          DetailType: detailType,
          Detail: JSON.stringify(detail),
          EventBusName: EVENT_BUS_NAME,
        },
      ],
    }),
  );
}

interface AppSyncEventIdentity {
  username?: string;
  sub?: string;
}

/** Create-mutation input; credentials/config parsed from AWSJSON. */
interface CreateIntegrationInput {
  integrationType: string;
  name: string;
  orgId: string;
  credentials: IntegrationCredentialsInput;
  config: Record<string, unknown>;
  /** What the integration does, in the owner's words (CIT-846). */
  description?: string | null;
  /** User-supplied resource tags (CIT-042), AWSJSON. */
  tags?: unknown;
}

/** Update-mutation input; only provided fields are written. */
interface UpdateIntegrationInput {
  integrationId: string;
  name?: string;
  /** A new description; an empty string removes the stored one (CIT-846). */
  description?: string | null;
  status?: string;
  credentials?: IntegrationCredentialsInput;
  config?: Record<string, unknown>;
}

/** Merged view of every argument this resolver's fields receive. */
interface IntegrationResolverArguments {
  integrationId: string;
  orgId: string;
  integrationType?: string;
  status?: string;
  input: CreateIntegrationInput & UpdateIntegrationInput;
}

interface AppSyncEvent extends Omit<
  AppSyncResolverEvent<IntegrationResolverArguments>,
  "identity"
> {
  identity?: AppSyncEventIdentity;
}

const REDACTED_MARKER = "[REDACTED]";

/**
 * Sanitize event arguments before logging to prevent credential leakage
 * Redacts all sensitive credential fields including IAM role ARNs
 */
function sanitizeEventForLogging(event: AppSyncEvent): unknown {
  const sensitiveFields = [
    "apitoken",
    "password",
    "clientsecret",
    "token",
    "secret",
    "apikey",
    "executionrolearn",
    "rolearn",
  ];

  // Keys match case-insensitively (`lowerKey`). A string value that holds a
  // JSON document is unwrapped, redacted and encoded again; a value nested
  // deeper than MAX_REDACT_DEPTH is replaced (fail closed).
  const sanitizeObject = (obj: unknown, depth: number): unknown => {
    if (typeof obj === "string") {
      return (
        redactJsonEncodedString(obj, depth, sanitizeObject, REDACTED_MARKER) ??
        obj
      );
    }
    if (!obj || typeof obj !== "object") {
      return obj;
    }
    if (depth > MAX_REDACT_DEPTH) {
      return REDACTED_MARKER;
    }

    if (Array.isArray(obj)) {
      return obj.map((item) => sanitizeObject(item, depth + 1));
    }

    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      const lowerKey = key.toLowerCase();
      const isSensitive = sensitiveFields.some((field) =>
        lowerKey.includes(field),
      );

      sanitized[key] = isSensitive
        ? REDACTED_MARKER
        : sanitizeObject(value, depth + 1);
    }
    return sanitized;
  };

  // Field-name redaction above covers integration credentials; redactAuth
  // additionally masks the caller's bearer token (request.headers.authorization)
  // and any JWT/Bearer-shaped value.
  try {
    return redactAuth(sanitizeObject(event, 0));
  } catch {
    // Fail closed: e.g. a throwing getter in the event. Never throw into the
    // resolver from a logging helper.
    return REDACTED_MARKER;
  }
}

/**
 * Sanitize Integration object for API response
 * Removes all sensitive credential fields from config
 */
function sanitizeIntegrationForResponse(
  integration: Record<string, unknown>,
): unknown {
  const sensitiveConfigFields = [
    "apiToken",
    "password",
    "clientSecret",
    "token",
    "secret",
    "apiKey",
    "executionRoleArn",
    "roleArn",
  ];

  const sanitized = { ...integration };

  if (sanitized.config && typeof sanitized.config === "object") {
    const sanitizedConfig: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(sanitized.config)) {
      const isSensitive = sensitiveConfigFields.some((field) =>
        key.toLowerCase().includes(field.toLowerCase()),
      );

      if (isSensitive) {
        sanitizedConfig[key] = "********";
      } else {
        sanitizedConfig[key] = value;
      }
    }

    sanitized.config = sanitizedConfig;
  }

  delete sanitized.PK;
  delete sanitized.SK;

  return sanitized;
}

/**
 * Fail-closed resolution of the org a read-path query should be scoped to
 * (finding f0ce2b00, high). Mirrors `requireCallerOrg` in
 * user-management-resolver.ts / `requireEffectiveOrgId` in
 * datastore-resolver.ts:
 *
 *   - Admin (explicit `isAdminFromEvent` check): use the supplied argument
 *     as-is.
 *   - Non-admin: use ONLY the caller's own server-derived org
 *     (extractOrgFromEvent); the argument is never consulted.
 *   - Unresolved effective org (non-admin with no resolvable
 *     `custom:organization` claim — reachable, since adminCreateUser never
 *     sets that attribute, finding cbbc3be1): DENY via PermissionError.
 *
 * Never reintroduce a `callerOrgId || event.arguments.orgId` fallback; see
 * the `no-caller-org-fallback-idiom` guard test.
 */
async function requireEffectiveOrgId(event: AppSyncEvent): Promise<string> {
  if (isAdminFromEvent(event)) {
    auditCrossOrg(
      event,
      "integration-resolver#requireEffectiveOrgId",
      "read",
      event.arguments.orgId,
    );
    return event.arguments.orgId;
  }
  const callerOrgId = await extractOrgFromEvent(event);
  if (!callerOrgId) {
    throw new PermissionError(
      "Access denied: no organization is provisioned for your account. Contact an administrator.",
    );
  }
  return callerOrgId;
}

/**
 * Write-role gate for integration mutations. Creating or editing an
 * integration stores credentials and chooses the host they are sent to, so
 * it needs the same registry write grants as the other registry mutations:
 * registry:create for createIntegration, registry:update for
 * updateIntegration (architect, plus admin via the hasPermission bypass).
 * deleteIntegration, connectIntegration, disconnectIntegration and
 * testIntegration also change integration state or send the stored secret
 * to the configured host, so they require registry:update too (there is no
 * registry:delete grant). Roles come from verified `cognito:groups` only.
 * Runs before any org lookup, Secrets Manager, SSM, EventBridge, or
 * DynamoDB access.
 */
function requireRegistryWritePermission(
  event: unknown,
  permission: "registry:create" | "registry:update",
  action: string,
): void {
  const identity =
    (event as { identity?: { sub?: string; username?: string } } | undefined)
      ?.identity ?? {};
  const roles = deriveRoles(event);
  const authContext = {
    userId: identity.sub || identity.username || "anonymous",
    username: identity.username,
    groups: roles,
    roles,
  };
  if (!hasPermission(authContext, permission)) {
    throw new Error(
      `UnauthorizedError: ${permission} permission required to ${action}`,
    );
  }
}

export async function handler(event: AppSyncEvent) {
  const sanitizedEvent = sanitizeEventForLogging(event);
  console.log(
    "Integration resolver event:",
    JSON.stringify(sanitizedEvent, null, 2),
  );

  const { fieldName } = event.info;

  try {
    switch (fieldName) {
      case "createIntegration":
        return await createIntegration(
          event.arguments.input,
          event.identity?.username || "system",
          event,
        );
      case "updateIntegration":
        return await updateIntegration(event.arguments.input, event);
      case "deleteIntegration":
        return await deleteIntegration(event.arguments.integrationId, event);
      case "testIntegration":
        return await testIntegration(event.arguments.integrationId, event);
      case "connectIntegration":
        return await connectIntegration(event.arguments.integrationId, event);
      case "disconnectIntegration":
        return await disconnectIntegration(
          event.arguments.integrationId,
          event,
        );
      case "reconcileIntegration":
        return await reconcileIntegration(event.arguments.integrationId, event);
      case "listIntegrations": {
        // Org scoping (finding f0ce2b00, high): fail closed, mirroring
        // requireCallerOrg in user-management-resolver.ts /
        // requireEffectiveOrgId in datastore-resolver.ts. An admin uses the
        // supplied argument explicitly; a non-admin uses ONLY their own
        // resolved org; an unresolved effective org is a hard denial — it
        // must never fall through to the client-supplied orgId argument
        // (the prior `callerOrgId || event.arguments.orgId` coercion did
        // exactly that).
        const effectiveOrgId = await requireEffectiveOrgId(event);
        return await listIntegrations(
          effectiveOrgId,
          event.arguments.integrationType,
          event.arguments.status,
        );
      }
      case "getIntegration": {
        // Org scoping (finding ca76d041, integration half; CRE item 3):
        // a by-ID read has no orgId argument to coerce against, so an
        // unresolvable/mismatched caller org is a hard denial via the
        // shared assertRowOrg gate — same fetch-then-verify convention as
        // getDataStoreGuarded in datastore-resolver.ts. The credential
        // sanitization below limits readback exposure but was never a
        // substitute for the tenant gate itself.
        const integration = await getIntegration(event.arguments.integrationId);
        await assertRowOrg(integration, event, "read");
        return sanitizeIntegrationForResponse(integration);
      }
      default:
        throw new Error(`Unknown field: ${fieldName}`);
    }
  } catch (error: unknown) {
    console.error("Integration resolver error:", error);
    throw error;
  }
}

/**
 * P3.A: createIntegration is now uniform across CONFLUENCE + AGENTCORE_TYPES:
 *   1. Validate credentials and configuration
 *   2. Store credentials in Secrets Manager + SSM
 *   3. Provision AgentCore Identity credential provider (sync, when needed)
 *   4. Persist DDB record with `credentialProviderArn`, `agentCoreCallbackUrl`,
 *      `targetStatus: PENDING`
 *   5. Emit `integration.connect.requested` event — handler creates target
 *   6. Return integration immediately (frontend polls or waits for callback)
 *
 * Other connector types (JIRA, SERVICENOW…) skip steps 3 and 5.
 */
async function createIntegration(
  input: CreateIntegrationInput,
  createdBy: string,
  event: unknown,
) {
  requireRegistryWritePermission(
    event,
    "registry:create",
    "create integration",
  );

  // Org scoping (finding ca76d041, integration half; CRE item 3):
  // createIntegration trusted a client-supplied input.orgId outright.
  // Mutation convention is reject-not-coerce (mirrors createDataStore in
  // datastore-resolver.ts) — derive the caller's org server-side and refuse
  // a mismatched client value BEFORE any Secrets Manager call, credential
  // provider provisioning, or DynamoDB write. Admins may still create on
  // behalf of any org (same bypass every other operation below honours).
  const admin = isAdminFromEvent(event);
  if (!admin) {
    const callerOrgId = await extractOrgFromEvent(event);
    if (!callerOrgId || callerOrgId !== input.orgId) {
      throw new Error(
        "Access denied: orgId does not match caller's organization",
      );
    }
  } else if (
    // A platform admin creates only for its own organisation (CIT-657 PR 6),
    // staged by the role-gate mode; refused before any write.
    await adminWriteRefused(
      event,
      "integration-resolver#createIntegration",
      input.orgId,
    )
  ) {
    throw new Error(
      "Access denied: orgId does not match caller's organization",
    );
  }
  auditCrossOrg(
    event,
    "integration-resolver#createIntegration",
    "write",
    input.orgId,
  );

  const description = normalizeDescription(input.description);

  const integrationId = uuidv4();
  const timestamp = new Date().toISOString();

  // CIT-042 / CIT-674: tag-policy enforcement at provisioning time. Same
  // contract as registry records: format limits always apply to supplied
  // tags, the org policy is enforced BEFORE any write (secret, SSM, row),
  // and omitted tags skip enforcement.
  const tags = parseProvisioningTags(input.tags);
  if (tags !== undefined) {
    await enforceTagPolicy({
      orgId: input.orgId,
      tags,
      action: "createIntegration",
      subjectId: integrationId,
    });
  }

  const spec = getConnectorSpec(input.integrationType);
  if (!spec) {
    throw new Error(`Unknown connector type: ${input.integrationType}`);
  }

  // A broker integration (CIT-813) needs only lambdaArn and the broker's own
  // keys; it has no credentials and no gateway fields. Credentials sent by an
  // older client are ignored and never stored.
  const brokerKind =
    input.integrationType === "AWS_LAMBDA" &&
    namesCapabilityBroker(input.config);

  if (brokerKind) {
    const brokerValidation = validateBrokerConfiguration(input.config);
    if (!brokerValidation.valid) {
      throw new Error(
        `Invalid configuration: ${brokerValidation.errors.join(", ")}`,
      );
    }
  } else {
    const credValidation = validateCredentials(
      input.integrationType,
      input.credentials,
    );
    if (!credValidation.valid) {
      throw new Error(
        `Invalid credentials: ${credValidation.errors.join(", ")}`,
      );
    }

    const configValidation = validateConfiguration(
      input.integrationType,
      input.config,
    );
    if (!configValidation.valid) {
      throw new Error(
        `Invalid configuration: ${configValidation.errors.join(", ")}`,
      );
    }
  }

  // Collapse the camelCase and kebab-case spellings of each endpoint field to
  // one value BEFORE the secret, the SSM parameters or the row are written.
  // storeConfiguration writes the kebab spelling to SSM ahead of the camelCase
  // one while the row, the UI and the gateway use the camelCase one, so two
  // different spellings would let testIntegration send the stored key to a
  // host the row never showed. Conflicting spellings throw here, before any
  // write (same rule as updateIntegration).
  input.config = canonicalizeEndpointConfig(input.config);

  const isAgentCore = !brokerKind && isAgentCoreType(input.integrationType);
  const needsProvider =
    !brokerKind &&
    Boolean(
      getCredentialProviderType(input.integrationType, input.credentials),
    );
  const usesUnifiedAsyncFlow =
    isAgentCore || input.integrationType === "CONFLUENCE";

  let credentialProviderArn: string | undefined;
  let credentialProviderType: "API_KEY" | "OAUTH2" | undefined;
  let agentCoreCallbackUrl: string | undefined;
  let secretArn: string | undefined;
  let ssmParameterPrefix: string | undefined;
  let roleMinted = false;

  try {
    // 0. An AWS_LAMBDA integration that names a capability broker gets its
    //    citadel-int-<id> role first (CIT-782). A create that cannot get the
    //    role is refused before any secret, parameter or row exists.
    if (input.integrationType === "AWS_LAMBDA") {
      // Mark the role as possibly existing before the mint: CreateRole can
      // succeed and PutRolePolicy fail, which would leave an empty role.
      // Removing a role that does not exist is success.
      roleMinted =
        capabilityBrokerArn(input.config.lambdaArn, brokerContext()) !==
        undefined;
      await mintIntegrationRole(
        policyManager,
        {
          integrationId,
          orgId: input.orgId,
          lambdaArn: input.config.lambdaArn,
        },
        brokerContext(),
      );
    }

    // 1. Store credentials in Secrets Manager (and configuration in SSM). A
    //    broker integration has neither: its settings live in the row.
    if (!brokerKind) {
      const stored = await storeCredentials(
        input.integrationType,
        integrationId,
        input.orgId,
        input.credentials,
        input.config,
      );
      secretArn = stored.secretArn;
      ssmParameterPrefix = stored.ssmParameterPrefix;
    }

    // Email is non-sensitive metadata for display — surface in config.
    if (!brokerKind && input.credentials.email) {
      input.config.email = input.credentials.email;
    }

    // 2. Provision AgentCore Identity credential provider (sync). On failure,
    //    roll back the just-created secret so we don't leak it.
    if (needsProvider) {
      try {
        const provision = await provisionProviderForIntegration(
          integrationId,
          input.integrationType,
          input.credentials,
        );
        credentialProviderArn = provision.credentialProviderArn;
        credentialProviderType = provision.credentialProviderType;
        agentCoreCallbackUrl = provision.agentCoreCallbackUrl;
      } catch (provisionErr: unknown) {
        console.error("Credential provider provisioning failed:", {
          integrationId,
          integrationType: input.integrationType,
          error:
            provisionErr instanceof Error
              ? provisionErr.message
              : String(provisionErr),
        });
        // Best-effort secret cleanup.
        try {
          await secretsManager.send(
            new DeleteSecretCommand({
              SecretId: secretArn,
              ForceDeleteWithoutRecovery: true,
            }),
          );
        } catch (cleanupErr) {
          console.warn(
            "Failed to clean up secret after provision failure:",
            cleanupErr,
          );
        }
        throw new Error(
          `Failed to provision credential provider: ${provisionErr instanceof Error ? provisionErr.message : String(provisionErr)}`,
        );
      }
    }

    // 3. Persist DDB record with all P3.A fields. `targetStatus: PENDING`
    //    signals the handler has not yet created the gateway target.
    const integration: Record<string, unknown> = {
      PK: `ORG#${input.orgId}`,
      SK: `INTEGRATION#${input.integrationType}#${integrationId}`,
      integrationId,
      integrationType: input.integrationType,
      name: input.name,
      ...(description ? { description } : {}),
      status: "CONFIGURED" as IntegrationStatus,
      orgId: input.orgId,
      createdBy,
      createdAt: timestamp,
      updatedAt: timestamp,
      config: input.config,
      ...(secretArn ? { secretArn } : {}),
      ...(ssmParameterPrefix ? { ssmParameterPrefix } : {}),
      metadata: {
        version: "1.0",
        protocol: isAgentCore ? "MCP" : "REST",
        provider: spec.provider,
        authMethod: spec.authentication.method,
      },
    };

    if (tags !== undefined) {
      integration.tags = tags;
    }
    if (credentialProviderArn) {
      integration.credentialProviderArn = credentialProviderArn;
    }
    if (credentialProviderType) {
      integration.credentialProviderType = credentialProviderType;
    }
    if (agentCoreCallbackUrl) {
      integration.agentCoreCallbackUrl = agentCoreCallbackUrl;
    }
    if (usesUnifiedAsyncFlow) {
      integration.targetStatus = "PENDING";
    }

    await dynamodb.send(
      new PutCommand({
        TableName: INTEGRATIONS_TABLE,
        Item: integration,
      }),
    );

    // 4. Emit `integration.connect.requested` so the handler creates the
    //    gateway target asynchronously. Skipped for non-async connector
    //    types (JIRA, SERVICENOW…) which use a different flow.
    if (usesUnifiedAsyncFlow) {
      try {
        await emitIntegrationEvent("integration.connect.requested", {
          integrationId,
          integrationType: input.integrationType,
          orgId: input.orgId,
          ...(secretArn ? { secretArn } : {}),
          ...(ssmParameterPrefix ? { ssmParameterPrefix } : {}),
          ...(credentialProviderArn ? { credentialProviderArn } : {}),
          ...(credentialProviderType ? { credentialProviderType } : {}),
        });
      } catch (eventErr: unknown) {
        // Event-emit failure is non-fatal: the user can call
        // connectIntegration to retry the publication. The DDB record is
        // already in `PENDING` state.
        console.warn("Failed to publish integration.connect.requested:", {
          integrationId,
          error:
            eventErr instanceof Error ? eventErr.message : String(eventErr),
        });
      }
    }

    console.log("Integration created:", {
      integrationId,
      integrationType: input.integrationType,
      orgId: input.orgId,
      hasCredentialProvider: Boolean(credentialProviderArn),
      asyncFlow: usesUnifiedAsyncFlow,
    });

    return sanitizeIntegrationForResponse(integration);
  } catch (error: unknown) {
    console.error("Integration creation failed:", {
      integrationId,
      integrationType: input.integrationType,
      error: error instanceof Error ? error.message : String(error),
    });
    if (roleMinted) {
      // The role is named after an id that no row will ever hold: remove it.
      try {
        await removeIntegrationRole(policyManager, integrationId);
      } catch (cleanupErr) {
        console.warn(
          "Failed to remove the integration role after a failed create:",
          {
            integrationId,
            error:
              cleanupErr instanceof Error
                ? cleanupErr.message
                : String(cleanupErr),
          },
        );
      }
    }
    throw error;
  }
}

/**
 * Config fields that decide which host an integration talks to. The stored
 * secret is sent to that host on test/connect, so changing one of these is a
 * credential-exfiltration vector unless fresh credentials come with it.
 * `subdomain` is Zendesk's host label (`https://<subdomain>.zendesk.com`).
 * Each field is also accepted in its kebab-case SSM form (`base-url`), which
 * updateIntegration writes to SSM and testIntegration reads back.
 */
const ENDPOINT_CONFIG_FIELDS = [
  "baseUrl",
  "instanceUrl",
  "serverUrl",
  "subdomain",
] as const;

/**
 * Credential-borne endpoints (MCP_SERVER OAuth2). Supplying any of these in
 * an update re-points where the client secret is sent, so it is treated as an
 * endpoint change and the secret is replaced, not merged.
 */
const ENDPOINT_CREDENTIAL_FIELDS = [
  "discoveryUrl",
  "authorizationUrl",
  "tokenUrl",
] as const;

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

function isCredentialEndpointField(field: string): boolean {
  return (ENDPOINT_CREDENTIAL_FIELDS as readonly string[]).includes(field);
}

function endpointAliasKey(field: string): string {
  return field.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

function normalizeEndpointValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value.trim() : JSON.stringify(value);
}

/**
 * Collapse the camelCase and kebab-case spellings of each endpoint field in
 * an update's config to one value so every downstream consumer (secret, SSM,
 * DynamoDB row) sees the same endpoint. Conflicting spellings are rejected.
 */
function canonicalizeEndpointConfig(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...config };
  for (const field of ENDPOINT_CONFIG_FIELDS) {
    const alias = endpointAliasKey(field);
    const supplied = [field, alias].filter((key) => config[key] !== undefined);
    if (supplied.length === 0) continue;
    const distinct = new Set(
      supplied.map((key) => normalizeEndpointValue(config[key])),
    );
    if (distinct.size > 1) {
      throw new Error(`Invalid endpoint for ${field}: Invalid endpoint`);
    }
    out[field] = config[supplied[0]];
    if (config[alias] !== undefined) out[alias] = config[supplied[0]];
  }
  return out;
}

/** Endpoint fields whose value in this update differs from the stored row. */
function findChangedEndpointFields(
  current: Record<string, unknown> | undefined,
  config: Record<string, unknown> | undefined,
  credentials: IntegrationCredentialsInput | undefined,
): string[] {
  const changed: string[] = [];
  for (const field of ENDPOINT_CONFIG_FIELDS) {
    if (config?.[field] === undefined) continue;
    if (
      normalizeEndpointValue(config[field]) !==
      normalizeEndpointValue(current?.[field])
    ) {
      changed.push(field);
    }
  }
  for (const field of ENDPOINT_CREDENTIAL_FIELDS) {
    if (credentials?.[field] !== undefined) changed.push(field);
  }
  return changed;
}

/**
 * Run the create-time SSRF / vendor host-pattern check on a new endpoint
 * value. Fails closed on anything that is not a non-empty string URL (or a
 * single DNS label for `subdomain`). The rejection detail is not surfaced.
 */
function assertValidEndpointValue(
  integrationType: string,
  hostPattern: string | undefined,
  field: string,
  value: unknown,
): void {
  const site = `updateIntegration:${integrationType}`;
  try {
    if (typeof value !== "string" || value.trim() === "") {
      throw new UrlRejectedError();
    }
    let url = value.trim();
    let pattern = hostPattern;
    if (field === "subdomain") {
      if (!DNS_LABEL.test(url)) throw new UrlRejectedError();
      url = `https://${url}.zendesk.com`;
    } else if (isCredentialEndpointField(field)) {
      // OAuth endpoints live on the identity provider, not the service host.
      pattern = undefined;
    }
    parseAndEnforceUrl(url, { hostPattern: pattern, site });
  } catch {
    emitUrlRefused(site);
    throw new Error(`Invalid endpoint for ${field}: Invalid endpoint`);
  }
}

/**
 * Move an integration's AgentCore Identity credential provider onto the
 * credentials supplied with an endpoint change. `provisionCredentialProvider`
 * upserts per integration, so the existing provider (and the ARN the gateway
 * target references) is overwritten with the new key / OAuth client. If the
 * auth method changed, the provider of the old type is deleted after the new
 * one exists; if the new auth method needs no provider, the old one is
 * deleted and its fields are cleared from the row.
 *
 * Fails closed: any provisioning or cleanup error is rethrown and the row is
 * left untouched, so the caller rejects the update before writing anything.
 */
async function rebindCredentialProvider(
  integration: Awaited<ReturnType<typeof getIntegration>>,
  credentials: IntegrationCredentialsInput,
): Promise<void> {
  const newType = getCredentialProviderType(
    integration.integrationType,
    credentials,
  );
  const previousType = inferCredentialProviderType(integration);
  if (!newType && !previousType) return;

  let provision: ProvisionResult = {};
  try {
    if (newType) {
      provision = await provisionProviderForIntegration(
        integration.integrationId,
        integration.integrationType,
        credentials,
      );
    }
    if (previousType && previousType !== newType) {
      await deprovisionCredentialProvider(
        integration.integrationId,
        previousType,
      );
    }
  } catch (rebindErr: unknown) {
    console.error("Credential provider rebind failed:", {
      integrationId: integration.integrationId,
      integrationType: integration.integrationType,
      error: rebindErr instanceof Error ? rebindErr.message : String(rebindErr),
    });
    throw new Error(
      `Failed to rebind credential provider: ${rebindErr instanceof Error ? rebindErr.message : String(rebindErr)}`,
    );
  }

  if (provision.credentialProviderArn && provision.credentialProviderType) {
    integration.credentialProviderArn = provision.credentialProviderArn;
    integration.credentialProviderType = provision.credentialProviderType;
    if (provision.agentCoreCallbackUrl) {
      integration.agentCoreCallbackUrl = provision.agentCoreCallbackUrl;
    } else {
      delete integration.agentCoreCallbackUrl;
    }
  } else {
    delete integration.credentialProviderArn;
    delete integration.credentialProviderType;
    delete integration.agentCoreCallbackUrl;
  }
}

type IntegrationRow = Awaited<ReturnType<typeof getIntegration>>;

/** Connector types whose gateway target holds the endpoint or the provider. */
const GATEWAY_TARGET_SYNC_TYPES = new Set(["MCP_SERVER", "CONFLUENCE"]);

/**
 * The id of the gateway target an MCP_SERVER or CONFLUENCE integration is
 * serving through, or undefined when it has none. A DISCONNECTED row keeps
 * the id of the target that disconnect deleted, so it does not count; any
 * other stale id surfaces as ResourceNotFoundException and is tolerated by
 * the caller.
 */
function liveGatewayTargetId(integration: IntegrationRow): string | undefined {
  if (!GATEWAY_TARGET_SYNC_TYPES.has(integration.integrationType)) {
    return undefined;
  }
  if (integration.status === "DISCONNECTED") return undefined;
  return typeof integration.gatewayTargetId === "string" &&
    integration.gatewayTargetId !== ""
    ? integration.gatewayTargetId
    : undefined;
}

/**
 * The shared gateway's id, read from the SSM parameter named by
 * GATEWAY_ID_PARAM (the id is only known after deploy) and bridged into
 * process.env.AGENTCORE_GATEWAY_ID, which the target payload builder reads.
 * Read per call: an endpoint change is rare.
 */
async function bridgeGatewayId(): Promise<void> {
  const name = process.env.GATEWAY_ID_PARAM;
  if (!name) {
    throw new Error(
      "AgentCore Gateway not configured: GATEWAY_ID_PARAM is unset",
    );
  }
  const resp = await ssm.send(new GetParameterCommand({ Name: name }));
  const gatewayId = resp.Parameter?.Value;
  if (!gatewayId) {
    throw new Error("AgentCore Gateway not configured: no gateway id found");
  }
  process.env.AGENTCORE_GATEWAY_ID = gatewayId;
}

function buildMcpTargetForIntegration(
  integration: IntegrationRow,
  credentials: IntegrationCredentialsInput,
  config: Record<string, unknown>,
) {
  const providerType = integration.credentialProviderType as
    "API_KEY" | "OAUTH2" | undefined;
  return buildMCPServerTargetPayload({
    integrationId: integration.integrationId,
    config,
    ...(providerType && integration.credentialProviderArn
      ? {
          credentialProviderArn: integration.credentialProviderArn,
          credentialProviderType: providerType,
        }
      : {}),
    ...(providerType === "OAUTH2"
      ? {
          oauthSettings: {
            scopes: Array.isArray(credentials.scopes)
              ? [...(credentials.scopes as string[])]
              : [],
            grantType: (credentials.grantType ??
              "CLIENT_CREDENTIALS") as "CLIENT_CREDENTIALS",
            ...(process.env.OAUTH_DEFAULT_RETURN_URL
              ? { defaultReturnUrl: process.env.OAUTH_DEFAULT_RETURN_URL }
              : {}),
          },
        }
      : {}),
  });
}

/**
 * The same OpenAPI target a connect creates (gateway-registration-handler),
 * pointed at the integration's current credential provider. The Confluence
 * schema is static; the provider holds the Basic credential for the host.
 */
function buildConfluenceTargetForIntegration(integration: IntegrationRow) {
  if (!integration.credentialProviderArn) {
    throw new Error(
      "CONFLUENCE gateway target needs a credential provider, but the integration has none",
    );
  }
  return buildConfluenceTargetPayload({
    integrationId: integration.integrationId,
    orgId: integration.orgId,
    credentialProviderArn: integration.credentialProviderArn,
    schemaUri: confluenceSchemaUri({
      environment: ENVIRONMENT,
      accountId: ACCOUNT_ID,
      region: REGION,
    }),
    bucketOwnerAccountId: ACCOUNT_ID,
  });
}

/**
 * Moves a live MCP or Confluence gateway target onto the endpoint and
 * credential provider an update just set (CIT-475, CIT-600). The gateway replaces the whole target
 * configuration, so the payload is rebuilt from the merged config, the
 * rebound provider and, for OAUTH2, the new scopes and grant type. A target
 * that is already gone is not an error: the next connect creates it from the
 * stored row.
 */
async function syncGatewayTarget(
  integration: IntegrationRow,
  targetId: string,
  credentials: IntegrationCredentialsInput,
  config: Record<string, unknown>,
): Promise<void> {
  await bridgeGatewayId();

  const payload =
    integration.integrationType === "CONFLUENCE"
      ? buildConfluenceTargetForIntegration(integration)
      : buildMcpTargetForIntegration(integration, credentials, config);

  try {
    const result = await updateGatewayTarget(targetId, payload);
    if (result.status) integration.targetStatus = result.status;
    if (result.authorizationUrl) {
      integration.authorizationUrl = result.authorizationUrl;
    }
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "ResourceNotFoundException") {
      console.warn("Gateway target is gone; nothing to update:", {
        integrationId: integration.integrationId,
        targetId,
      });
      return;
    }
    throw err;
  }
}

/**
 * One undo action of a multi-service update. Steps are registered as the
 * forward action runs and undone in reverse order by {@link compensate}.
 */
interface CompensationStep {
  /** What the step restores; named in logs and in a partial-failure error. */
  step: string;
  undo: () => Promise<void>;
}

/**
 * Thrown when an update failed and at least one compensation step failed as
 * well, so part of the integration is out of sync. `inconsistent` names what
 * is left; the message points the operator to reconcileIntegration.
 */
export class IntegrationPartialFailureError extends Error {
  readonly inconsistent: string[];
  constructor(message: string, inconsistent: string[]) {
    super(message);
    this.name = "IntegrationPartialFailureError";
    this.inconsistent = inconsistent;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Undo the registered steps in reverse order, logging each one with the
 * integration id. A step that fails does not stop the others. Returns the
 * error to throw: the original when everything was put back, or an
 * {@link IntegrationPartialFailureError} that names what is left.
 */
async function compensate(
  integrationId: string,
  cause: unknown,
  steps: CompensationStep[],
): Promise<Error> {
  const failures: Array<{ step: string; message: string }> = [];
  for (const { step, undo } of [...steps].reverse()) {
    console.log("Compensating integration update:", { integrationId, step });
    try {
      await undo();
    } catch (undoErr: unknown) {
      console.error("Integration update compensation step failed:", {
        integrationId,
        step,
        error: errorText(undoErr),
      });
      failures.push({ step, message: errorText(undoErr) });
    }
  }
  if (failures.length === 0) {
    return cause instanceof Error ? cause : new Error(String(cause));
  }
  const left = failures.map((f) => f.step);
  return new IntegrationPartialFailureError(
    `${errorText(cause)}. Rolling back also failed (${failures
      .map((f) => `restoring the ${f.step}: ${f.message}`)
      .join(
        "; ",
      )}); the ${left.join(", ")} of integration ${integrationId} may be out of sync. ` +
      `Run reconcileIntegration for integration ${integrationId} to re-derive the credential provider and gateway target from the stored row and secret`,
    left,
  );
}

/** Put the secret's AWSCURRENT label back on the version captured earlier. */
function secretVersionStep(
  secretArn: string,
  priorVersionId: string,
  newVersionId: string | undefined,
): CompensationStep {
  return {
    step: "secret version",
    undo: async () => {
      await secretsManager.send(
        new UpdateSecretVersionStageCommand({
          SecretId: secretArn,
          VersionStage: "AWSCURRENT",
          MoveToVersionId: priorVersionId,
          ...(newVersionId ? { RemoveFromVersionId: newVersionId } : {}),
        }),
      );
    },
  };
}

/**
 * Read the current secret value and its VersionId before anything writes a
 * new value. Fails closed: without both, a failed update could not be rolled
 * back, so the update is refused before it changes anything.
 */
async function readSecretForRollback(
  secretArn: string,
): Promise<{ secretString: string; versionId: string }> {
  const existing = await secretsManager.send(
    new GetSecretValueCommand({ SecretId: secretArn }),
  );
  if (!existing?.SecretString || !existing.VersionId) {
    throw new Error(
      "Cannot update the credentials: the stored secret and its version could not be read, so a failed update could not be rolled back",
    );
  }
  return { secretString: existing.SecretString, versionId: existing.VersionId };
}

/**
 * Applies an endpoint change to the three places that hold the credentials
 * and the endpoint outside the row: the AgentCore credential provider, the
 * secret and, for an MCP or Confluence integration with a live target, the
 * gateway target. They are separate services, so the change is not one
 * transaction. Order is provider, secret, target. Each step that ran is
 * registered in `compensations` so the caller can undo it, in reverse order,
 * when this or a later step (SSM, row) fails. The row is written by the
 * caller only after this returns.
 *
 * The previous secret and its VersionId are read before anything changes. A
 * read failure refuses the update.
 *
 * The gateway target is restored before the provider because it is undone in
 * reverse order. When the update also switched the provider type, the old
 * provider is not back yet at that point and the target restore can fail;
 * that is reported as a partial failure, and reconcileIntegration rebuilds the
 * target from the restored row and secret.
 */
async function applyEndpointChange(
  integration: IntegrationRow,
  credentials: IntegrationCredentialsInput,
  secretValue: Record<string, unknown>,
  mergedConfig: Record<string, unknown>,
  compensations: CompensationStep[],
): Promise<void> {
  const targetId = liveGatewayTargetId(integration);
  const priorProviderType = inferCredentialProviderType(integration);
  const newProviderType = getCredentialProviderType(
    integration.integrationType,
    credentials,
  );
  // What the integration looked like before: the target restore sends these.
  const priorView: IntegrationRow = {
    ...integration,
    config: { ...integration.config },
  };
  const priorConfig: Record<string, unknown> = { ...integration.config };

  const { secretString: priorSecret, versionId: priorVersionId } =
    await readSecretForRollback(integration.secretArn);
  let priorCredentials: IntegrationCredentialsInput | undefined;
  if (priorProviderType) {
    try {
      priorCredentials = JSON.parse(priorSecret);
    } catch {
      throw new Error(
        "Cannot change the endpoint: the stored credentials are not readable, so a failed update could not be rolled back",
      );
    }
  }

  if (newProviderType || priorProviderType) {
    // Registered before the rebind: it upserts the provider first, so a
    // failure after that point has already changed it.
    compensations.push({
      step: "credential provider",
      undo: () =>
        restoreCredentialProvider(
          integration,
          priorProviderType,
          priorCredentials,
          newProviderType,
        ),
    });
    await rebindCredentialProvider(integration, credentials);
  }

  // Replace the secret outright: nothing stored for the old endpoint may
  // ride along to the new one.
  const written = await secretsManager.send(
    new UpdateSecretCommand({
      SecretId: integration.secretArn,
      SecretString: JSON.stringify(secretValue),
    }),
  );
  compensations.push(
    secretVersionStep(
      integration.secretArn,
      priorVersionId,
      written?.VersionId,
    ),
  );

  if (targetId) {
    await syncGatewayTarget(integration, targetId, credentials, mergedConfig);
    compensations.push({
      step: "gateway target",
      undo: () =>
        syncGatewayTarget(
          priorView,
          targetId,
          priorCredentials ?? {},
          priorConfig,
        ),
    });
  }
}

/**
 * Undoes rebindCredentialProvider: the provider of the previous credentials
 * is created again, then the one the rebind made is removed when its type
 * differs. When the integration had no provider, the one the rebind created
 * is removed.
 */
async function restoreCredentialProvider(
  integration: IntegrationRow,
  priorType: "API_KEY" | "OAUTH2" | undefined,
  priorCredentials: IntegrationCredentialsInput | undefined,
  newType: "API_KEY" | "OAUTH2" | undefined,
): Promise<void> {
  if (priorType && priorCredentials) {
    const restored = await provisionProviderForIntegration(
      integration.integrationId,
      integration.integrationType,
      priorCredentials,
    );
    if (restored.credentialProviderArn && restored.credentialProviderType) {
      integration.credentialProviderArn = restored.credentialProviderArn;
      integration.credentialProviderType = restored.credentialProviderType;
      if (restored.agentCoreCallbackUrl) {
        integration.agentCoreCallbackUrl = restored.agentCoreCallbackUrl;
      } else {
        delete integration.agentCoreCallbackUrl;
      }
    }
  }
  if (newType && newType !== priorType) {
    await deprovisionCredentialProvider(integration.integrationId, newType);
  }
}

/**
 * Write one SSM parameter and register the step that puts it back: the
 * previous value, or a delete when the parameter did not exist. The previous
 * value is read first; any read error other than ParameterNotFound refuses
 * the write.
 */
async function putParameterWithCompensation(
  name: string,
  value: string,
  compensations: CompensationStep[],
): Promise<void> {
  let previous: string | undefined;
  try {
    const existing = await ssm.send(new GetParameterCommand({ Name: name }));
    previous = existing?.Parameter?.Value;
  } catch (err: unknown) {
    if (!(err instanceof Error && err.name === "ParameterNotFound")) throw err;
  }
  await ssm.send(
    new PutParameterCommand({
      Name: name,
      Value: value,
      Type: "String",
      Overwrite: true,
    }),
  );
  compensations.push({
    step: `SSM parameter ${name}`,
    undo: async () => {
      if (previous === undefined) {
        await ssm.send(new DeleteParameterCommand({ Name: name }));
      } else {
        await ssm.send(
          new PutParameterCommand({
            Name: name,
            Value: previous,
            Type: "String",
            Overwrite: true,
          }),
        );
      }
    },
  });
}

/**
 * Put the row back to its previous attributes. The restore is conditional on
 * the version the update wrote, so it only replaces the row when the update's
 * own write landed; a row that was never written, or was changed by someone
 * else since, is left alone.
 */
async function restoreRow(
  previousRow: IntegrationRow,
  newVersion: number,
): Promise<void> {
  try {
    await dynamodb.send(
      new PutCommand({
        TableName: INTEGRATIONS_TABLE,
        Item: previousRow,
        ConditionExpression: "version = :newVersion",
        ExpressionAttributeValues: { ":newVersion": newVersion },
      }),
    );
  } catch (err: unknown) {
    if (
      err instanceof Error &&
      err.name === "ConditionalCheckFailedException"
    ) {
      console.log("Integration row was not written; nothing to restore:", {
        integrationId: previousRow.integrationId,
      });
      return;
    }
    throw err;
  }
}

async function updateIntegration(
  input: UpdateIntegrationInput,
  event: unknown,
) {
  requireRegistryWritePermission(
    event,
    "registry:update",
    "update integration",
  );

  const integration = await getIntegration(input.integrationId);

  // Org scoping (finding ca76d041): reconcile BEFORE any Secrets Manager
  // read/write, SSM write, or the final DynamoDB Put.
  await assertRowOrg(integration, event, "write");

  const spec = getConnectorSpec(integration.integrationType);
  if (!spec) {
    throw new Error(`Unknown connector type: ${integration.integrationType}`);
  }

  // A broker integration (CIT-813) holds no secret and no parameters, so the
  // request's credentials are ignored and the SSM writes are skipped. It stays
  // on a broker: pointing it at any other function is refused before a write.
  const brokerRow = isBrokerIntegrationRow(integration, brokerContext());
  const credentialsIn = brokerRow ? undefined : input.credentials;
  if (brokerRow && input.config !== undefined && input.config !== null) {
    // The same check a create runs, on what the row will hold (CIT-846).
    assertBrokerUpdateConfig(integration.config, input.config);
    if ("lambdaArn" in input.config && !namesCapabilityBroker(input.config)) {
      throw new Error(BROKER_ONLY_MESSAGE);
    }
  }
  // Refused with the other checks, before the first write (CIT-846).
  const newDescription = normalizeDescription(input.description);

  // Endpoint-change gate. The stored secret is sent to whatever host the
  // integration points at, so re-pointing it needs fresh credentials in the
  // same request, a validated URL, and a replaced (never merged) secret.
  // Everything here runs before any Secrets Manager / SSM / DynamoDB write.
  const config = input.config
    ? canonicalizeEndpointConfig(input.config)
    : undefined;
  const changedEndpointFields = findChangedEndpointFields(
    integration.config,
    config,
    credentialsIn,
  );
  const endpointChanged = changedEndpointFields.length > 0;
  if (endpointChanged) {
    for (const field of changedEndpointFields) {
      assertValidEndpointValue(
        integration.integrationType,
        spec.hostPattern,
        field,
        isCredentialEndpointField(field)
          ? credentialsIn?.[field]
          : config?.[field],
      );
    }
    if (!credentialsIn) {
      throw new Error(
        `Invalid credentials: credentials must be supplied in the same request when changing ${changedEndpointFields.join(", ")}`,
      );
    }
    const credValidation = validateCredentials(
      integration.integrationType,
      credentialsIn,
    );
    if (!credValidation.valid) {
      throw new Error(
        `Invalid credentials: ${credValidation.errors.join(", ")}`,
      );
    }
  }

  const buildSecretValue = (
    credentials: IntegrationCredentialsInput,
  ): Record<string, unknown> => {
    const secretValue: Record<string, unknown> = {};

    for (const field of spec.authentication.fields) {
      if (credentials[field]) {
        secretValue[field] = credentials[field];
      }
    }

    for (const configField of spec.configuration.required) {
      const configVal =
        config?.[configField] || integration.config[configField];
      if (configVal) {
        secretValue[configField] = configVal;
      }
    }
    return secretValue;
  };

  // Everything below changes state in several services. Each step that runs
  // registers its undo; any failure, up to and including the row write, puts
  // the registered steps back in reverse order (CIT-600).
  const previousRow: IntegrationRow = structuredClone(integration);
  const compensations: CompensationStep[] = [];

  try {
    if (endpointChanged && credentialsIn) {
      // The AgentCore credential provider holds its own copy of the API key /
      // OAuth client and the gateway sends it to the integration's host, so
      // it has to move to the fresh credentials together with the endpoint,
      // and a live MCP or Confluence gateway target has to follow (CIT-475,
      // CIT-600).
      await applyEndpointChange(
        integration,
        credentialsIn,
        buildSecretValue(credentialsIn),
        { ...integration.config, ...config },
        compensations,
      );
    } else if (credentialsIn) {
      const secretValue = buildSecretValue(credentialsIn);
      const { secretString, versionId } = await readSecretForRollback(
        integration.secretArn,
      );

      const mergedData = { ...JSON.parse(secretString), ...secretValue };

      // Update the integration's own secret in place: it is the one
      // testIntegration reads and deletion removes.
      const written = await secretsManager.send(
        new UpdateSecretCommand({
          SecretId: integration.secretArn,
          SecretString: JSON.stringify(mergedData),
        }),
      );
      compensations.push(
        secretVersionStep(integration.secretArn, versionId, written?.VersionId),
      );
    }

    if (config) {
      integration.config = { ...integration.config, ...config };

      if (credentialsIn?.email) {
        integration.config.email = credentialsIn.email;
      }

      if (integration.integrationType === "AWS_LAMBDA") {
        await moveLambdaRole(integration, previousRow, compensations);
      }

      for (const paramName of brokerRow
        ? []
        : spec.configuration.ssmParameters) {
        const camelCaseKey = paramName.replace(/-([a-z])/g, (g) =>
          g[1].toUpperCase(),
        );
        const value = config[paramName] || config[camelCaseKey];

        if (value !== undefined) {
          await putParameterWithCompensation(
            `${integration.ssmParameterPrefix}/${paramName}`,
            typeof value === "string" ? value : JSON.stringify(value),
            compensations,
          );
        }
      }
    } else if (credentialsIn?.email) {
      integration.config = {
        ...integration.config,
        email: credentialsIn.email,
      };
    }

    if (input.name) integration.name = input.name;

    if (newDescription !== undefined) {
      if (newDescription) integration.description = newDescription;
      else delete integration.description;
    }

    if (input.status) {
      validateTransition(
        integration.status as IntegrationStatus,
        input.status as IntegrationStatus,
      );
      integration.status = input.status;
    }

    if (credentialsIn && !input.status) {
      validateTransition(integration.status as IntegrationStatus, "CONFIGURED");
      integration.status = "CONFIGURED";
    }

    const currentVersion = integration.version || 0;
    integration.version = currentVersion + 1;
    integration.updatedAt = new Date().toISOString();

    try {
      await dynamodb.send(
        new PutCommand({
          TableName: INTEGRATIONS_TABLE,
          Item: integration,
          ConditionExpression:
            currentVersion === 0
              ? "attribute_not_exists(version) OR version = :currentVersion"
              : "version = :currentVersion",
          ExpressionAttributeValues: {
            ":currentVersion": currentVersion,
          },
        }),
      );
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      ) {
        // The conditional write refused: the row is untouched, nothing to
        // restore for it.
        throw new Error(
          `Conflict: integration ${input.integrationId} was modified concurrently. Please retry.`,
        );
      }
      // Any other error leaves it open whether the write landed.
      const newVersion = integration.version;
      compensations.push({
        step: "integration row",
        undo: () => restoreRow(previousRow, newVersion),
      });
      throw error;
    }
  } catch (err: unknown) {
    throw await compensate(input.integrationId, err, compensations);
  }

  console.log("Integration updated:", {
    integrationId: input.integrationId,
    status: integration.status,
  });
  return sanitizeIntegrationForResponse(integration);
}

/**
 * Keep the role of an AWS_LAMBDA integration on the function its row names
 * (CIT-782). When an update changes `lambdaArn`, the role is rewritten to the
 * new broker, or removed when the new function is not a broker, so the old
 * broker is never callable through a row that no longer names it. The undo is
 * registered first: both directions are safe to repeat.
 */
async function moveLambdaRole(
  integration: IntegrationRow,
  previousRow: IntegrationRow,
  compensations: CompensationStep[],
): Promise<void> {
  const before = previousRow.config?.lambdaArn;
  const after = integration.config?.lambdaArn;
  if (before === after) return;
  const roleFor = (lambdaArn: unknown) => ({
    integrationId: integration.integrationId,
    orgId: integration.orgId,
    lambdaArn,
  });
  compensations.push({
    step: "integration role",
    undo: () =>
      syncIntegrationRole(policyManager, roleFor(before), brokerContext()),
  });
  await syncIntegrationRole(policyManager, roleFor(after), brokerContext());
}

/**
 * Re-derive an integration's provider binding and gateway target from its
 * stored row and secret (CIT-600). It is the repair for an update that
 * reported a partial failure, and is safe to run again: the credential
 * provider is upserted, the target configuration is replaced as a whole, and
 * the row is written only when what was derived differs from what it holds.
 *
 * Same gate as the sibling write mutations: registry:update, and the row's
 * org must be the caller's (admins may reconcile any org).
 */
async function reconcileIntegration(integrationId: string, event: unknown) {
  requireRegistryWritePermission(
    event,
    "registry:update",
    "reconcile integration",
  );

  const integration = await getIntegration(integrationId);

  // Org scoping (finding ca76d041): reconcile BEFORE reading the secret or
  // touching the provider, the gateway or the row.
  await assertRowOrg(integration, event, "write");

  if (!getConnectorSpec(integration.integrationType)) {
    throw new Error(`Unknown connector type: ${integration.integrationType}`);
  }

  // The role of an AWS_LAMBDA integration follows its row (CIT-782): this
  // repairs one that a partly failed update left on the wrong broker.
  if (integration.integrationType === "AWS_LAMBDA") {
    await syncIntegrationRole(
      policyManager,
      {
        integrationId: integration.integrationId,
        orgId: integration.orgId,
        lambdaArn: integration.config?.lambdaArn,
      },
      brokerContext(),
    );
  }

  // A broker integration (CIT-813) has no secret, provider or gateway target:
  // the role repair above is all there is to reconcile.
  if (isBrokerIntegrationRow(integration, brokerContext())) {
    return sanitizeIntegrationForResponse(integration);
  }

  const stored = await secretsManager.send(
    new GetSecretValueCommand({ SecretId: integration.secretArn }),
  );
  if (!stored?.SecretString) {
    throw new Error(
      `Cannot reconcile integration ${integrationId}: the stored credentials could not be read`,
    );
  }
  let credentials: IntegrationCredentialsInput;
  try {
    credentials = JSON.parse(stored.SecretString);
  } catch {
    throw new Error(
      `Cannot reconcile integration ${integrationId}: the stored credentials are not readable`,
    );
  }

  const derivedFields = [
    "credentialProviderArn",
    "credentialProviderType",
    "agentCoreCallbackUrl",
    "targetStatus",
    "authorizationUrl",
  ] as const;
  const before = JSON.stringify(derivedFields.map((f) => integration[f]));

  await rebindCredentialProvider(integration, credentials);

  const targetId = liveGatewayTargetId(integration);
  if (targetId) {
    await syncGatewayTarget(integration, targetId, credentials, {
      ...integration.config,
    });
  }

  const changed =
    before !== JSON.stringify(derivedFields.map((f) => integration[f]));
  if (changed) {
    const currentVersion = integration.version || 0;
    integration.version = currentVersion + 1;
    integration.updatedAt = new Date().toISOString();
    try {
      await dynamodb.send(
        new PutCommand({
          TableName: INTEGRATIONS_TABLE,
          Item: integration,
          ConditionExpression:
            currentVersion === 0
              ? "attribute_not_exists(version) OR version = :currentVersion"
              : "version = :currentVersion",
          ExpressionAttributeValues: { ":currentVersion": currentVersion },
        }),
      );
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      ) {
        throw new Error(
          `Conflict: integration ${integrationId} was modified concurrently. Please retry.`,
        );
      }
      throw error;
    }
  }

  console.log("Integration reconciled:", {
    integrationId,
    providerType: integration.credentialProviderType,
    targetSynced: Boolean(targetId),
    rowUpdated: changed,
  });
  return sanitizeIntegrationForResponse(integration);
}

/**
 * Store the outcome of a connection test on the row: a pass moves it to
 * TESTED, a failure keeps its status and records the message.
 */
async function recordTestResult(
  integration: IntegrationRow,
  testResult: Awaited<ReturnType<typeof testConnection>>,
) {
  integration.lastTestAt = new Date().toISOString();

  if (testResult.success) {
    integration.errorMessage = undefined;
    const newStatus = getStatusAfterSuccessfulTest(
      integration.status as IntegrationStatus,
    );
    validateTransition(integration.status as IntegrationStatus, newStatus);
    integration.status = newStatus;
  } else {
    integration.errorMessage = testResult.message;
    const newStatus = getStatusAfterFailedTest(
      integration.status as IntegrationStatus,
    );
    integration.status = newStatus;
  }

  await dynamodb.send(
    new PutCommand({
      TableName: INTEGRATIONS_TABLE,
      Item: integration,
    }),
  );

  console.log("Integration test completed:", {
    integrationId: integration.integrationId,
    integrationType: integration.integrationType,
    success: testResult.success,
    status: integration.status,
  });

  return testResult;
}

async function testIntegration(integrationId: string, event: unknown) {
  requireRegistryWritePermission(event, "registry:update", "test integration");

  const integration = await getIntegration(integrationId);

  // Org scoping (finding ca76d041): reconcile BEFORE reading the secret,
  // reading SSM parameters, or calling testConnection.
  await assertRowOrg(integration, event, "write");

  if (!canTest(integration.status as IntegrationStatus)) {
    throw new Error(
      `Cannot test integration in status ${integration.status}. ` +
        `Integration must be in CONFIGURED, TESTED, CONNECTED, DISCONNECTED, or CONNECTION_FAILED status.`,
    );
  }

  // A broker integration (CIT-813) is tested with a read-only check of the
  // broker's function URL: no secret, no parameters, no gateway.
  if (isBrokerIntegrationRow(integration, brokerContext())) {
    const brokerResult = await testBrokerConnection(
      String(integration.config?.lambdaArn),
      brokerContext(),
    );
    return recordTestResult(integration, brokerResult);
  }

  const secret = await secretsManager.send(
    new GetSecretValueCommand({ SecretId: integration.secretArn }),
  );
  const credentials = JSON.parse(secret.SecretString!);

  const config = integration.config || {};
  const isAgentCore = isAgentCoreType(integration.integrationType);
  let endpointMismatch: string | undefined;

  if (isAgentCore && integration.ssmParameterPrefix) {
    const spec = getConnectorSpec(integration.integrationType);
    if (spec && spec.configuration.ssmParameters) {
      for (const paramName of spec.configuration.ssmParameters) {
        try {
          const param = await ssm.send(
            new GetParameterCommand({
              Name: `${integration.ssmParameterPrefix}/${paramName}`,
            }),
          );

          const configKey = paramName.replace(/-([a-z])/g, (g) =>
            g[1].toUpperCase(),
          );
          // An endpoint the row already names wins. If SSM names a different
          // one, the stored credentials must not be sent to either: refuse and
          // log (field and ids only, never the URLs).
          if (
            (ENDPOINT_CONFIG_FIELDS as readonly string[]).includes(configKey) &&
            normalizeEndpointValue(config[configKey]) !== "" &&
            normalizeEndpointValue(config[configKey]) !==
              normalizeEndpointValue(param.Parameter?.Value)
          ) {
            endpointMismatch = configKey;
            break;
          }
          config[configKey] = param.Parameter?.Value;
        } catch (error: unknown) {
          console.warn(
            `Failed to retrieve SSM parameter ${paramName}:`,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }
  }

  if (endpointMismatch) {
    console.error("testIntegration: endpoint mismatch between row and SSM", {
      integrationId,
      integrationType: integration.integrationType,
      field: endpointMismatch,
    });
    throw new Error(
      `Integration ${integrationId}: the ${endpointMismatch} endpoint in its stored configuration does not match the integration record; refusing to send credentials. Update the integration to re-save its endpoint.`,
    );
  }

  try {
    const testResult = await testConnection(
      integration.integrationType,
      credentials,
      config,
    );

    await recordTestResult(integration, testResult);

    return testResult;
  } catch (error: unknown) {
    console.error("Test integration error:", {
      integrationId,
      integrationType: integration.integrationType,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      success: false,
      message: `Connection error: ${error instanceof Error ? error.message : String(error)}`,
      details: { error: String(error) },
    };
  }
}

/**
 * P3.A: connectIntegration is now uniform — it confirms the integration
 * exists and re-emits `integration.connect.requested` (idempotent in the
 * handler via the `IdempotencyGuard`). For 3LO integrations whose target
 * is in `CREATE_PENDING_AUTH`, the persisted `authorizationUrl` is
 * surfaced so the frontend can redirect the user to the IdP.
 */
async function connectIntegration(integrationId: string, event: unknown) {
  requireRegistryWritePermission(
    event,
    "registry:update",
    "connect integration",
  );

  const integration = await getIntegration(integrationId);

  // Org scoping (finding ca76d041): reconcile BEFORE publishing the
  // connect-requested event or writing CONNECTING status to DynamoDB.
  await assertRowOrg(integration, event, "write");

  // A broker integration (CIT-813) is called through its function URL, not the
  // gateway, so there is nothing to connect.
  if (isBrokerIntegrationRow(integration, brokerContext())) {
    throw new Error(
      "A capability broker integration is not connected to the gateway; run the connection test instead. A CONFIGURED or TESTED broker integration is already usable.",
    );
  }

  if (!canConnect(integration.status as IntegrationStatus)) {
    throw new Error(
      `Cannot connect integration in status ${integration.status}. ` +
        `Integration must be in TESTED, CONFIGURED, DISCONNECTED, or CONNECTION_FAILED status.`,
    );
  }

  try {
    validateTransition(integration.status as IntegrationStatus, "CONNECTING");

    await emitIntegrationEvent("integration.connect.requested", {
      integrationId: integration.integrationId,
      integrationType: integration.integrationType,
      orgId: integration.orgId,
      ...(integration.secretArn ? { secretArn: integration.secretArn } : {}),
      ...(integration.ssmParameterPrefix
        ? { ssmParameterPrefix: integration.ssmParameterPrefix }
        : {}),
      ...(integration.credentialProviderArn
        ? { credentialProviderArn: integration.credentialProviderArn }
        : {}),
      ...(integration.credentialProviderType
        ? { credentialProviderType: integration.credentialProviderType }
        : {}),
    });

    integration.status = "CONNECTING";
    integration.updatedAt = new Date().toISOString();

    await dynamodb.send(
      new PutCommand({
        TableName: INTEGRATIONS_TABLE,
        Item: integration,
      }),
    );

    console.log("Integration connect event published:", {
      integrationId,
      status: integration.status,
      targetStatus: integration.targetStatus || "N/A",
      hasAuthorizationUrl: Boolean(integration.authorizationUrl),
    });
    return sanitizeIntegrationForResponse(integration);
  } catch (error: unknown) {
    console.error("Failed to publish connect event:", error);

    try {
      validateTransition(
        integration.status as IntegrationStatus,
        "CONNECTION_FAILED",
      );
      integration.status = "CONNECTION_FAILED";
      integration.errorMessage = `Failed to initiate connection: ${error instanceof Error ? error.message : String(error)}`;
      integration.updatedAt = new Date().toISOString();

      await dynamodb.send(
        new PutCommand({
          TableName: INTEGRATIONS_TABLE,
          Item: integration,
        }),
      );
    } catch (persistErr) {
      console.warn("Failed to persist CONNECTION_FAILED for integration", {
        integrationId,
        error: (persistErr as Error)?.message,
      });
    }

    throw error;
  }
}

async function disconnectIntegration(integrationId: string, event: unknown) {
  requireRegistryWritePermission(
    event,
    "registry:update",
    "disconnect integration",
  );

  const integration = await getIntegration(integrationId);

  // Org scoping (finding ca76d041): reconcile BEFORE publishing the
  // disconnect-requested event or writing DISCONNECTED status to DynamoDB.
  await assertRowOrg(integration, event, "write");

  if (!canDisconnect(integration.status as IntegrationStatus)) {
    throw new Error(
      `Cannot disconnect integration in status ${integration.status}. ` +
        `Integration must be in CONNECTED status.`,
    );
  }

  try {
    validateTransition(integration.status as IntegrationStatus, "DISCONNECTED");

    // Emit disconnect event so the handler can detach the gateway target.
    // Unlike deleteIntegration, this does NOT remove the credential provider
    // or the integration record — disconnect is reversible.
    await emitIntegrationEvent("integration.disconnect.requested", {
      integrationId: integration.integrationId,
      integrationType: integration.integrationType,
      orgId: integration.orgId,
      ...(integration.gatewayTargetId
        ? { gatewayTargetId: integration.gatewayTargetId }
        : {}),
      // disconnect: target only (no provider/secret/ssm/ddb cleanup).
      keepResources: true,
    });

    integration.status = "DISCONNECTED";
    integration.agentCoreRegistered = false;
    integration.updatedAt = new Date().toISOString();

    await dynamodb.send(
      new PutCommand({
        TableName: INTEGRATIONS_TABLE,
        Item: integration,
      }),
    );

    console.log("Integration disconnect event published:", {
      integrationId,
      status: integration.status,
    });
    return sanitizeIntegrationForResponse(integration);
  } catch (error: unknown) {
    console.error("Failed to publish disconnect event:", error);
    throw error;
  }
}

async function listIntegrations(
  orgId: string,
  integrationType?: string,
  status?: string,
) {
  const params: {
    TableName: string;
    KeyConditionExpression: string;
    ExpressionAttributeValues: Record<string, string>;
    FilterExpression?: string;
    ExpressionAttributeNames?: Record<string, string>;
  } = {
    TableName: INTEGRATIONS_TABLE,
    KeyConditionExpression: "PK = :pk",
    ExpressionAttributeValues: {
      ":pk": `ORG#${orgId}`,
    },
  };

  if (integrationType) {
    params.KeyConditionExpression += " AND begins_with(SK, :sk)";
    params.ExpressionAttributeValues[":sk"] = `INTEGRATION#${integrationType}#`;
  } else {
    params.KeyConditionExpression += " AND begins_with(SK, :sk)";
    params.ExpressionAttributeValues[":sk"] = "INTEGRATION#";
  }

  if (status) {
    params.FilterExpression = "#status = :status";
    params.ExpressionAttributeNames = { "#status": "status" };
    params.ExpressionAttributeValues[":status"] = status;
  }

  const response = await dynamodb.send(new QueryCommand(params));
  console.log("Listed integrations:", {
    orgId,
    count: response.Items?.length || 0,
    integrationType,
    status,
  });

  const sanitizedItems = (response.Items || []).map((item) =>
    sanitizeIntegrationForResponse(item),
  );
  return sanitizedItems;
}

async function getIntegration(integrationId: string) {
  const response = await dynamodb.send(
    new QueryCommand({
      TableName: INTEGRATIONS_TABLE,
      IndexName: "IntegrationIdIndex",
      KeyConditionExpression: "integrationId = :id",
      ExpressionAttributeValues: {
        ":id": integrationId,
      },
    }),
  );

  if (!response.Items || response.Items.length === 0) {
    throw new Error(`Integration not found: ${integrationId}`);
  }

  return response.Items[0];
}

/**
 * P3.A: deleteIntegration emits an EventBridge event and returns
 * immediately. The `gateway-registration-handler` performs target →
 * provider → secret → SSM → DDB deletion asynchronously (option (c) from
 * the architectural Q&A: simplest, single Lambda invocation per
 * integration). The DDB row is marked `targetStatus: DELETING` so the
 * frontend can show "Disconnecting..." until the handler finishes.
 */
async function deleteIntegration(integrationId: string, event: unknown) {
  requireRegistryWritePermission(
    event,
    "registry:update",
    "delete integration",
  );

  const integration = await getIntegration(integrationId);

  // Org scoping (finding ca76d041): reconcile BEFORE publishing the
  // disconnect-requested (full teardown) event. This is the worst-case
  // operation — the downstream gateway-registration-handler deletes the
  // gateway target, deprovisions the credential provider, force-deletes
  // the Secrets Manager secret, and deletes the DynamoDB row — so the gate
  // must run before the event that drives all of that is ever emitted, not
  // just before the local DynamoDB status update below.
  await assertRowOrg(integration, event, "write");

  try {
    await emitIntegrationEvent("integration.disconnect.requested", {
      integrationId: integration.integrationId,
      integrationType: integration.integrationType,
      orgId: integration.orgId,
      ...(integration.gatewayTargetId
        ? { gatewayTargetId: integration.gatewayTargetId }
        : {}),
      ...(integration.credentialProviderArn
        ? { credentialProviderArn: integration.credentialProviderArn }
        : {}),
      ...(integration.credentialProviderType
        ? { credentialProviderType: integration.credentialProviderType }
        : { credentialProviderType: inferCredentialProviderType(integration) }),
      ...(integration.secretArn ? { secretArn: integration.secretArn } : {}),
      ...(integration.ssmParameterPrefix
        ? { ssmParameterPrefix: integration.ssmParameterPrefix }
        : {}),
      // delete: full teardown.
      keepResources: false,
    });

    // Mark the integration as DELETING so the user sees "Disconnecting…"
    // until the handler removes the row. Use UpdateCommand to avoid
    // clobbering concurrent writes.
    await dynamodb.send(
      new UpdateCommand({
        TableName: INTEGRATIONS_TABLE,
        Key: { PK: integration.PK, SK: integration.SK },
        UpdateExpression: "SET #targetStatus = :ts, #updatedAt = :now",
        ExpressionAttributeNames: {
          "#targetStatus": "targetStatus",
          "#updatedAt": "updatedAt",
        },
        ExpressionAttributeValues: {
          ":ts": "DELETING",
          ":now": new Date().toISOString(),
        },
      }),
    );

    console.log("Integration deletion event published:", {
      integrationId,
      integrationType: integration.integrationType,
    });
    return {
      success: true,
      message: "Integration deletion scheduled",
    };
  } catch (error: unknown) {
    console.error("Integration deletion failed:", {
      integrationId,
      integrationType: integration.integrationType,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// Re-export deprovisionCredentialProvider so other resolvers (and tests)
// have a single import surface for the Phase-3-era integration lifecycle.
export { deprovisionCredentialProvider };

// Touched for type-check purposes: env constants are referenced indirectly
// in the registered handler.  Suppress unused-warning for build-time only.
void ENVIRONMENT;
void REGION;
void ACCOUNT_ID;
