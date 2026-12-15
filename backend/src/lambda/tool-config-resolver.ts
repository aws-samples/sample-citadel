import { summarizeAppSyncEvent } from "../utils/redact-auth";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  DeleteCommand,
  BatchGetCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { getOperations } from "../utils/operations-registry";
import {
  RegistryService,
  RegistryRecordStatusValues,
  type ToolCustomMetadata,
  type ListResourcesOptions,
  decideRecord,
  DECISION_STATUSES,
} from "../services/registry-service";
import {
  extractOrgFromEvent,
  isAdminFromEvent,
  canCallerSeeRow,
} from "../utils/auth-event";
import { assertRowOrg } from "../utils/row-org-access";
import { auditCrossOrg } from "../utils/platform-admin-audit";
import { getUserId } from "../utils/appsync";
import { assertWriteAllowed } from "../utils/write-gate";
import { surfaceUnlessNotFound } from "../utils/sdk-error";
import { REGISTRY_TRANSITIONS } from "../adapters/lifecycle";
import {
  assertMayWriteRecordById,
  callerMayReadRecordById,
  isRecordVisible,
  viewerFromEvent,
} from "../utils/record-visibility";
import { ALL_ORGS as ALL_ORGS_ORG_ID } from "../utils/org-constants";
import { normaliseTags } from "../utils/tag-policy";
import { enforceTagPolicy } from "./tag-policy-check";
import {
  beginPendingAudit,
  completePendingAudit,
  type PendingAudit,
} from "../utils/pending-audit";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TOOLS_CONFIG_TABLE = process.env.TOOLS_CONFIG_TABLE!;

// CIT-295/H17: binding ownership validation tables.
const INTEGRATIONS_TABLE = process.env.INTEGRATIONS_TABLE;
const DATASTORES_TABLE = process.env.DATASTORES_TABLE;

// DECISION_STATUSES imported from ../services/registry-service

// ---------------------------------------------------------------------------
// CIT-295/H17: Binding ownership verification
// ---------------------------------------------------------------------------

/**
 * Verify that every referenced integrationId exists and belongs to the
 * caller's org (or "All Organizations"). Batches lookups via the
 * IntegrationIdIndex GSI. Throws an opaque error on any missing or
 * foreign-org binding — the error intentionally does NOT reveal which id
 * failed, to avoid disclosing the existence of foreign integrations.
 */
export async function assertIntegrationBindingOwnership(
  integrationIds: string[],
  callerOrgId: string,
): Promise<void> {
  if (integrationIds.length === 0 || !INTEGRATIONS_TABLE) return;
  const unique = [...new Set(integrationIds)];
  // Batch via parallel GSI queries (DDB BatchGetItem requires PK/SK,
  // but integrations use a composite PK=ORG#{orgId}; the GSI on
  // integrationId is the only single-field lookup path).
  const results = await Promise.all(
    unique.map((integrationId) =>
      docClient.send(
        new QueryCommand({
          TableName: INTEGRATIONS_TABLE,
          IndexName: "IntegrationIdIndex",
          KeyConditionExpression: "integrationId = :id",
          ExpressionAttributeValues: { ":id": integrationId },
          Limit: 1,
        }),
      ),
    ),
  );
  for (let i = 0; i < unique.length; i++) {
    const items = results[i].Items;
    if (!items || items.length === 0) {
      throw new Error(
        "Validation error: integration binding references an invalid or inaccessible integration",
      );
    }
    const row = items[0];
    const rowOrg = row.orgId as string | undefined;
    if (rowOrg !== callerOrgId && rowOrg !== ALL_ORGS_ORG_ID) {
      throw new Error(
        "Validation error: integration binding references an invalid or inaccessible integration",
      );
    }
  }
}

/**
 * Verify that every referenced dataStoreId exists and belongs to the
 * caller's org (or "All Organizations"). Batches lookups via
 * BatchGetCommand (datastores PK = dataStoreId). Throws an opaque error
 * on any missing or foreign-org binding.
 */
export async function assertDataStoreBindingOwnership(
  dataStoreIds: string[],
  callerOrgId: string,
): Promise<void> {
  if (dataStoreIds.length === 0 || !DATASTORES_TABLE) return;
  const unique = [...new Set(dataStoreIds)];
  // DDB BatchGetItem supports up to 100 keys per call — safe for binding lists.
  const batchResult = await docClient.send(
    new BatchGetCommand({
      RequestItems: {
        [DATASTORES_TABLE]: {
          Keys: unique.map((dataStoreId) => ({ dataStoreId })),
          ProjectionExpression: "dataStoreId, orgId",
        },
      },
    }),
  );
  const rows = batchResult.Responses?.[DATASTORES_TABLE] ?? [];
  const found = new Map(
    rows.map((r) => [r.dataStoreId as string, r.orgId as string | undefined]),
  );
  for (const id of unique) {
    const rowOrg = found.get(id);
    if (rowOrg === undefined) {
      throw new Error(
        "Validation error: data store binding references an invalid or inaccessible data store",
      );
    }
    if (rowOrg !== callerOrgId && rowOrg !== ALL_ORGS_ORG_ID) {
      throw new Error(
        "Validation error: data store binding references an invalid or inaccessible data store",
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Decision-metadata helpers (approval-cache pattern)
// ---------------------------------------------------------------------------

/**
 * Fetches persisted decision metadata (decidedBy/decidedAt/statusReason)
 * from the DynamoDB side record written by the approval/rejection path.
 * Returns null when no decision record exists (tool was never decided).
 * SDK/IAM errors are rethrown, never mapped to null.
 */
async function getToolDecision(toolId: string): Promise<{
  decidedBy?: string;
  decidedAt?: string;
  statusReason?: string;
} | null> {
  try {
    const result = await docClient.send(
      new GetCommand({
        TableName: TOOLS_CONFIG_TABLE,
        Key: { toolId: `decision#${toolId}` },
      }),
    );
    if (!result.Item) return null;
    return {
      decidedBy: result.Item.decidedBy,
      decidedAt: result.Item.decidedAt,
      statusReason: result.Item.statusReason,
    };
  } catch (err) {
    // Class 1: null means "tool was never decided". A missing side-record is
    // a successful GetItem with no Item (handled above); an SDK/IAM error
    // must surface instead of making an approved tool look undecided.
    surfaceUnlessNotFound(
      err,
      [],
      "getToolDecision: decision record read failed",
      {
        toolId,
      },
    );
    return null;
  }
}

/**
 * Enriches a mapped ToolConfig with decision metadata from DynamoDB when
 * the fields are not already present from customMetadata (legacy records
 * that were decided before this fix will still have them in customMetadata).
 */
async function enrichWithDecision(config: ToolConfig): Promise<ToolConfig> {
  if (config.decidedBy) return config; // already has decision data
  const decision = await getToolDecision(config.toolId);
  if (!decision) return config;
  return {
    ...config,
    ...(decision.decidedBy ? { decidedBy: decision.decidedBy } : {}),
    ...(decision.decidedAt ? { decidedAt: decision.decidedAt } : {}),
    ...(decision.statusReason ? { statusReason: decision.statusReason } : {}),
  };
}

// ---------------------------------------------------------------------------
// Feature flag + Registry Service initialization (task 7.1)
// ---------------------------------------------------------------------------

/**
 * Returns true when the Registry feature flag is enabled.
 * Defaults to false if the environment variable is missing or unreadable.
 */
export function isRegistryEnabled(): boolean {
  try {
    return process.env.REGISTRY_ENABLED === "true";
  } catch {
    return false;
  }
}

/**
 * Returns true when the list-from-projection optimisation is enabled.
 * When enabled, listToolConfigsRegistry reads from the DynamoDB cache
 * table's projection rows instead of the N+1 Registry path, falling back
 * to the Registry when the projection is empty.
 */
export function isListFromProjection(): boolean {
  try {
    return process.env.LIST_FROM_PROJECTION === "true";
  } catch {
    return false;
  }
}

/** Lazily-initialised RegistryService singleton (created on first use). */
let registryServiceInstance: RegistryService | null = null;

/**
 * Returns the shared RegistryService instance, creating it on first call.
 * Only call this when `isRegistryEnabled()` is true — the function reads
 * REGISTRY_ID from the environment and will throw if it is missing.
 */
export function getRegistryService(): RegistryService {
  if (!registryServiceInstance) {
    const registryId = process.env.REGISTRY_ID;
    if (!registryId) {
      throw new Error(
        "REGISTRY_ID environment variable is required when REGISTRY_ENABLED is true",
      );
    }
    registryServiceInstance = new RegistryService({
      registryId,
      region: process.env.AWS_REGION || "us-east-1",
    });
  }
  return registryServiceInstance;
}

/**
 * Resets the cached RegistryService instance.
 * Exposed for testing so that tests can clear state between runs.
 * @internal
 */
export function _resetRegistryService(): void {
  registryServiceInstance = null;
}

/**
 * Minimal slice of the Lambda Context this resolver consumes. The runtime
 * always invokes `handler(event, context)`; declaring the parameter keeps
 * unit-test invocations (which omit it) compiling while letting the list
 * path thread the remaining-time budget into the Registry N+1 fetch.
 */
export interface LambdaContextLike {
  getRemainingTimeInMillis?: () => number;
}

/**
 * Builds listResources options carrying the Lambda remaining-time budget so
 * a large registry returns a partial list instead of timing out (live
 * incident: 340 records × sequential GETs > 30s).
 */
function budgetOptionsFrom(
  context?: LambdaContextLike,
): ListResourcesOptions | undefined {
  const getRemainingTimeInMillis = context?.getRemainingTimeInMillis;
  if (typeof getRemainingTimeInMillis !== "function") return undefined;
  return { getRemainingTimeMs: () => getRemainingTimeInMillis.call(context) };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BindingDirection = "INPUT" | "OUTPUT" | "BIDIRECTIONAL";

export interface IntegrationBinding {
  integrationId: string;
  integrationType: string;
  operations?: string[];
  direction?: BindingDirection;
}

export interface DataStoreBinding {
  dataStoreId: string;
  dataStoreType: string;
  operations?: string[];
  direction?: BindingDirection;
}

/**
 * Raw binding shapes as accepted from GraphQL input or read back from
 * legacy DynamoDB rows. Required fields and direction casing are enforced
 * at runtime by the validators/sanitizers below, so everything is optional
 * and `direction` is a plain string here.
 */
interface RawIntegrationBinding {
  integrationId?: string;
  integrationType?: string;
  operations?: string[];
  direction?: string;
}

interface RawDataStoreBinding {
  dataStoreId?: string;
  dataStoreType?: string;
  operations?: string[];
  direction?: string;
}

/** Merged create/update mutation input (config required only on create). */
interface ToolConfigMutationInput {
  toolId: string;
  config?: string | Record<string, unknown>;
  state?: string;
  categories?: string[];
  icon?: string;
  appId?: string;
  integrationBindings?: RawIntegrationBinding[];
  dataStoreBindings?: RawDataStoreBinding[];
  status?: string;
  statusReason?: string;
  tags?: unknown;
}

/** Minimal slice of the AppSync event needed for org/admin extraction. */
type OrgScopedEvent = { identity?: Record<string, unknown> };

/** AppSync event shape as dispatched to this resolver's handler. */
interface ToolConfigResolverEvent extends OrgScopedEvent {
  info: { fieldName: string };
  arguments: Record<string, unknown>;
}

interface ToolConfig {
  toolId: string;
  /**
   * Absent when the source metadata never stamped an orgId — PR-3 no
   * longer collapses this to "". See `orgUnknown`.
   */
  orgId?: string;
  /**
   * Set when `orgId` is absent because the source metadata never stamped
   * one. PR-3 fail-closed fix: a record flagged `orgUnknown` is never
   * treated as cross-org shared.
   */
  orgUnknown?: boolean;
  config: string | Record<string, unknown>;
  state: "active" | "inactive" | "maintenance" | "pending" | string;
  categories?: string[];
  integrationBindings?: RawIntegrationBinding[] | null;
  dataStoreBindings?: RawDataStoreBinding[] | null;
  createdAt?: string;
  updatedAt?: string;
  /** Raw Registry status (CIT-043 visibility filtering). */
  registryStatus?: string;
  /** AppSync caller identity who created this record (CIT-043 ownership). */
  createdBy?: string;
  /** Admin who approved/rejected this record. */
  decidedBy?: string;
  /** ISO timestamp of the approval/rejection decision. */
  decidedAt?: string;
  /** Reason supplied when this record was rejected. */
  statusReason?: string;
  /** User-supplied resource tags (CIT-042). */
  tags?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Binding validation
// ---------------------------------------------------------------------------

export function validateIntegrationBindings(
  bindings: RawIntegrationBinding[],
): void {
  for (const binding of bindings) {
    if (!binding.integrationId || typeof binding.integrationId !== "string") {
      throw new Error(
        'Validation error: integrationBinding missing required field "integrationId"',
      );
    }
    if (
      !binding.integrationType ||
      typeof binding.integrationType !== "string"
    ) {
      throw new Error(
        'Validation error: integrationBinding missing required field "integrationType"',
      );
    }
  }
}

export function validateDataStoreBindings(
  bindings: RawDataStoreBinding[],
): void {
  for (const binding of bindings) {
    if (!binding.dataStoreId || typeof binding.dataStoreId !== "string") {
      throw new Error(
        'Validation error: dataStoreBinding missing required field "dataStoreId"',
      );
    }
    if (!binding.dataStoreType || typeof binding.dataStoreType !== "string") {
      throw new Error(
        'Validation error: dataStoreBinding missing required field "dataStoreType"',
      );
    }
  }
}

/**
 * CIT-702 (decision 34441a33, option A): a tool configuration may carry at
 * most ONE external binding (an integration or a data store). The tool
 * circuit breaker (arbiter/governance/tool_breaker_logic.py,
 * resolve_breaker_target) resolves a tool to its first external binding only,
 * so a second binding would never be isolated and its failures would open the
 * breaker of the healthy first target. Counting rule matches the breaker: an
 * entry counts when it is an object with a non-empty integrationId or
 * dataStoreId.
 */
export const SINGLE_EXTERNAL_BINDING_RULE =
  "a tool configuration may have at most one external binding (one integration or one data store), because the circuit breaker gates a tool on its first binding only";

function countExternalBindings(
  integrationBindings: unknown,
  dataStoreBindings: unknown,
): number {
  const count = (list: unknown, idKey: string): number =>
    Array.isArray(list)
      ? list.filter(
          (b) =>
            b !== null &&
            typeof b === "object" &&
            !Array.isArray(b) &&
            Boolean((b as Record<string, unknown>)[idKey]),
        ).length
      : 0;
  return (
    count(integrationBindings, "integrationId") +
    count(dataStoreBindings, "dataStoreId")
  );
}

export function assertSingleExternalBinding(
  integrationBindings: unknown,
  dataStoreBindings: unknown,
): void {
  const total = countExternalBindings(integrationBindings, dataStoreBindings);
  if (total > 1) {
    throw new Error(
      `Validation error: ${SINGLE_EXTERNAL_BINDING_RULE}; got ${total}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Read-time binding sanitization
// ---------------------------------------------------------------------------

/**
 * Sanitises a list of bindings for GraphQL responses. Drops entries whose
 * required string fields are null/undefined/empty (which would otherwise
 * trip the "Cannot return null for non-nullable type 'String'" AppSync
 * error) and normalises `direction` to its uppercase form.
 *
 * Validators on the write paths prevent invalid bindings going forward, but
 * legacy rows that pre-date validation can still hold corrupt data. This
 * function is the read-time defence.
 *
 * Returns `null` if the input is falsy or no bindings survive the filter.
 */
export function sanitizeIntegrationBindings(
  bindings: unknown,
): IntegrationBinding[] | null {
  if (!Array.isArray(bindings) || bindings.length === 0) return null;
  const cleaned = bindings
    .filter(
      (b) =>
        b &&
        typeof b.integrationId === "string" &&
        b.integrationId.length > 0 &&
        typeof b.integrationType === "string" &&
        b.integrationType.length > 0,
    )
    .map((b) => ({
      ...b,
      direction: b.direction
        ? String(b.direction).toUpperCase()
        : "BIDIRECTIONAL",
    }));
  return cleaned.length > 0 ? cleaned : null;
}

export function sanitizeDataStoreBindings(
  bindings: unknown,
): DataStoreBinding[] | null {
  if (!Array.isArray(bindings) || bindings.length === 0) return null;
  const cleaned = bindings
    .filter(
      (b) =>
        b &&
        typeof b.dataStoreId === "string" &&
        b.dataStoreId.length > 0 &&
        typeof b.dataStoreType === "string" &&
        b.dataStoreType.length > 0,
    )
    .map((b) => ({
      ...b,
      direction: b.direction
        ? String(b.direction).toUpperCase()
        : "BIDIRECTIONAL",
    }));
  return cleaned.length > 0 ? cleaned : null;
}

// ---------------------------------------------------------------------------
// Handler (task 7.5)
// ---------------------------------------------------------------------------

export const handler = async (
  event: ToolConfigResolverEvent,
  context?: LambdaContextLike,
) => {
  console.log("Event:", JSON.stringify(summarizeAppSyncEvent(event)));

  const fieldName = event.info.fieldName;

  // Extract the AppSync caller's user id from the event identity. AppSync
  // `event.identity` shape varies by auth mode (Cognito sets `sub`, IAM sets
  // `username`, API key leaves it undefined). Mirror the fabricator pattern
  // (fabricator-request-resolver.ts) so we stay consistent across resolvers.
  const requestedBy = ((event.identity &&
    ("sub" in event.identity ? event.identity.sub : undefined)) ||
    (event.identity &&
      ("username" in event.identity ? event.identity.username : undefined)) ||
    "unknown") as string;

  try {
    const registryEnabled = isRegistryEnabled();

    // Role gate (staged enforcement: see utils/write-gate.ts). Runs before
    // the registry/legacy branch so both paths are covered.
    if (fieldName === "createToolConfig") {
      await assertWriteAllowed("tool", event, { action: "create" });
    } else if (fieldName === "updateToolConfig") {
      await assertWriteAllowed("tool", event, { action: "update" });
    } else if (fieldName === "deleteToolConfig") {
      await assertWriteAllowed("tool", event, { action: "delete" });
    }

    switch (fieldName) {
      case "listToolConfigs":
        return registryEnabled
          ? await listToolConfigsRegistry(event, context)
          : await listToolConfigs(event);

      case "getToolConfig":
        return registryEnabled
          ? await getToolConfigRegistry(event.arguments.toolId as string, event)
          : await getToolConfig(event.arguments.toolId as string, event);

      case "createToolConfig":
        return registryEnabled
          ? await createToolConfigRegistry(
              event.arguments.input as ToolConfigMutationInput,
              requestedBy,
              event,
            )
          : await createToolConfig(
              event.arguments.input as ToolConfigMutationInput,
              event,
            );

      case "updateToolConfig":
        return registryEnabled
          ? await updateToolConfigRegistry(
              event.arguments.input as ToolConfigMutationInput,
              requestedBy,
              event,
            )
          : await updateToolConfig(
              event.arguments.input as ToolConfigMutationInput,
              event,
            );

      case "deleteToolConfig":
        return registryEnabled
          ? await deleteToolConfigRegistry(
              event.arguments.toolId as string,
              event,
            )
          : await deleteToolConfig(event.arguments.toolId as string, event);

      case "listIntegrationOperations":
        return getOperations(event.arguments.integrationType as string);

      case "searchToolConfigs":
        return await searchToolConfigs(event.arguments.query as string, event);

      default:
        throw new Error(`Unknown field: ${fieldName}`);
    }
  } catch (error) {
    console.error("Error:", error);
    throw error;
  }
};

// ---------------------------------------------------------------------------
// Registry-backed implementations (tasks 7.2–7.4, 7.6)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Projection read helpers (CIT-244 PR3)
// ---------------------------------------------------------------------------

const cwClient = new CloudWatchClient({});

/** Projection version — must stay in sync with registry-sync.ts PROJECTION_VERSION. */
const PROJECTION_VERSION = 1;

/**
 * Best-effort: writes a projection row for the given tool after a registry
 * mutation so the list-from-projection path is immediately consistent.
 * Failures are logged and swallowed — the EventBridge → registry-sync path
 * is the durable write; this is an optimistic fast-path.
 */
async function writeToolProjectionRow(
  registryService: RegistryService,
  toolId: string,
  decisionOverlay?: {
    decidedBy?: string;
    decidedAt?: string;
    statusReason?: string;
  },
): Promise<void> {
  try {
    const record = await registryService.getResource("tool", toolId);
    if (!record) return;
    const meta = registryService.deserializeCustomMetadata<{
      categories?: string[];
      icon?: string;
      state?: string;
      integrationBindings?: unknown[];
      dataStoreBindings?: unknown[];
      appId?: string;
      orgId?: string;
      createdBy?: string;
      decidedBy?: string;
      decidedAt?: string;
      statusReason?: string;
      tags?: Record<string, string>;
    }>(record.customDescriptorContent ?? null, {
      categories: [],
      icon: "",
      state: "active",
      integrationBindings: undefined,
      dataStoreBindings: undefined,
      appId: undefined,
      orgId: undefined,
      createdBy: undefined,
      decidedBy: undefined,
      decidedAt: undefined,
      statusReason: undefined,
      tags: undefined,
    });
    const mapped = registryService.mapToToolConfig(record);
    const now = new Date().toISOString();
    await docClient.send(
      new PutCommand({
        TableName: TOOLS_CONFIG_TABLE,
        Item: {
          toolId: record.recordId,
          config: mapped.config,
          state: mapped.state,
          categories: mapped.categories || [],
          integrationBindings: meta.integrationBindings,
          dataStoreBindings: meta.dataStoreBindings,
          icon: meta.icon ?? "",
          appId: meta.appId,
          createdAt: record.createdAt?.toISOString() ?? now,
          updatedAt: record.updatedAt?.toISOString() ?? now,
          tags: meta.tags,
          citadelKind: "tool",
          projectionVersion: PROJECTION_VERSION,
          projectedAt: now,
          orgId: meta.orgId,
          createdBy: meta.createdBy,
          registryStatus: record.status,
          decidedBy: decisionOverlay?.decidedBy ?? meta.decidedBy,
          decidedAt: decisionOverlay?.decidedAt ?? meta.decidedAt,
          statusReason: decisionOverlay?.statusReason ?? meta.statusReason,
        },
      }),
    );
  } catch (err) {
    console.error(
      `writeToolProjectionRow: best-effort projection write for tool "${toolId}" failed:`,
      err,
    );
  }
}

/**
 * Extracts the config-payload `name` from a ToolConfig's config field.
 * Shared by both the projection and registry list paths for dedup.
 */
function extractToolName(c: ToolConfig): string | undefined {
  if (!c.config) return undefined;
  try {
    const parsed =
      typeof c.config === "string" ? JSON.parse(c.config) : c.config;
    const name = parsed?.name;
    return typeof name === "string" && name.length > 0 ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Emits a ListSource metric to CloudWatch for observability. Best-effort.
 */
function emitToolListSourceMetric(
  source: "projection" | "registry",
  count: number,
): void {
  cwClient
    .send(
      new PutMetricDataCommand({
        Namespace: "Citadel/Resolvers",
        MetricData: [
          {
            MetricName: "ListSource",
            Dimensions: [
              { Name: "Kind", Value: "tool" },
              { Name: "Source", Value: source },
            ],
            Value: count,
            Unit: "Count",
            Timestamp: new Date(),
          },
        ],
      }),
    )
    .catch((err) => {
      console.error(
        "emitToolListSourceMetric: best-effort metric failed:",
        err,
      );
    });
  console.info(
    JSON.stringify({ msg: "list_source", kind: "tool", source, count }),
  );
}

/**
 * Emits a DecisionFallback metric when a legacy row requires a per-item
 * GetItem to fetch decision metadata (the slow path). Best-effort.
 */
function emitDecisionFallbackMetric(count: number): void {
  if (count === 0) return;
  cwClient
    .send(
      new PutMetricDataCommand({
        Namespace: "Citadel/Resolvers",
        MetricData: [
          {
            MetricName: "DecisionFallback",
            Dimensions: [{ Name: "Kind", Value: "tool" }],
            Value: count,
            Unit: "Count",
            Timestamp: new Date(),
          },
        ],
      }),
    )
    .catch((err) => {
      console.error(
        "emitDecisionFallbackMetric: best-effort metric failed:",
        err,
      );
    });
  console.info(
    JSON.stringify({ msg: "decision_fallback", kind: "tool", count }),
  );
}

/**
 * Scans the tools cache table for projection rows (attribute_exists(projectionVersion)
 * AND citadelKind = 'tool'), applies org + visibility filters, and maps
 * to the ToolConfig API shape. Returns an empty array when no projection
 * rows exist.
 */
async function listToolConfigsFromProjection(
  callerOrgId: string | null,
  admin: boolean,
  viewer: {
    isAdmin: boolean;
    roles: string[];
    orgId: string | null;
    userId: string | null;
  },
): Promise<ToolConfig[]> {
  try {
    const result = await docClient.send(
      new ScanCommand({
        TableName: TOOLS_CONFIG_TABLE,
        FilterExpression: "attribute_exists(#pv) AND #ck = :ck",
        ExpressionAttributeNames: {
          "#pv": "projectionVersion",
          "#ck": "citadelKind",
        },
        ExpressionAttributeValues: {
          ":ck": "tool",
        },
      }),
    );
    const items = result.Items || [];
    if (items.length === 0) return [];

    const configs: ToolConfig[] = items.map((item) => ({
      toolId: item.toolId,
      orgId: typeof item.orgId === "string" ? item.orgId : undefined,
      ...(typeof item.orgId === "string" ? {} : { orgUnknown: true }),
      config:
        typeof item.config === "string"
          ? item.config
          : JSON.stringify(item.config ?? {}),
      state: item.state || "active",
      categories: item.categories || [],
      integrationBindings: sanitizeIntegrationBindings(
        item.integrationBindings,
      ),
      dataStoreBindings: sanitizeDataStoreBindings(item.dataStoreBindings),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      registryStatus:
        typeof item.registryStatus === "string"
          ? item.registryStatus
          : undefined,
      createdBy:
        typeof item.createdBy === "string" ? item.createdBy : undefined,
      decidedBy:
        typeof item.decidedBy === "string" ? item.decidedBy : undefined,
      decidedAt:
        typeof item.decidedAt === "string" ? item.decidedAt : undefined,
      statusReason:
        typeof item.statusReason === "string" ? item.statusReason : undefined,
      tags: item.tags ?? undefined,
    }));

    return configs.filter((t) => {
      if (!admin && t.orgId !== callerOrgId) return false;
      return isRecordVisible(viewer, {
        status: t.registryStatus ?? undefined,
        orgId: t.orgId,
        createdBy: t.createdBy,
      });
    });
  } catch (err) {
    console.error(
      "listToolConfigsFromProjection: scan failed, will fall back to registry:",
      err,
    );
    return [];
  }
}

/**
 * Dual-source list: fetches tool configs from both Registry and DynamoDB,
 * merges them with Registry records taking precedence on duplicate toolIds.
 *
 * Results are filtered to the caller's organization unless the caller is a
 * group admin (`cognito:groups` includes `admin`), in which case the full
 * list (across all orgs) is returned. A non-admin caller without an orgId receives an empty list
 * with a warning.
 */
export async function listToolConfigsRegistry(
  event?: OrgScopedEvent,
  context?: LambdaContextLike,
): Promise<ToolConfig[]> {
  const callerOrgId =
    event !== undefined ? await extractOrgFromEvent(event) : null;
  const admin = event !== undefined ? isAdminFromEvent(event) : false;

  if (!admin && !callerOrgId) {
    console.warn(
      "listToolConfigsRegistry: no caller orgId and not admin; returning empty list",
    );
    return [];
  }

  const viewer =
    event !== undefined
      ? await viewerFromEvent(event)
      : { isAdmin: false, roles: [], orgId: null, userId: null };

  // ─── Projection read path (CIT-244) ────────────────────────────────────
  if (isListFromProjection()) {
    const projectionConfigs = await listToolConfigsFromProjection(
      callerOrgId,
      admin,
      viewer,
    );
    if (projectionConfigs.length > 0) {
      // Merge genuinely-legacy rows (no registryRecordId / not in projection)
      const allDynamoConfigs = await listToolConfigs();
      const dynamoConfigs = allDynamoConfigs.filter((t) => {
        if (!admin && t.orgId !== callerOrgId) return false;
        return isRecordVisible(viewer, {
          status: t.registryStatus,
          orgId: t.orgId,
          createdBy: t.createdBy,
        });
      });

      const projectionNames = new Set(
        projectionConfigs
          .map(extractToolName)
          .filter((n): n is string => typeof n === "string" && n.length > 0),
      );
      const legacyOnly = dynamoConfigs.filter((c) => {
        const n = extractToolName(c);
        return !n || !projectionNames.has(n);
      });

      // Projection rows already carry decision fields (decidedBy, decidedAt,
      // statusReason) — written by registry-sync and writeToolProjectionRow.
      // Only legacy rows that lack projected decision data need the per-item
      // GetItem fallback via enrichWithDecision (CIT-263).
      const enrichedLegacy =
        legacyOnly.length > 0
          ? await Promise.all(legacyOnly.map(enrichWithDecision))
          : [];
      emitDecisionFallbackMetric(legacyOnly.length);

      const result = [...projectionConfigs, ...enrichedLegacy];
      auditCrossOrg(
        event,
        "tool-config-resolver#listToolConfigsRegistry",
        "read",
        () => result.map((t) => t.orgId),
      );
      emitToolListSourceMetric("projection", result.length);
      return result;
    }
    // Projection returned 0 rows → fall through to registry path
  }

  // ─── Registry N+1 read path (original) ─────────────────────────────────
  const registryService = getRegistryService();
  const budgetOptions = budgetOptionsFrom(context);
  const registryRecords = budgetOptions
    ? await registryService.listResources("tool", budgetOptions)
    : await registryService.listResources("tool");
  const allRegistryConfigs = registryRecords.map((record) =>
    registryService.mapToToolConfig(record),
  );
  const registryConfigs = allRegistryConfigs.filter((t) => {
    if (!admin && t.orgId !== callerOrgId) return false;
    return isRecordVisible(viewer, {
      status: t.registryStatus ?? undefined,
      orgId: t.orgId,
      createdBy: t.createdBy,
    });
  });

  const allDynamoConfigs = await listToolConfigs();
  const dynamoConfigs = allDynamoConfigs.filter((t) => {
    if (!admin && t.orgId !== callerOrgId) return false;
    return isRecordVisible(viewer, {
      status: t.registryStatus,
      orgId: t.orgId,
      createdBy: t.createdBy,
    });
  });

  // Registry wins on duplicates. Post-420d0ae, registryConfigs[].toolId is a
  // 12-char recordId while dynamoConfigs[].toolId is still the legacy name.
  // Dedupe by the `name` field inside the config payload — the stable human
  // identifier shared by both representations. Guard against unparseable/
  // missing names.
  const registryNames = new Set(
    registryConfigs
      .map(extractToolName)
      .filter((n): n is string => typeof n === "string" && n.length > 0),
  );
  const legacyOnly = dynamoConfigs.filter((c) => {
    const n = extractToolName(c);
    return !n || !registryNames.has(n);
  });

  const mergedResult = await Promise.all(
    [...registryConfigs, ...legacyOnly].map(enrichWithDecision),
  );
  auditCrossOrg(
    event,
    "tool-config-resolver#listToolConfigsRegistry",
    "read",
    () => mergedResult.map((t) => t.orgId),
  );
  emitToolListSourceMetric("registry", mergedResult.length);
  return mergedResult;
}

/**
 * Registry-first get: checks Registry for the tool, falls back to DynamoDB
 * if not found. Returns null when neither source has the record.
 *
 * Cross-org access is reported as not-found (404-style, not 403) so we
 * don't leak existence across tenants. Admins bypass the org check.
 *
 * Fail-closed (finding ce470ab0): a record with NO orgId in its metadata is
 * now ALSO treated as not-found for non-admins, not just a mismatched one.
 * The previous `mapped.orgId && mapped.orgId !== callerOrgId` guard was
 * false whenever `mapped.orgId` was falsy (absent/empty), so an org-less
 * record — legacy data, or a record whose customMetadata never got an
 * orgId — was handed to every authenticated non-admin caller regardless of
 * their own org.
 */
export async function getToolConfigRegistry(
  toolId: string,
  event?: OrgScopedEvent,
): Promise<ToolConfig | null> {
  const registryService = getRegistryService();
  const callerOrgId =
    event !== undefined ? await extractOrgFromEvent(event) : null;
  const admin = event !== undefined ? isAdminFromEvent(event) : false;

  const record = await registryService.getResource("tool", toolId);
  if (record) {
    const mapped = registryService.mapToToolConfig(record);
    if (!admin && (!mapped.orgId || mapped.orgId !== callerOrgId)) {
      return null;
    }
    // CIT-738: a by-id read follows the visibility rule too, so existence of
    // a DRAFT or PENDING_APPROVAL record does not leak either.
    if (
      event !== undefined &&
      !(await callerMayReadRecordById(event, {
        status: mapped.registryStatus ?? undefined,
        orgId: mapped.orgId,
        createdBy: mapped.createdBy,
      }))
    ) {
      return null;
    }
    auditCrossOrg(
      event,
      "tool-config-resolver#getToolConfigRegistry",
      "read",
      mapped.orgId,
    );
    return enrichWithDecision(mapped);
  }
  // Fallback to DynamoDB for legacy records
  const legacy = await getToolConfig(toolId);
  if (!legacy) return null;
  if (!admin && (!legacy.orgId || legacy.orgId !== callerOrgId)) {
    return null;
  }
  if (
    event !== undefined &&
    !(await callerMayReadRecordById(event, {
      status: legacy.registryStatus ?? undefined,
      orgId: legacy.orgId,
      createdBy: legacy.createdBy,
    }))
  ) {
    return null;
  }
  auditCrossOrg(
    event,
    "tool-config-resolver#getToolConfigRegistry",
    "read",
    legacy.orgId,
  );
  return legacy;
}

/**
 * Registry-backed create: validates bindings, serializes custom metadata,
 * and creates a Registry resource. Returns the mapped ToolConfig.
 *
 * `userId` is forwarded from the AppSync handler and stored as `createdBy`
 * inside customMetadata so we retain caller attribution on the Registry
 * record. Defaults to `'unknown'` so other callers (e.g. internal scripts)
 * still work unchanged.
 */
export async function createToolConfigRegistry(
  input: ToolConfigMutationInput,
  userId: string = "unknown",
  event?: OrgScopedEvent,
): Promise<ToolConfig> {
  // Validate bindings before Registry write
  if (input.integrationBindings && Array.isArray(input.integrationBindings)) {
    validateIntegrationBindings(input.integrationBindings);
  }
  if (input.dataStoreBindings && Array.isArray(input.dataStoreBindings)) {
    validateDataStoreBindings(input.dataStoreBindings);
  }
  assertSingleExternalBinding(
    input.integrationBindings,
    input.dataStoreBindings,
  );

  const registryService = getRegistryService();

  const orgId = await extractOrgFromEvent(event);
  if (!orgId) {
    throw new Error("Cannot determine caller organization");
  }

  // CIT-295/H17: verify binding ownership BEFORE any Registry write.
  if (input.integrationBindings && Array.isArray(input.integrationBindings)) {
    await assertIntegrationBindingOwnership(
      input.integrationBindings
        .map((b) => b.integrationId)
        .filter((id): id is string => !!id),
      orgId,
    );
  }
  if (input.dataStoreBindings && Array.isArray(input.dataStoreBindings)) {
    await assertDataStoreBindingOwnership(
      input.dataStoreBindings
        .map((b) => b.dataStoreId)
        .filter((id): id is string => !!id),
      orgId,
    );
  }

  // CIT-042 tag-policy enforcement: validate tags BEFORE the registry write.
  const normalisedTags =
    input.tags !== undefined ? normaliseTags(input.tags) : undefined;
  if (normalisedTags !== undefined) {
    await enforceTagPolicy({
      orgId,
      tags: normalisedTags,
      action: "createTool",
      subjectId: input.toolId,
    });
  }

  const config =
    typeof input.config === "string"
      ? input.config
      : JSON.stringify(input.config);
  const parsedConfig =
    typeof input.config === "string" ? JSON.parse(input.config) : input.config;

  const customMetadata = registryService.serializeCustomMetadata({
    citadelKind: "tool" as const,
    categories: input.categories || [],
    icon: input.icon || "",
    state: input.state || "active",
    integrationBindings: input.integrationBindings || undefined,
    dataStoreBindings: input.dataStoreBindings || undefined,
    appId: input.appId || undefined,
    config,
    createdBy: userId,
    orgId,
    ...(normalisedTags !== undefined ? { tags: normalisedTags } : {}),
  } as ToolCustomMetadata);

  const record = await registryService.createResource("tool", input.toolId, {
    name: parsedConfig.name || input.toolId,
    description: parsedConfig.description ?? "", // plain human-readable (was full JSON)
    customMetadata,
  });

  // If an initial state is provided, update the status accordingly. A newly
  // created record always starts DRAFT; requesting 'inactive' here throws
  // (via toRegistryStatus, decision 3d5843e9/finding 462c17ad) — a
  // just-created record cannot be "deactivated". The only non-activation
  // initial state that reaches the registry is 'maintenance' (deprecate
  // intent -> DEPRECATED).
  if (input.state) {
    const registryStatus = registryService.toRegistryStatus(input.state);
    // DRAFT -> APPROVED is rejected by the registry directly; the sanctioned
    // path for activation is SubmitRegistryRecordForApproval (finding
    // adde5b79).
    //
    // Every call from here on uses record.recordId, NOT input.toolId: the
    // registry assigns the recordId (createResource parses it from the ARN),
    // so input.toolId is only a client hint. Using it would let a caller who
    // supplies another tenant's recordId submit, deprecate, read or
    // re-project THAT record instead of the one just created.
    if (registryStatus === RegistryRecordStatusValues.APPROVED) {
      await registryService.submitForApproval(record.recordId);
    } else {
      // record.status (DRAFT for a fresh record) routes this through the
      // validated-transition gate, as the update path does.
      await registryService.updateResourceStatus(
        "tool",
        record.recordId,
        registryStatus,
        undefined,
        record.status,
      );
    }
    // Re-fetch so the returned state reflects the post-transition record
    // rather than the stale DRAFT snapshot from createResource above. Matches
    // the fix in agent-config-resolver (0715f73).
    const refreshed = await registryService.getResource(
      "tool",
      record.recordId,
    );
    // Write projection row (CIT-244)
    await writeToolProjectionRow(registryService, record.recordId);
    return registryService.mapToToolConfig(refreshed ?? record);
  }

  // Write projection row (CIT-244)
  await writeToolProjectionRow(registryService, record.recordId);
  return registryService.mapToToolConfig(record);
}

/**
 * Registry-backed update: validates bindings, updates the Registry resource
 * with new metadata. If state is being changed, also updates the Registry
 * status via toRegistryStatus. Returns the mapped ToolConfig.
 *
 * `userId` is forwarded from the AppSync handler. Legacy records without a
 * prior `createdBy` get the current caller's id on first edit; existing
 * values are preserved so we never clobber a known creator.
 */
export async function updateToolConfigRegistry(
  input: ToolConfigMutationInput,
  userId: string = "unknown",
  event?: OrgScopedEvent,
): Promise<ToolConfig> {
  // Validate bindings before Registry write
  if (input.integrationBindings && Array.isArray(input.integrationBindings)) {
    validateIntegrationBindings(input.integrationBindings);
  }
  if (input.dataStoreBindings && Array.isArray(input.dataStoreBindings)) {
    validateDataStoreBindings(input.dataStoreBindings);
  }

  const registryService = getRegistryService();

  // Fetch existing record to merge with
  const existing = await registryService.getResource("tool", input.toolId);
  if (!existing) {
    throw new Error(`Tool config not found: ${input.toolId}`);
  }

  // Decision 3d5843e9 (supersedes a3fb5542; finding 462c17ad): the AWS
  // registry rejects DRAFT as an UpdateRegistryRecordStatus target, so the
  // Catalog Deactivate action ('inactive') can no longer be honoured for a
  // registry-backed record. Fail with a structured, actionable error BEFORE
  // any registry call. The deprecate intent is expressed via
  // `state: "maintenance"` — the one ToolState enum value not already
  // claimed by active/inactive and not sent by any current frontend write
  // path — and is routed through the same validated REGISTRY_TRANSITIONS
  // gate used for every other transition.
  if (input.state === "inactive") {
    throw new Error(
      "ValidationError: Deactivation is not supported for registry records; use Deprecate (irreversible)",
    );
  }

  const existingMeta = registryService.deserializeCustomMetadata<{
    categories: string[];
    icon: string;
    state: string;
    integrationBindings?: IntegrationBinding[];
    dataStoreBindings?: DataStoreBinding[];
    appId?: string;
    config?: string;
    createdBy?: string;
    orgId?: string;
    decidedBy?: string;
    decidedAt?: string;
    statusReason?: string;
    tags?: Record<string, string>;
  }>(existing.customDescriptorContent ?? null, {
    categories: [],
    icon: "",
    state: "active",
    integrationBindings: undefined,
    dataStoreBindings: undefined,
    appId: undefined,
    config: undefined,
    createdBy: undefined,
    orgId: undefined,
    decidedBy: undefined,
    decidedAt: undefined,
    statusReason: undefined,
    tags: undefined,
  });

  // Org scoping (finding 13065e38): reconcile the record's orgId against
  // the caller BEFORE any Registry write. Mirrors datastore-resolver.ts's
  // updateDataStore gate (finding ca76d041) — fetch-then-verify via the
  // shared assertRowOrg helper, admin bypass included, fail closed on a
  // missing/unresolvable org on either side.
  await assertRowOrg({ orgId: existingMeta.orgId }, event, "write");

  // CIT-767: a write by id follows the by-id read rule (CIT-738) for a DRAFT.
  // Only the creator or an admin may change another user's DRAFT; anyone else
  // gets the text of a missing record, so existence does not leak and nothing
  // is written. A record that is not DRAFT is unchanged.
  if (
    event !== undefined &&
    existing.status === "DRAFT" &&
    !(await callerMayReadRecordById(event, {
      status: existing.status,
      orgId: existingMeta.orgId,
      createdBy: existingMeta.createdBy,
      orgUnknown: existingMeta.orgId === undefined,
    }))
  ) {
    throw new Error(`Tool config not found: ${input.toolId}`);
  }

  // CIT-702: the bindings the record will carry after this update (input
  // wins per field, as in the merge below) must hold at most one external
  // binding. An update that does not touch bindings is not checked, so an
  // existing multi-binding tool can still be deactivated or retagged.
  if (
    input.integrationBindings !== undefined ||
    input.dataStoreBindings !== undefined
  ) {
    assertSingleExternalBinding(
      input.integrationBindings !== undefined
        ? input.integrationBindings
        : existingMeta.integrationBindings,
      input.dataStoreBindings !== undefined
        ? input.dataStoreBindings
        : existingMeta.dataStoreBindings,
    );
  }

  // Preserve existing orgId; fall back to caller for legacy records.
  // Never derive orgId from input — that field is backend-owned.
  const preservedOrgId =
    existingMeta.orgId ??
    (event !== undefined
      ? ((await extractOrgFromEvent(event)) ?? undefined)
      : undefined);

  // CIT-042 tag-policy enforcement: validate tags ONLY when input.tags is
  // present (decision ad393b11). Update without tags → skip enforcement.
  if (input.tags !== undefined && preservedOrgId) {
    await enforceTagPolicy({
      orgId: preservedOrgId,
      tags: normaliseTags(input.tags),
      action: "updateTool",
      subjectId: input.toolId,
    });
  }

  // CIT-295/H17: verify binding ownership BEFORE any Registry write.
  if (preservedOrgId) {
    if (input.integrationBindings && Array.isArray(input.integrationBindings)) {
      await assertIntegrationBindingOwnership(
        input.integrationBindings
          .map((b) => b.integrationId)
          .filter((id): id is string => !!id),
        preservedOrgId,
      );
    }
    if (input.dataStoreBindings && Array.isArray(input.dataStoreBindings)) {
      await assertDataStoreBindingOwnership(
        input.dataStoreBindings
          .map((b) => b.dataStoreId)
          .filter((id): id is string => !!id),
        preservedOrgId,
      );
    }
  }

  // ─── Decision path: input.status = APPROVED | REJECTED ──────
  // Mirrors updateApp in registry-agent-record-resolver.ts verbatim.
  const currentStatus = existing.status ?? "DRAFT";
  const isStatusChange =
    input.status !== undefined && input.status !== currentStatus;

  if (isStatusChange && DECISION_STATUSES.has(input.status!)) {
    // Admin gate (caller needs the raw event, so this stays in the resolver)
    if (!isAdminFromEvent(event!)) {
      throw new Error(
        `UnauthorizedError: admin role required to ${input.status === "APPROVED" ? "approve" : "reject"} tool ${input.toolId}`,
      );
    }

    const decidedBy = getUserId(
      event!.identity as Parameters<typeof getUserId>[0],
    );

    // Governance-ledger audit row (scope 'registry-approval', CIT-698). The
    // registry transition below is not a DynamoDB write, so it cannot share a
    // transaction with the ledger row: a PENDING row is written BEFORE it
    // (decideRecord's beforeApply hook, after the transition has been
    // validated) and a completed row after it (utils/pending-audit.ts).
    // FAIL-CLOSED: when the pending row cannot be written (LedgerWriteError)
    // the transition is not attempted. The tenant is the tool record's own org
    // (never client input); a blank org is refused by the writer before any
    // write.
    const decisionAudit = {
      scope: "registry-approval",
      decision: input.status === "APPROVED" ? "permit" : "deny",
      requestingAgent: "registry-approval",
      targetAgent: input.toolId,
      orgId: preservedOrgId ?? "",
      decidedBy,
      workflowId: `AUDIT#registry-approval#tool#${input.toolId}`,
    } as const;
    let pendingAudit: PendingAudit | undefined;

    // Shared status-only helper — lifecycle validation, rejection-reason
    // check, and updateResourceStatus are all handled inside.
    const result = await decideRecord(registryService, {
      recordType: "tool",
      recordId: input.toolId,
      decision: input.status! as "APPROVED" | "REJECTED",
      reason: input.statusReason,
      decidedBy,
      expectedStatus: currentStatus,
      beforeApply: async () => {
        pendingAudit = await beginPendingAudit({
          ...decisionAudit,
          reason:
            `Tool ${input.toolId} ${input.status} by ${decidedBy}` +
            (input.statusReason ? `: ${input.statusReason}` : ""),
        });
      },
    });

    // Persist decision metadata to DynamoDB (approval-cache pattern). This
    // is a side record keyed by toolId — the same table legacy tool configs
    // use — so getToolConfig/listToolConfigs can merge it at read time.
    try {
      await docClient.send(
        new PutCommand({
          TableName: TOOLS_CONFIG_TABLE,
          Item: {
            toolId: `decision#${input.toolId}`,
            decidedBy: result.decidedBy,
            decidedAt: result.decidedAt,
            statusReason: result.statusReason || undefined,
            status: input.status,
          },
        }),
      );
    } catch (err) {
      console.error("Failed to persist tool decision metadata", err);
    }

    // Write projection row so the list-from-projection path has immediate
    // decision data (CIT-244).
    await writeToolProjectionRow(registryService, input.toolId, {
      decidedBy: result.decidedBy,
      decidedAt: result.decidedAt,
      statusReason: result.statusReason || undefined,
    });

    // The completed ledger row, after the registry transition and the decision
    // metadata/projection above. It never throws: the transition has been
    // applied and the pending row written before it already names it, so a
    // failed write is logged, counted (LedgerWriteError metric) and the
    // decision stands.
    await completePendingAudit(pendingAudit!, {
      ...decisionAudit,
      reason:
        `Tool ${input.toolId} ${input.status} by ${decidedBy}` +
        (result.statusReason ? `: ${result.statusReason}` : ""),
    });

    // Re-fetch for consistent return
    const refreshed = await registryService.getResource("tool", input.toolId);
    const mapped = registryService.mapToToolConfig(refreshed ?? result.record);
    // Overlay decision fields from the DDB write above (the registry record's
    // customMetadata was NOT updated, so mapToToolConfig won't have them).
    mapped.decidedBy = result.decidedBy;
    mapped.decidedAt = result.decidedAt;
    if (result.statusReason) mapped.statusReason = result.statusReason;
    return mapped;
  }

  // Submit path: DRAFT -> PENDING_APPROVAL when input.status is
  // PENDING_APPROVAL (mirrors updateApp's submit special-case).
  //
  // Two sub-cases:
  //   A) Status-only (no content fields) — just submit, no content write.
  //   B) Content + submit — write content first so the submitted record
  //      carries the new content, then submit. Writing after submit would
  //      trigger the registry's content-edit demotion (PENDING_APPROVAL →
  //      DRAFT), defeating the purpose.
  if (
    isStatusChange &&
    currentStatus === "DRAFT" &&
    input.status === "PENDING_APPROVAL"
  ) {
    const hasContentFields =
      input.config !== undefined ||
      input.categories !== undefined ||
      input.icon !== undefined ||
      input.appId !== undefined ||
      input.integrationBindings !== undefined ||
      input.dataStoreBindings !== undefined ||
      input.tags !== undefined;

    if (hasContentFields) {
      // Write content BEFORE submit so the submitted snapshot is what gets
      // reviewed. Re-use the merge logic below but inline to keep the early-
      // return structure.
      const existingConfig = existingMeta.config ?? existing.description ?? "";
      const mergedConfig = input.config
        ? typeof input.config === "string"
          ? input.config
          : JSON.stringify(input.config)
        : existingConfig;
      let parsedMerged: Record<string, unknown> = {};
      if (mergedConfig && typeof mergedConfig === "string") {
        try {
          parsedMerged = JSON.parse(mergedConfig);
        } catch {
          parsedMerged = {};
        }
      } else if (mergedConfig && typeof mergedConfig === "object") {
        parsedMerged = mergedConfig;
      }
      const mergedBindingsInt =
        input.integrationBindings !== undefined
          ? input.integrationBindings
          : existingMeta.integrationBindings;
      const mergedBindingsDs =
        input.dataStoreBindings !== undefined
          ? input.dataStoreBindings
          : existingMeta.dataStoreBindings;
      const mergedMeta = registryService.serializeCustomMetadata({
        // Server-stamped kind, re-written on every update: this rebuild keeps
        // only the fields named here, so a stamp left out is a stamp lost (and
        // a caller-supplied appId would then make the tool read as an app).
        citadelKind: "tool" as const,
        categories:
          input.categories !== undefined
            ? input.categories
            : existingMeta.categories,
        icon: input.icon !== undefined ? input.icon : existingMeta.icon,
        state: existingMeta.state,
        integrationBindings: mergedBindingsInt || undefined,
        dataStoreBindings: mergedBindingsDs || undefined,
        appId: input.appId !== undefined ? input.appId : existingMeta.appId,
        config: mergedConfig,
        createdBy: existingMeta.createdBy ?? userId,
        orgId: preservedOrgId,
        tags:
          input.tags !== undefined
            ? normaliseTags(input.tags)
            : existingMeta.tags,
      } as ToolCustomMetadata);

      await registryService.updateResource("tool", input.toolId, {
        name: (parsedMerged.name as string | undefined) || existing.name,
        ...(parsedMerged.description != null
          ? { description: parsedMerged.description as string }
          : existing.description
            ? { description: existing.description }
            : {}),
        customMetadata: mergedMeta,
      });
    }

    await registryService.submitForApproval(input.toolId);
    const refreshed = await registryService.getResource("tool", input.toolId);
    return registryService.mapToToolConfig(
      refreshed ?? { ...existing, status: "PENDING_APPROVAL" },
    );
  }

  // Merge config. Source of truth for the "existing" config is
  // customMetadata.config (new contract), with a fallback to
  // existing.description for legacy records written before this change.
  const existingConfig = existingMeta.config ?? existing.description ?? "";
  const newConfig = input.config
    ? typeof input.config === "string"
      ? input.config
      : JSON.stringify(input.config)
    : existingConfig;

  // Defensive parse: legacy records may carry free-text in description
  // rather than JSON. State-only toggles must not crash on malformed data.
  let parsedNewConfig: Record<string, unknown> = {};
  if (newConfig && typeof newConfig === "string") {
    try {
      parsedNewConfig = JSON.parse(newConfig);
    } catch {
      parsedNewConfig = {};
    }
  } else if (newConfig && typeof newConfig === "object") {
    parsedNewConfig = newConfig;
  }

  // Merge bindings — only overwrite if provided in input
  const integrationBindings =
    input.integrationBindings !== undefined
      ? input.integrationBindings
      : existingMeta.integrationBindings;
  const dataStoreBindings =
    input.dataStoreBindings !== undefined
      ? input.dataStoreBindings
      : existingMeta.dataStoreBindings;

  // Merge custom metadata
  const updatedMeta = registryService.serializeCustomMetadata({
    // Server-stamped kind, re-written on every update (see mergedMeta above).
    citadelKind: "tool" as const,
    categories:
      input.categories !== undefined
        ? input.categories
        : existingMeta.categories,
    icon: input.icon !== undefined ? input.icon : existingMeta.icon,
    state: input.state || existingMeta.state,
    integrationBindings: integrationBindings || undefined,
    dataStoreBindings: dataStoreBindings || undefined,
    appId: input.appId !== undefined ? input.appId : existingMeta.appId,
    config: newConfig,
    createdBy: existingMeta.createdBy ?? userId,
    orgId: preservedOrgId,
    tags:
      input.tags !== undefined ? normaliseTags(input.tags) : existingMeta.tags,
  } as ToolCustomMetadata);

  // If state is being changed, update the Registry status BEFORE writing
  // metadata (finding adde5b79 ordering requirement): if the transition
  // fails, updateResource (metadata) never runs, so a failed activation
  // leaves no partial metadata drift. The condition compares against the
  // actual Registry status — gating on metadata is unreliable because
  // customMetadata.state can drift out of sync with record.status (e.g.
  // when deserializeCustomMetadata falls back to its 'active' default for
  // records missing the field). The user-facing state is derived from
  // record.status via toInternalState, so that's what must change for the
  // toggle to actually take effect.
  const desiredRegistryStatus = input.state
    ? registryService.toRegistryStatus(input.state)
    : undefined;
  if (
    input.state &&
    desiredRegistryStatus &&
    desiredRegistryStatus !== existing.status
  ) {
    // Activation (-> APPROVED) must go through SubmitRegistryRecordForApproval,
    // never a direct UpdateRegistryRecordStatus(APPROVED) — the AWS registry
    // rejects DRAFT -> APPROVED (finding adde5b79). Decision 3d5843e9
    // (finding 462c17ad): the REJECTED -> DRAFT resubmit step added in #182
    // is removed — UpdateRegistryRecordStatus rejects DRAFT as a target
    // outright, so that step always failed at the registry call. Fail
    // closed with a structured error instead. Every other transition (e.g.
    // -> DEPRECATED) is unaffected.
    if (desiredRegistryStatus === RegistryRecordStatusValues.APPROVED) {
      if (existing.status === RegistryRecordStatusValues.REJECTED) {
        throw new Error(
          "ValidationError: Rejected records cannot be resubmitted; create a new record",
        );
      }
      // CIT-238: Never silently submit for review when the caller asked to
      // activate. The state:'active' toggle only makes sense for APPROVED
      // records (where desiredRegistryStatus === existing.status, so the
      // outer guard prevents entry). DRAFT and PENDING_APPROVAL callers
      // must use the explicit status field (input.status =
      // "PENDING_APPROVAL") to submit for review — that path is handled
      // above. Any other status reaching here is invalid.
      const allowed =
        existing.status === "DRAFT"
          ? ["PENDING_APPROVAL (submit for review)", "DEPRECATED"]
          : (REGISTRY_TRANSITIONS.transitions[existing.status] ?? []);
      throw new Error(
        `ValidationError: Tool is in ${existing.status}; ` +
          (existing.status === "DRAFT"
            ? "submit it for review first"
            : `active/maintenance toggle is only allowed when registryStatus is APPROVED. ` +
              `Valid transitions from ${existing.status}: ${Array.isArray(allowed) ? allowed.join(", ") : String(allowed) || "none"}`),
      );
    } else {
      // Route through the validated-transition gate: pass existing.status as
      // currentStatus so registry-service.updateResourceStatus enforces
      // REGISTRY_TRANSITIONS (decision 3d5843e9) instead of silently
      // coercing an unvalidated transition. The only non-APPROVED target
      // reachable here is DEPRECATED (deprecate intent, state:"maintenance"
      // — see toRegistryStatus); 'inactive' is rejected above before this
      // block is ever reached.
      await registryService.updateResourceStatus(
        "tool",
        input.toolId,
        desiredRegistryStatus,
        undefined,
        existing.status,
      );
    }

    const record = await registryService.updateResource("tool", input.toolId, {
      name: (parsedNewConfig.name as string | undefined) || existing.name,
      // Omit description when not supplied — the registry rejects an empty
      // optionalValue (length < 1), and omitting the wrapper leaves the
      // existing description unchanged (see registry-service.updateResource).
      ...(parsedNewConfig.description != null
        ? { description: parsedNewConfig.description as string }
        : {}),
      customMetadata: updatedMeta,
    });
    // Re-fetch so the returned state reflects the post-transition record
    // rather than the stale snapshot from updateResource above. Matches the
    // fix in agent-config-resolver (0715f73).
    const refreshed = await registryService.getResource("tool", input.toolId);
    // Write projection row (CIT-244)
    await writeToolProjectionRow(registryService, input.toolId);
    return registryService.mapToToolConfig(refreshed ?? record);
  }

  const record = await registryService.updateResource("tool", input.toolId, {
    name: (parsedNewConfig.name as string | undefined) || existing.name,
    // Omit description when not supplied — the registry rejects an empty
    // optionalValue (length < 1), and omitting the wrapper leaves the
    // existing description unchanged (see registry-service.updateResource).
    ...(parsedNewConfig.description != null
      ? { description: parsedNewConfig.description as string }
      : {}),
    customMetadata: updatedMeta,
  });

  // updateResource now returns the settled status (decision b9910580): GA
  // demotes APPROVED/REJECTED -> DRAFT on any content edit. Surface this
  // loss via a log line rather than hiding it or auto-resubmitting — the
  // GraphQL ToolConfig type has no message/warnings field to carry it, so
  // registryStatus (already returned below) is the client-visible signal.
  // Compared against the raw string values (not the RegistryRecordStatusValues
  // import) so this check degrades gracefully in tests that stub the module
  // without the enum.
  if (
    (existing.status === "APPROVED" || existing.status === "REJECTED") &&
    record.status === "DRAFT"
  ) {
    console.info(
      "approval invalidated by content edit",
      JSON.stringify({
        toolId: input.toolId,
        from: existing.status,
        to: record.status,
      }),
    );
  }

  // Write projection row (CIT-244)
  await writeToolProjectionRow(registryService, input.toolId);
  return registryService.mapToToolConfig(record);
}

/**
 * Registry-backed delete: deletes the resource from the Registry.
 * Returns success/failure object matching the existing shape.
 */
export async function deleteToolConfigRegistry(
  toolId: string,
  event?: OrgScopedEvent,
): Promise<{ success: boolean; message?: string }> {
  const registryService = getRegistryService();

  // Org scoping (finding 13065e38): fetch-then-verify BEFORE the Registry
  // delete. A missing record still fails closed via assertRowOrg (no orgId
  // to reconcile against), rather than silently no-op'ing past the check.
  const existing = await registryService.getResource("tool", toolId);
  const existingMeta = existing
    ? registryService.deserializeCustomMetadata<{
        orgId?: string;
        createdBy?: string;
      }>(existing.customDescriptorContent ?? null, {
        orgId: undefined,
        createdBy: undefined,
      })
    : { orgId: undefined, createdBy: undefined };
  await assertRowOrg({ orgId: existingMeta.orgId }, event, "write");

  // CIT-822: a DRAFT tool may be deleted only by its creator or an admin (the
  // by-id read rule, as update CIT-767 and the agent delete CIT-774). Anyone
  // else gets `Tool config not found` (the text updateToolConfig gives; a
  // missing tool on delete still answers `Access denied` from assertRowOrg
  // above), and no row or record is deleted.
  // A record that is not DRAFT is unchanged.
  if (existing) {
    await assertMayWriteRecordById(
      event,
      {
        status: existing.status,
        orgId: existingMeta.orgId,
        createdBy: existingMeta.createdBy,
        orgUnknown: existingMeta.orgId === undefined,
      },
      `Tool config not found: ${toolId}`,
    );
  }

  try {
    // CIT-799: remove the tools-table projection row and the `decision#` side
    // row BEFORE the registry record. The record is the only thing that lets a
    // retry pass assertRowOrg above, so a row delete that fails after the
    // record is gone would leave an orphan no API call can remove. A failed
    // row delete throws here, leaves the record in place and reports failure.
    // Without these deletes a deleted tool stays listed, testTool runs it via
    // the legacy-table fallback and the worker keeps merging its bindings.
    for (const rowKey of [toolId, `decision#${toolId}`]) {
      await docClient.send(
        new DeleteCommand({
          TableName: TOOLS_CONFIG_TABLE,
          Key: { toolId: rowKey },
        }),
      );
    }
    await registryService.deleteResource("tool", toolId);
    return {
      success: true,
      message: `Tool config ${toolId} deleted successfully`,
    };
  } catch (error) {
    console.error("Error deleting tool config from Registry:", error);
    return {
      success: false,
      message: `Failed to delete tool config: ${error}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Search handlers (task 7.6)
// ---------------------------------------------------------------------------

/**
 * Searches for tool configs via Registry semantic search, then filters to
 * the server-derived caller org (finding ce470ab0) exactly like
 * `listToolConfigsRegistry`: admins see every match; non-admins are
 * filtered to rows whose `orgId` equals their own, fail closed (empty
 * result) when their own org cannot be resolved. Previously this returned
 * every match across every tenant to any authenticated caller — the
 * dispatch-gate-enumeration guard's EXEMPT_OPS entry documenting that as
 * "out of scope" is removed in the same change.
 */
async function searchToolConfigs(
  query: string,
  event?: OrgScopedEvent,
): Promise<ToolConfig[]> {
  const registryService = getRegistryService();
  const records = await registryService.searchResources("tool", query);
  const mapped = records.map((record) =>
    registryService.mapToToolConfig(record),
  );

  if (event === undefined) return mapped;

  const viewer = await viewerFromEvent(event);

  if (isAdminFromEvent(event)) {
    const visible = mapped.filter((t) =>
      isRecordVisible(viewer, {
        status: t.registryStatus ?? undefined,
        orgId: t.orgId,
        createdBy: t.createdBy,
      }),
    );
    auditCrossOrg(event, "tool-config-resolver#searchToolConfigs", "read", () =>
      visible.map((t) => t.orgId),
    );
    return visible;
  }

  const callerOrgId = await extractOrgFromEvent(event);
  if (!callerOrgId) return [];

  return mapped.filter((t) => {
    if (!t.orgId || t.orgId !== callerOrgId) return false;
    return isRecordVisible(viewer, {
      status: t.registryStatus ?? undefined,
      orgId: t.orgId,
      createdBy: t.createdBy,
    });
  });
}

// ---------------------------------------------------------------------------
// DynamoDB-backed implementations (existing / legacy)
// ---------------------------------------------------------------------------

/**
 * Legacy DynamoDB-backed list, org-filtered exactly like the Registry path
 * (finding ce470ab0): admins see every row; non-admins see only rows whose
 * `orgId` matches their server-derived org, and fail closed (empty list) if
 * their own org cannot be resolved. Rows without an `orgId` are excluded
 * from a non-admin's results — legacy blank orgId is not a wildcard.
 *
 * `event` is optional so the Registry path (`listToolConfigsRegistry`,
 * which already computed and applied its own org filter to the merged
 * result) can keep reusing this as an unfiltered raw-rows fetch by omitting
 * it; every REGISTRY_ENABLED!='true' caller through the dispatch switch
 * always supplies `event`.
 */
async function listToolConfigs(event?: OrgScopedEvent): Promise<ToolConfig[]> {
  const result = await docClient.send(
    new ScanCommand({
      TableName: TOOLS_CONFIG_TABLE,
      FilterExpression: "NOT begins_with(toolId, :p)",
      ExpressionAttributeValues: { ":p": "decision#" },
    }),
  );

  const items: ToolConfig[] = [];
  for (const item of result.Items || []) {
    // Defensive: drop rows whose config cannot produce a valid AWSJSON
    // string. Decision rows (toolId 'decision#<id>') are already excluded
    // by the FilterExpression above, but other corrupt legacy rows may
    // still lack a parsable config. Returning them with config=undefined
    // would cause AppSync to null the element (config: AWSJSON! is
    // non-nullable), crashing the Agent Tools page (#342).
    let configStr: string;
    try {
      configStr =
        typeof item.config === "string"
          ? item.config
          : JSON.stringify(item.config);
      if (configStr === undefined || configStr === "undefined") {
        throw new Error("undefined config");
      }
    } catch {
      console.warn(
        `listToolConfigs: dropping row with unparsable config, toolId=${item.toolId}`,
      );
      continue;
    }
    items.push({
      toolId: item.toolId,
      orgId: typeof item.orgId === "string" ? item.orgId : undefined,
      ...(typeof item.orgId === "string" ? {} : { orgUnknown: true }),
      config: configStr,
      state: item.state || "active",
      categories: item.categories || [],
      integrationBindings: sanitizeIntegrationBindings(
        item.integrationBindings,
      ),
      dataStoreBindings: sanitizeDataStoreBindings(item.dataStoreBindings),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    });
  }

  if (event === undefined) return items;

  const admin = isAdminFromEvent(event);
  if (admin) {
    auditCrossOrg(event, "tool-config-resolver#listToolConfigs", "read", () =>
      items.map((t) => t.orgId),
    );
    return items;
  }

  const callerOrgId = await extractOrgFromEvent(event);
  if (!callerOrgId) return [];

  return items.filter((item) => item.orgId && item.orgId === callerOrgId);
}

/**
 * Legacy DynamoDB-backed single-record get, org-reconciled exactly like
 * `getToolConfigRegistry`'s DynamoDB fallback (finding ce470ab0): a
 * cross-org or org-less row is reported as not-found (null, 404-style, not
 * a thrown 403) so a caller cannot use this read to distinguish "wrong
 * org" from "doesn't exist". Admins bypass the check.
 *
 * `event` is optional: `getToolConfigRegistry`'s own DynamoDB-fallback call
 * site does its OWN reconciliation against the mapped legacy row (so it
 * calls this without `event` to get the raw row first) — every
 * REGISTRY_ENABLED!='true' caller through the dispatch switch supplies it.
 */
async function getToolConfig(
  toolId: string,
  event?: OrgScopedEvent,
): Promise<ToolConfig | null> {
  // Reject decision-prefix lookups — these are side records, not tool configs.
  if (toolId.startsWith("decision#")) {
    return null;
  }

  const result = await docClient.send(
    new GetCommand({
      TableName: TOOLS_CONFIG_TABLE,
      Key: { toolId },
    }),
  );

  if (!result.Item) {
    return null;
  }

  const item: ToolConfig = {
    toolId: result.Item.toolId,
    orgId: result.Item.orgId || "",
    // AWSJSON type expects a JSON string, so ensure it's stringified
    config:
      typeof result.Item.config === "string"
        ? result.Item.config
        : JSON.stringify(result.Item.config),
    state: result.Item.state || "active",
    categories: result.Item.categories || [],
    integrationBindings: sanitizeIntegrationBindings(
      result.Item.integrationBindings,
    ),
    dataStoreBindings: sanitizeDataStoreBindings(result.Item.dataStoreBindings),
    createdAt: result.Item.createdAt,
    updatedAt: result.Item.updatedAt,
    // CIT-738: carry the governance status and owner so getToolConfigRegistry
    // can apply the by-id visibility rule to the legacy fallback.
    ...(typeof result.Item.registryStatus === "string"
      ? { registryStatus: result.Item.registryStatus }
      : {}),
    ...(typeof result.Item.createdBy === "string"
      ? { createdBy: result.Item.createdBy }
      : {}),
  };

  if (event === undefined) return item;

  if (!(await canCallerSeeRow(item, event))) {
    return null;
  }

  return item;
}

async function createToolConfig(
  input: ToolConfigMutationInput,
  event?: OrgScopedEvent,
): Promise<ToolConfig> {
  const now = new Date().toISOString();
  const config =
    typeof input.config === "string" ? JSON.parse(input.config) : input.config;

  // Validate bindings before persistence
  if (input.integrationBindings && Array.isArray(input.integrationBindings)) {
    validateIntegrationBindings(input.integrationBindings);
  }
  if (input.dataStoreBindings && Array.isArray(input.dataStoreBindings)) {
    validateDataStoreBindings(input.dataStoreBindings);
  }
  assertSingleExternalBinding(
    input.integrationBindings,
    input.dataStoreBindings,
  );

  // Org scoping (finding 13065e38): ToolConfigMutationInput carries no
  // client-supplied orgId field at all, so there is no client value to
  // reject — but leaving this hardcoded to "" (as before) permanently
  // orphans every legacy-created row from the assertRowOrg gate now
  // guarding updateToolConfig/deleteToolConfig (a row with no orgId always
  // fails closed). Derive orgId server-side from the caller, exactly like
  // createToolConfigRegistry already does, so newly-created legacy rows
  // remain updatable/deletable by their owning org.
  const orgId = event !== undefined ? await extractOrgFromEvent(event) : null;

  // CIT-295/H17: verify binding ownership.
  if (orgId) {
    if (input.integrationBindings && Array.isArray(input.integrationBindings)) {
      await assertIntegrationBindingOwnership(
        input.integrationBindings
          .map((b) => b.integrationId)
          .filter((id): id is string => !!id),
        orgId,
      );
    }
    if (input.dataStoreBindings && Array.isArray(input.dataStoreBindings)) {
      await assertDataStoreBindingOwnership(
        input.dataStoreBindings
          .map((b) => b.dataStoreId)
          .filter((id): id is string => !!id),
        orgId,
      );
    }
  }

  const toolConfig: ToolConfig = {
    toolId: input.toolId,
    orgId: orgId ?? "",
    config,
    state: input.state || "active",
    categories: input.categories || [],
    createdAt: now,
    updatedAt: now,
  };

  if (
    input.integrationBindings &&
    Array.isArray(input.integrationBindings) &&
    input.integrationBindings.length > 0
  ) {
    toolConfig.integrationBindings = input.integrationBindings.map((b) => ({
      ...b,
      direction: b.direction ? b.direction.toUpperCase() : "BIDIRECTIONAL",
    }));
  }
  if (
    input.dataStoreBindings &&
    Array.isArray(input.dataStoreBindings) &&
    input.dataStoreBindings.length > 0
  ) {
    toolConfig.dataStoreBindings = input.dataStoreBindings.map((b) => ({
      ...b,
      direction: b.direction ? b.direction.toUpperCase() : "BIDIRECTIONAL",
    }));
  }

  await docClient.send(
    new PutCommand({
      TableName: TOOLS_CONFIG_TABLE,
      Item: toolConfig,
    }),
  );

  return {
    ...toolConfig,
    config: JSON.stringify(config),
    integrationBindings: toolConfig.integrationBindings || null,
    dataStoreBindings: toolConfig.dataStoreBindings || null,
  };
}

async function updateToolConfig(
  input: ToolConfigMutationInput,
  event?: OrgScopedEvent,
): Promise<ToolConfig> {
  const existing = await getToolConfig(input.toolId);
  if (!existing) {
    throw new Error(`Tool config not found: ${input.toolId}`);
  }

  // Org scoping (finding 13065e38): reconcile the row's orgId against the
  // caller BEFORE any write. Mirrors datastore-resolver.ts's updateDataStore
  // gate (finding ca76d041) — fetch-then-verify, admin bypass, fail closed
  // on a missing/unresolvable org on either side.
  await assertRowOrg(existing, event, "write");

  // CIT-702: the bindings the record will carry after this update (input
  // wins per field, as in the merge below) must hold at most one external
  // binding. An update that does not touch bindings is not checked, so an
  // existing multi-binding tool can still be deactivated or retagged.
  if (
    input.integrationBindings !== undefined ||
    input.dataStoreBindings !== undefined
  ) {
    assertSingleExternalBinding(
      input.integrationBindings !== undefined
        ? input.integrationBindings
        : existing.integrationBindings,
      input.dataStoreBindings !== undefined
        ? input.dataStoreBindings
        : existing.dataStoreBindings,
    );
  }

  // Validate bindings before persistence
  if (input.integrationBindings && Array.isArray(input.integrationBindings)) {
    validateIntegrationBindings(input.integrationBindings);
  }
  if (input.dataStoreBindings && Array.isArray(input.dataStoreBindings)) {
    validateDataStoreBindings(input.dataStoreBindings);
  }

  // CIT-295/H17: verify binding ownership.
  const callerOrgForUpdate =
    event !== undefined ? await extractOrgFromEvent(event) : null;
  if (callerOrgForUpdate) {
    if (input.integrationBindings && Array.isArray(input.integrationBindings)) {
      await assertIntegrationBindingOwnership(
        input.integrationBindings
          .map((b) => b.integrationId)
          .filter((id): id is string => !!id),
        callerOrgForUpdate,
      );
    }
    if (input.dataStoreBindings && Array.isArray(input.dataStoreBindings)) {
      await assertDataStoreBindingOwnership(
        input.dataStoreBindings
          .map((b) => b.dataStoreId)
          .filter((id): id is string => !!id),
        callerOrgForUpdate,
      );
    }
  }

  const now = new Date().toISOString();
  // Defensive: legacy DynamoDB rows may have non-JSON `config` strings.
  const existingConfig = (() => {
    if (typeof existing.config !== "string") return existing.config ?? {};
    try {
      return JSON.parse(existing.config);
    } catch {
      return {};
    }
  })();
  const newConfig = input.config
    ? typeof input.config === "string"
      ? (() => {
          try {
            return JSON.parse(input.config);
          } catch {
            return {};
          }
        })()
      : input.config
    : existingConfig;

  // Merge bindings independently — only overwrite if provided in input
  const integrationBindings =
    input.integrationBindings !== undefined
      ? input.integrationBindings
      : existing.integrationBindings;
  const dataStoreBindings =
    input.dataStoreBindings !== undefined
      ? input.dataStoreBindings
      : existing.dataStoreBindings;

  const updatedItem: ToolConfig = {
    toolId: input.toolId,
    orgId: existing.orgId || "",
    config: newConfig,
    state: input.state || existing.state,
    categories:
      input.categories !== undefined ? input.categories : existing.categories,
    createdAt: existing.createdAt,
    updatedAt: now,
  };

  if (
    integrationBindings &&
    Array.isArray(integrationBindings) &&
    integrationBindings.length > 0
  ) {
    updatedItem.integrationBindings = integrationBindings;
  }
  if (
    dataStoreBindings &&
    Array.isArray(dataStoreBindings) &&
    dataStoreBindings.length > 0
  ) {
    updatedItem.dataStoreBindings = dataStoreBindings;
  }

  await docClient.send(
    new PutCommand({
      TableName: TOOLS_CONFIG_TABLE,
      Item: updatedItem,
    }),
  );

  return {
    ...updatedItem,
    config: JSON.stringify(newConfig),
    integrationBindings: updatedItem.integrationBindings || null,
    dataStoreBindings: updatedItem.dataStoreBindings || null,
  };
}

async function deleteToolConfig(
  toolId: string,
  event?: OrgScopedEvent,
): Promise<{ success: boolean; message?: string }> {
  // Org scoping (finding 13065e38): fetch-then-verify BEFORE the delete.
  // A missing row fails closed via assertRowOrg (no orgId to reconcile).
  const existing = await getToolConfig(toolId);
  await assertRowOrg(existing, event, "write");

  try {
    await docClient.send(
      new DeleteCommand({
        TableName: TOOLS_CONFIG_TABLE,
        Key: { toolId },
      }),
    );

    return {
      success: true,
      message: `Tool config ${toolId} deleted successfully`,
    };
  } catch (error) {
    console.error("Error deleting tool config:", error);
    return {
      success: false,
      message: `Failed to delete tool config: ${error}`,
    };
  }
}
