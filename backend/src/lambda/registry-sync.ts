/**
 * EventBridge Sync Lambda — Registry → DynamoDB Cache
 *
 * Triggered by EventBridge when AgentCore Registry records change.
 * Routes events to the appropriate DynamoDB cache table (agents or tools)
 * based on the resourceType in the event detail.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  DeleteCommand,
  UpdateCommand,
  GetCommand,
} from "@aws-sdk/lib-dynamodb";
import type {
  PutCommandInput,
  DeleteCommandInput,
  UpdateCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import {
  RegistryService,
  TypeMismatchError,
} from "../services/registry-service";
import type { RegistryRecord } from "../services/registry-service";
import { ALL_ORGS } from "../utils/org-constants";
import {
  extractCitadelKind,
  inferKindFromShape,
  type CitadelKind,
} from "../utils/citadel-kind";
import {
  demoteIncompleteAgentConfig,
  ensureAgentCacheRowContract,
  missingAgentConfigParts,
  parseAgentConfigObject,
} from "../utils/agent-config-contract";

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const AGENT_CONFIG_TABLE = process.env.AGENT_CONFIG_TABLE!;
const TOOLS_CONFIG_TABLE = process.env.TOOLS_CONFIG_TABLE!;
const DLQ_URL = process.env.DLQ_URL!;
const REGISTRY_ID = process.env.REGISTRY_ID!;
const REGION = process.env.AWS_REGION || "us-east-1";

// ---------------------------------------------------------------------------
// DynamoDB client
// ---------------------------------------------------------------------------

const ddbClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(ddbClient);

// ---------------------------------------------------------------------------
// SQS + CloudWatch clients
// ---------------------------------------------------------------------------

const sqsClient = new SQSClient({});
const cwClient = new CloudWatchClient({});

/** Lazy RegistryService singleton — same pattern as other lambdas (e.g. agent-code-resolver.ts). */
let _registryService: RegistryService | undefined;
function getRegistryService(): RegistryService {
  if (!_registryService) {
    _registryService = new RegistryService({
      registryId: REGISTRY_ID,
      region: REGION,
    });
  }
  return _registryService;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ResourceType = "agent" | "tool";
export type EventType = "CREATED" | "UPDATED" | "DELETED" | "STATUS_CHANGED";

/**
 * Registry resource payload carried in EventBridge event details. Known fields
 * are typed; everything else is passed through untyped (index signature).
 */
export interface RegistryResourcePayload {
  [key: string]: unknown;
  name?: string;
  description?: string;
  customDescriptorContent?: string | null;
  createdAt?: string | number;
  updatedAt?: string | number;
}

export interface RegistryEventDetail {
  resourceId: string;
  resourceType: ResourceType;
  eventType: EventType;
  resource?: RegistryResourcePayload;
  previousStatus?: string;
  newStatus?: string;
}

/**
 * GA record-lifecycle event detail. GA's "Registry Record State changed to
 * <State>" detail-types carry only `registryRecordId` + `registryId` — no
 * inline resource payload, no resourceType/eventType. The handler hydrates
 * the full record via RegistryService.getResource before it can route it
 * through the existing cache-write path.
 */
export interface GaRegistryEventDetail {
  registryRecordId: string;
  registryId: string;
}

export interface RegistryEvent {
  source: string;
  "detail-type": string;
  detail: RegistryEventDetail | GaRegistryEventDetail;
  /** EventBridge event time (ISO 8601). Used by the stale-event guard. */
  time?: string;
}

/**
 * Structural view of a not-yet-validated event as seen by validateEvent.
 * All fields are unknown until validation succeeds.
 */
export interface UnvalidatedEventDetail {
  [key: string]: unknown;
}

export interface UnvalidatedEvent {
  [key: string]: unknown;
  detail?: UnvalidatedEventDetail | null;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const VALID_RESOURCE_TYPES: ReadonlySet<unknown> = new Set(["agent", "tool"]);
const VALID_EVENT_TYPES: ReadonlySet<unknown> = new Set([
  "CREATED",
  "UPDATED",
  "DELETED",
  "STATUS_CHANGED",
]);

// GA namespace migration: event source moved from 'aws.bedrock-agentcore' to
// 'aws.agent-registry'. Per the agent-registry GA FAQ, record-lifecycle
// events are emitted under several detail-type strings (creation, update,
// status transitions incl. "Pending Approval", plus GA additions) rather
// than the single legacy "AgentCore Registry Resource Change" string. This
// handler only processes RECORD events (it needs resourceId/resourceType,
// which registry-lifecycle events like "Registry Ready" do not carry) — the
// CDK rule (registry-stack.ts RegistrySyncRule) already filters on
// source + detail.registryId only and forwards every detail-type, so this
// set is the handler-side allowlist of the record detail types it knows how
// to route; anything else (e.g. a future registry-lifecycle detail-type)
// is rejected here as unexpected rather than silently mis-processed.
const VALID_RECORD_DETAIL_TYPES: ReadonlySet<unknown> = new Set([
  "Agent Registry Record Created",
  "Agent Registry Record Updated",
  "Agent Registry Record Deleted",
  "Agent Registry Record Status Changed",
  "Agent Registry Record Pending Approval",
  "Agent Registry Record Approved",
  "Agent Registry Record Rejected",
]);

// Canonical list of registry state display names as they appear in the GA
// "Registry Record State changed to <State>" detail-type strings. Every
// entry MUST have a corresponding mapping in toInternalStateFromGaStatus.
export const REGISTRY_STATE_NAMES: readonly string[] = [
  "Draft",
  "Pending Approval",
  "Approved",
  "Rejected",
  "Deprecated",
] as const;

// GA additions (observed live, diag 2026-09-26): GA emits record-lifecycle
// events under "Registry Record State changed to <State>" rather than the
// legacy allowlist above. Derived from REGISTRY_STATE_NAMES so adding a new
// state automatically extends the allowlist. Kept as its own allowlist
// (rather than merged into VALID_RECORD_DETAIL_TYPES) because these events
// carry a materially different detail shape (GaRegistryEventDetail) that
// requires a record fetch, not an inline payload.
export const VALID_GA_RECORD_DETAIL_TYPES: ReadonlySet<string> = new Set(
  REGISTRY_STATE_NAMES.map((s) => `Registry Record State changed to ${s}`),
);

/** True if `detailType` is one of the GA "State changed to <X>" strings. */
export function isGaRecordDetailType(detailType: unknown): boolean {
  return (
    typeof detailType === "string" &&
    VALID_GA_RECORD_DETAIL_TYPES.has(detailType)
  );
}

/**
 * Validates the incoming EventBridge event structure.
 * Returns an error message string if invalid, or null if valid.
 */
export function validateEvent(
  event: RegistryEvent | UnvalidatedEvent | null | undefined,
): string | null {
  if (!event) {
    return "Event is null or undefined";
  }

  if (event.source !== "aws.agent-registry") {
    return `Unexpected event source: ${event.source}`;
  }

  const detailType = event["detail-type"];
  const isGa = isGaRecordDetailType(detailType);
  if (!isGa && !VALID_RECORD_DETAIL_TYPES.has(detailType)) {
    // Include the record id (if present) so operators can correlate DLQ'd
    // events back to specific registry records.
    const detail = event.detail as UnvalidatedEventDetail | null | undefined;
    const recordId =
      detail?.registryRecordId ?? detail?.resourceId ?? "unknown";
    return `Unexpected detail-type: ${detailType} (recordId: ${recordId})`;
  }

  const detail = event.detail;
  if (!detail) {
    return "Event detail is missing";
  }

  if (isGa) {
    const gaDetail = detail as UnvalidatedEventDetail;
    if (
      !gaDetail.registryRecordId ||
      typeof gaDetail.registryRecordId !== "string"
    ) {
      return "Event detail missing required field: registryRecordId";
    }
    return null;
  }

  const legacyDetail = detail as UnvalidatedEventDetail;
  if (!legacyDetail.resourceId || typeof legacyDetail.resourceId !== "string") {
    return "Event detail missing required field: resourceId";
  }

  if (!VALID_RESOURCE_TYPES.has(legacyDetail.resourceType)) {
    return `Invalid resourceType: ${legacyDetail.resourceType}`;
  }

  if (!VALID_EVENT_TYPES.has(legacyDetail.eventType)) {
    return `Invalid eventType: ${legacyDetail.eventType}`;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

/**
 * Returns the DynamoDB table name for the given resource type.
 */
export function getTableForResourceType(resourceType: ResourceType): string {
  switch (resourceType) {
    case "agent":
      return AGENT_CONFIG_TABLE;
    case "tool":
      return TOOLS_CONFIG_TABLE;
    default:
      throw new Error(`Unknown resourceType: ${resourceType}`);
  }
}

// ---------------------------------------------------------------------------
// Status mapping
// ---------------------------------------------------------------------------

/**
 * Maps a Registry record status OR an already-internal state value to the
 * internal application state. Accepts both UPPERCASE registry statuses
 * (APPROVED, DEPRECATED, etc.) and lowercase internal values (active,
 * inactive, etc.) — the descriptor's `state` field may carry either form.
 *
 * When `recordStatus` is provided, unknown values derive state from the
 * top-level record status (APPROVED → active, etc.) instead of defaulting
 * to 'inactive'.
 */
export function toInternalState(
  registryStatus: string,
  recordStatus?: string,
): string {
  switch (registryStatus) {
    // UPPERCASE registry statuses
    case "APPROVED":
      return "active";
    case "DEPRECATED":
      return "inactive";
    case "DRAFT":
      return "maintenance";
    case "PENDING_APPROVAL":
      return "pending";
    // Lowercase internal values — pass through
    case "active":
      return "active";
    case "inactive":
      return "inactive";
    case "maintenance":
      return "maintenance";
    case "pending":
      return "pending";
    default:
      // Unknown: try deriving from the top-level record status if provided
      if (recordStatus) {
        const derived = toInternalStateFromRecordStatus(
          registryStatus,
          recordStatus,
        );
        if (derived !== undefined) return derived;
      }
      console.warn(
        `Unknown registry status "${registryStatus}", mapping to "inactive"`,
      );
      return "inactive";
  }
}

/**
 * Derives internal state from a top-level record status when the descriptor's
 * state field is unrecognised. Returns undefined if derivation is not possible.
 */
function toInternalStateFromRecordStatus(
  rawState: string,
  recordStatus: string,
): string | undefined {
  switch (recordStatus) {
    case "APPROVED":
      console.warn(
        `Unknown descriptor state "${rawState}", deriving "active" from record.status "${recordStatus}"`,
      );
      return "active";
    case "DEPRECATED":
    case "REJECTED":
      console.warn(
        `Unknown descriptor state "${rawState}", deriving "inactive" from record.status "${recordStatus}"`,
      );
      return "inactive";
    case "DRAFT":
      console.warn(
        `Unknown descriptor state "${rawState}", deriving "maintenance" from record.status "${recordStatus}"`,
      );
      return "maintenance";
    case "PENDING_APPROVAL":
      console.warn(
        `Unknown descriptor state "${rawState}", deriving "pending" from record.status "${recordStatus}"`,
      );
      return "pending";
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Custom metadata deserialization
// ---------------------------------------------------------------------------

const AGENT_METADATA_DEFAULTS = {
  categories: [] as string[],
  icon: "",
  state: "APPROVED" as string,
  appId: undefined as string | undefined,
  manifest: undefined as Record<string, unknown> | undefined,
  // Deliberately `undefined`, NOT `''` — the cache-record builder below must
  // distinguish "no orgId in the manifest at all" (undefined, e.g. a
  // malformed/legacy record) from "explicitly system-shared" (''), mirroring
  // RegistryService.AGENT_METADATA_DEFAULTS. Collapsing the two would let a
  // record that merely omits orgId fail OPEN as globally visible.
  orgId: undefined as string | undefined,
  config: undefined as Record<string, unknown> | undefined,
  createdBy: undefined as string | undefined,
  sourceProjectId: undefined as string | undefined,
  tags: undefined as Record<string, string> | undefined,
  // Code binding (CIT-625): stamped by the fabricator / updateAgentCode.
  codeKey: undefined as string | undefined,
  codeSha256: undefined as string | undefined,
  // Decision audit fields (CIT-244 projection completeness)
  decidedBy: undefined as string | undefined,
  decidedAt: undefined as string | undefined,
  statusReason: undefined as string | undefined,
};

/** A non-blank string, else undefined (a bad metadata value is never copied). */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

const TOOL_METADATA_DEFAULTS = {
  categories: [] as string[],
  icon: "",
  state: "active" as string,
  integrationBindings: undefined as unknown[] | undefined,
  dataStoreBindings: undefined as unknown[] | undefined,
  appId: undefined as string | undefined,
  tags: undefined as Record<string, string> | undefined,
};

/**
 * Deserializes custom metadata JSON, returning defaults on failure.
 * Mirrors RegistryService.deserializeCustomMetadata.
 */
export function deserializeCustomMetadata<T extends Record<string, unknown>>(
  json: string | null | undefined,
  defaults: T,
): T {
  if (json == null || json === "") {
    return defaults;
  }
  try {
    const parsed = JSON.parse(json);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      console.warn(
        "Custom metadata JSON is not a plain object, returning defaults",
      );
      return defaults;
    }
    return { ...defaults, ...parsed };
  } catch {
    console.warn("Failed to parse custom metadata JSON, returning defaults");
    return defaults;
  }
}

// ---------------------------------------------------------------------------
// DynamoDB key helpers
// ---------------------------------------------------------------------------

/**
 * Coerces a deserialized meta.config value into a plain object, or
 * `undefined` if it is absent / not representable as one. Accepts either an
 * already-parsed object (the common case, since customDescriptorContent as a
 * whole is JSON-parsed upstream) or a JSON-string-encoded object (in case the
 * registry nests config as a serialized string within the metadata). Never
 * falls back to prose — logs a WARN naming the record instead.
 */
export function coerceAgentConfig(
  recordId: string,
  rawConfig: unknown,
): Record<string, unknown> | undefined {
  if (rawConfig == null) {
    console.warn(
      `Agent record "${recordId}": meta.config is missing, leaving config undefined`,
    );
    return undefined;
  }

  let candidate: unknown = rawConfig;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      console.warn(
        `Agent record "${recordId}": meta.config is a non-JSON string, leaving config undefined`,
      );
      return undefined;
    }
  }

  if (
    typeof candidate === "object" &&
    candidate !== null &&
    !Array.isArray(candidate)
  ) {
    return candidate as Record<string, unknown>;
  }

  console.warn(
    `Agent record "${recordId}": meta.config is not a JSON object, leaving config undefined`,
  );
  return undefined;
}

/**
 * Returns the RAW `state` value from the resource's customDescriptorContent
 * JSON, or `undefined` if the JSON is missing/malformed/non-object OR the
 * field is simply absent. Used to derive `registryStatus` WITHOUT going
 * through `deserializeCustomMetadata`'s defaulting merge — that merge
 * substitutes `AGENT_METADATA_DEFAULTS.state = "APPROVED"` (a deliberate
 * fail-OPEN default for the internal `state` field) whenever the source
 * omits status, which would make an absent status indistinguishable from an
 * explicit APPROVED. `registryStatus` must never inherit that default: it
 * is either the source's raw status string, or left unset.
 */
export function extractRawStatus(
  customDescriptorContent: string | null | undefined,
): string | undefined {
  if (customDescriptorContent == null || customDescriptorContent === "") {
    return undefined;
  }
  try {
    const parsed = JSON.parse(customDescriptorContent);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return undefined;
    }
    const raw = (parsed as Record<string, unknown>).state;
    return typeof raw === "string" && raw !== "" ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function getKeyForResource(
  resourceType: ResourceType,
  resourceId: string,
): Record<string, string> {
  return resourceType === "agent"
    ? { agentId: resourceId }
    : { toolId: resourceId };
}

// ---------------------------------------------------------------------------
// Cache record builders
// ---------------------------------------------------------------------------

/**
 * DynamoDB item shape for an agent cache record.
 */
export type AgentCacheRecord = {
  agentId: string;
  /**
   * Parsed config object, or the JSON text of one. Never undefined: an
   * absent or unusable config is written as "{}" (see
   * ensureAgentCacheRowContract) because GraphQL declares `config: AWSJSON!`.
   */
  config: Record<string, unknown> | string;
  /** Set to "incomplete" when the config cannot become a supervisor tool. */
  configStatus?: "complete" | "incomplete";
  description: string;
  state: string;
  categories: string[];
  icon: string;
  appId: string | undefined;
  manifest: Record<string, unknown> | undefined;
  createdAt: string;
  updatedAt: string;
  /**
   * Registry record `name` (from the event's `resource.name`), denormalized
   * here so registry-agent-record-resolver's agentBindings[].name enrichment
   * can resolve names via a single BatchGetItem against this table instead
   * of one Registry GetRegistryRecord per binding (the N+1 fix).
   */
  name: string;
  /**
   * The agent's own manifest orgId, denormalized for the same reason. Kept
   * as `undefined` (NOT coerced to `''`) when the source manifest omits
   * orgId entirely — the resolver's tenant check must treat "no orgId"
   * as NOT system-shared, only an explicit `''` counts as shared.
   */
  orgId: string | undefined;
  createdBy: string | undefined;
  sourceProjectId: string | undefined;
  /**
   * Raw registry approval status (e.g. "APPROVED", "DRAFT",
   * "PENDING_APPROVAL", "REJECTED", "DEPRECATED"), denormalized for the
   * dispatch-time approval gate. Absent (never defaulted to "APPROVED")
   * when the source carries no status signal — see
   * approval-cache-fields.ts for the field-name contract.
   */
  registryStatus: string | undefined;
  registryRecordId: string | undefined;
  statusUpdatedAt: string | undefined;
  /** User-supplied resource tags (CIT-042). Absent on legacy/pre-tag records. */
  tags: Record<string, string> | undefined;
  /**
   * Code binding stamped by the fabricator and by updateAgentCode (CIT-625):
   * the record's own S3 key and the SHA-256 (hex) of the code stored there.
   * Denormalized so the worker's digest check runs; absent (undefined) on
   * records that predate the binding, which keep the legacy flat-key fallback.
   */
  codeKey: string | undefined;
  codeSha256: string | undefined;
};

/**
 * DynamoDB item shape for a tool cache record.
 */
export type ToolCacheRecord = {
  toolId: string;
  config: string;
  state: string;
  categories: string[];
  icon: string;
  integrationBindings: unknown[] | undefined;
  dataStoreBindings: unknown[] | undefined;
  appId: string | undefined;
  createdAt: string;
  updatedAt: string;
  /** User-supplied resource tags (CIT-042). Absent on legacy/pre-tag records. */
  tags: Record<string, string> | undefined;
};

/**
 * Builds the agent cache record from the Registry event resource payload
 * WITHOUT the incomplete-config rule: `state` is whatever the descriptor
 * says. Every writer must apply {@link demoteIncompleteAgentConfig} to the
 * row it finally writes, after it has settled the row's `state`; callers that
 * derive `state` from the record status themselves (buildAgentProjectionRow,
 * ensureAgentConfigRows) use this builder so the rule runs once, on the final
 * state, and logs one WARN. Everyone else uses {@link buildAgentCacheRecord}.
 */
export function buildAgentCacheRecordBase(
  resourceId: string,
  resource: RegistryResourcePayload,
): AgentCacheRecord {
  const meta = deserializeCustomMetadata(
    resource.customDescriptorContent ?? null,
    AGENT_METADATA_DEFAULTS,
  );
  const rawStatus = extractRawStatus(resource.customDescriptorContent);

  // Every agent-cache writer must satisfy the GraphQL AgentConfig non-null
  // fields (config, state) and a non-blank name; the shared contract fills
  // the gaps and flags an unusable config as incomplete.
  return ensureAgentCacheRowContract({
    agentId: resourceId,
    config: coerceAgentConfig(resourceId, meta.config),
    description: resource.description ?? "",
    state: toInternalState(meta.state),
    categories: meta.categories,
    icon: meta.icon,
    appId: meta.appId,
    manifest: meta.manifest,
    name: typeof resource.name === "string" ? resource.name : "",
    orgId: meta.orgId,
    createdBy: meta.createdBy,
    sourceProjectId: meta.sourceProjectId,
    createdAt: resource.createdAt
      ? new Date(resource.createdAt).toISOString()
      : new Date().toISOString(),
    updatedAt: resource.updatedAt
      ? new Date(resource.updatedAt).toISOString()
      : new Date().toISOString(),
    // Never defaulted to APPROVED — undefined (UNSET) when the source has
    // no raw status signal. registryRecordId is not derivable on the
    // legacy resourceType/eventType path (no recordId in the payload).
    registryStatus: rawStatus,
    registryRecordId: undefined,
    statusUpdatedAt:
      rawStatus !== undefined ? new Date().toISOString() : undefined,
    tags: meta.tags,
    codeKey: nonEmptyString(meta.codeKey),
    codeSha256: nonEmptyString(meta.codeSha256),
  });
}

/**
 * Builds a DynamoDB item for an agent cache record from the Registry event
 * resource payload. A config the supervisor cannot build a tool from is
 * projected `inactive` with `configStatus: "incomplete"` and one WARN, never
 * `active` (same rule as ensureAgentConfigRows, PR #672).
 */
export function buildAgentCacheRecord(
  resourceId: string,
  resource: RegistryResourcePayload,
): AgentCacheRecord {
  return demoteIncompleteAgentConfig(
    buildAgentCacheRecordBase(resourceId, resource),
    {
      source: "registry-sync",
      agentId: resourceId,
      registryStatus: extractRawStatus(resource.customDescriptorContent),
    },
  );
}

// ---------------------------------------------------------------------------
// Projection row builders — full denormalized rows for the list-from-
// projection read path (CIT-244 PR3). Each carries `projectionVersion: 1`
// and `projectedAt` so the read path can distinguish projection rows from
// legacy/name-keyed rows via a FilterExpression.
// ---------------------------------------------------------------------------

export const PROJECTION_VERSION = 1;

export interface AgentProjectionRow extends AgentCacheRecord {
  /** Explicit citadelKind discriminator for the Scan FilterExpression. */
  citadelKind: "agent";
  /** Projection format version — 1 for this initial shape. */
  projectionVersion: number;
  /** ISO timestamp of the last projection write. */
  projectedAt: string;
  /** Decision audit fields denormalized from the registry record. */
  decidedBy?: string;
  decidedAt?: string;
  statusReason?: string;
  /**
   * True when the source record had no orgId in its descriptor — i.e. the
   * org is genuinely unknown (pre-tagging legacy record), NOT system-shared.
   * Readers MUST exclude rows with orgUnknown === true (fail-closed) and
   * emit a WARN-level OrgUnknownRecord metric. Only an explicit orgId === ''
   * counts as system-shared.
   */
  orgUnknown?: boolean;
}

export interface ToolProjectionRow extends ToolCacheRecord {
  /** Explicit citadelKind discriminator for the Scan FilterExpression. */
  citadelKind: "tool";
  /** Projection format version — 1 for this initial shape. */
  projectionVersion: number;
  /** ISO timestamp of the last projection write. */
  projectedAt: string;
  /** orgId denormalized for list filtering. */
  orgId?: string;
  /** AppSync caller identity who created this record. */
  createdBy?: string;
  /** Registry status denormalized for visibility filtering. */
  registryStatus?: string;
  /** Decision audit fields denormalized from the registry record. */
  decidedBy?: string;
  decidedAt?: string;
  statusReason?: string;
  /** Human-readable name denormalized from the registry record. */
  name?: string;
  /** Plain-text description denormalized from the registry record. */
  description?: string;
  /**
   * True when the source record had no orgId in its descriptor — the org is
   * genuinely unknown, NOT system-shared. Readers MUST exclude (fail-closed).
   */
  orgUnknown?: boolean;
}

/**
 * True when `config` is not a usable config at all: absent, not a JSON
 * object, or an object with no keys. Such a config carries nothing worth
 * protecting from an overwrite.
 */
function isEmptyAgentConfig(config: unknown): boolean {
  const parsed = parseAgentConfigObject(config);
  return parsed === undefined || Object.keys(parsed).length === 0;
}

/**
 * Reads the attributes the completeness rule needs from an existing agent
 * row. `null` when the row is absent; `undefined` when it could not be read
 * (completeness unknown, so callers leave the mapped state alone, the same
 * stance {@link buildGaMergeFields} takes for an unreadable row).
 */
async function readAgentRowConfig(
  client: DynamoDBDocumentClient,
  tableName: string,
  agentId: string,
  source: string,
): Promise<Record<string, unknown> | null | undefined> {
  try {
    const res = await client.send(
      new GetCommand({
        TableName: tableName,
        Key: { agentId },
        ProjectionExpression: "#cfg",
        ExpressionAttributeNames: { "#cfg": "config" },
      }),
    );
    return (res?.Item as Record<string, unknown> | undefined) ?? null;
  } catch (err) {
    console.warn(
      `${source}: could not read the row for "${agentId}", config completeness unknown (mapped state stands):`,
      err,
    );
    return undefined;
  }
}

/**
 * Kind of a registry record that was fetched as an `agent`-type resource, for
 * deciding whether it belongs in the agent catalogue (CIT-544 / CIT-517).
 *
 * The registry lists apps and agents under one `agent` resource type, so the
 * type alone cannot tell them apart. Resolution: the explicit `citadelKind`
 * stamp wins; otherwise the shape inference (`inferKindFromShape`), where only
 * a positive `app` signal counts. An unstamped record the shape cannot place
 * (no manifest) was fetched as an agent resource, so it stays an agent: the
 * guard must never hide a record that has only ever been an agent row.
 *
 * Deliberately quiet: the one WARN a skipped record gets is written by
 * {@link skipNonAgentRecord}; an agent record logs nothing here.
 */
export function resolveProjectionKind(record: RegistryRecord): CitadelKind {
  const explicit = extractCitadelKind(record);
  if (explicit) return explicit;
  return inferKindFromShape(record) === "app" ? "app" : "agent";
}

/**
 * True (after one WARN) when `record` is not an agent and so must not be
 * projected into the agent catalogue table. Agents reach the catalogue only
 * through this sync; apps are listed from the apps table, never from here.
 */
function skipNonAgentRecord(caller: string, record: RegistryRecord): boolean {
  const kind = resolveProjectionKind(record);
  if (kind === "agent") return false;
  console.warn(
    `${caller}: skipping record "${record.recordId}", citadelKind "${kind}" is not an agent (the agent catalogue holds agent records only)`,
  );
  return true;
}

/**
 * Builds a full projection row for an agent, suitable for list-from-projection
 * reads. Includes everything `mapToAgentConfig` returns so the read path can
 * skip the N+1 registry fetch entirely.
 *
 * `configOverride` is the config of the row already in the table, passed by
 * {@link writeProjectionRow} when the record carries none. It is projected
 * in place of the record's empty config, so the completeness rule below runs
 * on the config the row will actually hold.
 */
export function buildAgentProjectionRow(
  record: RegistryRecord,
  configOverride?: Record<string, unknown> | string,
): AgentProjectionRow {
  const payload = recordToResourcePayload(record);
  const base = buildAgentCacheRecordBase(record.recordId, payload);
  if (configOverride !== undefined) {
    base.config = configOverride;
    // The base flagged the record's empty config; the contract below re-flags
    // the override if it is unusable.
    delete base.configStatus;
  }
  const meta = deserializeCustomMetadata(
    record.customDescriptorContent ?? null,
    AGENT_METADATA_DEFAULTS,
  );
  const now = new Date().toISOString();

  // Distinguish MISSING orgId (pre-tagging legacy) from SYSTEM (explicit '').
  // When the source descriptor omits orgId entirely, leave the attribute
  // absent on the DDB item and set orgUnknown: true so readers can
  // fail-closed. Only an explicit '' written by the seeders counts as
  // system-shared.
  const sourceOrgId = meta.orgId;
  const orgUnknown = sourceOrgId === undefined;

  const row: AgentProjectionRow = {
    ...base,
    // State authority: record.status (the registry's own lifecycle status)
    // is the single source of truth, exactly as the live GA path derives it
    // via toInternalStateFromGaStatus — see deriveProjectedState's doc
    // comment for why the descriptor's `state` mirror must never win here.
    state: deriveProjectedState(meta.state, record.status),
    // Override fields that buildAgentCacheRecord cannot set from the legacy path
    registryRecordId: record.recordId,
    registryStatus: record.status,
    statusUpdatedAt: record.status ? now : base.statusUpdatedAt,
    citadelKind: "agent",
    projectionVersion: PROJECTION_VERSION,
    projectedAt: now,
    decidedBy: meta.decidedBy as string | undefined,
    decidedAt: meta.decidedAt as string | undefined,
    statusReason: meta.statusReason as string | undefined,
  };

  if (orgUnknown) {
    // Leave orgId absent (do NOT coerce to '') and mark as unknown.
    delete (row as unknown as Record<string, unknown>).orgId;
    row.orgUnknown = true;
  }

  // The record status above can say "active", but a config the supervisor
  // cannot build a tool from keeps the row inactive. Applied here, on the
  // final state, so it runs once.
  const guarded = demoteIncompleteAgentConfig(row, {
    source: "registry-sync",
    agentId: record.recordId,
    registryStatus: record.status,
  });

  // The state override above can only produce a known state, but re-apply the
  // contract on the final row so no later edit can emit a blank field.
  return ensureAgentCacheRowContract(guarded);
}

// ---------------------------------------------------------------------------
// Full tool config builder — shared between buildToolProjectionRow and the
// backfill script. Produces a JSON string carrying {name, description,
// schema/inputSchema, filename, version} so the fabricator catalogue
// (tools_config.py) can create tool specs and descriptions without KeyError.
// ---------------------------------------------------------------------------

/**
 * Builds a full tool config JSON string from the registry record's
 * customDescriptorContent `config` field, falling back to
 * `recordDescription` and `recordName` for missing fields.
 *
 * Priority:
 *   1. meta.config (the full tool config persisted in customDescriptorContent)
 *   2. recordDescription (plain-text description used as fallback)
 *   3. recordName injected as `name` when absent
 *
 * `metaConfig` may arrive as:
 *   - a plain object (common case — `deserializeCustomMetadata` already
 *     JSON-parsed the outer customDescriptorContent, so `config` is a
 *     nested object);
 *   - a JSON string (legacy path, or when the registry double-encodes
 *     config inside the metadata string);
 *   - undefined/null (no config in the descriptor at all).
 *
 * Mirrors the logic of RegistryService.toValidConfigJson + ensureConfigName
 * but is a standalone, exported function so the backfill script can reuse it.
 */
export function buildFullToolConfig(
  metaConfig: unknown,
  recordDescription: string | undefined,
  recordName: string | undefined,
): string {
  let parsed: Record<string, unknown> = {};

  if (metaConfig != null) {
    if (typeof metaConfig === "string" && metaConfig !== "") {
      // Legacy / double-encoded path: config is a JSON string
      try {
        const candidate = JSON.parse(metaConfig);
        if (
          typeof candidate === "object" &&
          candidate !== null &&
          !Array.isArray(candidate)
        ) {
          parsed = candidate as Record<string, unknown>;
        }
      } catch {
        // Not JSON — fall through to fallback
        console.warn(
          `buildFullToolConfig: meta.config is a non-JSON string, falling back to record-level fields`,
        );
      }
    } else if (typeof metaConfig === "object" && !Array.isArray(metaConfig)) {
      // Common case: config is already a parsed object
      parsed = metaConfig as Record<string, unknown>;
    } else {
      // Unexpected type (number, boolean, array) — warn and fall through
      console.warn(
        `buildFullToolConfig: meta.config has unexpected type "${typeof metaConfig}", falling back to record-level fields`,
      );
    }
  }

  // Ensure name
  if (
    !parsed.name ||
    (typeof parsed.name === "string" && parsed.name.trim() === "")
  ) {
    if (recordName) {
      parsed.name = recordName;
    }
  }

  // Ensure description
  if (
    !parsed.description ||
    (typeof parsed.description === "string" && parsed.description.trim() === "")
  ) {
    if (recordDescription) {
      parsed.description = recordDescription;
    }
  }

  return JSON.stringify(parsed);
}

/**
 * Builds a full projection row for a tool, suitable for list-from-projection
 * reads. The `config` field carries the FULL tool config JSON (name,
 * description, schema, filename, version) from the registry record's
 * customDescriptorContent — NOT the bare `record.description` string that
 * `buildToolCacheRecord` uses for the legacy event-driven path. This is
 * what the fabricator catalogue (tools_config.py) expects.
 */
export function buildToolProjectionRow(
  record: RegistryRecord,
): ToolProjectionRow {
  const payload = recordToResourcePayload(record);
  const base = buildToolCacheRecord(record.recordId, payload);
  const meta = deserializeCustomMetadata(
    record.customDescriptorContent ?? null,
    {
      ...TOOL_METADATA_DEFAULTS,
      config: undefined as unknown,
      orgId: undefined as string | undefined,
      createdBy: undefined as string | undefined,
      decidedBy: undefined as string | undefined,
      decidedAt: undefined as string | undefined,
      statusReason: undefined as string | undefined,
    },
  );
  const now = new Date().toISOString();

  // Build full config from meta.config, injecting record-level name if
  // absent — mirrors RegistryService.toValidConfigJson + ensureConfigName.
  const fullConfig = buildFullToolConfig(
    meta.config,
    record.description,
    record.name,
  );

  // Distinguish MISSING orgId from SYSTEM ('') — same logic as agent path.
  const sourceOrgId = meta.orgId;
  const orgUnknown = sourceOrgId === undefined;

  const row: ToolProjectionRow = {
    ...base,
    // State authority: record.status (the registry's own lifecycle status)
    // is the single source of truth, exactly as the live GA path derives it
    // via toInternalStateFromGaStatus and as buildAgentProjectionRow already
    // does for agents — see deriveProjectedState's doc comment for why the
    // descriptor's `state` mirror must never win here.
    state: deriveProjectedState(meta.state, record.status),
    config: fullConfig,
    description: record.description ?? "",
    name: record.name ?? "",
    citadelKind: "tool",
    projectionVersion: PROJECTION_VERSION,
    projectedAt: now,
    orgId: orgUnknown ? undefined : meta.orgId,
    createdBy: meta.createdBy,
    registryStatus: record.status,
    decidedBy: meta.decidedBy,
    decidedAt: meta.decidedAt,
    statusReason: meta.statusReason,
  };

  if (orgUnknown) {
    row.orgUnknown = true;
  }

  return row;
}

/**
 * Builds a DynamoDB item for a tool cache record from the Registry event
 * resource payload.
 */
export function buildToolCacheRecord(
  resourceId: string,
  resource: RegistryResourcePayload,
): ToolCacheRecord {
  const meta = deserializeCustomMetadata(
    resource.customDescriptorContent ?? null,
    TOOL_METADATA_DEFAULTS,
  );

  return {
    toolId: resourceId,
    config: resource.description ?? "",
    state: meta.state,
    categories: meta.categories,
    icon: meta.icon,
    integrationBindings: meta.integrationBindings,
    dataStoreBindings: meta.dataStoreBindings,
    appId: meta.appId,
    createdAt: resource.createdAt
      ? new Date(resource.createdAt).toISOString()
      : new Date().toISOString(),
    updatedAt: resource.updatedAt
      ? new Date(resource.updatedAt).toISOString()
      : new Date().toISOString(),
    tags: meta.tags,
  };
}

/**
 * Maps a GA record `status` (e.g. "DRAFT", "APPROVED", or the lowercase
 * lifecycle values observed in real records, e.g. "active") to the internal
 * application state. Unlike `toInternalState` (used by the legacy
 * resourceType/eventType path, which always resolves to a concrete state),
 * this returns `undefined` for an unrecognized value so the caller can
 * PRESERVE whatever state already exists in DDB instead of forcing
 * "inactive" — logs a WARN either way.
 */
export function toInternalStateFromGaStatus(
  status: string | undefined,
): string | undefined {
  switch (status) {
    case "APPROVED":
    case "active":
      return "active";
    case "DEPRECATED":
    case "inactive":
      return "inactive";
    case "DRAFT":
    case "maintenance":
      return "maintenance";
    case "PENDING_APPROVAL":
    case "pending":
      return "pending";
    default:
      console.warn(
        `Unknown GA registry status "${status}", preserving existing state`,
      );
      return undefined;
  }
}

/**
 * Single shared `state` derivation used by BOTH the live event-driven path
 * (`buildGaMergeFields`, `handleStatusChanged`'s GA branch) and the
 * offline rebuild/resync path (`buildAgentProjectionRow`), so a rebuild of
 * a record produces byte-for-byte the same `state` as the deployed sync
 * handler would have written for it.
 *
 * `record.status` is AUTHORITATIVE and wins whenever it maps to a known
 * value. This is deliberate, not incidental: the fabricator
 * (arbiter/fabricator/index.py) writes the descriptor's `custom.state` as
 * `'inactive'` exactly once at creation time as a quarantine flag for a
 * brand-new DRAFT record. Approval (SubmitRegistryRecordForApproval) flips
 * only the top-level `record.status` to APPROVED — it never touches the
 * descriptor — so `custom.state` is stale ('inactive') on every approved
 * fabricator-created agent while `record.status` correctly reflects
 * APPROVED. This drift is documented and intentional at
 * registry-agent-record-resolver.ts (search "which drifts: the fabricator
 * writes"): `custom.state` is NOT an operator override field; it is only
 * ever meaningful as the initial quarantine marker on a DRAFT record, and
 * `record.status` must win once the record has moved past DRAFT.
 *
 * `descriptorState` (the legacy `meta.state`/`toInternalState` value) is
 * consulted ONLY when `record.status` itself fails to map to a known
 * value, mirroring `toInternalState`'s existing unknown-status fallback
 * behaviour for records with no usable status at all.
 */
export function deriveProjectedState(
  descriptorState: string,
  recordStatus: string | undefined,
): string {
  const fromStatus = toInternalStateFromGaStatus(recordStatus);
  if (fromStatus !== undefined) return fromStatus;
  return toInternalState(descriptorState);
}

/**
 * Builds the set of fields the GA upsert path is allowed to write, derived
 * strictly from the hydrated record. Fields with no source in the record
 * (config, createdBy, sourceProjectId, appId, manifest when absent, etc.)
 * are omitted entirely so the merge UpdateCommand never SETs — and thus
 * never overwrites or removes — an attribute the record doesn't carry.
 */
/**
 * True if `value` is a non-empty, present value — i.e. NOT undefined, null,
 * or an empty string. Used to decide whether a record-derived scalar field
 * may enter the GA merge SET clause. Migrated GA records carry orgId as an
 * explicit '' rather than omitting it, so an `!== undefined` check alone
 * lets the empty string through and overwrites a real cached value (e.g.
 * 'Default') with ''. This is the single source of truth for that rule —
 * never write undefined/null/'' over an existing cache value.
 */
function isPresentNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

export function buildGaMergeFields(
  resourceType: ResourceType,
  record: RegistryRecord,
  existing?: Record<string, unknown> | null,
): Record<string, unknown> {
  const now = new Date().toISOString();
  const skipped: string[] = [];

  if (resourceType === "tool") {
    const meta = deserializeCustomMetadata(
      record.customDescriptorContent ?? null,
      TOOL_METADATA_DEFAULTS,
    );
    const fields: Record<string, unknown> = { updatedAt: now };

    if (isPresentNonEmpty(record.description))
      fields.config = record.description;
    else skipped.push("config");

    if (Array.isArray(meta.categories) && meta.categories.length > 0)
      fields.categories = meta.categories;
    else skipped.push("categories");

    if (isPresentNonEmpty(meta.icon)) fields.icon = meta.icon;
    else skipped.push("icon");

    if (isPresentNonEmpty(meta.appId)) fields.appId = meta.appId;
    else skipped.push("appId");

    if (meta.integrationBindings !== undefined)
      fields.integrationBindings = meta.integrationBindings;
    if (meta.dataStoreBindings !== undefined)
      fields.dataStoreBindings = meta.dataStoreBindings;
    if (meta.tags !== undefined && meta.tags !== null) fields.tags = meta.tags;
    const mappedState = toInternalStateFromGaStatus(record.status);
    if (mappedState !== undefined) fields.state = mappedState;

    if (skipped.length > 0) {
      console.warn(
        `GA merge-upsert for tool "${record.recordId}": skipping empty/absent record-derived fields to avoid overwriting cache values: ${skipped.join(", ")}`,
      );
    }
    return fields;
  }

  const meta = deserializeCustomMetadata(
    record.customDescriptorContent ?? null,
    AGENT_METADATA_DEFAULTS,
  );

  const fields: Record<string, unknown> = { updatedAt: now };

  if (isPresentNonEmpty(record.description))
    fields.description = record.description;
  else skipped.push("description");

  if (Array.isArray(meta.categories) && meta.categories.length > 0)
    fields.categories = meta.categories;
  else skipped.push("categories");

  if (isPresentNonEmpty(meta.icon)) fields.icon = meta.icon;
  else skipped.push("icon");

  if (typeof record.name === "string" && record.name !== "")
    fields.name = record.name;
  else skipped.push("name");

  if (isPresentNonEmpty(meta.appId)) fields.appId = meta.appId;
  else skipped.push("appId");

  if (meta.manifest !== undefined) fields.manifest = meta.manifest;

  if (meta.tags !== undefined && meta.tags !== null) fields.tags = meta.tags;

  // The bug: migrated GA records carry orgId as an explicit '', not
  // undefined — `!== undefined` alone let it through and overwrote the
  // cached 'Default' value. Require non-empty as well.
  if (isPresentNonEmpty(meta.orgId)) fields.orgId = meta.orgId;
  else skipped.push("orgId");

  // Fabricator-written descriptors (the Citadel metadata shape) carry
  // `config` and `sourceProjectId` inside customDescriptorContent. When
  // present, propagate them so the cache row is complete on the first
  // UpdateCommand — the project GSI and supervisor's load_config both read
  // from the cache row, so leaving them absent breaks activation (#534).
  // Non-Citadel descriptors (no config in metadata) are unchanged.
  const coercedConfig = coerceAgentConfig(record.recordId, meta.config);
  if (coercedConfig !== undefined) {
    fields.config = coercedConfig;
  }
  if (isPresentNonEmpty(meta.sourceProjectId)) {
    fields.sourceProjectId = meta.sourceProjectId;
  }
  const mappedState = toInternalStateFromGaStatus(record.status);
  if (mappedState !== undefined) fields.state = mappedState;

  // Config completeness (finding 2882699d, PR #672's rule): an agent whose
  // effective config the supervisor cannot build a tool from is never
  // active, whatever the record status says. The effective config is the one
  // this merge writes, else the one already on the row. `existing` is the
  // current row: null when absent (nothing to fall back to, so incomplete),
  // undefined when it could not be read (completeness unknown, so the mapped
  // state stands). Without this a row held inactive for an incomplete config
  // flips back to active on the next sync.
  const effectiveConfig =
    fields.config !== undefined ? fields.config : existing?.config;
  if (fields.config !== undefined || existing !== undefined) {
    const guarded = demoteIncompleteAgentConfig<{
      config: unknown;
      state?: string;
      configStatus?: string;
    }>(
      { config: effectiveConfig, state: mappedState },
      {
        source: "registry-sync",
        agentId: record.recordId,
        registryStatus: record.status,
      },
    );
    if (guarded.configStatus !== undefined) {
      fields.state = guarded.state;
      fields.configStatus = guarded.configStatus;
    }
  }

  // registryStatus/registryRecordId/statusUpdatedAt: merge semantics apply
  // — SET only when the resolved record carries a present value. record.status
  // is a required string on RegistryRecord, so this branch is effectively
  // always taken for a real GA record; the guard mirrors the other
  // record-derived fields' isPresentNonEmpty convention.
  if (isPresentNonEmpty(record.status)) {
    fields.registryStatus = record.status;
    fields.statusUpdatedAt = now;
  } else {
    skipped.push("registryStatus");
  }
  if (isPresentNonEmpty(record.recordId)) {
    fields.registryRecordId = record.recordId;
  } else {
    skipped.push("registryRecordId");
  }

  if (skipped.length > 0) {
    console.warn(
      `GA merge-upsert for agent "${record.recordId}": skipping empty/absent record-derived fields to avoid overwriting cache values: ${skipped.join(", ")}`,
    );
  }
  return fields;
}

/**
 * Defaults the GA merge applies so a cache row always satisfies the GraphQL
 * AgentConfig non-null fields (see utils/agent-config-contract.ts).
 *
 * `buildGaMergeFields` only emits what the record carries, so a record
 * without a usable descriptor config, name or state would leave the row
 * without them. This returns the fallbacks for exactly the fields the merge
 * leaves unset AND the existing row does not already hold a usable value for:
 * config `{}` + `configStatus: "incomplete"`, name = recordId, state
 * "inactive".
 *
 * `existing` is the current row: `null` when it does not exist, `undefined`
 * when it could not be read. With an unreadable row the values are returned
 * for if_not_exists use only and `configStatus` is withheld, since the row may
 * already hold a good config. `overwrite` names defaults that must replace a
 * present-but-unusable existing value rather than fill an absent one.
 */
export function buildGaMergeDefaults(
  resourceType: ResourceType,
  record: RegistryRecord,
  fields: Record<string, unknown>,
  existing: Record<string, unknown> | null | undefined,
): { values: Record<string, unknown>; overwrite: Set<string> } {
  const values: Record<string, unknown> = {};
  const overwrite = new Set<string>();
  if (resourceType !== "agent") return { values, overwrite };

  const known = existing !== undefined;
  const current = existing ?? {};
  const usableString = (v: unknown): boolean =>
    typeof v === "string" && v.trim() !== "";

  if (fields.config === undefined) {
    if (parseAgentConfigObject(current.config) === undefined) {
      // Empty map, matching the existing new-row default for agent configs.
      values.config = {};
      if (known) {
        values.configStatus = "incomplete";
        if (current.config !== undefined) overwrite.add("config");
      }
    }
  } else if (
    missingAgentConfigParts(fields.config, record.recordId).length > 0
  ) {
    values.configStatus = "incomplete";
  }

  // The merge fields already carry configStatus when buildGaMergeFields
  // flagged the config; the SET clause must name each attribute once.
  if ("configStatus" in fields) delete values.configStatus;

  if (fields.name === undefined && !usableString(current.name)) {
    values.name = record.recordId;
    if (known && current.name !== undefined) overwrite.add("name");
  }
  if (fields.state === undefined && !usableString(current.state)) {
    values.state = "inactive";
    if (known && current.state !== undefined) overwrite.add("state");
  }
  return { values, overwrite };
}

// ---------------------------------------------------------------------------
// Name-keyed row sync (approval-cache dual-key fix)
// ---------------------------------------------------------------------------

/**
 * If a name-keyed agent row exists in the agents cache table AND differs
 * from the registryRecordId, copies the registryStatus / statusUpdatedAt /
 * decidedBy fields onto it so the dispatch gate — which reads by agent NAME
 * — sees the current approval state rather than a stale DRAFT.
 *
 * Conditional on existence: NEVER creates a new name-keyed row. The row
 * must already have been created during agent registration for this update
 * to land.
 *
 * Org guard (C16): refuses to overwrite a name-keyed row that belongs to a
 * different organisation.  Uses a ConditionExpression on the UpdateItem for
 * atomicity and emits a Citadel/RegistrySync NameKeyCollision metric on
 * collision.  "All Organizations" rows are system rows and cannot be claimed
 * by a tenant org.
 */

/**
 * Extracts `orgId` from a RegistryRecord's customDescriptorContent metadata.
 * Returns `undefined` when the descriptor is absent or does not contain an orgId.
 */
export function extractOrgIdFromRecord(
  record: RegistryRecord,
): string | undefined {
  const meta = deserializeCustomMetadata(
    record.customDescriptorContent ?? null,
    AGENT_METADATA_DEFAULTS,
  );
  return isPresentNonEmpty(meta.orgId) ? meta.orgId : undefined;
}

export async function syncNameKeyedRow(
  tableName: string,
  registryRecordId: string,
  record: {
    name?: string;
    status?: string;
    recordId?: string;
    orgId?: string;
    /**
     * The registry record's own `updatedAt`. When present the write is ordered
     * by it (CIT-780): an older record version never replaces a newer one on
     * the name-keyed row. Callers without a record version (an approval
     * decision) leave it out and write unconditionally, as before.
     */
    updatedAt?: Date;
  },
  decidedBy?: string,
): Promise<void> {
  const nameKey =
    typeof record.name === "string" && record.name !== ""
      ? record.name
      : undefined;
  if (!nameKey || nameKey === registryRecordId) return;

  // Check if the name-keyed row exists and read its orgId for the org guard.
  let existing: Record<string, unknown> | undefined;
  try {
    const result = await docClient.send(
      new GetCommand({
        TableName: tableName,
        Key: { agentId: nameKey },
        ProjectionExpression:
          "agentId, orgId, registryRecordId, registryRecordUpdatedAt",
      }),
    );
    existing = result.Item as Record<string, unknown> | undefined;
  } catch (err) {
    console.error(
      `syncNameKeyedRow: GetItem for name-key "${nameKey}" failed:`,
      err,
    );
    return;
  }
  if (!existing) return;

  // -----------------------------------------------------------------------
  // Org guard (C16): refuse to overwrite a name-keyed row that belongs to a
  // different organisation.  The ConditionExpression on the UpdateItem below
  // makes the check atomic, but we pre-flight here for a clear log message
  // and metric before even attempting the write.
  // -----------------------------------------------------------------------
  const blankToUndefined = (v: unknown): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
  const rowOrgId = blankToUndefined(existing.orgId);
  const recordOrgId = blankToUndefined(record.orgId);

  // If the existing row has an orgId that is NOT "All Organizations" and
  // differs from the incoming record's org, skip the write.  An existing
  // "All Organizations" row is a system row — it must NOT be claimed by a
  // tenant org, so we also skip when the record org differs from ALL_ORGS.
  if (
    rowOrgId &&
    recordOrgId &&
    rowOrgId !== recordOrgId &&
    rowOrgId !== ALL_ORGS
  ) {
    console.warn(
      `syncNameKeyedRow: skipping update for name-key "${nameKey}" — ` +
        `org mismatch (row=${rowOrgId}, record=${recordOrgId}, ` +
        `recordId="${registryRecordId}")`,
    );
    await emitNameKeyCollisionMetric(nameKey, rowOrgId, recordOrgId);
    return;
  }

  // When the existing row has no orgId but belongs to a DIFFERENT record,
  // treat it as a collision — the row was created before org tagging and
  // should not be silently claimed.
  if (
    !rowOrgId &&
    typeof existing.registryRecordId === "string" &&
    existing.registryRecordId !== registryRecordId
  ) {
    console.warn(
      `syncNameKeyedRow: skipping update for name-key "${nameKey}" — ` +
        `row has no orgId but belongs to a different record ` +
        `(row.registryRecordId="${existing.registryRecordId}", ` +
        `incoming="${registryRecordId}")`,
    );
    await emitNameKeyCollisionMetric(
      nameKey,
      "unknown",
      recordOrgId ?? "unknown",
    );
    return;
  }

  // If the existing row IS an "All Organizations" (system) row, no tenant
  // record may overwrite it — skip.
  if (rowOrgId === ALL_ORGS && recordOrgId && recordOrgId !== ALL_ORGS) {
    console.warn(
      `syncNameKeyedRow: skipping update for name-key "${nameKey}" — ` +
        `row belongs to "${ALL_ORGS}", cannot be claimed by org="${recordOrgId}"`,
    );
    await emitNameKeyCollisionMetric(nameKey, ALL_ORGS, recordOrgId);
    return;
  }

  const version =
    record.updatedAt instanceof Date &&
    !Number.isNaN(record.updatedAt.getTime())
      ? record.updatedAt.toISOString()
      : undefined;
  const heldVersion = existing.registryRecordUpdatedAt;
  if (version && typeof heldVersion === "string" && heldVersion > version) {
    console.log(
      `syncNameKeyedRow: name-key "${nameKey}" already current ` +
        `(row version ${heldVersion} is newer than ${version}), skipping`,
    );
    return;
  }

  const now = new Date().toISOString();
  const names: Record<string, string> = {
    "#agentId": "agentId",
    "#registryStatus": "registryStatus",
    "#statusUpdatedAt": "statusUpdatedAt",
    "#registryRecordId": "registryRecordId",
    "#orgId": "orgId",
  };
  const values: Record<string, unknown> = {
    ":registryStatus": record.status,
    ":statusUpdatedAt": now,
    ":registryRecordId": registryRecordId,
  };
  let updateExpr =
    "SET #registryStatus = :registryStatus, #statusUpdatedAt = :statusUpdatedAt, #registryRecordId = :registryRecordId";

  if (decidedBy !== undefined) {
    names["#decidedBy"] = "decidedBy";
    values[":decidedBy"] = decidedBy;
    updateExpr += ", #decidedBy = :decidedBy";
  }

  // Atomic org guard: only proceed if the row's orgId is absent, matches
  // the record's org, or is the "All Organizations" sentinel.
  // This catches races where the pre-flight check passed but another writer
  // changed the row's orgId between our Get and this Update.
  const orgConditionParts = [
    "attribute_not_exists(#orgId)",
    "#orgId = :emptyStr",
  ];
  values[":emptyStr"] = "";
  if (recordOrgId) {
    orgConditionParts.push("#orgId = :recordOrg");
    values[":recordOrg"] = recordOrgId;
  }
  orgConditionParts.push("#orgId = :allOrgs");
  values[":allOrgs"] = ALL_ORGS;

  // Record-version ordering (CIT-780): two invocations that interleave must
  // not leave the older record version on the row the dispatch gate reads.
  const setClauses: string[] = [];
  const versionCondition = applyRecordVersionOrdering(
    record,
    "live",
    "nk",
    names,
    values,
    setClauses,
  );
  if (versionCondition) updateExpr += `, ${setClauses.join(", ")}`;

  const conditionExpression =
    `attribute_exists(#agentId) AND (${orgConditionParts.join(" OR ")})` +
    (versionCondition ? ` AND (${versionCondition})` : "");

  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { agentId: nameKey },
        ConditionExpression: conditionExpression,
        UpdateExpression: updateExpr,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
    console.log(
      `syncNameKeyedRow: updated name-key "${nameKey}" with registryStatus=${record.status} from recordId="${registryRecordId}"`,
    );
  } catch (err: unknown) {
    if (
      err instanceof Error &&
      err.name === "ConditionalCheckFailedException"
    ) {
      if (versionCondition) {
        // The condition also holds the version rule. A refusal for that
        // reason means the row is already current, not a name-key collision.
        const reread = await docClient
          .send(
            new GetCommand({
              TableName: tableName,
              Key: { agentId: nameKey },
              ProjectionExpression: "registryRecordUpdatedAt",
            }),
          )
          .catch((rereadErr: unknown) => {
            console.error(
              `syncNameKeyedRow: re-read of name-key "${nameKey}" failed:`,
              rereadErr,
            );
            return undefined;
          });
        const nowHeld = reread?.Item?.registryRecordUpdatedAt;
        if (version && typeof nowHeld === "string" && nowHeld > version) {
          console.log(
            `syncNameKeyedRow: name-key "${nameKey}" already current ` +
              `(row version ${nowHeld} is newer than ${version}), skipping`,
          );
          return;
        }
      }
      // Row was deleted between Get and Update, or org mismatch (race).
      console.warn(
        `syncNameKeyedRow: conditional check failed for name-key "${nameKey}" ` +
          `(row deleted or org mismatch race, recordId="${registryRecordId}")`,
      );
      await emitNameKeyCollisionMetric(
        nameKey,
        "conditional-failure",
        recordOrgId ?? "unknown",
      );
      return;
    }
    console.error(
      `syncNameKeyedRow: UpdateItem for name-key "${nameKey}" failed:`,
      err,
    );
  }
}

/**
 * Emits a CloudWatch `NameKeyCollision` metric when a name-keyed cache write
 * is refused because the existing row belongs to a different organisation.
 */
async function emitNameKeyCollisionMetric(
  nameKey: string,
  existingOrg: string,
  incomingOrg: string,
): Promise<void> {
  try {
    await cwClient.send(
      new PutMetricDataCommand({
        Namespace: "Citadel/RegistrySync",
        MetricData: [
          {
            MetricName: "NameKeyCollision",
            Value: 1,
            Unit: "Count",
            Timestamp: new Date(),
            Dimensions: [
              { Name: "NameKey", Value: nameKey },
              { Name: "ExistingOrg", Value: existingOrg },
              { Name: "IncomingOrg", Value: incomingOrg },
            ],
          },
        ],
      }),
    );
  } catch (metricErr) {
    console.error("Failed to emit NameKeyCollision metric:", metricErr);
  }
}

/** Row attribute holding the registry record's own `updatedAt` (ISO, ms). */
const REGISTRY_RECORD_UPDATED_AT = "registryRecordUpdatedAt";

/**
 * Orders live GA writes by the registry record's own `updatedAt`, which has
 * millisecond resolution, instead of by the EventBridge `time`, which has
 * one-second resolution (CIT-780). Adds the attribute to the SET clauses and
 * returns the ConditionExpression that refuses a write whose record version
 * is older than the version the row already holds. An equal version passes,
 * so a replay stays idempotent. Returns undefined, and writes nothing, when
 * there is no event (offline resync) or the record carries no `updatedAt`.
 * A row without the attribute (written before this field) always passes.
 */
function applyRecordVersionOrdering(
  record: { updatedAt?: Date },
  eventTime: string | undefined,
  prefix: string,
  names: Record<string, string>,
  values: Record<string, unknown>,
  setClauses: string[],
): string | undefined {
  if (!eventTime || !(record.updatedAt instanceof Date)) return undefined;
  if (Number.isNaN(record.updatedAt.getTime())) return undefined;
  const nameKey = `#${prefix}${REGISTRY_RECORD_UPDATED_AT}`;
  const valueKey = `:${prefix}${REGISTRY_RECORD_UPDATED_AT}`;
  names[nameKey] = REGISTRY_RECORD_UPDATED_AT;
  values[valueKey] = record.updatedAt.toISOString();
  setClauses.push(`${nameKey} = ${valueKey}`);
  return `attribute_not_exists(${nameKey}) OR ${nameKey} <= ${valueKey}`;
}

/** What the stale-event guard reads from the row. */
interface StaleGuardRow {
  lastRegistryEventAt?: string;
  registryRecordUpdatedAt?: string;
  registryStatus?: string;
}

/**
 * Decides whether a hydrated GA event must be skipped. Returns the reason, or
 * undefined when the event is to be applied.
 *
 * - An event from an earlier second than the row's `lastRegistryEventAt` is
 *   stale (a DLQ redrive must not regress a newer state).
 * - An event of the same second is NOT stale by time alone: EventBridge time
 *   has one-second resolution, so the second of two events in one second is
 *   not older than the first. It is skipped only when the row already holds
 *   this record version and status (a replay), or a newer record version.
 * - A hydrated record older than the version the row holds is skipped
 *   whatever the event time.
 */
export function staleGaEventReason(
  eventTime: string,
  row: StaleGuardRow | undefined,
  record: RegistryRecord,
): string | undefined {
  if (!row) return undefined;
  const { lastRegistryEventAt: last } = row;
  if (last && eventTime < last) {
    return `event.time=${eventTime} < lastRegistryEventAt=${last}`;
  }
  const version =
    record.updatedAt instanceof Date &&
    !Number.isNaN(record.updatedAt.getTime())
      ? record.updatedAt.toISOString()
      : undefined;
  const held = row.registryRecordUpdatedAt;
  if (version && held && version < held) {
    return `hydrated record version ${version} is older than the row's ${held}`;
  }
  if (
    last &&
    eventTime === last &&
    version &&
    held === version &&
    row.registryStatus === record.status
  ) {
    return `event.time=${eventTime} replays a record version the row already holds`;
  }
  return undefined;
}

/**
 * Updates ONLY approval/status fields on a seeder-owned canonical row,
 * never touching config, orgId, projectionVersion, or citadelKind.
 * Used by the seeder guard in handleGaUpsert to prevent the GA merge path
 * from overwriting the seeder's full config with a sparse projection.
 *
 * The state it writes still obeys the config completeness rule: a row whose
 * config the supervisor cannot build a tool from is never set `active`, and
 * a complete one has any stale `configStatus` removed. `existing` is the row
 * as the caller read it; when omitted the row is read here. An unreadable row
 * leaves the mapped state alone.
 */
export async function syncSeederOwnedRow(
  tableName: string,
  resourceId: string,
  record: RegistryRecord,
  eventTime?: string,
  existing?: Record<string, unknown> | null,
): Promise<void> {
  const now = new Date().toISOString();
  const names: Record<string, string> = {
    "#updatedAt": "updatedAt",
  };
  const values: Record<string, unknown> = {
    ":updatedAt": now,
  };
  const setClauses: string[] = ["#updatedAt = :updatedAt"];
  let removeConfigStatus = false;

  if (eventTime) {
    names["#lastRegistryEventAt"] = "lastRegistryEventAt";
    values[":lastRegistryEventAt"] = eventTime;
    setClauses.push("#lastRegistryEventAt = :lastRegistryEventAt");
  }

  if (record.status) {
    names["#registryStatus"] = "registryStatus";
    values[":registryStatus"] = record.status;
    setClauses.push("#registryStatus = :registryStatus");

    names["#statusUpdatedAt"] = "statusUpdatedAt";
    values[":statusUpdatedAt"] = now;
    setClauses.push("#statusUpdatedAt = :statusUpdatedAt");

    // Map to internal state
    const mappedState = toInternalStateFromGaStatus(record.status);
    if (mappedState !== undefined) {
      let state: string = mappedState;
      const row =
        existing !== undefined
          ? existing
          : await readAgentRowConfig(
              docClient,
              tableName,
              resourceId,
              "syncSeederOwnedRow",
            );
      if (row) {
        const guarded = demoteIncompleteAgentConfig<{
          config: unknown;
          state?: string;
          configStatus?: string;
        }>(
          { config: row.config, state: mappedState },
          {
            source: "registry-sync",
            agentId: resourceId,
            registryStatus: record.status,
          },
        );
        state = guarded.state ?? mappedState;
        names["#configStatus"] = "configStatus";
        if (guarded.configStatus !== undefined) {
          values[":configStatus"] = guarded.configStatus;
          setClauses.push("#configStatus = :configStatus");
        } else {
          removeConfigStatus = true;
        }
      }
      names["#state"] = "state";
      values[":state"] = state;
      setClauses.push("#state = :state");
    }
  }

  if (record.recordId) {
    names["#registryRecordId"] = "registryRecordId";
    values[":registryRecordId"] = record.recordId;
    setClauses.push("#registryRecordId = :registryRecordId");
  }

  // Decision audit fields from the descriptor
  const meta = deserializeCustomMetadata(
    record.customDescriptorContent ?? null,
    AGENT_METADATA_DEFAULTS,
  );
  if (isPresentNonEmpty(meta.decidedBy as string | undefined)) {
    names["#decidedBy"] = "decidedBy";
    values[":decidedBy"] = meta.decidedBy;
    setClauses.push("#decidedBy = :decidedBy");
  }
  if (isPresentNonEmpty(meta.decidedAt as string | undefined)) {
    names["#decidedAt"] = "decidedAt";
    values[":decidedAt"] = meta.decidedAt;
    setClauses.push("#decidedAt = :decidedAt");
  }

  const condition = applyRecordVersionOrdering(
    record,
    eventTime,
    "",
    names,
    values,
    setClauses,
  );
  await docClient.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { agentId: resourceId },
      UpdateExpression:
        `SET ${setClauses.join(", ")}` +
        (removeConfigStatus ? " REMOVE #configStatus" : ""),
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ...(condition ? { ConditionExpression: condition } : {}),
    }),
  );
  console.log(
    `syncSeederOwnedRow: updated seeder-owned row "${resourceId}" ` +
      `(status=${record.status}, config preserved)`,
  );
}

/**
 * GA upsert — MERGE semantics via UpdateCommand. Only SETs fields derived
 * from the hydrated record; never REMOVEs or overwrites attributes with no
 * source in the record (config, createdBy, sourceProjectId when absent),
 * and preserves the existing DDB state on an unrecognized descriptor state
 * instead of forcing "inactive".
 */
export async function handleGaUpsert(
  tableName: string,
  resourceType: ResourceType,
  resourceId: string,
  record: RegistryRecord,
  eventTime?: string,
): Promise<void> {
  // Kind guard: the registry lists apps and agents under one `agent` type;
  // only agent records belong in the agent catalogue (CIT-544 / CIT-517).
  if (
    resourceType === "agent" &&
    skipNonAgentRecord("handleGaUpsert", record)
  ) {
    return;
  }

  // -----------------------------------------------------------------------
  // Seeder guard: if the existing recordId-keyed row was written by
  // seedConfig (createdBy='seedConfig' AND projectionVersion present),
  // OR a pointer row references this resourceId via _canonicalRecordId,
  // the canonical row already carries full config + projection fields.
  // Only update approval/status fields — never overwrite config, orgId,
  // or projection metadata.
  // -----------------------------------------------------------------------
  // Track existing sourceProjectId for the divergence warning below.
  let existingSourceProjectId: string | undefined;
  // The current row (null = absent, undefined = could not be read), used to
  // decide which contract defaults the merge must fill (buildGaMergeDefaults).
  let existingRow: Record<string, unknown> | null | undefined;

  if (resourceType === "agent") {
    try {
      const existing = await docClient.send(
        new GetCommand({
          TableName: tableName,
          Key: { agentId: resourceId },
          ProjectionExpression:
            "createdBy, projectionVersion, sourceProjectId, #cfg, #nm, #st",
          ExpressionAttributeNames: {
            "#cfg": "config",
            "#nm": "name",
            "#st": "state",
          },
        }),
      );
      existingRow =
        (existing.Item as Record<string, unknown> | undefined) ?? null;
      let isSeederOwned =
        existing.Item?.createdBy === "seedConfig" &&
        existing.Item?.projectionVersion != null;

      // Capture for the sourceProjectId divergence warning (emitted later).
      if (typeof existing.Item?.sourceProjectId === "string") {
        existingSourceProjectId = existing.Item.sourceProjectId;
      }

      // Fallback: check for a pointer row whose _canonicalRecordId matches
      // this resourceId (handles damaged rows missing createdBy).
      // Look up by the record's display name — the seeder creates pointer
      // rows keyed by name with _canonicalRecordId pointing to the
      // recordId.  A Scan with Limit would cap evaluated items BEFORE
      // the filter and miss the pointer unless it happened to be the
      // first row (CIT-252 lesson).
      if (!isSeederOwned && existing.Item && record.name) {
        const namesToCheck = new Set<string>();
        namesToCheck.add(record.name);
        // If the sanitised/slug form differs from the display name, check
        // that variant too (today they are identical, but guard against
        // future divergence).
        const sanitised = record.name.toLowerCase().replace(/\s+/g, "-");
        if (sanitised !== record.name) {
          namesToCheck.add(sanitised);
        }
        for (const candidateName of namesToCheck) {
          if (candidateName === resourceId) continue; // skip — same key as the canonical row
          try {
            const pointerGet = await docClient.send(
              new GetCommand({
                TableName: tableName,
                Key: { agentId: candidateName },
                ProjectionExpression: "#c",
                ExpressionAttributeNames: { "#c": "_canonicalRecordId" },
              }),
            );
            if (pointerGet.Item?._canonicalRecordId === resourceId) {
              isSeederOwned = true;
              break;
            }
          } catch {
            // Best-effort pointer check — fall through if it fails.
          }
        }
      }

      if (isSeederOwned) {
        await syncSeederOwnedRow(
          tableName,
          resourceId,
          record,
          eventTime,
          existingRow,
        );
        return;
      }
    } catch (err) {
      // Best-effort: if the guard check fails, fall through to the
      // standard merge-upsert path (which is safe but may overwrite
      // config with a sparse projection).
      console.warn(
        `handleGaUpsert: seeder-guard check failed for "${resourceId}" (falling through):`,
        err,
      );
    }
  }

  const fields = buildGaMergeFields(resourceType, record, existingRow);

  // Warn when the descriptor's sourceProjectId differs from an existing
  // cached value — the if_not_exists guard in the SET clause keeps the
  // existing value, but operators should investigate the mismatch.
  if (
    typeof fields.sourceProjectId === "string" &&
    existingSourceProjectId !== undefined &&
    existingSourceProjectId !== fields.sourceProjectId
  ) {
    console.warn(
      `handleGaUpsert: sourceProjectId divergence for "${resourceId}": ` +
        `existing="${existingSourceProjectId}", descriptor="${fields.sourceProjectId}" — keeping existing`,
    );
  }

  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const setClauses: string[] = [];

  for (const [key, value] of Object.entries(fields)) {
    names[`#${key}`] = key;
    values[`:${key}`] = value;
    // sourceProjectId: use if_not_exists so we never silently overwrite a
    // different existing value (e.g. a re-fabrication into a new project
    // should not clobber the original attribution).
    if (key === "sourceProjectId") {
      setClauses.push(`#${key} = if_not_exists(#${key}, :${key})`);
    } else {
      setClauses.push(`#${key} = :${key}`);
    }
  }

  // Ensure newly-created items (where the key was absent) get a complete
  // cache row: config and createdAt default via if_not_exists so existing
  // items keep their values untouched. When the merge fields already carry
  // config (Citadel descriptor), skip the if_not_exists fallback — the
  // direct SET from the fields loop takes precedence.
  const defaults = buildGaMergeDefaults(
    resourceType,
    record,
    fields,
    existingRow,
  );
  if (!("config" in fields)) {
    names["#config"] = "config";
    values[":emptyConfig"] = resourceType === "tool" ? "" : {};
    setClauses.push(
      defaults.overwrite.has("config")
        ? "#config = :emptyConfig"
        : "#config = if_not_exists(#config, :emptyConfig)",
    );
  }
  // Fill name/state/configStatus the merge fields left unset, so the row
  // always satisfies the AgentConfig contract (never clobbering a usable value).
  for (const key of ["name", "state", "configStatus"] as const) {
    if (!(key in defaults.values)) continue;
    names[`#${key}`] = key;
    values[`:default_${key}`] = defaults.values[key];
    setClauses.push(
      defaults.overwrite.has(key) || key === "configStatus"
        ? `#${key} = :default_${key}`
        : `#${key} = if_not_exists(#${key}, :default_${key})`,
    );
  }

  // A complete config carries no configStatus (the convention every builder
  // follows), so a flag left by an earlier incomplete write is removed. Only
  // when completeness is known and the merge sets no configStatus itself: a
  // path may not be both SET and REMOVEd.
  const clearConfigStatus =
    resourceType === "agent" &&
    !("configStatus" in fields) &&
    !("configStatus" in defaults.values) &&
    (fields.config !== undefined ||
      (existingRow !== undefined && existingRow !== null)) &&
    missingAgentConfigParts(
      parseAgentConfigObject(
        fields.config !== undefined ? fields.config : existingRow?.config,
      ),
    ).length === 0;
  if (clearConfigStatus) names["#configStatus"] = "configStatus";

  names["#createdAt"] = "createdAt";
  const recordCreatedAt =
    record.createdAt instanceof Date
      ? record.createdAt.toISOString()
      : new Date().toISOString();
  values[":recordCreatedAt"] = recordCreatedAt;
  setClauses.push("#createdAt = if_not_exists(#createdAt, :recordCreatedAt)");

  // Record the event time for the stale-event guard: every applied GA
  // event writes its EventBridge `time` so future events can compare.
  if (eventTime) {
    names["#lastRegistryEventAt"] = "lastRegistryEventAt";
    values[":lastRegistryEventAt"] = eventTime;
    setClauses.push("#lastRegistryEventAt = :lastRegistryEventAt");
  }

  const versionCondition = applyRecordVersionOrdering(
    record,
    eventTime,
    "",
    names,
    values,
    setClauses,
  );
  const params: UpdateCommandInput = {
    TableName: tableName,
    Key: getKeyForResource(resourceType, resourceId),
    UpdateExpression:
      `SET ${setClauses.join(", ")}` +
      (clearConfigStatus ? " REMOVE #configStatus" : ""),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
    ...(versionCondition ? { ConditionExpression: versionCondition } : {}),
  };

  await docClient.send(new UpdateCommand(params));

  // Write the full projection row through the single shared writer (see
  // {@link writeProjectionRow}) so the list-from-projection path has a
  // complete, self-contained row for this resource. Best-effort: a
  // projection-write failure must not break the existing merge-upsert path
  // above, which already landed.
  try {
    await writeProjectionRow(
      docClient,
      tableName,
      resourceType,
      resourceId,
      record,
      eventTime,
    );
  } catch (err) {
    // A newer record version landed since the merge above: stop here so the
    // caller does not push this older version to the name-keyed row.
    if (
      err instanceof Error &&
      err.name === "ConditionalCheckFailedException"
    ) {
      throw err;
    }
    console.error(
      `handleGaUpsert: projection row write failed for ${resourceType} "${resourceId}" (best-effort):`,
      err,
    );
  }
}

/**
 * THE single shared writer for the full denormalized projection row
 * (agent/tool). Builds the row via {@link buildAgentProjectionRow} /
 * {@link buildToolProjectionRow} (registry-sync's own mapper — the same
 * mapper used by the live event-driven path above) and writes it with a
 * full-attribute `UpdateCommand` keyed by `recordId`, exactly matching the
 * ordering/version fields (`projectionVersion`, `projectedAt`,
 * `registryStatus`, `statusUpdatedAt`) that the live path sets — so a
 * later live registry-sync event is never rejected or made to regress by a
 * row this writer produced.
 *
 * Uses `UpdateCommand` (not `PutItem`) so an existing `lastRegistryEventAt`
 * is never dropped — the stale-event guard depends on it persisting across
 * events. When `eventTime` is supplied (the live event-driven call site),
 * it is folded into the same SET clause; callers with no event (e.g. an
 * offline resync) simply omit it and the row is written without it.
 *
 * Exported so both the live `handleGaUpsert` path above AND an offline
 * resync/backfill script can produce byte-for-byte the same projection row
 * shape through ONE writer — never a second, independently-maintained copy
 * of this attribute-flattening logic.
 *
 * Optional fields that are `undefined` on the built row (appId,
 * sourceProjectId, registryRecordId, manifest, config, createdBy, tags,
 * decidedBy, decidedAt, statusReason, integrationBindings,
 * dataStoreBindings — e.g. a fabricated agent/tool, which never carries an
 * appId) are OMITTED from the SET clause rather than written. DynamoDB's
 * document client rejects `undefined` inside ExpressionAttributeValues, and
 * omitting (rather than REMOVE-ing) the attribute preserves whatever value
 * may already exist on the row instead of deleting it.
 */
export async function writeProjectionRow(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  resourceType: ResourceType,
  resourceId: string,
  record: RegistryRecord,
  eventTime?: string,
): Promise<void> {
  // Offline resync and backfill callers reach this writer directly, so the
  // kind guard lives here as well as in handleGaUpsert.
  if (
    resourceType === "agent" &&
    skipNonAgentRecord("writeProjectionRow", record)
  ) {
    return;
  }

  // A record without a config must not wipe a hand-fixed one: when the row
  // already holds a non-empty config, project that config (so state and
  // configStatus follow it) and leave the attribute out of the SET clause.
  // `undefined` = the row could not be read, so the "{}" fallback is written
  // with if_not_exists and can never replace an existing value.
  let keepExistingConfig = false;
  let configIfNotExists = false;
  let configOverride: Record<string, unknown> | string | undefined;
  if (resourceType === "agent") {
    const recordMeta = deserializeCustomMetadata(
      record.customDescriptorContent ?? null,
      AGENT_METADATA_DEFAULTS,
    );
    if (isEmptyAgentConfig(recordMeta.config)) {
      const row = await readAgentRowConfig(
        docClient,
        tableName,
        resourceId,
        "writeProjectionRow",
      );
      if (row === undefined) {
        configIfNotExists = true;
      } else if (row !== null && !isEmptyAgentConfig(row.config)) {
        keepExistingConfig = true;
        configOverride = row.config as Record<string, unknown> | string;
        console.warn(
          `writeProjectionRow: keeping existing config for agent "${resourceId}", the record carries none`,
        );
      }
    }
  }

  const projectionRow =
    resourceType === "agent"
      ? buildAgentProjectionRow(record, configOverride)
      : buildToolProjectionRow(record);

  const projNames: Record<string, string> = {};
  const projValues: Record<string, unknown> = {};
  const projClauses: string[] = [];
  const projRemoves: string[] = [];

  const keyAttr = resourceType === "agent" ? "agentId" : "toolId";
  for (const [attr, value] of Object.entries(projectionRow)) {
    if (attr === keyAttr) continue; // skip the key attribute
    // Optional fields (appId, sourceProjectId, registryRecordId, decidedBy,
    // decidedAt, statusReason, etc.) are `undefined` on the row type when
    // the source record carries no value for them (e.g. fabricated
    // agents/tools never have an appId). Mirrors the omission convention
    // already used by buildGaMergeFields below: an absent value is left
    // OUT of the SET clause entirely rather than written as `undefined` or
    // REMOVEd — DynamoDB's document client throws on `undefined` inside
    // ExpressionAttributeValues, and omitting (vs. REMOVE) preserves
    // whatever may already exist on the row instead of deleting it. None
    // of the projection-row builders ever emit an explicit `null`; if one
    // starts to (meaning "delete this attribute"), it must be handled as
    // its own case with a REMOVE clause, not folded into this skip.
    if (value === undefined) continue;
    if (attr === "config" && keepExistingConfig) continue;
    const safeName = attr.replace(/[^a-zA-Z0-9_]/g, "_");
    projNames[`#p_${safeName}`] = attr;
    projValues[`:p_${safeName}`] = value;
    projClauses.push(
      attr === "config" && configIfNotExists
        ? `#p_${safeName} = if_not_exists(#p_${safeName}, :p_${safeName})`
        : `#p_${safeName} = :p_${safeName}`,
    );
  }

  // A complete agent row has no configStatus attribute (the builders omit
  // it), and an omitted attribute is never written, so a flag left by an
  // earlier incomplete write is removed explicitly.
  if (
    resourceType === "agent" &&
    (projectionRow as AgentProjectionRow).configStatus === undefined
  ) {
    projNames["#p_configStatus"] = "configStatus";
    projRemoves.push("#p_configStatus");
  }

  // Ensure lastRegistryEventAt is set (and never regressed)
  if (eventTime) {
    projNames["#p_lastRegistryEventAt"] = "lastRegistryEventAt";
    projValues[":p_lastRegistryEventAt"] = eventTime;
    // Only SET if not already in the projection row's clauses
    if (!projClauses.some((c) => c.includes("#p_lastRegistryEventAt"))) {
      projClauses.push("#p_lastRegistryEventAt = :p_lastRegistryEventAt");
    }
  }

  const projCondition = applyRecordVersionOrdering(
    record,
    eventTime,
    "p_",
    projNames,
    projValues,
    projClauses,
  );

  await docClient.send(
    new UpdateCommand({
      TableName: tableName,
      Key: getKeyForResource(resourceType, resourceId),
      UpdateExpression:
        `SET ${projClauses.join(", ")}` +
        (projRemoves.length > 0 ? ` REMOVE ${projRemoves.join(", ")}` : ""),
      ExpressionAttributeNames: projNames,
      ExpressionAttributeValues: projValues,
      ...(projCondition ? { ConditionExpression: projCondition } : {}),
    }),
  );
}

// ---------------------------------------------------------------------------
// Cache operations
// ---------------------------------------------------------------------------

/**
 * Handles CREATED and UPDATED events — full PutItem with conditional write
 * for idempotency. Only writes if the record doesn't exist or the incoming
 * updatedAt is newer.
 */
export async function handleCreateOrUpdate(
  tableName: string,
  resourceType: ResourceType,
  resourceId: string,
  resource: RegistryResourcePayload,
): Promise<void> {
  const item =
    resourceType === "agent"
      ? buildAgentCacheRecord(resourceId, resource)
      : buildToolCacheRecord(resourceId, resource);

  const keyAttr = resourceType === "agent" ? "agentId" : "toolId";

  const params: PutCommandInput = {
    TableName: tableName,
    Item: item,
    // Idempotency: only write if record doesn't exist or incoming updatedAt is newer
    ConditionExpression: `attribute_not_exists(#key) OR #updatedAt < :newUpdatedAt`,
    ExpressionAttributeNames: {
      "#key": keyAttr,
      "#updatedAt": "updatedAt",
    },
    ExpressionAttributeValues: {
      ":newUpdatedAt": item.updatedAt,
    },
  };

  await docClient.send(new PutCommand(params));
}

/**
 * Handles DELETED events — DeleteItem by resource ID.
 */
export async function handleDelete(
  tableName: string,
  resourceType: ResourceType,
  resourceId: string,
): Promise<void> {
  const params: DeleteCommandInput = {
    TableName: tableName,
    Key: getKeyForResource(resourceType, resourceId),
  };

  await docClient.send(new DeleteCommand(params));
}

/**
 * Handles STATUS_CHANGED events — updates only the state field using the
 * status mapping. Uses a conditional write for idempotency.
 *
 * For an agent the mapped state obeys the config completeness rule: the
 * row's config is read first, and one the supervisor cannot build a tool
 * from is written `inactive` with `configStatus: "incomplete"`, whatever the
 * new status says. A complete config has a stale `configStatus` removed. An
 * unreadable or absent row leaves the mapped state alone (an absent row
 * fails the condition anyway).
 */
export async function handleStatusChanged(
  tableName: string,
  resourceType: ResourceType,
  resourceId: string,
  newStatus: string,
): Promise<void> {
  const mappedState = toInternalState(newStatus);
  const keyAttr = resourceType === "agent" ? "agentId" : "toolId";
  const now = new Date().toISOString();

  let newState = mappedState;
  let incomplete = false;
  let complete = false;
  if (resourceType === "agent") {
    const row = await readAgentRowConfig(
      docClient,
      tableName,
      resourceId,
      "handleStatusChanged",
    );
    if (row) {
      const guarded = demoteIncompleteAgentConfig<{
        config: unknown;
        state?: string;
        configStatus?: string;
      }>(
        { config: row.config, state: mappedState },
        {
          source: "registry-sync",
          agentId: resourceId,
          registryStatus: newStatus,
        },
      );
      incomplete = guarded.configStatus !== undefined;
      complete = !incomplete;
      newState = guarded.state ?? mappedState;
    }
  }

  const names: Record<string, string> = {
    "#key": keyAttr,
    "#state": "state",
    "#updatedAt": "updatedAt",
    "#registryStatus": "registryStatus",
    "#statusUpdatedAt": "statusUpdatedAt",
  };
  const values: Record<string, unknown> = {
    ":newState": newState,
    ":now": now,
    ":newStatus": newStatus,
  };
  // registryStatus is SET to the RAW newStatus (never the mapped internal
  // state) alongside #state, so the denormalized approval signal reflects
  // the true registry status even when it maps to the same internal `state`
  // as before.
  let updateExpression =
    "SET #state = :newState, #updatedAt = :now, #registryStatus = :newStatus, #statusUpdatedAt = :now";
  // Idempotency: only update if the state is actually different
  let condition = `attribute_exists(#key) AND (attribute_not_exists(#state) OR #state <> :newState)`;

  if (incomplete) {
    names["#configStatus"] = "configStatus";
    values[":configStatus"] = "incomplete";
    updateExpression += ", #configStatus = :configStatus";
    // A row already held inactive for its config would match the state-only
    // condition and drop the new registryStatus, so also let the write
    // through when the status or the flag changes.
    condition =
      `attribute_exists(#key) AND (attribute_not_exists(#state) OR #state <> :newState` +
      ` OR attribute_not_exists(#registryStatus) OR #registryStatus <> :newStatus` +
      ` OR attribute_not_exists(#configStatus) OR #configStatus <> :configStatus)`;
  } else if (complete) {
    names["#configStatus"] = "configStatus";
    updateExpression += " REMOVE #configStatus";
    // A row whose state already equals the mapped state would fail the
    // state-only condition and keep a stale incomplete marker after a
    // complete config landed, so also let the write through when the marker
    // is present.
    condition =
      `attribute_exists(#key) AND (attribute_not_exists(#state) OR #state <> :newState` +
      ` OR attribute_exists(#configStatus))`;
  }

  const params: UpdateCommandInput = {
    TableName: tableName,
    Key: getKeyForResource(resourceType, resourceId),
    UpdateExpression: updateExpression,
    ConditionExpression: condition,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  };

  await docClient.send(new UpdateCommand(params));
}

// ---------------------------------------------------------------------------
// DLQ + CloudWatch helpers
// ---------------------------------------------------------------------------

/**
 * Sends a failed event to the dead-letter queue for later inspection.
 */
export async function sendToDlq(event: unknown, reason: string): Promise<void> {
  try {
    await sqsClient.send(
      new SendMessageCommand({
        QueueUrl: DLQ_URL,
        MessageBody: JSON.stringify({
          event,
          reason,
          timestamp: new Date().toISOString(),
        }),
      }),
    );
    console.log(`Event sent to DLQ: ${reason}`);
  } catch (dlqErr) {
    // Best-effort — log but don't mask the original error
    console.error("Failed to send event to DLQ:", dlqErr);
  }
}

/**
 * Emits a CloudWatch `SyncFailure` metric so alarms can fire.
 */
export async function emitSyncFailureMetric(): Promise<void> {
  try {
    await cwClient.send(
      new PutMetricDataCommand({
        Namespace: "RegistrySync",
        MetricData: [
          {
            MetricName: "SyncFailure",
            Value: 1,
            Unit: "Count",
            Timestamp: new Date(),
          },
        ],
      }),
    );
  } catch (metricErr) {
    // Best-effort — log but don't mask the original error
    console.error("Failed to emit SyncFailure metric:", metricErr);
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// GA record hydration
// ---------------------------------------------------------------------------

/**
 * Maps a hydrated RegistryRecord (from RegistryService.getResource) onto the
 * RegistryResourcePayload shape the existing cache-record builders expect,
 * so the GA path reuses buildAgentCacheRecord/buildToolCacheRecord unchanged.
 */
export function recordToResourcePayload(
  record: RegistryRecord,
): RegistryResourcePayload {
  return {
    name: record.name,
    description: record.description,
    customDescriptorContent: record.customDescriptorContent ?? null,
    createdAt: record.createdAt?.toISOString(),
    updatedAt: record.updatedAt?.toISOString(),
  };
}

/**
 * Resolves the resourceType for a GA record by attempting an agent fetch
 * first, falling back to tool on TypeMismatchError. Returns null if the
 * record does not exist (deleted before the event was processed, or a
 * transient GA read-after-write gap).
 */
export async function resolveGaRecord(
  recordId: string,
): Promise<{ resourceType: ResourceType; record: RegistryRecord } | null> {
  const registry = getRegistryService();
  try {
    const record = await registry.getResource("agent", recordId);
    if (record) {
      return { resourceType: "agent", record };
    }
  } catch (err) {
    if (!(err instanceof TypeMismatchError)) {
      throw err;
    }
  }

  const toolRecord = await registry.getResource("tool", recordId);
  if (!toolRecord) {
    return null;
  }
  return { resourceType: "tool", record: toolRecord };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export const handler = async (event: RegistryEvent): Promise<void> => {
  console.log("Registry sync event received:", JSON.stringify(event, null, 2));

  // Validate event structure — malformed events go to DLQ, no retry
  const validationError = validateEvent(event);
  if (validationError) {
    console.error(`Invalid event: ${validationError}`);
    await sendToDlq(event, `Malformed event: ${validationError}`);
    throw new Error(`Malformed registry sync event: ${validationError}`);
  }

  if (isGaRecordDetailType(event["detail-type"])) {
    await handleGaEvent(event);
    return;
  }

  const { resourceId, resourceType, eventType, resource, newStatus } =
    event.detail as RegistryEventDetail;
  const tableName = getTableForResourceType(resourceType);

  console.log(
    `Processing ${eventType} event for ${resourceType} "${resourceId}" → table "${tableName}"`,
  );

  try {
    switch (eventType) {
      case "CREATED":
      case "UPDATED": {
        if (!resource) {
          console.warn(
            `No resource payload in ${eventType} event for "${resourceId}", skipping`,
          );
          return;
        }
        await handleCreateOrUpdate(
          tableName,
          resourceType,
          resourceId,
          resource,
        );
        console.log(
          `Cache ${eventType.toLowerCase()} for ${resourceType} "${resourceId}" in ${tableName}`,
        );
        break;
      }
      case "DELETED": {
        await handleDelete(tableName, resourceType, resourceId);
        console.log(
          `Cache deleted for ${resourceType} "${resourceId}" from ${tableName}`,
        );
        break;
      }
      case "STATUS_CHANGED": {
        if (!newStatus) {
          console.warn(
            `No newStatus in STATUS_CHANGED event for "${resourceId}", skipping`,
          );
          return;
        }
        await handleStatusChanged(
          tableName,
          resourceType,
          resourceId,
          newStatus,
        );
        console.log(
          `Cache status updated for ${resourceType} "${resourceId}" to "${newStatus}"`,
        );
        break;
      }
      default:
        console.warn(`Unhandled eventType: ${eventType}`);
    }
  } catch (err: unknown) {
    // Swallow ConditionalCheckFailedException — idempotency, record already current
    if (
      err instanceof Error &&
      err.name === "ConditionalCheckFailedException"
    ) {
      console.log(
        `Conditional check failed for ${resourceType} "${resourceId}" — record already current, skipping`,
      );
      return;
    }

    // DynamoDB write failure — route to DLQ and emit metric, then re-throw
    console.error(
      `DynamoDB write failure for ${resourceType} "${resourceId}":`,
      err,
    );
    await sendToDlq(
      event,
      `DynamoDB write failure: ${err instanceof Error ? err.message : String(err)}`,
    );
    await emitSyncFailureMetric();
    throw err;
  }
};

/**
 * Handles GA "Registry Record State changed to <State>" events: hydrates
 * the record via RegistryService, then routes it through the existing
 * create-or-update cache path (a Draft/Approved state change always maps
 * to an upsert — there is no separate DELETED signal in this GA detail-type
 * family, and STATUS_CHANGED-only updates are naturally idempotent via the
 * same conditional PutCommand used for CREATED/UPDATED).
 */
async function handleGaEvent(event: RegistryEvent): Promise<void> {
  const { registryRecordId } = event.detail as GaRegistryEventDetail;

  let resolved: { resourceType: ResourceType; record: RegistryRecord } | null;
  try {
    resolved = await resolveGaRecord(registryRecordId);
  } catch (err) {
    console.error(
      `Failed to hydrate GA registry record "${registryRecordId}":`,
      err,
    );
    await sendToDlq(
      event,
      `Registry hydration failure: ${err instanceof Error ? err.message : String(err)}`,
    );
    await emitSyncFailureMetric();
    throw err;
  }

  if (!resolved) {
    console.warn(
      `GA registry record "${registryRecordId}" not found, sending to DLQ`,
    );
    await sendToDlq(event, `Registry record not found: ${registryRecordId}`);
    return;
  }

  const { resourceType, record } = resolved;
  const tableName = getTableForResourceType(resourceType);

  // Kind guard: an app record is not projected into the agent catalogue, and
  // must not reach the name-keyed approval sync below either.
  if (resourceType === "agent" && skipNonAgentRecord("handleGaEvent", record)) {
    return;
  }

  // -----------------------------------------------------------------------
  // Stale-event guard (CIT-780). EventBridge `time` has one-second
  // resolution, so two events in the same second are not ordered by it: only
  // an event from an EARLIER second is stale. Within a second the decision
  // comes from the registry record itself: the record was just hydrated live,
  // so it is applied unless the row already holds this record version (a
  // replay) or a newer one. The write repeats the version check as a
  // ConditionExpression, so two invocations that interleave cannot leave the
  // older record version on the row.
  // -----------------------------------------------------------------------
  const eventTime = event.time;
  if (eventTime) {
    try {
      const keyAttr = resourceType === "agent" ? "agentId" : "toolId";
      const existing = await docClient.send(
        new GetCommand({
          TableName: tableName,
          Key: { [keyAttr]: registryRecordId },
          ProjectionExpression:
            "lastRegistryEventAt, registryRecordUpdatedAt, registryStatus",
        }),
      );
      const reason = staleGaEventReason(
        eventTime,
        existing.Item as StaleGuardRow | undefined,
        record,
      );
      if (reason) {
        console.log(
          `Stale GA event for ${resourceType} "${registryRecordId}": ${reason}, skipping`,
        );
        return;
      }
    } catch (err) {
      // Best-effort: if the guard read fails, proceed with the write
      console.warn(
        `Stale-event guard read failed for "${registryRecordId}" (proceeding):`,
        err,
      );
    }
  }

  try {
    await handleGaUpsert(
      tableName,
      resourceType,
      registryRecordId,
      record,
      eventTime,
    );
    console.log(
      `Cache merge-upsert for ${resourceType} "${registryRecordId}" in ${tableName} (GA event)`,
    );

    // Dual-key fix: if an agent's name differs from its registryRecordId
    // and a name-keyed row exists, propagate approval fields to it so the
    // dispatch gate (which reads by name) sees the current status.
    if (resourceType === "agent") {
      // Extract orgId from the record's descriptor metadata so
      // syncNameKeyedRow can enforce the cross-org guard (C16).
      const gaOrgId = extractOrgIdFromRecord(record);
      // `...record` carries `updatedAt`, so the name-keyed write is ordered
      // by the record version like the other live writes (CIT-780).
      await syncNameKeyedRow(tableName, registryRecordId, {
        ...record,
        orgId: gaOrgId,
      });
    }
  } catch (err: unknown) {
    if (
      err instanceof Error &&
      err.name === "ConditionalCheckFailedException"
    ) {
      console.log(
        `Conditional check failed for ${resourceType} "${registryRecordId}" — record already current, skipping`,
      );
      return;
    }

    console.error(
      `DynamoDB write failure for ${resourceType} "${registryRecordId}":`,
      err,
    );
    await sendToDlq(
      event,
      `DynamoDB write failure: ${err instanceof Error ? err.message : String(err)}`,
    );
    await emitSyncFailureMetric();
    throw err;
  }
}
