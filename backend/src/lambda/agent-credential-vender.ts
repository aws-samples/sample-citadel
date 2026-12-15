/**
 * Agent Credential Vender Lambda
 *
 * Invoked by the Python worker wrapper to obtain scoped IAM credentials
 * for an agent before executing its code. Uses PolicyManager to create
 * a per-agent IAM role with only the permissions the agent declares.
 *
 * Input:
 *   { agentId: string, org: string, requiredPermissions: { models?, dataStores?, integrations? } }
 *
 * Output:
 *   { credentials: { accessKeyId, secretAccessKey, sessionToken } | null, error?: string }
 *
 * CIT-723: the role assumed for a vend is bound to that vend's computed
 * permissions through an AssumeRole session policy, so concurrent runs of one
 * agent (which share the role's single inline policy) cannot use each other's
 * grants. A document STS cannot take (over 2,048 characters) is refused.
 *
 * Wave 2b (branch fix/vender-org-scoping): `org` is REQUIRED and never
 * defaulted — fail closed with a clear error when absent. Before computing
 * any policy or creating/assuming any role, every declared dataStore/
 * integration id is resolved to its OWNING org and the agent's own record
 * org is checked against the request org. Any mismatch or unresolvable id
 * REJECTS the whole request (never silently dropped) — this is the only
 * gate that prevents a cross-org agent from being granted AssumeRole on
 * another org's citadel-ds-{id} role.
 *
 * CIT-678: integrations get no AssumeRole grant, because no agent role may
 * assume a citadel-int-{id} role (the roles CIT-782 mints are for capability
 * brokers and are not assumed by an agent role). A vend whose declared permissions produce no policy
 * statement (an integration-only request) is refused with a clear error
 * instead of assuming a role that holds nothing.
 */

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { PolicyManager } from "../utils/policy-manager";
import type { RoleTagInput } from "../utils/policy-manager";
import {
  computeAgentPolicies,
  AgentPermissions,
} from "../utils/policy-helpers";
import { computeModelResources } from "../utils/model-permission-resources";
import { sessionPolicyRefusal } from "../utils/session-policy";

const policyManager = new PolicyManager();
const dynamodb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const AGENT_CONFIG_TABLE = process.env.AGENT_CONFIG_TABLE || "";
const DATASTORES_TABLE = process.env.DATASTORES_TABLE || "";
const INTEGRATIONS_TABLE = process.env.INTEGRATIONS_TABLE || "";

/** Read at call time so tests can toggle the env var between invocations. */
function getModelCatalogTable(): string {
  return process.env.MODEL_CATALOG_TABLE || "";
}

interface VendCredentialsEvent {
  agentId: string;
  org?: string;
  requiredPermissions?: AgentPermissions;
}

interface VendCredentialsResult {
  credentials: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
  } | null;
  error?: string;
  /** Present and true only when a retry may succeed (transient catalog read error). */
  retryable?: boolean;
}

/**
 * Converts a foundation model ID to the model catalog table's PK format.
 * Mirrors modelKeyFromId in model-catalog-sync.ts.
 */
function modelKeyFromId(id: string): string {
  return id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Strict Bedrock model-id pattern: starts alphanumeric, then letters, digits,
 * `.`, `_`, `:` and `-`. No `*`, `?`, `/` or whitespace. An ARN is rejected
 * separately (it would otherwise satisfy the character class).
 */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isValidModelId(modelId: unknown): modelId is string {
  return (
    typeof modelId === "string" &&
    MODEL_ID_PATTERN.test(modelId) &&
    !modelId.toLowerCase().startsWith("arn:")
  );
}

/** A vend refusal that the worker should not retry (bad input, disabled model). */
class ModelVendRefusal extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}

/**
 * Resolves every declared model against the model catalog and returns the
 * IAM resource ARNs (foundation-model + inference-profile), built from the
 * catalog entry only. Fails closed (CIT-626): an invalid id, an unset
 * MODEL_CATALOG_TABLE, a missing or non-`enabled` entry, or a catalog read
 * error all refuse the vend. Only a read error is marked retryable.
 */
async function resolveModelResources(
  models: unknown[],
  accountId: string,
  region: string,
): Promise<string[]> {
  for (const modelId of models) {
    if (!isValidModelId(modelId)) {
      throw new ModelVendRefusal(
        `Vend refused: invalid model id ${JSON.stringify(modelId)} (wildcards, ARNs and malformed ids are not allowed).`,
      );
    }
  }

  const catalogTable = getModelCatalogTable();
  if (!catalogTable) {
    throw new ModelVendRefusal(
      "Vend refused: MODEL_CATALOG_TABLE is not configured, so declared models cannot be verified.",
    );
  }

  const allArns = new Set<string>();
  for (const modelId of models as string[]) {
    let item: Record<string, unknown> | undefined;
    try {
      const result = await dynamodb.send(
        new GetCommand({
          TableName: catalogTable,
          Key: { modelKey: modelKeyFromId(modelId) },
        }),
      );
      item = result.Item as Record<string, unknown> | undefined;
    } catch (err) {
      console.error(`Failed to read model catalog for ${modelId}`, err);
      throw new ModelVendRefusal(
        "Vend refused: the model catalog could not be read; retry.",
        true,
      );
    }

    // modelKeyFromId is lossy, so require the entry to be for exactly this id.
    if (!item || item.status !== "enabled" || item.baseModelId !== modelId) {
      throw new ModelVendRefusal(
        `Vend refused: MODEL_NOT_ENABLED for '${modelId}' (missing from the model catalog or not enabled).`,
      );
    }

    const regionProfiles =
      item.regionProfiles && typeof item.regionProfiles === "object"
        ? (item.regionProfiles as Record<string, string>)
        : {};
    const resources = computeModelResources(
      modelId,
      regionProfiles,
      accountId,
      region,
    );
    for (const arn of resources.allResourceArns) allArns.add(arn);
  }
  return [...allArns];
}

/** Thrown internally to short-circuit to the fail-closed error response. */
class OrgScopeError extends Error {}

async function getAgentOrgId(agentId: string): Promise<string | null> {
  if (!AGENT_CONFIG_TABLE) return null;
  const result = await dynamodb.send(
    new GetCommand({ TableName: AGENT_CONFIG_TABLE, Key: { agentId } }),
  );
  const orgId = result.Item?.orgId;
  return typeof orgId === "string" && orgId ? orgId : null;
}

/** Returns orgId and tags from the agent config cache table. */
async function getAgentRecord(
  agentId: string,
): Promise<{ orgId: string | null; tags?: Record<string, string> }> {
  if (!AGENT_CONFIG_TABLE) return { orgId: null };
  const result = await dynamodb.send(
    new GetCommand({ TableName: AGENT_CONFIG_TABLE, Key: { agentId } }),
  );
  const orgId = result.Item?.orgId;
  const tags =
    result.Item?.tags && typeof result.Item.tags === "object"
      ? (result.Item.tags as Record<string, string>)
      : undefined;
  return {
    orgId: typeof orgId === "string" && orgId ? orgId : null,
    tags,
  };
}

async function getDataStoreOrgId(dataStoreId: string): Promise<string | null> {
  if (!DATASTORES_TABLE) return null;
  const result = await dynamodb.send(
    new GetCommand({ TableName: DATASTORES_TABLE, Key: { dataStoreId } }),
  );
  const orgId = result.Item?.orgId;
  return typeof orgId === "string" && orgId ? orgId : null;
}

async function getIntegrationOrgId(
  integrationId: string,
): Promise<string | null> {
  if (!INTEGRATIONS_TABLE) return null;
  const result = await dynamodb.send(
    new QueryCommand({
      TableName: INTEGRATIONS_TABLE,
      IndexName: "IntegrationIdIndex",
      KeyConditionExpression: "integrationId = :id",
      ExpressionAttributeValues: { ":id": integrationId },
    }),
  );
  const orgId = result.Items?.[0]?.orgId;
  return typeof orgId === "string" && orgId ? orgId : null;
}

/**
 * Resolves every declared dataStore/integration id to its owning orgId and
 * verifies the agent's own record org, all against `requestOrg`. Throws
 * `OrgScopeError` (fail closed, whole request rejected) on the first
 * unresolvable id or org mismatch — never silently drops an id and never
 * proceeds partially scoped.
 */
async function assertSameOrgOrThrow(
  agentId: string,
  requestOrg: string,
  permissions: AgentPermissions,
): Promise<void> {
  const agentOrgId = await getAgentOrgId(agentId);
  if (!agentOrgId || agentOrgId !== requestOrg) {
    throw new OrgScopeError(
      `Agent ${agentId} org (${agentOrgId ?? "unresolved"}) does not match request org ${requestOrg}`,
    );
  }

  for (const dsId of permissions.dataStores ?? []) {
    const dsOrgId = await getDataStoreOrgId(dsId);
    if (!dsOrgId || dsOrgId !== requestOrg) {
      throw new OrgScopeError(
        `DataStore ${dsId} could not be resolved to request org ${requestOrg}`,
      );
    }
  }

  for (const intId of permissions.integrations ?? []) {
    const intOrgId = await getIntegrationOrgId(intId);
    if (!intOrgId || intOrgId !== requestOrg) {
      throw new OrgScopeError(
        `Integration ${intId} could not be resolved to request org ${requestOrg}`,
      );
    }
  }
}

export async function handler(
  event: VendCredentialsEvent,
): Promise<VendCredentialsResult> {
  const { agentId, org, requiredPermissions } = event;

  if (!org || typeof org !== "string") {
    console.error("Failed to vend agent credentials: missing org on request", {
      agentId,
    });
    return {
      credentials: null,
      error:
        'Vend refused: request is missing a required "org" — never defaults to a fallback organization.',
    };
  }

  if (!requiredPermissions) {
    return { credentials: null };
  }

  // Quick check: any permissions declared at all?
  const hasPermissions =
    (requiredPermissions.models && requiredPermissions.models.length > 0) ||
    (requiredPermissions.dataStores &&
      requiredPermissions.dataStores.length > 0) ||
    (requiredPermissions.integrations &&
      requiredPermissions.integrations.length > 0);

  if (!hasPermissions) {
    return { credentials: null };
  }

  try {
    await assertSameOrgOrThrow(agentId, org, requiredPermissions);

    const { accountId, region } = await policyManager.getAccountContext();

    // CIT-626: caller-supplied modelResources are never trusted. Copy the
    // declared permissions, drop modelResources, and rebuild the Bedrock
    // resources from the enabled model catalog only (fail closed).
    const { modelResources: _ignoredModelResources, ...declared } =
      requiredPermissions;
    const policiesPermissions: AgentPermissions = { ...declared };
    if (declared.models && declared.models.length > 0) {
      policiesPermissions.modelResources = await resolveModelResources(
        declared.models,
        accountId,
        region,
      );
    }

    const policies = computeAgentPolicies(
      agentId,
      policiesPermissions,
      accountId,
      region,
    );

    if (policies.length === 0) {
      const reason =
        "Vend refused: the declared permissions grant nothing. Integrations " +
        "have no scoped credential role an agent can assume (no agent role " +
        "may assume a citadel-int role), so an " +
        "integration-only request cannot receive credentials; declare a " +
        "model or datastore, or set credentialMode to none.";
      console.error("Failed to vend agent credentials: empty policy set", {
        agentId,
        org,
      });
      return { credentials: null, error: reason };
    }

    // CIT-723: bind this session to the permissions computed for THIS vend.
    // The role keeps one inline policy per agent, so a concurrent vend can
    // overwrite it; the session policy makes the session `role ∩ session`,
    // which never exceeds this request. Refuse (fail closed) when STS cannot
    // take the document, before the role policy is rewritten, and never assume
    // the role without a session policy.
    const sessionPolicy = JSON.stringify(
      PolicyManager.buildPolicyDocument(policies),
    );
    const sessionPolicyRefused = sessionPolicyRefusal(sessionPolicy);
    if (sessionPolicyRefused) {
      console.error(
        "Failed to vend agent credentials: session policy refusal",
        {
          agentId,
          org,
          sessionPolicyLength: sessionPolicy.length,
        },
      );
      return { credentials: null, error: sessionPolicyRefused };
    }

    // Fetch agent record to propagate tags to the IAM role
    const agentRecord = await getAgentRecord(agentId);
    const roleTagInput: RoleTagInput = {
      orgId: org,
      agentId,
      tags: agentRecord.tags,
    };

    await policyManager.ensureRole(
      agentId,
      policies,
      accountId,
      "agent",
      undefined,
      undefined,
      undefined,
      roleTagInput,
    );
    const credentials = await policyManager.assumeScopedRole(
      agentId,
      accountId,
      "agent",
      undefined,
      undefined,
      undefined,
      sessionPolicy,
    );

    return {
      credentials: {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        sessionToken: credentials.sessionToken,
      },
    };
  } catch (error: unknown) {
    if (error instanceof ModelVendRefusal) {
      console.error("Failed to vend agent credentials: model refusal", {
        agentId,
        org,
        error: error.message,
      });
      return {
        credentials: null,
        error: error.message,
        ...(error.retryable ? { retryable: true } : {}),
      };
    }
    console.error("Failed to vend agent credentials:", {
      agentId,
      org,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      credentials: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
