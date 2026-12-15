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
 *
 * CIT-826 (D20 option C): a declared integration that is a capability broker
 * (an AWS_LAMBDA row naming a `citadel-cap-<name>-<env>` function of this
 * account, no secret) adds one `lambda:InvokeFunctionUrl` statement on that
 * function to the agent's role and session policy, after the organisation
 * checks. The function URL is read here and returned with the vend, so the
 * worker can pass it to the agent child. The ARNs come from the rows, never
 * from the request. A broker integration that is not CONFIGURED, TESTED or
 * CONNECTED, or whose function has no IAM-authenticated URL, refuses the
 * whole vend. No role is assumed and no credential is added to the child: the
 * child signs with the session it already has, and the broker authorises that
 * session by the agent's own record (backend/src/capabilities/agent-store.ts).
 *
 * CIT-834: the agent child reaches the tool-execution ledger through a ledger
 * broker (arbiter/ledgerBroker/index.py), never the table. When
 * LEDGER_BROKER_FUNCTION_NAME is set, every vend adds two statements on exactly
 * that function to the role and the session policy: `lambda:InvokeFunctionUrl`,
 * and `lambda:InvokeFunction` with the condition `lambda:InvokedViaFunctionUrl`
 * true (AWS requires both for an AWS_IAM function URL, and the condition keeps
 * a direct Invoke API call refused). They are in every vend, so a concurrent
 * vend that rewrites the role's one inline policy cannot take them away, and
 * the vend answers `ledgerBroker: true`. A
 * request with `ledgerBroker: true` and no declared permissions (an agent with
 * credentialMode none) gets a session of those two statements; for it an agent of
 * the all-organisations seed scope is accepted as well, because the seeded
 * system agents belong to no tenant. The session holds nothing for the ledger
 * table. The seeded smoke agent, and only it, also gets `dynamodb:PutItem` on
 * the non-production smoke marker table when SMOKE_MARKER_TABLE_NAME is set.
 *
 * CIT-836: dispatch passes the agent's registry record id, not its name, so the
 * smoke grant is decided from the agent record the vend has already loaded and
 * checked against the organisation, never from the id or any other field of the
 * request. The record must be the one the seeder writes: the agent's own row
 * (its key is the id asked for), the smoke agent's name, `createdBy` the
 * seeder, kind `agent`, the all-organisations scope (a tenant cannot write it)
 * and the code key the seeder scopes by the same id (`isSeededSmokeAgentRow`).
 * The thin pointer row under the name, a tenant agent of the same name, and a
 * row of any other shape get nothing.
 */

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  GetFunctionUrlConfigCommand,
  LambdaClient,
} from "@aws-sdk/client-lambda";
import { PolicyManager } from "../utils/policy-manager";
import {
  CAPABILITY_BROKER_PREFIX,
  capabilityBrokerArn,
  isBrokerIntegrationRow,
} from "../utils/integration-role";
import type { RoleTagInput } from "../utils/policy-manager";
import {
  computeAgentPolicies,
  computeToolLedgerPolicies,
  AgentPermissions,
  type ToolLedgerGrants,
} from "../utils/policy-helpers";
import {
  SEEDER_CREATED_BY,
  SMOKE_FIXTURE_AGENT_ID,
  SMOKE_FIXTURE_MODULE_FILENAME,
} from "../utils/tool-ledger-broker";
import { SEED_SCOPE_ORG_ID } from "../utils/seed-scope";
import { computeModelResources } from "../utils/model-permission-resources";
import { sessionPolicyRefusal } from "../utils/session-policy";

const policyManager = new PolicyManager();
const dynamodb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
let lambdaClient: LambdaClient | undefined;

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
  /**
   * CIT-834: the worker asks for a session that can call the ledger broker even
   * when the agent declares no permission. Only the worker's own role may
   * invoke the vender; the flag grants nothing the configuration did not name.
   */
  ledgerBroker?: boolean;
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
  /**
   * The capability brokers the agent may call (CIT-826): the integration, the
   * capability name and the function URL. Absent when there are none.
   */
  capabilityBrokers?: CapabilityBrokerGrant[];
  /** True when the session can call the tool-execution ledger broker (CIT-834). */
  ledgerBroker?: boolean;
}

export interface CapabilityBrokerGrant {
  integrationId: string;
  capability: string;
  url: string;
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

/** The agent's row in the agent config cache table, or undefined. */
async function getAgentRow(
  agentId: string,
): Promise<Record<string, unknown> | undefined> {
  if (!AGENT_CONFIG_TABLE) return undefined;
  const result = await dynamodb.send(
    new GetCommand({ TableName: AGENT_CONFIG_TABLE, Key: { agentId } }),
  );
  return result.Item as Record<string, unknown> | undefined;
}

/**
 * True only for the row the seeder writes for the smoke agent
 * (`_write_canonical_and_pointer` in arbiter/seedConfig/index.py): the
 * canonical row keyed by the record id, in the all-organisations scope.
 * Decided from the stored row alone, so nothing the caller sends can matter.
 * The thin pointer under the name has no `name`, `createdBy` or `codeKey`, so
 * it never qualifies; neither does a tenant row, which carries its tenant's
 * `orgId`.
 */
function isSeededSmokeAgentRow(
  agentId: string,
  row: Record<string, unknown> | undefined,
): boolean {
  return (
    row !== undefined &&
    row.agentId === agentId &&
    row.orgId === SEED_SCOPE_ORG_ID &&
    row.name === SMOKE_FIXTURE_AGENT_ID &&
    row.createdBy === SEEDER_CREATED_BY &&
    row.citadelKind === "agent" &&
    row.codeKey === `agents/${agentId}/${SMOKE_FIXTURE_MODULE_FILENAME}`
  );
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

/** The stored row of an integration id, or null when there is none. */
async function getIntegrationRow(
  integrationId: string,
): Promise<Record<string, unknown> | null> {
  if (!INTEGRATIONS_TABLE) return null;
  const result = await dynamodb.send(
    new QueryCommand({
      TableName: INTEGRATIONS_TABLE,
      IndexName: "IntegrationIdIndex",
      KeyConditionExpression: "integrationId = :id",
      ExpressionAttributeValues: { ":id": integrationId },
    }),
  );
  return (result.Items?.[0] as Record<string, unknown> | undefined) ?? null;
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
  allowSeedScope = false,
): Promise<{
  integrationRows: Map<string, Record<string, unknown>>;
  agentRow: Record<string, unknown> | undefined;
}> {
  const agentRow = await getAgentRow(agentId);
  const orgValue = agentRow?.orgId;
  const agentOrgId = typeof orgValue === "string" && orgValue ? orgValue : null;
  // CIT-834: a seeded system agent has no tenant. Only a vend that declares
  // nothing (the ledger-only session) may accept its sentinel as the org.
  const seedAgent = allowSeedScope && agentOrgId === SEED_SCOPE_ORG_ID;
  if (!agentOrgId || (agentOrgId !== requestOrg && !seedAgent)) {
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

  const rows = new Map<string, Record<string, unknown>>();
  for (const intId of permissions.integrations ?? []) {
    const row = await getIntegrationRow(intId);
    const intOrgId = row?.orgId;
    if (!row || typeof intOrgId !== "string" || intOrgId !== requestOrg) {
      throw new OrgScopeError(
        `Integration ${intId} could not be resolved to request org ${requestOrg}`,
      );
    }
    rows.set(intId, row);
  }
  return { integrationRows: rows, agentRow };
}

/** Statuses of a broker integration that may be called (as the broker's own check). */
const BROKER_USABLE_STATUSES: readonly string[] = [
  "CONFIGURED",
  "TESTED",
  "CONNECTED",
];

const FUNCTION_URL_RE =
  /^https:\/\/[a-z0-9]{32}\.lambda-url\.[a-z]{2}(?:-[a-z]+)+-[0-9]{1,2}\.on\.aws\/?$/;

/**
 * Resolves the declared integrations that are capability brokers (CIT-826).
 * Runs after the organisation checks, on rows of the request's organisation.
 * An integration that is not a broker adds nothing. A broker integration that
 * cannot be called, or whose function has no IAM-authenticated URL, refuses
 * the whole vend (a `BrokerVendRefusal`, never retried).
 */
async function resolveBrokers(
  rows: Map<string, Record<string, unknown>>,
  accountId: string,
  region: string,
): Promise<{ arns: string[]; grants: CapabilityBrokerGrant[] }> {
  const environment = process.env.ENVIRONMENT;
  const arns: string[] = [];
  const grants: CapabilityBrokerGrant[] = [];
  if (!environment) return { arns, grants };
  const ctx = { accountId, region, environment };

  for (const [integrationId, row] of rows) {
    if (!isBrokerIntegrationRow(row, ctx)) continue;
    const config = row.config as Record<string, unknown>;
    const arn = capabilityBrokerArn(config.lambdaArn, ctx);
    if (!arn) continue;
    if (
      typeof row.status !== "string" ||
      !BROKER_USABLE_STATUSES.includes(row.status)
    ) {
      throw new BrokerVendRefusal(
        `Vend refused: capability broker integration ${integrationId} is not usable (status ${String(row.status)}).`,
      );
    }
    const functionName = arn.slice(arn.lastIndexOf(":") + 1);
    const capability = functionName.slice(
      CAPABILITY_BROKER_PREFIX.length,
      functionName.length - `-${environment}`.length,
    );
    const url = await readFunctionUrl(functionName);
    if (!arns.includes(arn)) arns.push(arn);
    grants.push({ integrationId, capability, url });
  }
  return { arns, grants };
}

async function readFunctionUrl(functionName: string): Promise<string> {
  lambdaClient ??= new LambdaClient({});
  let answer: { FunctionUrl?: string; AuthType?: string };
  try {
    answer = await lambdaClient.send(
      new GetFunctionUrlConfigCommand({ FunctionName: functionName }),
    );
  } catch (err) {
    console.error("Failed to read the function URL of a capability broker", {
      functionName,
      error: err instanceof Error ? err.name : "unknown",
    });
    throw new BrokerVendRefusal(
      `Vend refused: the function URL of ${functionName} could not be read.`,
    );
  }
  if (
    answer?.AuthType !== "AWS_IAM" ||
    typeof answer.FunctionUrl !== "string" ||
    !FUNCTION_URL_RE.test(answer.FunctionUrl)
  ) {
    throw new BrokerVendRefusal(
      `Vend refused: ${functionName} has no IAM-authenticated function URL.`,
    );
  }
  return answer.FunctionUrl;
}

/** A refusal of the vend because a declared broker cannot be called. */
class BrokerVendRefusal extends Error {}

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

  const ledgerFunction = process.env.LEDGER_BROKER_FUNCTION_NAME;
  const permissions: AgentPermissions = requiredPermissions ?? {};

  // Quick check: any permissions declared at all?
  const hasPermissions =
    (permissions.models && permissions.models.length > 0) ||
    (permissions.dataStores && permissions.dataStores.length > 0) ||
    (permissions.integrations && permissions.integrations.length > 0);

  // CIT-834: nothing declared, but the worker asks for the ledger session.
  const ledgerOnly =
    !hasPermissions && event.ledgerBroker === true && Boolean(ledgerFunction);

  if (!hasPermissions && !ledgerOnly) {
    return { credentials: null };
  }

  try {
    const { integrationRows, agentRow } = await assertSameOrgOrThrow(
      agentId,
      org,
      permissions,
      ledgerOnly,
    );

    const { accountId, region } = await policyManager.getAccountContext();

    // CIT-626: caller-supplied modelResources are never trusted. Copy the
    // declared permissions, drop modelResources, and rebuild the Bedrock
    // resources from the enabled model catalog only (fail closed).
    // CIT-826: the same for capabilityBrokerArns, which come from the rows.
    const {
      modelResources: _ignoredModelResources,
      capabilityBrokerArns: _ignoredBrokerArns,
      ...declared
    } = permissions;
    const policiesPermissions: AgentPermissions = { ...declared };
    const brokers = await resolveBrokers(integrationRows, accountId, region);
    if (brokers.arns.length > 0) {
      policiesPermissions.capabilityBrokerArns = brokers.arns;
    }
    if (declared.models && declared.models.length > 0) {
      policiesPermissions.modelResources = await resolveModelResources(
        declared.models,
        accountId,
        region,
      );
    }

    const declaredPolicies = computeAgentPolicies(
      agentId,
      policiesPermissions,
      accountId,
      region,
    );

    // CIT-834: the ledger grants come from this function's configuration. The
    // broker statement is in every vend so the role's one inline policy never
    // loses it to a concurrent vend; the smoke table is the seeded smoke agent's
    // (decided from its verified record, CIT-836).
    const ledgerGrants: ToolLedgerGrants = {};
    if (ledgerFunction) {
      ledgerGrants.ledgerBrokerArn = `arn:aws:lambda:${region}:${accountId}:function:${ledgerFunction}`;
    }
    const smokeTable = process.env.SMOKE_MARKER_TABLE_NAME;
    if (smokeTable && isSeededSmokeAgentRow(agentId, agentRow)) {
      ledgerGrants.smokeMarkerTableArn = `arn:aws:dynamodb:${region}:${accountId}:table/${smokeTable}`;
    }
    const policies = [
      ...declaredPolicies,
      ...computeToolLedgerPolicies(ledgerGrants, accountId, region),
    ];

    if (declaredPolicies.length === 0 && !ledgerOnly) {
      const reason =
        "Vend refused: the declared permissions grant nothing. Integrations " +
        "other than capability brokers have no scoped credential role an " +
        "agent can assume (no agent role may assume a citadel-int role), so " +
        "such an integration-only request cannot receive credentials; " +
        "declare a model or datastore, or set credentialMode to none.";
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
      ...(brokers.grants.length > 0
        ? { capabilityBrokers: brokers.grants }
        : {}),
      ...(ledgerGrants.ledgerBrokerArn ? { ledgerBroker: true } : {}),
    };
  } catch (error: unknown) {
    if (error instanceof BrokerVendRefusal) {
      console.error("Failed to vend agent credentials: broker refusal", {
        agentId,
        org,
        error: error.message,
      });
      return { credentials: null, error: error.message };
    }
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
