/**
 * Registry-native AgentApp-shape resolver. PR 6a of the AgentCore Registry
 * governance retrofit — replaces the PR-3 shim now that the @deprecated
 * `type AgentApp` has been removed from schema.graphql and renamed to
 * `type RegistryAgentRecord`.
 *
 * The 22 AppSync resolver wirings that previously targeted this module as
 * `agent-app-shim-resolver.ts` continue to dispatch on the same field names
 * (getApp, listApps, createApp, …). Only the GraphQL return TYPE changed
 * from `AgentApp` to `RegistryAgentRecord`; the runtime projection shape,
 * the 22 handler branches, and the RegistryService customDescriptorContent
 * manifest schema are all preserved verbatim.
 *
 * US-ARB-014 authority lifecycle lives in ./registry-agent-authority-lifecycle.ts;
 * this resolver calls it for createApp / deleteApp paths.
 *
 * Boundaries enforced by this module:
 *   - AgentApp-shape reads/writes go through the AgentCore Registry via
 *     RegistryService; they MUST NOT touch the deprecated AppsTable. The
 *     inline `projectAgentAppShape` / `recordFromInput` helpers (previously
 *     exported from the deleted `agent-record-factory.ts`) are the only
 *     legal output/input projection path.
 *   - Non-AgentApp surfaces (API keys, access-entry listing, metrics,
 *     EventBridge publish) keep their original storage backings. APPS_TABLE
 *     still provides the deps struct for those co-located helpers during
 *     the migration; once their registry-native replacements land the env
 *     var and this resolver will both be retired.
 *   - Authority-unit writes go exclusively through
 *     grantFabricatorAuthority / revokeFabricatorAuthority — this resolver
 *     does not import getAuthorityUnitsTable (internal to T1's module).
 *
 * Manifest schema (stored inside RegistryRecord.customDescriptorContent as
 * JSON under the `manifest` key):
 *   { orgId, version, status, workflowIds, agentBindings, permissions,
 *     configSchema, configValues, authConfig, access, routingConfig,
 *     sourceProjectId }
 * The full JSON blob is opaque to the Registry SDK; this resolver is the
 * sole reader/writer of the manifest surface.
 */
import { summarizeAppSyncEvent } from "../utils/redact-auth";
import type { AppSyncResolverHandler } from "aws-lambda";

import { getGovernanceEnforce } from "../utils/governance-flag";
import { surfaceUnlessNotFound } from "../utils/sdk-error";
import { assertRecordApprovedForAction } from "./record-approval-check";
import {
  REGISTRY_STATUS_FIELD,
  REGISTRY_RECORD_ID_FIELD,
  STATUS_UPDATED_AT_FIELD,
} from "./approval-cache-fields";
import { resolveProjectionKind, syncNameKeyedRow } from "./registry-sync";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  BatchGetCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
  type NativeAttributeValue,
  type QueryCommandOutput,
  type ScanCommandOutput,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { v4 as uuidv4 } from "uuid";
import {
  validateConfigSchemaDocument,
  validateConfigValues,
} from "../utils/app-config-validator";
import { getUserId } from "../utils/appsync";
import { assertWriteAllowed } from "../utils/write-gate";
import {
  assertProjectAccess,
  ProjectAccessDeniedError,
} from "../utils/project-access";
import { isSystemOrg } from "../utils/org-constants";
import {
  createOrgMatcher,
  listOrganisationDirectory,
} from "../utils/org-identity";
import {
  isAdminFromEvent,
  extractOrgFromEvent,
  requireCallerOrg,
} from "../utils/auth-event";
import { auditCrossOrg } from "../utils/platform-admin-audit";
import { adminWriteRefused } from "../utils/platform-admin-confinement";
import { publishAppStatusEvent as publishAppStatusSubscription } from "../utils/appsync-publish";
import {
  RegistryService,
  TypeMismatchError,
  RegistryLifecycleError,
  RecordResolutionTimeoutError,
  type RecordResolutionScope,
  type RegistryRecord,
  type RegistryRecordStatusValue,
  type AgentCustomMetadata,
  decideRecord,
  DECISION_STATUSES,
} from "../services/registry-service";
import { LifecycleManager, REGISTRY_TRANSITIONS } from "../adapters/lifecycle";
import {
  grantFabricatorAuthority,
  revokeFabricatorAuthority,
} from "./registry-agent-authority-lifecycle";
import {
  bind as bindingServiceBind,
  unbind as bindingServiceUnbind,
  unbindAll as bindingServiceUnbindAll,
  type BindingServiceDeps,
} from "../services/app-workflow-binding";
import {
  createAppApiKey as createAppApiKeyImpl,
  revokeAppApiKey as revokeAppApiKeyImpl,
  rotateAppApiKey as rotateAppApiKeyImpl,
  listAppApiKeys as listAppApiKeysImpl,
  type ApiKeyDeps,
} from "./app-api-key-management";
import { getAppMetrics as getAppMetricsImpl } from "./app-metrics-handler";
import {
  callerMeetsAppRole,
  grantBlockedReason,
  revokeBlockedReason,
  type GrantBlockedReason,
  type RevokeBlockedReason,
} from "../utils/app-manifest-access";
import {
  AppLockContentionError,
  AppLockLostError,
  withAppLock,
  type HeldAppLock,
} from "../utils/app-manifest-lock";
import {
  upsertAppMeta,
  updateAppMetaFields,
  demoteAppMetaStatus,
  deleteAppMeta,
  APP_META_KIND,
  APP_META_SORT_VALUE,
  type AppMetaRow,
} from "../utils/apps-table-meta";
import { resolveKind } from "../utils/citadel-kind";
import { recordDeleteAudit } from "../utils/governance-ledger-writer";
import {
  beginPendingAudit,
  completePendingAudit,
  type PendingAudit,
} from "../utils/pending-audit";
import {
  countRunningExecutions,
  deleteAppProjectionRow,
  deleteRevokedKeyRows,
  loadAppRows,
  publishedSignals,
  runningExecutionsWarning,
} from "../utils/app-delete-cascade";
import { assertEnabledCatalogModel as assertEnabledCatalogModelShared } from "../utils/model-catalog";

// ---------------------------------------------------------------------------
// AgentApp-shape projection helpers (inlined from the deleted
// `agent-record-factory.ts` module). These are the canonical input-boundary
// and output-projection functions for the legacy AgentApp shape during the
// RegistryAgentRecord migration. Kept file-private because only this
// resolver consumes them.
// ---------------------------------------------------------------------------

/**
 * Minimal in-file shape mirroring the deprecated AgentApp type. Used as the
 * input type for `recordFromInput` and the projected return type for
 * `projectAgentAppShape`. Kept intentionally lightweight — only the fields
 * the projection actually maps are listed.
 */
interface DeprecatedAgentAppShape {
  appId: string;
  orgId?: string;
  name?: string;
  description?: string;
  status?: string;
  version?: number;
  createdAt?: string;
  updatedAt?: string;
  sourceProjectId?: string | null;
}

/**
 * Extracts a human-readable description from the Registry record's `description` field.
 *
 * The Fabricator (and tool-config-resolver) currently store the entire agent/tool manifest
 * as a JSON string in the Registry `description` field. The actual human-readable description
 * lives nested inside that JSON, either at `.description` (tool-shaped manifests) or
 * `.info.description` (OpenAPI-shaped manifests). When the raw field is plain text or empty,
 * return it unchanged.
 *
 * TODO (follow-up): refactor the Fabricator to store the manifest in customDescriptorContent
 * and only a plain string in `description`; then this helper becomes unnecessary.
 */
export function extractHumanDescription(
  raw: string | null | undefined,
): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return raw;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed?.description === "string" && parsed.description.trim()) {
      return parsed.description;
    }
    if (
      typeof parsed?.info?.description === "string" &&
      parsed.info.description.trim()
    ) {
      return parsed.info.description;
    }
  } catch {
    // not JSON — fall through
  }
  return raw;
}

/**
 * Coerces a record's version field to a non-negative integer. Legacy records
 * stored version as a string (e.g. '1.0') which violates the `version: Int!`
 * GraphQL contract. Parses safely and falls back to 1.
 */
export function toIntVersion(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(1, Math.trunc(raw));
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 1;
}

/**
 * Project the registry record into the fields downstream code previously
 * read from AgentApp. Nulls for fields not present in the registry record's
 * customDescriptorContent.
 *
 * Inlined in PR 6a from the deleted `agent-record-factory.ts#agentAppFromRegistryRecord`.
 */
function projectAgentAppShape(
  record: RegistryRecord,
): Partial<DeprecatedAgentAppShape> {
  const out: Partial<DeprecatedAgentAppShape> = {};

  if (record.recordId) {
    out.appId = record.recordId;
  }
  if (record.name !== undefined) {
    out.name = record.name;
  }
  if (record.description !== undefined) {
    out.description = extractHumanDescription(record.description);
  }
  if (record.status !== undefined) {
    out.status = record.status;
  }
  if (record.createdAt) {
    out.createdAt = record.createdAt.toISOString();
  }
  if (record.updatedAt) {
    out.updatedAt = record.updatedAt.toISOString();
  }

  // Pull appId / sourceProjectId out of the custom descriptor JSON when
  // present. Malformed JSON is swallowed — we return whatever has been
  // populated so far rather than throw.
  if (record.customDescriptorContent) {
    try {
      const parsed = JSON.parse(record.customDescriptorContent);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (typeof parsed.appId === "string") {
          out.appId = parsed.appId;
        }
        if (typeof parsed.sourceProjectId === "string") {
          out.sourceProjectId = parsed.sourceProjectId;
        }
      }
    } catch {
      // Intentionally empty — malformed JSON must not throw.
    }
  }

  return out;
}

/**
 * Build a registry record skeleton from an AgentApp-shaped input.
 * customDescriptorContent carries the AgentCustomMetadata as JSON.
 *
 * Inlined in PR 6a from the deleted `agent-record-factory.ts#registryRecordFromAgentApp`.
 */
function recordFromInput(
  app: DeprecatedAgentAppShape,
): Partial<RegistryRecord> {
  const metadata: AgentCustomMetadata & { sourceProjectId?: string | null } = {
    categories: [],
    icon: "",
    state: "active",
    appId: app.appId,
    sourceProjectId: app.sourceProjectId,
  };

  const out: Partial<RegistryRecord> = {
    recordId: app.appId,
    name: app.name,
    customDescriptorContent: JSON.stringify(metadata),
  };

  if (app.description !== undefined) {
    out.description = app.description;
  }
  if (app.status !== undefined) {
    out.status = app.status;
  }
  if (app.createdAt) {
    const d = new Date(app.createdAt);
    if (!Number.isNaN(d.getTime())) {
      out.createdAt = d;
    }
  }
  if (app.updatedAt) {
    const d = new Date(app.updatedAt);
    if (!Number.isNaN(d.getTime())) {
      out.updatedAt = d;
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Module-level environment & lazy singletons
// ---------------------------------------------------------------------------

const APPS_TABLE = process.env.APPS_TABLE!;
const WORKFLOWS_TABLE = process.env.WORKFLOWS_TABLE!;
const ENVIRONMENT = process.env.ENVIRONMENT || "dev";
// Denormalized Registry -> DynamoDB projection (kept in sync by
// registry-sync.ts off `citadel.agentcore.*` EventBridge events). Used ONLY
// for the agentBindings[].name enrichment's fast path: a single
// BatchGetItem for every 12-char Registry recordId binding, instead of one
// GetRegistryRecord Registry call per binding (the N+1 fix — see
// resolveAgentBindingNames). Read-only; this resolver never writes here.
const AGENT_CONFIG_TABLE = process.env.AGENT_CONFIG_TABLE || "";
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME!;
const DEFAULT_REGION = process.env.AWS_REGION || "us-east-1";
const USER_POOL_ID = process.env.USER_POOL_ID || "";

/**
 * Agent-record approval lifecycle gate. Every status change dispatched
 * through this resolver's updateApp MUST route through this gate before any
 * Registry status write. See backend/src/adapters/lifecycle.ts
 * REGISTRY_TRANSITIONS (decision 3d5843e9) for the authoritative table:
 *   DRAFT             -> DEPRECATED
 *   PENDING_APPROVAL  -> APPROVED | REJECTED
 *   REJECTED          -> DEPRECATED
 *   APPROVED          -> DEPRECATED
 *   DEPRECATED        -> (terminal)
 *
 * DRAFT -> PENDING_APPROVAL is NOT a transition validated against this
 * table — the AWS registry's UpdateRegistryRecordStatus rejects both DRAFT
 * and PENDING_APPROVAL as targets (finding 462c17ad), so `updateApp`'s
 * submit path calls `RegistryService.submitForApproval` directly instead,
 * bypassing this gate entirely (see the submit special-case in `updateApp`).
 * There is likewise no REJECTED -> DRAFT resubmit path any more: a rejected
 * record cannot be revived, only deprecated or recreated.
 */
const registryLifecycle = new LifecycleManager(REGISTRY_TRANSITIONS);

/**
 * App-specific publish state. Held in the manifest and the AppsTable mirror
 * only (never propagated to the Registry); moving it is owner-only — see
 * assertPublishStateOwnerOnly.
 */
const PUBLISHED_STATUS = "PUBLISHED";

// DECISION_STATUSES imported from ../services/registry-service

/**
 * Lazy DynamoDBDocumentClient singleton. Constructed on first call — keeps the
 * module free of top-level SDK construction so tests can install mocks before
 * any handler fires. The AppApiKey / AccessControl / Metrics helpers still
 * expect a doc client for their deps struct; we share one instance.
 */
let _docClient: DynamoDBDocumentClient | undefined;
function getDocClient(): DynamoDBDocumentClient {
  if (!_docClient) {
    _docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  }
  return _docClient;
}

/**
 * A per-request comparison of organisation names that differ only by letter
 * case (see utils/org-identity.ts). It reads the organisations table, at most
 * once and only on a case-only difference. With no table configured it
 * fails closed, like a failed read.
 */
function newOrgMatcher(): ReturnType<typeof createOrgMatcher> {
  return createOrgMatcher(async () => {
    const table = process.env.ORGANIZATIONS_TABLE;
    if (!table) throw new Error("ORGANIZATIONS_TABLE is not configured");
    return listOrganisationDirectory(getDocClient(), table);
  });
}

/**
 * The organisation matcher for one request. The same matcher serves every
 * caller-versus-app comparison the request makes (the access gate runs more
 * than once per mutation), so the organisations table is read at most once per
 * request. A value that is not an object (never the case for an AppSync event)
 * gets a fresh matcher.
 */
const requestOrgMatchers = new WeakMap<
  object,
  ReturnType<typeof createOrgMatcher>
>();
function orgMatcherFor(event: unknown): ReturnType<typeof createOrgMatcher> {
  if (typeof event !== "object" || event === null) return newOrgMatcher();
  let matcher = requestOrgMatchers.get(event);
  if (!matcher) {
    matcher = newOrgMatcher();
    requestOrgMatchers.set(event, matcher);
  }
  return matcher;
}

/**
 * Whether an agent whose organisation is `agentOrgId` may be used by an app
 * in `appOrgId`: the same organisation, or the explicit `ALL_ORGS` sentinel.
 * The one place the two ids are compared; exact equality is the fast path and
 * a case-only difference goes through `matchOrg`.
 */
async function agentOrgAllowed(
  agentOrgId: string | undefined,
  appOrgId: string,
  matchOrg: ReturnType<typeof createOrgMatcher>,
): Promise<boolean> {
  return (
    agentOrgId === appOrgId ||
    isSystemOrg(agentOrgId) ||
    (await matchOrg(agentOrgId, appOrgId))
  );
}

/**
 * Legacy-catalog fallback for the READY gate (finding 8304fa1b, decision
 * 84ee7227 option (a)). Legacy agents live ONLY in the DynamoDB agents
 * table (env AGENT_CONFIG_TABLE — the same table agent-config-resolver's
 * getAgentConfig reads, keyed by `agentId`, with a `state` column) and
 * therefore never have a Registry record. Returns null when
 * the table isn't configured or the row doesn't exist, so the caller can
 * distinguish "not found anywhere" from "found but inactive". SDK/IAM errors
 * (AccessDenied, Throttling, ...) are rethrown, never mapped to null.
 */
// Exported for reuse by app-publish-handler.ts's publishApp, which needs the
// SAME resolve-first-then-legacy-fallback shape as updateAgentBinding below
// for its own record-approval dispatch gate (verify feedback, loop 1):
// resolving a legacy human-readable agentId via RegistryService.getResource
// directly throws (the SDK rejects non-recordIds), so the approval check
// must follow this fallback rather than treating a lookup failure as
// "not found -> skip".
export async function getLegacyAgentRow(agentId: string): Promise<{
  state: string;
  registryStatus?: string;
  orgId?: string;
} | null> {
  if (!AGENT_CONFIG_TABLE) return null;
  try {
    const result = await getDocClient().send(
      new GetCommand({
        TableName: AGENT_CONFIG_TABLE,
        Key: { agentId },
      }),
    );
    if (!result.Item) return null;
    return {
      state: result.Item.state || "active",
      registryStatus: result.Item[REGISTRY_STATUS_FIELD],
      // Kept distinct when absent so tenant checks can fail closed.
      orgId:
        typeof result.Item.orgId === "string" ? result.Item.orgId : undefined,
    };
  } catch (err) {
    // Class 1 (fail-open guard): app-publish-handler skips the approval
    // check when this returns null, so an SDK/IAM error must NOT read as
    // "no legacy row". A missing item is a successful GetItem with no Item
    // (handled above); there is no item-level not-found error to allowlist.
    surfaceUnlessNotFound(
      err,
      [],
      "getLegacyAgentRow: DynamoDB lookup failed",
      {
        agentId,
      },
    );
    return null;
  }
}

/** Lazy EventBridge singleton for publishAppStatusEvent and emitEvent. */
let _eventBridgeClient: EventBridgeClient | undefined;
function getEventBridgeClient(): EventBridgeClient {
  if (!_eventBridgeClient) {
    _eventBridgeClient = new EventBridgeClient({});
  }
  return _eventBridgeClient;
}

/** Lazy RegistryService singleton. Same pattern as agent-config-resolver. */
let _registryService: RegistryService | undefined;
function getRegistryService(): RegistryService {
  if (!_registryService) {
    const registryId = process.env.REGISTRY_ID;
    if (!registryId) {
      throw new Error(
        "REGISTRY_ID environment variable is required by registry-agent-record-resolver",
      );
    }
    _registryService = new RegistryService({
      registryId,
      region: DEFAULT_REGION,
    });
  }
  return _registryService;
}

/** Lazy CognitoIdentityProviderClient singleton for createdBy name resolution. */
let _cognitoClient: CognitoIdentityProviderClient | undefined;
function getCognitoClient(): CognitoIdentityProviderClient {
  if (!_cognitoClient) {
    _cognitoClient = new CognitoIdentityProviderClient({});
  }
  return _cognitoClient;
}

let _cloudwatchClient: CloudWatchClient | undefined;
function getCloudWatchClient(): CloudWatchClient {
  if (!_cloudwatchClient) {
    _cloudwatchClient = new CloudWatchClient({});
  }
  return _cloudwatchClient;
}

/** Build the deps struct for app-workflow-binding service calls. */
function getBindingDeps(): BindingServiceDeps {
  return {
    docClient: getDocClient(),
    workflowsTable: WORKFLOWS_TABLE,
    appsTable: APPS_TABLE,
    registryService:
      getRegistryService() as unknown as BindingServiceDeps["registryService"],
    emitEvent: async (type: string, detail: unknown) => emitEvent(type, detail),
    cloudwatch: getCloudWatchClient(),
  };
}

/**
 * Emit the ApprovalCacheWriteFailed CloudWatch metric. Best-effort; a metric
 * emission failure is logged but never throws — the registry decision already
 * succeeded and must not be disrupted by an observability side-effect.
 */
async function emitCacheWriteFailedMetric(): Promise<void> {
  try {
    await getCloudWatchClient().send(
      new PutMetricDataCommand({
        Namespace: "Citadel/Registry",
        MetricData: [
          {
            MetricName: "ApprovalCacheWriteFailed",
            Value: 1,
            Unit: "Count",
            Timestamp: new Date(),
          },
        ],
      }),
    );
  } catch (metricErr) {
    console.error("emitCacheWriteFailedMetric: PutMetricData failed", {
      error: metricErr instanceof Error ? metricErr.message : String(metricErr),
    });
  }
}

/**
 * Per-invocation cache for userId -> display name lookups. Declared at
 * module scope (so it's reachable from both getApp and metaRowToAppShape)
 * but explicitly cleared at the top of `handler` on every invocation — a
 * warm Lambda container must never serve a stale name from a prior request.
 *
 * Caches the in-flight `Promise<string>`, not just the resolved value: both
 * `listApps` list projections (`metaRowToAppShape`) run concurrently via
 * `Promise.all`, so multiple rows created by the SAME user all observe a
 * cache miss before any single one resolves if only settled values were
 * cached. Storing the promise itself means the second-and-later concurrent
 * callers for a given userId await the SAME in-flight `AdminGetUser` call
 * instead of issuing their own — exactly one Cognito call per unique
 * creator per invocation, however many rows/bindings reference them.
 */
const createdByNameCache = new Map<string, Promise<string>>();

/**
 * Cognito's documented username constraint is a maximum of 128 characters.
 * An ARN (`arn:aws:...`) is never a Cognito username — it identifies a
 * system/service principal (e.g. an internal automation role that stamped
 * `createdBy`), not a human user in the pool. Both shapes are treated as a
 * system actor rather than attempted against AdminGetUser (finding
 * ce7daab8): the call would only ever fail, and skipping it removes a
 * guaranteed-miss Cognito call (with its own retry/backoff cost) from the
 * read path for every record created by a non-human principal.
 */
const COGNITO_USERNAME_MAX_LENGTH = 128;
function isPlausibleCognitoUsername(userId: string): boolean {
  if (userId.length > COGNITO_USERNAME_MAX_LENGTH) return false;
  if (userId.startsWith("arn:")) return false;
  return true;
}

/**
 * Resolves a Cognito user ID to a human-readable display name via
 * AdminGetUser. Falls back to the raw userId on any failure (missing
 * USER_POOL_ID, user not found, Cognito error) — this must never throw,
 * since it is a display-only enrichment and must not block getApp/listApps.
 *
 * Deliberately scoped to a single admin-privileged call per userId
 * (AdminGetUser, not the unscoped ListUsers) and never exposes any Cognito
 * attribute beyond the display name itself.
 *
 * Concurrency-safe: the in-flight promise is memoized (see
 * `createdByNameCache`), so N concurrent callers for the same userId within
 * one invocation share a single AdminGetUser call.
 */
async function resolveCreatedByName(
  userId: string | undefined | null,
): Promise<string> {
  if (!userId) return "unknown";
  const cached = createdByNameCache.get(userId);
  if (cached !== undefined) return cached;

  const lookup = (async (): Promise<string> => {
    if (!USER_POOL_ID) {
      return userId;
    }
    // Skip the AdminGetUser call entirely for a `createdBy` value that
    // cannot plausibly be a Cognito username (finding ce7daab8): an
    // ARN-shaped value (a system/service principal, not a human Cognito
    // user) or a value exceeding Cognito's 128-character username limit.
    // Both shapes would only ever produce a UserNotFoundException from
    // AdminGetUser, so treating them as a system actor up front avoids a
    // guaranteed-to-fail Cognito call (and its retry/backoff cost) on every
    // read of a record created by a non-human principal.
    if (!isPlausibleCognitoUsername(userId)) {
      return userId;
    }
    try {
      const response = await getCognitoClient().send(
        new AdminGetUserCommand({
          UserPoolId: USER_POOL_ID,
          Username: userId,
        }),
      );
      const attributes = response.UserAttributes || [];
      const givenName = attributes.find((a) => a.Name === "given_name")?.Value;
      const familyName = attributes.find(
        (a) => a.Name === "family_name",
      )?.Value;
      const email = attributes.find((a) => a.Name === "email")?.Value;
      return givenName && familyName
        ? `${givenName} ${familyName}`
        : email || userId;
    } catch (err) {
      console.warn(
        "resolveCreatedByName: AdminGetUser failed, falling back to userId",
        {
          userId,
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return userId;
    }
  })();

  createdByNameCache.set(userId, lookup);
  return lookup;
}

/**
 * Returns the deps struct for the preserved API-key / metrics helpers.
 * APPS_TABLE lives here (and only here) during the deprecation window;
 * AgentApp-shape surfaces do not read this struct. `listAppAccessEntries`
 * no longer uses this struct — it reads the Registry manifest directly
 * (finding 603e732f), the same store grantAppAccess/revokeAppAccess write.
 */
function getSharedDeps(): ApiKeyDeps {
  return {
    docClient: getDocClient(),
    appsTable: APPS_TABLE,
    eventBridgeClient: getEventBridgeClient(),
    eventBusName: EVENT_BUS_NAME,
  };
}

/**
 * Validates that a per-agent-binding `modelOverride` refers to a model that
 * exists in the shared model catalog AND is currently `enabled`. Delegates to
 * the shared check (utils/model-catalog.ts) that workflow node overrides also
 * use; see there for the no-op / grandfathering contract.
 */
async function assertEnabledCatalogModel(modelKey: string): Promise<void> {
  await assertEnabledCatalogModelShared(getDocClient(), modelKey);
}

// ---------------------------------------------------------------------------
// Manifest helpers — the RegistryRecord.customDescriptorContent JSON is the
// single source of truth for AgentApp state during the deprecation window.
// ---------------------------------------------------------------------------

/** A single agent binding entry stored in the manifest. */
interface AgentBinding {
  agentId: string;
  status?: string;
  addedAt?: string;
  systemPromptAddition?: string;
  toolRestrictions?: string[];
  modelOverride?: string;
  /**
   * Server-resolved display name of the bound agent (Registry record's
   * `name` field). NOT persisted in the manifest — populated at read time
   * by `resolveAgentBindingNames` so the frontend never has to make N+1
   * per-binding lookups. Optional because it is absent until resolution
   * runs (e.g. write-path projections that don't call resolveAgentBindingNames).
   */
  name?: string;
}

/** A single permission entry stored in the manifest. */
interface AppPermission {
  permissionId: string;
  actions?: string[];
  resources?: string[];
  description?: string;
}

interface AgentAppManifest {
  orgId?: string;
  version?: number;
  status?: string;
  createdBy?: string;
  workflowIds?: string[];
  agentBindings?: AgentBinding[];
  permissions?: AppPermission[];
  configSchema?: Record<string, unknown> | null;
  configValues?: unknown;
  authConfig?: unknown;
  access?: Record<
    string,
    { role: string; grantedAt: string; grantedBy: string }
  >;
  routingConfig?: unknown;
  sourceProjectId?: string;
  /**
   * Human-readable reason for the current status. Required by the resolver
   * when transitioning PENDING_APPROVAL -> REJECTED; optional otherwise.
   * Persisted so a later getApp/listApps read can surface why a record was
   * rejected.
   */
  statusReason?: string | null;
  /**
   * Identity of the caller who made the last APPROVED/REJECTED decision.
   * ALWAYS derived server-side from the auth context (Cognito claims) —
   * never accepted from client input.
   */
  decidedBy?: string | null;
}

interface CustomDescriptor extends AgentAppManifest {
  citadelKind?: "agent" | "app" | "tool";
  manifest?: AgentAppManifest;
  appId?: string;
  categories?: string[];
  icon?: string;
  state?: string;
}

function parseDescriptor(
  record: RegistryRecord | null | undefined,
): CustomDescriptor {
  if (!record?.customDescriptorContent) {
    return {};
  }
  try {
    const parsed = JSON.parse(record.customDescriptorContent);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as CustomDescriptor;
    }
  } catch {
    // Swallow — malformed JSON becomes an empty descriptor.
  }
  return {};
}

function readManifest(
  record: RegistryRecord | null | undefined,
): AgentAppManifest {
  const descriptor = parseDescriptor(record);
  const manifest = descriptor.manifest;
  if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
    return manifest;
  }
  return {};
}

/**
 * Applies `mutator` to a shallow clone of the record's manifest and returns
 * the serialised `customDescriptorContent` string ready for a Registry
 * update. The appId/sourceProjectId/categories/icon/state top-level fields
 * on the descriptor (recognised by the inline `projectAgentAppShape` /
 * `recordFromInput` helpers above) are preserved.
 */
function writeManifestMutation(
  record: RegistryRecord | null | undefined,
  mutator: (manifest: AgentAppManifest) => void,
): string {
  const descriptor = parseDescriptor(record);
  const manifest: AgentAppManifest = { ...(descriptor.manifest || {}) };
  mutator(manifest);
  descriptor.manifest = manifest;
  return JSON.stringify(descriptor);
}

/**
 * Stable error code of {@link AppManifestConflictError}. Part of the API: the
 * frontend matches {@link APP_MANIFEST_CONFLICT_PREFIX} in the GraphQL error
 * message, because its `server.ts` joins the messages and drops `errorType`.
 */
export const APP_MANIFEST_CONFLICT_CODE = "APP_MANIFEST_CONFLICT" as const;
/** Message prefix clients match, like `tag_policy_violation:`. Do not change. */
export const APP_MANIFEST_CONFLICT_PREFIX = "app_manifest_conflict:";

/**
 * Thrown when a manifest write conflicted with another writer: the app's
 * write lock stayed held through the whole acquire budget, the lock was lost
 * before the write (expired and taken over), or the registry answered
 * ConflictException (`RegistryConflictError`). Nothing was written, so the
 * caller can retry as is.
 *
 * Surfacing: AppSync reports a Lambda error with `errorType` = the error's
 * `name` (`AppManifestConflictError`), and the message starts with
 * {@link APP_MANIFEST_CONFLICT_PREFIX}. `code` is the stable machine value
 * ({@link APP_MANIFEST_CONFLICT_CODE}) for in-process callers, in the same
 * shape as `TagPolicyViolationError.code`.
 */
export class AppManifestConflictError extends Error {
  readonly code = APP_MANIFEST_CONFLICT_CODE;
  readonly appId: string;
  readonly attempts: number;
  constructor(appId: string, attempts: number) {
    super(
      `${APP_MANIFEST_CONFLICT_PREFIX} app ${appId} was modified concurrently (${attempts} attempt${attempts === 1 ? "" : "s"}). Please retry.`,
    );
    this.name = "AppManifestConflictError";
    this.appId = appId;
    this.attempts = attempts;
  }
}

/**
 * Maps the registry's typed write conflict to {@link AppManifestConflictError}
 * so clients see one retryable error. Matched by `name` and not `instanceof`:
 * tests mock registry-service without the class (see its doc comment).
 */
function toClientConflict(error: unknown): unknown {
  if (error instanceof Error && error.name === "RegistryConflictError") {
    const recordId = (error as { recordId?: unknown }).recordId;
    console.warn("registry write conflict mapped to app manifest conflict", {
      recordId,
    });
    return new AppManifestConflictError(
      typeof recordId === "string" ? recordId : "unknown",
      1,
    );
  }
  return error;
}

/** What a manifest write wants to do to a freshly read record. */
interface ManifestWritePlan<C> {
  /** Edits a shallow clone of the fresh manifest (see writeManifestMutation). */
  mutate: (manifest: AgentAppManifest) => void;
  /** Top-level record fields written together with the descriptor, if any. */
  name?: string;
  description?: string;
  /** Anything the caller needs after the write (events, mirrors, response). */
  context: C;
}

/**
 * The single write path for app manifest mutations (CIT-462 part B, decision
 * 0c1463eb). Every manifest write is a read-modify-write of the whole
 * `customDescriptorContent`, so two concurrent writers used to overwrite each
 * other, and a stale copy could restore an access grant that an owner had just
 * revoked. The registry's `recordVersion` cannot fence this: it is a
 * client-set label, not compare-and-set. Writers therefore serialise on a
 * per-app lock item in the AppsTable (utils/app-manifest-lock.ts).
 *
 * Before the lock, when `access` is given, a pre-lock read + role check turns
 * away callers without the required role, so they cannot take (and hold) the
 * lock or burn its retry budget. That read is only a gate: nothing from it is
 * used to build the write. Under the lock this function:
 *
 *   1. reads the record (always fresh: nothing read before the lock is
 *      trusted, because it may predate the previous holder's write);
 *   2. re-checks the caller's role against THAT record's manifest (`access`),
 *      so a caller revoked while waiting for the lock is refused;
 *   3. calls `plan(record)`, which validates against the fresh record and
 *      returns the mutation (and may throw);
 *   4. writes, after making sure the lock has enough lifetime left.
 *
 * The lock is released (owner-conditional) before this function returns, so
 * post-write work in the caller (events, mirrors that take the lock
 * themselves) runs outside it. When the lock stays held by someone else
 * through the acquire budget, or is lost before the write, it throws
 * {@link AppManifestConflictError}. Errors from steps 1 to 3 propagate as-is.
 *
 * Scope: the lock excludes other writers that take it, and that is every
 * writer of the app's `customDescriptorContent`: this function, and the
 * workflow-binding mirror (`bindWorkflowToApp` / `unbindWorkflowFromApp`
 * hold the lock across re-authorization, the DynamoDB write and the mirror;
 * other binding callers take it inside the mirror).
 * Status writes (`updateResourceStatus`, `submitForApproval`,
 * `decideRecord`) do not take it because they do not write the descriptor:
 * they call the registry's status APIs, which change only the record
 * status, so they cannot lose a manifest edit or restore an access grant.
 * They keep their own `expectedStatus` guard, and `plan` must re-derive
 * anything status-dependent from the fresh record.
 */
async function commitManifestMutation<C = undefined>(opts: {
  appId: string;
  access?: { event: unknown; role: "viewer" | "editor" | "owner" };
  plan: (
    record: RegistryRecord,
  ) => ManifestWritePlan<C> | Promise<ManifestWritePlan<C>>;
}): Promise<{ record: RegistryRecord; context: C }> {
  const { appId, access, plan } = opts;
  if (access) {
    const preRecord = await getRegistryService().getResource("agent", appId);
    if (!preRecord) {
      throw new Error("App not found");
    }
    // Kind guard (CIT-854, Continuum 01a281077d42): agents, apps and tools
    // share the registry's `agent` record type and recordId space, and only
    // getApp/deleteApp checked kind before this fix. Every OTHER content
    // mutation reaches storage through this one function, so gating here
    // covers commitManifestMutation's full caller set (updateApp's non-
    // decision path, addAppComponent/updateAgentBinding via
    // runWorkflowBindingUnderLock, grantAppAccess, revokeAppAccess,
    // setAppConfigSchema/Values, setAppAuthConfig, the API-key handlers).
    // Decision-only updateApp calls (approve/reject) never reach this
    // function — they return before commitManifestMutation is called — so
    // this guard cannot block the approvals queue's use of updateApp on an
    // agent or tool record.
    if (resolveKind(preRecord) !== "app") {
      throw new Error("App not found");
    }
    await assertManifestAccess(appId, preRecord, access.event, access.role);
  }
  let statusBefore: string | undefined;
  const result = await withManifestLock(appId, async (lock) => {
    const record = await getRegistryService().getResource("agent", appId);
    if (!record) {
      throw new Error("App not found");
    }
    statusBefore = record.status;
    // Re-checked under the lock against the fresh record, mirroring the
    // access re-check immediately below: the pre-lock read is only a gate,
    // never trusted for the write (see this function's doc comment).
    if (resolveKind(record) !== "app") {
      throw new Error("App not found");
    }
    if (access) {
      await assertManifestAccess(appId, record, access.event, access.role);
    }

    const planned = await plan(record);
    const content = writeManifestMutation(record, planned.mutate);

    // Renews the lock if planning ate into its lifetime; throws
    // AppLockLostError if another writer has taken over.
    await lock.ensureHeld();

    const updated = await getRegistryService().updateResource("agent", appId, {
      ...(planned.name !== undefined && { name: planned.name }),
      ...(planned.description !== undefined && {
        description: planned.description,
      }),
      customMetadata: content,
    });
    return { record: updated, context: planned.context };
  });

  await mirrorRegistryDemotion(appId, statusBefore, result.record.status);
  return result;
}

/**
 * CIT-864, CIT-865: the registry settles an APPROVED or REJECTED record on
 * DRAFT after a content edit; mirror that to the AppsTable row so listApps
 * does not keep showing the old status. Called outside the manifest lock by
 * every path that rewrites the manifest (commitManifestMutation and the
 * workflow bind and unbind). Best effort (the helper never throws), and never
 * over a PUBLISHED row. getApp reads the registry status, so a missed mirror
 * only leaves the list stale.
 */
async function mirrorRegistryDemotion(
  appId: string,
  statusBefore: string | undefined,
  statusAfter: string | undefined,
): Promise<void> {
  if (
    (statusBefore === "APPROVED" || statusBefore === "REJECTED") &&
    statusAfter === "DRAFT"
  ) {
    await demoteAppMetaStatus(APPS_TABLE, appId, new Date().toISOString());
  }
}

/**
 * Runs `fn` while holding the app's manifest lock and maps lock failures to
 * {@link AppManifestConflictError}: contention (another writer held the lock
 * through the whole acquire budget) and loss (the lock expired and was taken
 * over before `fn` finished, surfaced by `lock.ensureHeld()`). Any other
 * error from `fn` propagates unchanged. The lock is released (owner
 * conditional) before this returns or throws.
 */
async function withManifestLock<T>(
  appId: string,
  fn: (lock: HeldAppLock) => Promise<T>,
): Promise<T> {
  try {
    return await withAppLock(getDocClient(), APPS_TABLE, appId, fn);
  } catch (err) {
    if (err instanceof AppLockContentionError) {
      console.warn("withManifestLock: manifest lock held, giving up", {
        appId,
        attempts: err.attempts,
      });
      throw new AppManifestConflictError(appId, err.attempts);
    }
    if (err instanceof AppLockLostError) {
      console.warn("withManifestLock: manifest lock lost before write", {
        appId,
      });
      throw new AppManifestConflictError(appId, 1);
    }
    throw err;
  }
}

/**
 * Projects a RegistryRecord into an AgentApp-shaped object via the inline
 * `projectAgentAppShape` helper, then enriches with manifest-derived fields
 * so downstream callers see the full AgentApp payload (workflowIds,
 * agentBindings, permissions, config, auth, access) that the legacy resolver
 * returned.
 */
/**
 * The AgentApp-shaped projection returned by this resolver's read/mutation
 * paths — DeprecatedAgentAppShape fields enriched with the manifest-derived
 * payload plus the publish-time fields merged in from the AppsTable.
 */
interface ProjectedAgentApp {
  appId?: string;
  name?: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  status: string;
  orgId: string;
  createdBy: string;
  /**
   * Server-resolved display name for `createdBy` (Cognito AdminGetUser
   * given_name + family_name, or email, falling back to the raw userId on
   * any lookup failure). Populated by `getApp` and `metaRowToAppShape` at
   * read time — NEVER persisted, so it always reflects the current Cognito
   * profile. Optional because write-path projections (createApp, updateApp,
   * etc.) do not resolve it.
   */
  createdByName?: string;
  version: number;
  workflowIds: string[];
  agentBindings: AgentBinding[];
  permissions: AppPermission[];
  configSchema: Record<string, unknown> | null;
  configValues: unknown;
  authConfig: unknown;
  access: {
    userId: string;
    role: string;
    grantedAt: string;
    grantedBy: string;
  }[];
  routingConfig: unknown;
  sourceProjectId: string | null;
  endpointUrl?: string;
  apiId?: string;
  statusReason?: string | null;
  decidedBy?: string | null;
}

function projectAgentApp(record: RegistryRecord): ProjectedAgentApp {
  const base = projectAgentAppShape(record);
  const descriptor = parseDescriptor(record);
  const manifest = readManifest(record);

  const access = manifest.access || {};
  const accessEntries = Object.entries(access).map(([userId, entry]) => ({
    userId,
    role: entry.role,
    grantedAt: entry.grantedAt,
    grantedBy: entry.grantedBy,
  }));

  return {
    ...base,
    status: record.status ?? "DRAFT",
    orgId: readAppOrgId(record) ?? "",
    createdBy: manifest.createdBy ?? descriptor.createdBy ?? "",
    version: toIntVersion(manifest.version ?? descriptor.version),
    // The app's workflow list is owned by the AppsTable #META row. The
    // manifest's `workflowIds` is an informational mirror that goes stale,
    // so it is never read here; callers overlay the #META list
    // (getApp, projectAgentAppNormalized).
    workflowIds: [],
    agentBindings: manifest.agentBindings ?? [],
    permissions: manifest.permissions ?? [],
    configSchema: manifest.configSchema ?? null,
    configValues: manifest.configValues ?? null,
    authConfig: manifest.authConfig ?? null,
    access: accessEntries,
    routingConfig: manifest.routingConfig ?? null,
    sourceProjectId:
      manifest.sourceProjectId ??
      base.sourceProjectId ??
      descriptor.sourceProjectId ??
      null,
    statusReason: manifest.statusReason ?? null,
    decidedBy: manifest.decidedBy ?? null,
  };
}

/**
 * `projectAgentApp` + identity normalization for mutation return paths.
 *
 * The Registry assigns its OWN 12-char recordId on create (the uuid the
 * resolver passes in is discarded), while customDescriptorContent may still
 * embed the ORIGINAL client-side UUID as `appId` — which
 * `projectAgentAppShape` lets OVERRIDE the projected appId. Everything
 * persisted (registry record, AppsTable #META mirror, authority unit) is
 * keyed by record.recordId, so returning the UUID makes follow-up lookups
 * (e.g. importBlueprint's GetItem) miss deterministically. Always return the
 * 12-char recordId as appId — mirrors the normalization getApp applies.
 */
async function projectAgentAppNormalized(
  record: RegistryRecord,
): Promise<ProjectedAgentApp> {
  const projected = projectAgentApp(record);
  projected.appId = record.recordId;
  projected.workflowIds = await readMetaWorkflowIds(record.recordId);
  return projected;
}

/**
 * The app's workflow list, read from its AppsTable #META row, the only owner
 * of that list. Strongly consistent so a response built right after a bind or
 * unbind sees the write. A missing row, a row without the attribute or a
 * failed read all give an empty list: the registry manifest's `workflowIds`
 * is an informational mirror and is never a fallback.
 */
async function readMetaWorkflowIds(appId: string): Promise<string[]> {
  try {
    const result = await getDocClient().send(
      new GetCommand({
        TableName: APPS_TABLE,
        Key: { appId },
        ProjectionExpression: "workflowIds",
        ConsistentRead: true,
      }),
    );
    return metaWorkflowIds(result?.Item);
  } catch (err) {
    console.warn("readMetaWorkflowIds: #META read failed, returning no ids", {
      appId,
      err: String(err),
    });
    return [];
  }
}

/** The string ids in a #META row's `workflowIds`, or `[]` when absent. */
function metaWorkflowIds(meta: Record<string, unknown> | undefined): string[] {
  const ids = meta?.workflowIds;
  return Array.isArray(ids)
    ? ids.filter((id): id is string => typeof id === "string")
    : [];
}

/**
 * Enriches each agent binding with the bound agent's `name` field so the
 * frontend never has to resolve raw agentIds itself (eliminates the N+1
 * per-page-load agent lookups the client used to perform).
 *
 * Resolution runs within THIS Lambda invocation only (no cross-Lambda
 * calls) and is genuinely bounded independent of binding count:
 *
 *   - Fast path (the common case — bindings carry the Registry's own
 *     12-char recordId): a SINGLE `BatchGetItem` against `AGENT_CONFIG_TABLE`,
 *     the denormalized Registry->DynamoDB projection that registry-sync.ts
 *     keeps current off EventBridge resource-change events. One DynamoDB
 *     round trip for the whole batch of unique agent ids (DynamoDB's
 *     100-item BatchGetItem limit is chunked, so even that stays O(ceil(n/100))
 *     round trips rather than O(n) Registry GETs).
 *   - Slow path (legacy human-readable agentId, not a 12-char recordId —
 *     rare, pre-Registry-native bindings only): falls back to
 *     `RegistryService.getResourcesByRefs`, a single shared name->recordId
 *     summary-list pass plus one detail GET per unique legacy agent. This
 *     path still costs real Registry reads because the installed AgentCore
 *     Control SDK has no batch-get operation — but it is only reached for
 *     the small, shrinking set of legacy non-recordId bindings, never for
 *     ordinary pages of recordId-shaped bindings.
 *
 * Tenant validation: a binding's `name` is populated ONLY when the bound
 * agent's own manifest orgId EXPLICITLY matches `appOrgId`, or is the
 * explicit `ALL_ORGS` system-shared sentinel (PR-3: the previous bare
 * empty-string convention was a fail-open cross-tenant wildcard and has
 * been removed — no alias). An agent record whose orgId is missing/
 * undefined (malformed or legacy metadata) is treated as belonging to
 * neither org and FAILS CLOSED — it must never be treated as system-shared
 * merely because the field is absent. An agent belonging to a
 * different (non-shared) org is likewise left unresolved (name unset,
 * callers fall back to displaying the raw agentId) rather than leaking its
 * name across tenants.
 *
 * Failures (unresolvable legacy name, missing record, transient DynamoDB/
 * Registry error, cross-org or org-less agent) are isolated per-binding and
 * non-fatal — matching the "always fall back gracefully" constraint.
 *
 * Mutates and returns the same array reference for convenience.
 */
async function resolveAgentBindingNames(
  bindings: AgentBinding[],
  appOrgId: string,
): Promise<AgentBinding[]> {
  if (!bindings || bindings.length === 0) {
    return bindings;
  }

  const isRecordId = (r: string) => /^[a-zA-Z0-9]{12}$/.test(r);
  const uniqueRefs = Array.from(
    new Set(bindings.map((b) => b.agentId).filter((r) => !!r)),
  );
  const recordIdRefs = uniqueRefs.filter(isRecordId);
  const legacyRefs = uniqueRefs.filter((r) => !isRecordId(r));

  // ref -> { name, orgId } for every ref we manage to resolve, from EITHER
  // path. `orgId` is `undefined` when the source record omitted it — kept
  // distinct from `''` so the tenant check below fails closed correctly.
  const resolved = new Map<
    string,
    { name: string; orgId: string | undefined }
  >();

  await Promise.all([
    resolveRecordIdRefsViaCache(recordIdRefs, resolved),
    resolveLegacyRefsViaRegistry(legacyRefs, resolved),
  ]);

  // Fallback: any recordId refs not resolved from DDB cache → try the Registry directly
  const unresolvedRecordIds = recordIdRefs.filter((r) => !resolved.has(r));
  if (unresolvedRecordIds.length > 0) {
    try {
      const registry = getRegistryService();
      const results = await Promise.allSettled(
        unresolvedRecordIds.map((id) => registry.getResource("agent", id)),
      );
      for (let i = 0; i < unresolvedRecordIds.length; i++) {
        const result = results[i];
        if (result.status === "fulfilled" && result.value) {
          const record = result.value;
          const orgId = readRawManifestOrgId(record);
          resolved.set(unresolvedRecordIds[i], {
            name: record.name ?? "",
            orgId,
          });
        }
      }
    } catch (err) {
      console.warn(
        "resolveAgentBindingNames: Registry fallback for unresolved recordIds failed",
        {
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }

  const matchOrg = newOrgMatcher();
  for (const binding of bindings) {
    const entry = resolved.get(binding.agentId);
    if (!entry) continue;
    const sameOrg = await agentOrgAllowed(entry.orgId, appOrgId, matchOrg);
    if (sameOrg && entry.name) {
      binding.name = entry.name;
    }
  }
  return bindings;
}

/** DynamoDB BatchGetItem hard limit — chunk any larger ref set. */
const BATCH_GET_CHUNK_SIZE = 100;

/**
 * Fast path for `resolveAgentBindingNames`: resolves 12-char Registry
 * recordId refs via BatchGetItem against the AGENT_CONFIG_TABLE projection —
 * O(ceil(n/100)) DynamoDB round trips for the WHOLE batch, never one Registry
 * call per binding. Populates `out` in place; never throws (falls back to
 * leaving those refs unresolved on any table/config failure).
 */
async function resolveRecordIdRefsViaCache(
  refs: string[],
  out: Map<string, { name: string; orgId: string | undefined }>,
): Promise<void> {
  if (refs.length === 0 || !AGENT_CONFIG_TABLE) {
    return;
  }
  try {
    for (let i = 0; i < refs.length; i += BATCH_GET_CHUNK_SIZE) {
      const chunk = refs.slice(i, i + BATCH_GET_CHUNK_SIZE);
      const result = await getDocClient().send(
        new BatchGetCommand({
          RequestItems: {
            [AGENT_CONFIG_TABLE]: {
              Keys: chunk.map((agentId) => ({ agentId })),
            },
          },
        }),
      );
      const items = result.Responses?.[AGENT_CONFIG_TABLE] ?? [];
      for (const item of items) {
        const agentId = item.agentId as string;
        const name = typeof item.name === "string" ? item.name : "";
        const orgId = typeof item.orgId === "string" ? item.orgId : undefined;
        if (agentId) out.set(agentId, { name, orgId });
      }
    }
  } catch (err) {
    console.warn(
      "resolveAgentBindingNames: BatchGetItem against AGENT_CONFIG_TABLE failed, leaving recordId bindings unset",
      { error: err instanceof Error ? err.message : String(err) },
    );
  }
}

/**
 * Slow path for `resolveAgentBindingNames`: resolves legacy human-readable
 * agentId refs (pre-Registry-native bindings, not a 12-char recordId) via
 * RegistryService.getResourcesByRefs — a single shared summary-list pass
 * for the whole batch plus one detail GET per unique resolved record.
 * Populates `out` in place; never throws.
 */
async function resolveLegacyRefsViaRegistry(
  refs: string[],
  out: Map<string, { name: string; orgId: string | undefined }>,
): Promise<void> {
  if (refs.length === 0) {
    return;
  }
  const registry = getRegistryService();
  try {
    const recordsByRef = await registry.getResourcesByRefs("agent", refs);
    for (const [ref, record] of recordsByRef.entries()) {
      const orgId = readRawManifestOrgId(record);
      out.set(ref, { name: record.name ?? "", orgId });
    }
  } catch (err) {
    console.warn(
      "resolveAgentBindingNames: legacy-ref batch resolution failed, leaving names unset",
      {
        error: err instanceof Error ? err.message : String(err),
      },
    );
  }
}

/**
 * Reads the RAW `orgId` from a Registry record's custom metadata, preserving
 * the "absent" (undefined) vs "explicit empty string" distinction that
 * `RegistryService.mapToAgentConfig` deliberately collapses (its
 * `meta.orgId ?? ''` is correct for ITS callers, which treat every org-less
 * agent as visible — but would make this enrichment fail OPEN for any
 * legacy/malformed record that merely omits orgId). Never throws.
 */
function readRawManifestOrgId(record: RegistryRecord): string | undefined {
  try {
    const meta = record.customDescriptorContent
      ? JSON.parse(record.customDescriptorContent)
      : undefined;
    if (meta && typeof meta === "object" && typeof meta.orgId === "string") {
      return meta.orgId;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * The organisation an app belongs to, read the way `projectAgentApp` projects
 * it (manifest first, then the descriptor). `undefined` when neither carries
 * a non-empty string, so callers can fail closed.
 */
function readAppOrgId(record: RegistryRecord): string | undefined {
  const orgId = readManifest(record).orgId ?? parseDescriptor(record).orgId;
  return typeof orgId === "string" && orgId.length > 0 ? orgId : undefined;
}

/**
 * The organisation a registry decision (APPROVED / REJECTED) is recorded
 * under: the governance-ledger rows, the name-keyed agents-table row and the
 * app.status event (CIT-854, Continuum 01a281077d42).
 *
 * An app record keeps `readAppOrgId` (manifest first, then the descriptor):
 * CIT-770 established that order for a genuine app. An agent or tool record's
 * manifest is caller-written (publishAgentManifest, importAgent, an accepted
 * proposed manifest), so `manifest.orgId` there cannot be trusted. For those
 * kinds the organisation is only the server-stamped top-level descriptor
 * `orgId`; when that is absent or blank the result is `undefined` and the
 * caller fails closed, so a manifest stored before the writers stripped
 * reserved keys cannot move a decision into another organisation.
 */
function decisionOrgIdOf(record: RegistryRecord): string | undefined {
  if (resolveKind(record) === "app") {
    return readAppOrgId(record);
  }
  const orgId = parseDescriptor(record).orgId;
  return typeof orgId === "string" && orgId.length > 0 ? orgId : undefined;
}

/**
 * The scope for resolving a bound agent's NAME (CIT-737): the app's
 * organisation, compared the way the binding guard compares it. A name
 * resolves only to a record of that organisation or of ALL_ORGS; a miss falls
 * through to the legacy agents row. Throws when the app has no organisation
 * (callers run it after, or instead of, the guard that fails closed on that).
 */
export function appResolutionScope(
  appRecord: RegistryRecord,
): RecordResolutionScope {
  const orgId = readAppOrgId(appRecord);
  if (!orgId) {
    throw new Error("ValidationError: the app's organisation is unknown");
  }
  return { orgId, matchOrg: newOrgMatcher() };
}

/**
 * Binding guard shared by `addAppComponent` (agent) and `updateAgentBinding`
 * (CIT-486). Runs inside `commitManifestMutation`'s plan, so it sees the app
 * record read under the lock. The bound record must:
 *
 *   - be readable: a missing record, a lookup error other than not-found, or
 *     a legacy row without an orgId all FAIL CLOSED;
 *   - be of kind `agent` (not an app or tool);
 *   - belong to the app's organisation or to the explicit `ALL_ORGS`
 *     system-shared sentinel. A record with no orgId is neither. Ids that
 *     differ only by letter case ("default" and "Default") count as one
 *     organisation only when the organisations table proves it
 *     (utils/org-identity.ts); the stored manifest is not rewritten.
 *
 * A legacy agent that lives only in the DynamoDB agents table has no Registry
 * record (finding 8304fa1b); it is checked against its row's orgId instead.
 * Cross-org and unknown ids answer with the same not-found message, so the
 * mutation cannot be used to probe which agent ids exist in other tenants.
 */
export async function assertAgentBindableToApp(
  agentId: unknown,
  appRecord: RegistryRecord,
): Promise<void> {
  const NOT_FOUND = "Agent not found in registry or legacy catalog";
  if (typeof agentId !== "string" || agentId.length === 0) {
    throw new Error("ValidationError: agentId is required");
  }
  const appOrgId = readAppOrgId(appRecord);
  if (!appOrgId) {
    console.error("assertAgentBindableToApp: app has no organisation", {
      appId: appRecord.recordId,
    });
    throw new Error("ValidationError: the app's organisation is unknown");
  }
  const matchOrg = newOrgMatcher();
  const allowed = (agentOrgId: string | undefined): Promise<boolean> =>
    agentOrgAllowed(agentOrgId, appOrgId, matchOrg);

  const registry = getRegistryService();
  let agentRecord: RegistryRecord | null = null;
  try {
    // Scoped to the app's organisation (CIT-737): another organisation's
    // record with this name must not hide the legacy row below.
    const targetRecordId = await registry.resolveRecordId("agent", agentId, {
      orgId: appOrgId,
      matchOrg,
    });
    agentRecord = await registry.getResource("agent", targetRecordId);
  } catch (err) {
    if (err instanceof TypeMismatchError) {
      throw new Error("ValidationError: only agents can be bound to an app");
    }
    if (err instanceof RecordResolutionTimeoutError) {
      throw err;
    }
    if (!(err instanceof Error && /not found/i.test(err.message))) {
      console.error("assertAgentBindableToApp: agent lookup failed", {
        appId: appRecord.recordId,
        agentId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new Error("Agent could not be verified");
    }
  }

  if (agentRecord) {
    if (resolveKind(agentRecord) !== "agent") {
      throw new Error("ValidationError: only agents can be bound to an app");
    }
    if (!(await allowed(readRawManifestOrgId(agentRecord)))) {
      console.warn("assertAgentBindableToApp: agent outside the app's org", {
        appId: appRecord.recordId,
        agentId,
      });
      throw new Error(NOT_FOUND);
    }
    return;
  }

  // No Registry record: only a legacy agents-table row can satisfy the bind.
  // getLegacyAgentRow rethrows SDK/IAM errors, so a failed read fails closed.
  const legacyRow = await getLegacyAgentRow(agentId);
  if (!legacyRow || !(await allowed(legacyRow.orgId))) {
    if (legacyRow) {
      console.warn("assertAgentBindableToApp: legacy agent outside the org", {
        appId: appRecord.recordId,
        agentId,
      });
    }
    throw new Error(NOT_FOUND);
  }
}

// ---------------------------------------------------------------------------
// IAM action validation (preserved from app-resolver.ts)
// ---------------------------------------------------------------------------

export function validatePermissionActions(actions: string[]): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  for (const action of actions) {
    if (action === "*") {
      errors.push(
        "Bare wildcard (*) not allowed — must specify service prefix (e.g., s3:*)",
      );
    } else if (!/^[a-zA-Z0-9-]+:[a-zA-Z0-9*]+$/.test(action)) {
      errors.push(`Invalid IAM action format: ${action}`);
    }
  }
  return { valid: errors.length === 0, errors };
}

async function emitEvent(eventType: string, detail: unknown): Promise<void> {
  await getEventBridgeClient().send(
    new PutEventsCommand({
      Entries: [
        {
          Source: "citadel.apps",
          DetailType: eventType,
          Detail: JSON.stringify(detail),
          EventBusName: EVENT_BUS_NAME,
        },
      ],
    }),
  );
}

// ---------------------------------------------------------------------------
// Entry point — single handler dispatched on event.info.fieldName
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Entry point — single handler dispatched on event.info.fieldName
// ---------------------------------------------------------------------------

export interface CreateAppInput {
  orgId: string;
  name: string;
  description?: string;
  sourceProjectId?: string;
}

interface UpdateAppInput {
  appId: string;
  orgId?: string;
  name?: string;
  description?: string;
  status?: string;
  version?: number;
  routingConfig?: string;
  sourceProjectId?: string;
  /**
   * Required when transitioning PENDING_APPROVAL -> REJECTED. Ignored for
   * every other transition. `decidedBy` is intentionally NOT an input field
   * here — it is always derived server-side from the auth context.
   */
  statusReason?: string;
}

/**
 * Merged view of every `input` argument shape the dispatched mutations
 * receive (createApp, updateApp, updateAgentBinding, publishAppStatusEvent).
 */
interface RegistryAppInputArgument {
  appId: string;
  orgId: string;
  name: string;
  description?: string;
  status?: string;
  version?: number;
  routingConfig?: string;
  sourceProjectId?: string;
  agentId: string;
  systemPromptAddition?: string;
  toolRestrictions?: string[];
  modelOverride?: string;
  previousStatus: string;
  newStatus: string;
  timestamp: string;
  statusReason?: string;
}

/**
 * Merged view of every argument shape this resolver's 22 fields receive.
 * AppSync only populates the arguments relevant to the dispatched field.
 */
interface RegistryResolverArguments {
  appId: string;
  orgId: string;
  workflowId: string;
  input: RegistryAppInputArgument;
  component: { type: string; data: string };
  componentType: string;
  componentId: string;
  schema: string | object;
  values: string | object;
  version: number;
  authConfig: string | object;
  userId: string;
  role: string;
  startTime: string;
  endTime: string;
  keyId: string;
  name: string;
  expiresIn?: number;
}

export const handler: AppSyncResolverHandler<
  RegistryResolverArguments,
  unknown
> = async (event) => {
  console.log(
    "Registry agent record resolver event:",
    JSON.stringify(summarizeAppSyncEvent(event)),
  );

  // Clear the invocation-scoped createdByName cache. It exists to dedupe
  // repeated AdminGetUser calls for the SAME userId across many rows WITHIN
  // one getApp/listApps call (e.g. many apps created by the same user) —
  // not to persist stale names across separate invocations on a warm
  // container, which would let a Cognito profile update go unreflected.
  createdByNameCache.clear();

  const { info, arguments: args, identity } = event;
  const fieldName = info.fieldName;
  const userId = getUserId(identity);

  try {
    switch (fieldName) {
      // AgentApp-shape queries (registry-backed)
      case "getApp":
        return await getApp(args.appId, userId, event);
      case "listApps":
        return await listApps(args.orgId, userId, event);

      // AgentApp-shape mutations (registry-backed, factory-projected)
      case "createApp":
        return await createApp(args.input, userId, event);
      case "updateApp":
        return await updateApp(args.input, userId, event);
      case "deleteApp":
        return await deleteApp(args.appId, userId, event);
      case "bindWorkflowToApp":
        return await bindWorkflowToApp(
          args.appId,
          args.workflowId,
          userId,
          event,
        );
      case "unbindWorkflowFromApp":
        return await unbindWorkflowFromApp(
          args.appId,
          args.workflowId,
          userId,
          event,
        );
      case "updateAgentBinding":
        return await updateAgentBinding(args.input, userId, event);
      case "addAppComponent":
        return await addAppComponent(args.appId, args.component, userId, event);
      case "removeAppComponent":
        return await removeAppComponent(
          args.appId,
          args.componentType,
          args.componentId,
          userId,
          event,
        );
      case "setAppConfigSchema":
        return await setAppConfigSchema(
          args.appId,
          args.schema,
          args.version,
          userId,
          event,
        );
      case "setAppConfigValues":
        return await setAppConfigValues(
          args.appId,
          args.values,
          args.version,
          userId,
          event,
        );
      case "setAppAuthConfig":
        return await setAppAuthConfig(
          args.appId,
          args.authConfig,
          userId,
          event,
        );
      case "grantAppAccess":
        return await grantAppAccess(
          args.appId,
          args.userId,
          args.role,
          userId,
          event,
        );
      case "revokeAppAccess":
        return await revokeAppAccess(args.appId, args.userId, userId, event);

      // Non-AgentApp queries (preserved DDB / subscription paths)
      case "listAppApiKeys":
        return await listAppApiKeys(args.appId, event);
      case "listAppAccessEntries":
        return await listAppAccessEntries(args.appId, event);
      case "getAppMetrics":
        return await getAppMetrics(
          args.appId,
          args.startTime,
          args.endTime,
          event,
        );

      // Non-AgentApp mutations (EventBridge / DDB-backed API keys)
      case "publishAppStatusEvent":
        return await publishAppStatusEvent(args.input);
      case "createAppApiKey":
        return await createAppApiKey(
          args.appId,
          args.name,
          args.expiresIn,
          userId,
          event,
        );
      case "revokeAppApiKey":
        return await revokeAppApiKey(args.appId, args.keyId, userId, event);
      case "rotateAppApiKey":
        return await rotateAppApiKey(args.appId, args.keyId, userId, event);

      default:
        throw new Error(`Unknown field: ${fieldName}`);
    }
  } catch (error) {
    console.error("Registry agent record resolver error:", error);
    throw toClientConflict(error);
  }
};

// ===========================================================================
// Registry-backed (AgentApp-shape) handlers
// ===========================================================================

async function getApp(
  appId: string,
  _userId: string,
  event: unknown,
): Promise<unknown> {
  let record;
  try {
    record = await getRegistryService().getResource("agent", appId);
  } catch (err) {
    if (err instanceof TypeMismatchError) {
      throw new Error(`App ${appId} not found`);
    }
    throw err;
  }
  if (!record) {
    return null;
  }
  // Kind guard: only app records are returned by getApp.
  const kind = resolveKind(record);
  if (kind !== "app") {
    return null;
  }
  const projected = projectAgentApp(record);

  // Tenant gate — MUST run before any Cognito/agent-name enrichment (both of
  // which are privileged, PII-bearing lookups) and before returning the
  // record at all. The AppSync mapping for getApp is a direct Lambda
  // pass-through with no upstream authorization, so this resolver is the
  // only place that can enforce it. Admins bypass; everyone else must
  // belong to the app's own org. A denied caller sees the same "not found"
  // shape as a missing app — this must not distinguish "exists in another
  // org" from "doesn't exist" (that distinction is itself a disclosure).
  if (!isAdminFromEvent(event)) {
    const callerOrgId = await extractOrgFromEvent(event);
    // Exact match, or a case-only difference the organisations table proves
    // is one organisation (utils/org-identity.ts); anything else fails closed.
    if (
      !callerOrgId ||
      !(await orgMatcherFor(event)(callerOrgId, projected.orgId))
    ) {
      return null;
    }
  }
  auditCrossOrg(
    event,
    "registry-agent-record-resolver#getApp",
    "read",
    projected.orgId,
  );

  // Merge publish-time fields from the AppsTable (DDB is authoritative for
  // the PUBLISHED status, endpointUrl and apiId after publishApp runs).
  try {
    const ddbResult = await getDocClient().send(
      new GetCommand({
        TableName: APPS_TABLE,
        Key: { appId },
      }),
    );
    const meta = ddbResult.Item;
    if (meta) {
      // Only PUBLISHED lives on the row alone; every other status is the
      // registry record's. A content edit settles an approved app on DRAFT
      // in the registry, and a row status written earlier (APPROVED, or the
      // DRAFT that unpublish writes) would otherwise hide that (CIT-864).
      if (meta.status === "PUBLISHED") projected.status = meta.status;
      if (meta.endpointUrl) projected.endpointUrl = meta.endpointUrl;
      if (meta.apiId) projected.apiId = meta.apiId;
    }
    // #META owns the workflow list: an absent row or attribute is an empty
    // list, never the manifest's stale mirror.
    projected.workflowIds = metaWorkflowIds(meta);
  } catch {
    // DDB read failure is non-fatal — return Registry-only projection (the
    // projection carries no workflow ids, so the list is empty).
  }

  // Server-side resolution of createdBy -> display name and per-binding
  // agent names — runs in parallel since they hit independent backends
  // (Cognito vs Registry) and neither result depends on the other. Both
  // helpers are individually fail-safe (fall back to the raw id), so no
  // try/catch is needed here. Only reached once the tenant gate above has
  // authorized this caller for this app's org, so it's safe to call
  // AdminGetUser and resolve bound-agent names here.
  await Promise.all([
    resolveCreatedByName(projected.createdBy).then((name) => {
      projected.createdByName = name;
    }),
    resolveAgentBindingNames(projected.agentBindings, projected.orgId),
  ]);

  // Always return the 12-char recordId as appId (not the UUID from customDescriptorContent).
  projected.appId = appId;

  return projected;
}

async function listApps(
  orgId: string,
  _userId: string,
  event: unknown,
): Promise<{ items: unknown[]; nextToken: string | null }> {
  const isAllOrgsRequest = !orgId || orgId === "All Organizations";
  const admin = isAdminFromEvent(event);
  if (isAllOrgsRequest && !admin) {
    throw new Error("Only admins may list apps across all organizations");
  }

  // Tenant gate for a specific-org request: a non-admin caller may only
  // list their OWN org's apps. Silently coerce a mismatched requested orgId
  // to the caller's actual org rather than trusting the argument outright —
  // AppSync has no upstream authorization for this field (direct Lambda
  // pass-through), so a non-admin could otherwise pass an arbitrary orgId
  // and enumerate another tenant's apps (plus trigger AdminGetUser /
  // agent-name enrichment for each one).
  let effectiveOrgId = orgId;
  if (!isAllOrgsRequest && !admin) {
    const callerOrgId = await extractOrgFromEvent(event);
    if (!callerOrgId) {
      return { items: [], nextToken: null };
    }
    effectiveOrgId = callerOrgId;
  }

  // Phase 3: read from the AppsTable.OrgIndex GSI rather than scanning the
  // Registry. The GSI carries a complete projection so no Registry call is
  // needed for the list view. The Registry remains the source of truth; the
  // reconciler (Step 4) catches drift between the two.
  const listed = isAllOrgsRequest
    ? await scanAllAppsViaMeta()
    : await queryAppsViaOrgIndex(effectiveOrgId);
  auditCrossOrg(event, "registry-agent-record-resolver#listApps", "read", () =>
    isAllOrgsRequest
      ? listed.items.map((i) => (i as { orgId?: unknown }).orgId)
      : effectiveOrgId,
  );
  return listed;
}

/**
 * Kind filter shared by both listApps read paths. A META row is an app row
 * when it carries no `citadelKind` (legacy rows written before the stamp) or
 * `citadelKind = :app`. Rows stamped agent or tool are dropped (CIT-544).
 */
const LIST_APPS_KIND_FILTER =
  "attribute_not_exists(citadelKind) OR citadelKind = :app";

/**
 * Org-scoped list path. Pages through the AppsTable.OrgIndex GSI for the
 * given orgId. The OrgIndex GSI only includes rows that have BOTH `orgId`
 * AND `createdAt` attributes — metadata rows have those, API/component
 * rows don't, so the GSI auto-excludes non-metadata rows by construction
 * and only the kind filter is applied.
 */
async function queryAppsViaOrgIndex(
  orgId: string,
): Promise<{ items: unknown[]; nextToken: string | null }> {
  const items: unknown[] = [];
  let nextToken: Record<string, NativeAttributeValue> | undefined = undefined;
  do {
    // Explicit annotation breaks the let-variable flow-analysis cycle
    // (nextToken → send() overload → result → nextToken) under TS 5.9.
    const result: QueryCommandOutput = await getDocClient().send(
      new QueryCommand({
        TableName: APPS_TABLE,
        IndexName: "OrgIndex",
        KeyConditionExpression: "orgId = :org",
        // Agent Apps lists apps only: keep rows with no kind stamp (written
        // before the stamp) and rows stamped app (CIT-544).
        FilterExpression: LIST_APPS_KIND_FILTER,
        ExpressionAttributeValues: {
          ":org": orgId,
          ":app": APP_META_KIND,
        },
        ExclusiveStartKey: nextToken,
      }),
    );
    if (result.Items)
      items.push(...(await Promise.all(result.Items.map(metaRowToAppShape))));
    nextToken = result.LastEvaluatedKey;
  } while (nextToken);
  return { items, nextToken: null };
}

/**
 * Admin "All Organizations" path. Scans the AppsTable, filtering on the
 * `sortId` data attribute so non-metadata rows (API keys, components,
 * etc.) sharing the same table are excluded.
 */
async function scanAllAppsViaMeta(): Promise<{
  items: unknown[];
  nextToken: string | null;
}> {
  const items: unknown[] = [];
  let nextToken: Record<string, NativeAttributeValue> | undefined = undefined;
  do {
    // Same explicit annotation as queryAppsViaOrgIndex — breaks the
    // let-variable flow-analysis cycle under TS 5.9.
    const result: ScanCommandOutput = await getDocClient().send(
      new ScanCommand({
        TableName: APPS_TABLE,
        FilterExpression: `sortId = :meta AND (${LIST_APPS_KIND_FILTER})`,
        ExpressionAttributeValues: {
          ":meta": APP_META_SORT_VALUE,
          ":app": APP_META_KIND,
        },
        ExclusiveStartKey: nextToken,
      }),
    );
    if (result.Items)
      items.push(...(await Promise.all(result.Items.map(metaRowToAppShape))));
    nextToken = result.LastEvaluatedKey;
  } while (nextToken);
  return { items, nextToken: null };
}

/**
 * Projects a single AppsTable `#META` row onto the AgentApp-shape response
 * used by listApps. Field defaults match the Registry-backed projection so
 * callers see no behavioural difference between the two read paths.
 *
 * Resolves `createdByName` via Cognito AdminGetUser (same helper getApp
 * uses), sharing the invocation-scoped `createdByNameCache` — rows created
 * by the same user across a page of listApps results incur only one
 * AdminGetUser call, not one per row.
 */
async function metaRowToAppShape(
  row: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const createdBy = (row.createdBy as string) ?? "";
  return {
    appId: row.appId,
    orgId: row.orgId ?? "",
    name: row.name ?? "",
    description: row.description ?? "",
    status: row.status ?? "DRAFT",
    workflowIds: row.workflowIds ?? [],
    routingConfig: row.routingConfig ?? "",
    createdBy,
    createdByName: await resolveCreatedByName(createdBy),
    createdAt: row.createdAt ?? "",
    updatedAt: row.updatedAt ?? "",
    version: typeof row.version === "number" ? row.version : 1,
  };
}

/**
 * Finds the app created for an intake session by its server-stamped
 * `sourceProjectId` — the intakeCreateApp idempotency guard (triplicate-
 * create fix: one consent produced three apps when the client timed out and
 * retried while the first invocation had already persisted the app).
 *
 * Reads the AppsTable #META mirror (createApp's upsertAppMeta stamps
 * sourceProjectId there), scoped to the caller's org, then projects the live
 * registry record exactly as createApp's return path does — a retry response
 * is indistinguishable from the original create response. Deliberately NOT a
 * registry list-scan: the mirror scan is the cheap read (the create path
 * must return in seconds).
 *
 * Returns null when no mirror row matches, or when every matching row is
 * stale (its registry record was deleted) — a fresh create is then correct.
 *
 * Exported for reuse by intake-orchestration-resolver.
 */
export async function findAppBySourceProjectId(
  sourceProjectId: string,
  orgId: string,
): Promise<unknown | null> {
  let nextToken: Record<string, NativeAttributeValue> | undefined = undefined;
  do {
    // Same explicit annotation as scanAllAppsViaMeta — breaks the
    // let-variable flow-analysis cycle under TS 5.9.
    const result: ScanCommandOutput = await getDocClient().send(
      new ScanCommand({
        TableName: APPS_TABLE,
        FilterExpression:
          "sortId = :meta AND sourceProjectId = :spid AND orgId = :org",
        ExpressionAttributeValues: {
          ":meta": APP_META_SORT_VALUE,
          ":spid": sourceProjectId,
          ":org": orgId,
        },
        ExclusiveStartKey: nextToken,
      }),
    );
    for (const row of result.Items ?? []) {
      if (typeof row.appId !== "string" || row.appId.length === 0) {
        continue;
      }
      let record: RegistryRecord | null = null;
      try {
        record = await getRegistryService().getResource("agent", row.appId);
      } catch (err) {
        if (!(err instanceof TypeMismatchError)) {
          throw err;
        }
        // Type-mismatched record — treat as stale, same as a missing one.
      }
      if (record) {
        return await projectAgentAppNormalized(record);
      }
      // deleteApp removes the registry record first and the mirror row
      // best-effort; a surviving mirror row must not resurrect a deleted
      // app. Log and keep scanning.
      console.warn(
        "findAppBySourceProjectId: stale AppsTable mirror row (registry record gone)",
        {
          appId: row.appId,
        },
      );
    }
    nextToken = result.LastEvaluatedKey;
  } while (nextToken);
  return null;
}

/**
 * Tenant fence for the caller-supplied `sourceProjectId` (createApp /
 * updateApp). The id is persisted on the app and later drives an
 * `intake.progress.updated` emission at publish, so it must reference a
 * project the caller's organisation owns — otherwise one tenant could write
 * another organisation's project progress. Reuses the shared
 * `assertProjectAccess` gate (fail closed: missing project, missing table,
 * lookup failure, or org mismatch all deny). A denial is surfaced in the
 * resolver's usual `UnauthorizedError:` shape; the message is identical for
 * "not found" and "other org" so it cannot be used to probe project ids.
 */
async function assertSourceProjectInCallerOrg(
  sourceProjectId: string,
  userId: string,
  event: unknown,
): Promise<void> {
  try {
    await assertProjectAccess(sourceProjectId, userId, event, "write");
  } catch (err) {
    if (err instanceof ProjectAccessDeniedError) {
      throw new Error(
        "UnauthorizedError: sourceProjectId does not reference a project in the caller's organization",
      );
    }
    throw err;
  }
}

// Exported for reuse by intake-orchestration-resolver (IAM-only intake
// mutations delegate to this core so app-creation governance — registry
// record, #META mirror, fabricator authority grant, app.created event —
// stays in exactly one place).
//
// `event` is OPTIONAL (finding 13ffaca1 / board task a6ff10ff, ITEM2). When
// supplied (the AppSync dispatch path always supplies it), the caller's org
// is derived server-side via `requireCallerOrg` which FAILS CLOSED when
// the claim is absent (no stamping a 'default' sentinel).
// When `event` is omitted (the intake-orchestration-resolver internal
// path), `input.orgId` is trusted verbatim — intake resolves org
// server-side upstream of this call (see `resolveOrgId`,
// intake-orchestration-resolver.ts) — same optional-event trust convention
// already used by bindWorkflowToApp/updateAgentBinding/addAppComponent.
export async function createApp(
  input: CreateAppInput,
  userId: string,
  event?: unknown,
): Promise<unknown> {
  const now = new Date().toISOString();
  const appId = uuidv4();

  let resolvedOrgId = input.orgId;
  if (event !== undefined) {
    const callerOrgId = await requireCallerOrg(
      event,
      "RegistryAgentRecordResolver",
    );
    if (input.orgId !== undefined && input.orgId !== callerOrgId) {
      throw new Error(
        "ValidationError: orgId does not match caller organization",
      );
    }
    resolvedOrgId = callerOrgId;

    // Only on the AppSync path: the intake path (no event) derives
    // sourceProjectId server-side from the session, so it is trusted.
    if (input.sourceProjectId) {
      await assertSourceProjectInCallerOrg(
        input.sourceProjectId,
        userId,
        event,
      );
    }
  }

  // The AgentCore Registry API requires description length >= 1. The Import
  // Blueprint dialog's New App mode sends only { name, orgId }, so an
  // absent/blank description defaults to the app name. Resolved once here so
  // the registry record and the AppsTable #META mirror stay consistent.
  const description = (input.description ?? "").trim() || input.name;

  // Build the AgentApp-shaped input, then project to a RegistryRecord skeleton
  // via the factory. The manifest sub-object carries the fields the legacy
  // resolver stored as separate DDB rows (workflowIds, bindings, permissions).
  const agentAppInput = {
    appId,
    orgId: resolvedOrgId,
    name: input.name,
    description,
    status: "DRAFT",
    version: 1,
    createdAt: now,
    updatedAt: now,
    sourceProjectId: input.sourceProjectId,
  };
  const skeleton = recordFromInput(agentAppInput);

  const initialManifest: AgentAppManifest = {
    orgId: resolvedOrgId,
    version: 1,
    status: "DRAFT",
    createdBy: userId,
    workflowIds: [],
    agentBindings: [],
    permissions: [],
    configSchema: null,
    configValues: null,
    authConfig: null,
    // Seed the creator as an explicit owner entry (finding 8b0e32a7 / CRE
    // item 4). Apps created BEFORE this change have no entry here at all —
    // assertManifestOwnerAccess falls back to manifest.createdBy for those,
    // since createdBy has always been stamped and cannot be spoofed by a
    // caller (server-derived at createApp time).
    access: {
      [userId]: {
        role: "owner",
        grantedAt: now,
        grantedBy: "system",
      },
    },
    routingConfig: null,
    ...(input.sourceProjectId !== undefined && {
      sourceProjectId: input.sourceProjectId,
    }),
  };
  const descriptor: CustomDescriptor = {
    citadelKind: "app" as const,
    ...(skeleton.customDescriptorContent
      ? (JSON.parse(skeleton.customDescriptorContent) as CustomDescriptor)
      : {}),
    // Server-stamped TOP-LEVEL tenant boundary — the same server-derived
    // value as manifest.orgId (requireCallerOrg on the AppSync path, the
    // intake-resolved org on the internal path), never a separate read of
    // caller input. scripts/reconcile-apps-meta.ts mirrors an app row ONLY
    // from these top-level fields (it refuses records that lack them), and
    // registry visibility reads meta.orgId at the top level. Spread order
    // keeps this authoritative over anything in the skeleton above.
    orgId: resolvedOrgId,
    manifest: initialManifest,
  };

  const record = await getRegistryService().createResource("agent", appId, {
    name: skeleton.name || agentAppInput.name,
    description: skeleton.description,
    customMetadata: JSON.stringify(descriptor),
    // RegistryService.createResource stamps this into the descriptor's
    // top-level `createdBy` (the same server-derived identity as
    // manifest.createdBy: getUserId(identity) on AppSync, the intake
    // caller's id on the internal path). Never taken from input.
    createdBy: userId,
  });

  // Eventually-consistent mirror to AppsTable.#META so OrgIndex stays current
  // for `listApps`. Helper logs and returns false on failure; never throws —
  // but a silent miss here strands the app out of listApps until the
  // reconciler runs, so surface it in the resolver log too.
  const metaMirrored = await upsertAppMeta(APPS_TABLE, {
    appId: record.recordId,
    orgId: resolvedOrgId,
    // The CREATED name (RegistryService sanitizes to the registry's
    // ^[a-zA-Z0-9][a-zA-Z0-9_\-./]*$ constraint) — not the raw input — so
    // listApps (mirror) and getApp (registry) render the same name.
    name: record.name || agentAppInput.name,
    description: agentAppInput.description,
    status: "DRAFT",
    workflowIds: [],
    routingConfig: undefined,
    createdBy: userId,
    createdAt: now,
    updatedAt: now,
    version: 1,
    // Intake linkage mirrored onto the AppsTable METADATA row so the publish
    // handler (which reads AppsTable, not the Registry) can finish the
    // project's Build segment on publish. Optional — absent for UI-created apps.
    ...(typeof input.sourceProjectId === "string" &&
    input.sourceProjectId.length > 0
      ? { sourceProjectId: input.sourceProjectId }
      : {}),
  });
  if (!metaMirrored) {
    console.error("createApp: AppsTable #META mirror write failed", {
      appId: record.recordId,
      tableName: APPS_TABLE,
    });
  }

  // US-ARB-014: grant the per-app fabricator authority unit AFTER the registry
  // record exists but BEFORE the success event so subscribers see a fully
  // consistent state. If grant throws, the record is left in place; we do NOT
  // attempt to roll back the registry create (matches legacy behaviour).
  await grantFabricatorAuthority(record.recordId);

  await emitEvent("app.created", {
    appId: record.recordId,
    orgId: resolvedOrgId,
    userId,
  });

  // Always return the 12-char recordId as appId (not the UUID from
  // customDescriptorContent) — the mirror row, authority unit, and event
  // above are all keyed by record.recordId. Mirrors getApp's normalization.
  return await projectAgentAppNormalized(record);
}

/**
 * Publish-state gate for updateApp. The app-specific PUBLISHED status is held
 * in the manifest and in the AppsTable #META mirror (never in the Registry),
 * and the mirror is the store getApp and the publish path read it from. The
 * publish/unpublish mutations are owner-only, so updateApp (an editor-level
 * mutation) must not be a second way to move that state.
 *
 * A request touches publish state when it carries a `status` AND either
 *   - it targets PUBLISHED, or
 *   - the app is currently PUBLISHED in the manifest or the mirror (the
 *     handler writes `input.status` to both stores, so even re-stating the
 *     Registry status would overwrite a PUBLISHED mirror).
 * Such requests require the owner role (admins pass, as everywhere else).
 *
 * The mirror read is only paid by callers who are not owners, and fails
 * CLOSED: if an editor's request cannot be checked against the mirror, it is
 * refused rather than allowed to overwrite a state it cannot see.
 */
async function assertPublishStateOwnerOnly(
  input: UpdateAppInput,
  record: RegistryRecord,
  manifest: AgentAppManifest,
  event: unknown,
): Promise<void> {
  if (input.status === undefined) return;
  if (
    await callerMeetsManifestRole(record, event, "owner", {
      platformDecision: isPlatformDecisionOnly(input),
    })
  ) {
    return;
  }

  const ownerDenied = new Error(
    `Access denied: requires owner role for app ${input.appId} to change its publish state`,
  );
  if (
    input.status === PUBLISHED_STATUS ||
    manifest.status === PUBLISHED_STATUS
  ) {
    throw ownerDenied;
  }

  let mirrorStatus: unknown;
  try {
    const result = await getDocClient().send(
      new GetCommand({ TableName: APPS_TABLE, Key: { appId: input.appId } }),
    );
    mirrorStatus = result.Item?.status;
  } catch (err) {
    console.error("updateApp: could not read AppsTable publish state", err);
    throw new Error(
      `Unable to verify publish state for app ${input.appId}; status change refused`,
    );
  }
  if (mirrorStatus === PUBLISHED_STATUS) {
    throw ownerDenied;
  }
}

/**
 * A status-only approve or reject is the platform's decision, not an edit by
 * an editor of the organisation (the preflight of updateApp admits it for an
 * admin only), so it is not confined to the admin's own organisation (CIT-657
 * PR 6; approvals stay platform-wide, ADR 0003 group (b)). Any content field
 * in the same request keeps the confinement.
 */
function isPlatformDecisionOnly(input: UpdateAppInput): boolean {
  return (
    input.status !== undefined &&
    DECISION_STATUSES.has(input.status) &&
    input.orgId === undefined &&
    input.name === undefined &&
    input.description === undefined &&
    input.routingConfig === undefined &&
    input.sourceProjectId === undefined
  );
}

async function updateApp(
  input: UpdateAppInput,
  userId: string,
  event: Parameters<typeof handler>[0],
): Promise<unknown> {
  const existing = await getRegistryService().getResource("agent", input.appId);
  if (!existing) {
    throw new Error("App not found");
  }

  // Kind guard (CIT-856, remainder of CIT-854): only a platform decision may
  // reach an agent or tool record through updateApp (the approvals queue
  // sends those decisions here). Anything else is an app edit, and the
  // gate and preflight below read the record's manifest, which on an agent
  // record is caller-written. Refuse before they do, so the answer cannot
  // describe the forged manifest (a version conflict, an organisation
  // mismatch). commitManifestMutation repeats the check under the lock.
  if (!isPlatformDecisionOnly(input) && resolveKind(existing) !== "app") {
    throw new Error("App not found");
  }

  // Editor-gate (finding 8f8fd119) — BEFORE any write. See
  // assertManifestAccess for the store rationale (Registry manifest `access`
  // map, not the ACCESS# DDB rows). Content edits, status transitions, and
  // decisions below all flow through this single write path, so gating here
  // covers the entire function.
  await assertManifestAccess(input.appId, existing, event, "editor", {
    platformDecision: isPlatformDecisionOnly(input),
  });

  // Every check between the read and the write lives here so the write path
  // can re-run it against the record read under the app's write lock (see
  // commitManifestMutation). The caller's editor role on `record` is
  // checked by the caller of this function.
  const preflight = async (record: RegistryRecord) => {
    const existingManifest = readManifest(record);

    // orgId reassignment is rejected outright, never authorized-and-applied.
    // manifest.orgId is the tenant boundary assertManifestAccess itself reads
    // (callerOrgId === manifest.orgId) and that getApp/listApps use to scope
    // visibility — letting ANY caller (including a legitimate same-org
    // editor) change it would let an app be walked out of its owning org's
    // listApps and into another org's, i.e. a tenant-takeover primitive with
    // no legitimate lifecycle use: no other gated mutation here needs to move
    // an app between orgs, and the intended path for provisioning a NEW app
    // in a different org is createApp, not an update of an existing one.
    // Reject unconditionally (not just for non-owners) rather than silently
    // ignoring the field, so a caller sees an explicit error instead of a
    // confusing partial-apply.
    // A case-only difference that the organisations table proves is one
    // organisation is the same organisation, not a reassignment.
    if (
      input.orgId !== undefined &&
      !(await orgMatcherFor(event)(input.orgId, existingManifest.orgId))
    ) {
      throw new Error(
        "ValidationError: orgId cannot be changed on an existing app",
      );
    }

    // Publish state (status PUBLISHED, in the manifest and the AppsTable
    // mirror) is owner-only. See assertPublishStateOwnerOnly.
    await assertPublishStateOwnerOnly(input, record, existingManifest, event);

    // sourceProjectId must reference a project in the caller's organisation —
    // checked before any write (see assertSourceProjectInCallerOrg).
    if (input.sourceProjectId) {
      await assertSourceProjectInCallerOrg(
        input.sourceProjectId,
        userId,
        event,
      );
    }

    const existingVersion = existingManifest.version ?? 1;
    if (input.version !== undefined && input.version !== existingVersion) {
      throw new Error("Conflict: app was modified concurrently. Please retry.");
    }

    const currentStatus = record.status ?? "DRAFT";
    const isStatusChange =
      input.status !== undefined && input.status !== currentStatus;

    // Pending-immutability: while a record is PENDING_APPROVAL, content
    // updates (name/description/routingConfig/sourceProjectId) are rejected.
    // Status-only decisions (approve/reject) are exempt — this is what lets
    // the approval workflow itself proceed. When content fields are combined
    // with a decision status, the decision short-circuit below gives a more
    // specific error ("decisions are status-only").
    const isContentChange =
      input.name !== undefined ||
      input.description !== undefined ||
      input.routingConfig !== undefined ||
      input.sourceProjectId !== undefined;
    const isPotentialDecision =
      isStatusChange && DECISION_STATUSES.has(input.status!);
    if (
      currentStatus === "PENDING_APPROVAL" &&
      isContentChange &&
      !isPotentialDecision
    ) {
      throw new RegistryLifecycleError(
        `App ${input.appId} is PENDING_APPROVAL and cannot be modified until an authorized decision is recorded`,
        "RECORD_IMMUTABLE",
      );
    }

    // Submit special-case: DRAFT -> PENDING_APPROVAL is NOT validated against
    // REGISTRY_TRANSITIONS/registryLifecycle at all, and NOT written via
    // updateResourceStatus below. The AWS registry's UpdateRegistryRecordStatus
    // rejects both DRAFT and PENDING_APPROVAL as targets (decision 3d5843e9,
    // finding 462c17ad) — the only legal path from DRAFT towards approval is
    // the dedicated `SubmitRegistryRecordForApproval` operation, wrapped here
    // by `RegistryService.submitForApproval`. That method never auto-approves
    // on its own (autoApproval is a registry-level config this service does
    // not enable); it lands the record on PENDING_APPROVAL exactly like every
    // other transition here, so the "no auto-approval regression" contract
    // holds. Any other DRAFT target continues into the REGISTRY_TRANSITIONS
    // gate below (e.g. DRAFT -> DEPRECATED).
    const isSubmit =
      isStatusChange &&
      currentStatus === "DRAFT" &&
      input.status === "PENDING_APPROVAL";

    // Validated-transition gate. Every OTHER status change on this path MUST
    // pass through registryLifecycle before any write — illegal transitions
    // throw a structured error rather than being silently coerced.
    // PUBLISHED is an app-specific status (not in REGISTRY_TRANSITIONS) and
    // is validated by its own guard below instead of registryLifecycle.
    if (isStatusChange && !isSubmit && input.status !== "PUBLISHED") {
      if (!registryLifecycle.isValidTransition(currentStatus, input.status!)) {
        const valid = REGISTRY_TRANSITIONS.transitions[currentStatus] || [];
        throw new RegistryLifecycleError(
          `Invalid status transition: ${currentStatus} → ${input.status}. ` +
            `Valid transitions from ${currentStatus}: ${valid.join(", ") || "none"}`,
          "INVALID_TRANSITION",
        );
      }

      // Approve/reject is an authorized DECISION, not a plain status edit:
      //   - admin-only (server-side role check via Cognito claims, never
      //     trusted from client input)
      //   - reject requires a non-empty statusReason
      //   - decidedBy is ALWAYS derived from the auth context
      if (DECISION_STATUSES.has(input.status!)) {
        if (!isAdminFromEvent(event)) {
          throw new Error(
            `UnauthorizedError: admin role required to ${input.status === "APPROVED" ? "approve" : "reject"} app ${input.appId}`,
          );
        }
        if (input.status === "REJECTED" && !(input.statusReason ?? "").trim()) {
          throw new Error(
            "ValidationError: statusReason is required to reject an app",
          );
        }
      }
    }

    // CIT-294/H16: PUBLISHED lifecycle guard. PUBLISHED is an app-specific
    // status stored only in the manifest (never propagated to the Registry),
    // so it is not modelled in REGISTRY_TRANSITIONS. However it MUST still
    // be lifecycle-gated: only APPROVED → PUBLISHED is valid (the agent must
    // have passed approval before it can be published). Any other source
    // status is rejected with the same structured error used for Registry
    // transitions.
    if (isStatusChange && input.status === "PUBLISHED") {
      if (currentStatus !== "APPROVED") {
        throw new RegistryLifecycleError(
          `Invalid status transition: ${currentStatus} → PUBLISHED. ` +
            `PUBLISHED is only valid from APPROVED`,
          "INVALID_TRANSITION",
        );
      }
    }

    const isDecision = isStatusChange && DECISION_STATUSES.has(input.status!);
    return {
      existingVersion,
      currentStatus,
      isStatusChange,
      isContentChange,
      isSubmit,
      isDecision,
    };
  };
  const pre = await preflight(existing);
  const {
    isContentChange,
    isDecision,
    currentStatus: decisionBaseStatus,
  } = pre;

  // ─── Decision short-circuit: APPROVED / REJECTED ─────────────────────
  //
  // Decisions are status-only: they call updateResourceStatus and persist
  // decision metadata to the manifest + AppsTable mirror, but NEVER call
  // updateResource. The registry treats any UpdateRegistryRecord on a
  // non-DRAFT record as a content edit and demotes it back to DRAFT, which
  // defeats the approval (the root cause of the approval-status-first
  // defect that tool-config-resolver and agent-config-resolver already
  // fixed locally).
  //
  // A request that carries both content fields AND a decision status is
  // rejected outright — decisions are status-only by design.

  if (isDecision) {
    if (isContentChange) {
      throw new Error(
        "ValidationError: approve/reject is a status-only operation — " +
          "content fields (name, description, routingConfig, sourceProjectId) " +
          "cannot be changed in the same request",
      );
    }

    // The ledger row needs the record's own organisation (CIT-770), taken
    // from the stored record and never from the request. Checked BEFORE the
    // first write: a decision that could not be recorded is not applied.
    //
    // CIT-854 (Continuum 01a281077d42): for an app that is the manifest's
    // orgId, else the descriptor's (CIT-770). For an agent or tool record it
    // is the server-stamped top-level descriptor `orgId` only, because that
    // kind's manifest is caller-written and a forged `manifest.orgId` would
    // otherwise move the ledger rows, the name-keyed agents row and the
    // app.status event into another organisation (see decisionOrgIdOf).
    const decisionOrgId = decisionOrgIdOf(existing);
    if (!decisionOrgId) {
      throw new Error(
        `Cannot ${input.status === "APPROVED" ? "approve" : "reject"} app ${input.appId}: it has no organisation, so the decision cannot be recorded.`,
      );
    }

    const callerUserId = getUserId(event.identity);

    // Governance-ledger audit row (scope 'registry-approval', CIT-698). The
    // registry transition below is not a DynamoDB write, so it cannot share a
    // transaction with the ledger row: a PENDING row is written BEFORE it
    // (decideRecord's beforeApply hook, after the transition has been
    // validated) and a completed row after it (utils/pending-audit.ts).
    // FAIL-CLOSED: when the pending row cannot be written (LedgerWriteError)
    // the transition is not attempted. The tenant is the record's own org
    // (decisionOrgId, never client input); a decision on a record without one
    // was refused above.
    const decisionAudit = {
      scope: "registry-approval",
      decision: input.status === "APPROVED" ? "permit" : "deny",
      requestingAgent: "registry-approval",
      targetAgent: input.appId,
      orgId: decisionOrgId,
      decidedBy: callerUserId,
      workflowId: `AUDIT#registry-approval#agent#${input.appId}`,
    } as const;
    let pendingAudit: PendingAudit | undefined;

    const result = await decideRecord(getRegistryService(), {
      recordType: "agent",
      recordId: input.appId,
      decision: input.status! as "APPROVED" | "REJECTED",
      reason: input.statusReason,
      decidedBy: callerUserId,
      expectedStatus: decisionBaseStatus,
      beforeApply: async () => {
        pendingAudit = await beginPendingAudit({
          ...decisionAudit,
          reason:
            `App ${input.appId} ${input.status} by ${callerUserId}` +
            (input.statusReason ? `: ${input.statusReason}` : ""),
        });
      },
    });

    // Persist decision metadata into the manifest (customDescriptorContent)
    // via a targeted mutation that touches ONLY the decision fields — no
    // name/description/routingConfig, so the registry cannot interpret it
    // as a content edit and demote the status.
    // NOTE: we do NOT call updateResource here; instead we write decision
    // fields to the DDB AppsTable mirror only. The manifest in the registry
    // is intentionally NOT updated on a decision — any updateResource call
    // would demote the status. Decision metadata is served from the
    // AppsTable #META mirror at read time.
    const existingProjection = projectAgentApp(existing);
    const metaPartial: Partial<
      Omit<AppMetaRow, "appId" | "createdAt" | "createdBy">
    > = {
      status: input.status,
      updatedAt: result.decidedAt,
    };
    // Version is NOT bumped on a decision-only request — the DDB version
    // tracks content edits. A failed decision (e.g. registry rejects the
    // transition) leaves no partial version drift.
    await updateAppMetaFields(APPS_TABLE, input.appId, metaPartial);

    // Belt-and-braces: write the approval-cache fields directly to the
    // agents table, to the recordId-keyed row and, for an agent record, the
    // name-keyed row, so the dispatch gate sees the decision immediately
    // without waiting for the EventBridge GA event to propagate through
    // registry-sync.
    let approvalCacheWriteFailed = false;
    if (AGENT_CONFIG_TABLE) {
      const cacheNow = new Date().toISOString();
      const cacheNames: Record<string, string> = {
        "#agentId": "agentId",
        "#registryStatus": REGISTRY_STATUS_FIELD,
        "#statusUpdatedAt": STATUS_UPDATED_AT_FIELD,
        "#registryRecordId": REGISTRY_RECORD_ID_FIELD,
      };
      const cacheValues: Record<string, unknown> = {
        ":registryStatus": input.status,
        ":statusUpdatedAt": cacheNow,
        ":registryRecordId": input.appId,
      };
      const cacheExpr =
        "SET #registryStatus = :registryStatus, #statusUpdatedAt = :statusUpdatedAt, #registryRecordId = :registryRecordId";

      // Update the recordId-keyed row (conditional on existence).
      try {
        await getDocClient().send(
          new UpdateCommand({
            TableName: AGENT_CONFIG_TABLE,
            Key: { agentId: input.appId },
            ConditionExpression: "attribute_exists(#agentId)",
            UpdateExpression: cacheExpr,
            ExpressionAttributeNames: cacheNames,
            ExpressionAttributeValues: cacheValues,
          }),
        );
      } catch (err: unknown) {
        if (
          err instanceof Error &&
          err.name === "ConditionalCheckFailedException"
        ) {
          // Row doesn't exist yet — expected for newly-created records; not
          // an error. The EventBridge GA event path will create it.
        } else {
          approvalCacheWriteFailed = true;
          console.error(
            "decideRecord: failed to update recordId-keyed approval cache row",
            {
              appId: input.appId,
              table: AGENT_CONFIG_TABLE,
              error: err instanceof Error ? err.message : String(err),
              errorName: err instanceof Error ? err.name : undefined,
            },
          );
          await emitCacheWriteFailedMetric();
        }
      }

      // Update the name-keyed row via the shared helper, for an AGENT record
      // only (CIT-581). The name-keyed row is the dispatch gate's lookup for
      // an agent of that name. An app's name is free text and can equal an
      // agent's, so propagating an app's decision by name would write the
      // app's status onto that agent's row and approve an agent nobody
      // approved. An app is keyed by its record id alone, which the
      // recordId-keyed write above already covers. The same kind rule keeps
      // app records out of the cache on the registry-sync (GA event) path.
      if (resolveProjectionKind(existing) === "agent") {
        try {
          const recordName = result.record.name ?? existingProjection.name;
          await syncNameKeyedRow(
            AGENT_CONFIG_TABLE,
            input.appId,
            {
              name: typeof recordName === "string" ? recordName : undefined,
              status: input.status,
              recordId: input.appId,
              orgId: decisionOrgId,
            },
            callerUserId,
          );
        } catch (nameErr: unknown) {
          approvalCacheWriteFailed = true;
          console.error(
            "decideRecord: failed to update name-keyed approval cache row",
            {
              appId: input.appId,
              table: AGENT_CONFIG_TABLE,
              error:
                nameErr instanceof Error ? nameErr.message : String(nameErr),
            },
          );
          await emitCacheWriteFailedMetric();
        }
      }
    }

    // The completed ledger row, after the registry transition AND the decision
    // metadata/approval cache above. It never throws: the transition has been
    // applied and the pending row written before it already names it, so a
    // failed write is logged, counted (LedgerWriteError metric) and the
    // decision stands.
    await completePendingAudit(pendingAudit!, {
      ...decisionAudit,
      reason:
        `App ${input.appId} ${input.status} by ${callerUserId}` +
        (result.statusReason ? `: ${result.statusReason}` : ""),
    });

    // Re-fetch so the returned projection carries the post-transition status.
    const refreshed = await getRegistryService().getResource(
      "agent",
      input.appId,
    );
    const finalRecord = refreshed ?? result.record;

    // Emit events
    await emitEvent("app.updated", {
      appId: input.appId,
      userId,
      changes: input,
    });

    const previousStatus = String(
      existingProjection.status || "",
    ).toLowerCase();
    const newStatus = String(input.status).toLowerCase();
    const timestamp = result.decidedAt;
    const correlationId = uuidv4();

    await emitEvent(`app.status.${previousStatus}_to_${newStatus}`, {
      appId: input.appId,
      orgId: decisionOrgId,
      previousStatus: existingProjection.status,
      newStatus: input.status,
      userId,
      timestamp,
      correlationId,
    });

    try {
      await publishAppStatusSubscription({
        appId: input.appId,
        previousStatus: existingProjection.status,
        newStatus: input.status!,
        timestamp,
      });
    } catch (err) {
      console.error("Failed to publish AppSync status event (non-fatal):", err);
    }

    // Overlay decision fields onto the projection so the response includes
    // them even before a subsequent read hydrates them from DDB.
    const projected = await projectAgentAppNormalized(finalRecord);
    (projected as unknown as Record<string, unknown>).decidedBy =
      result.decidedBy;
    (projected as unknown as Record<string, unknown>).statusReason =
      result.statusReason || null;
    if (approvalCacheWriteFailed) {
      (
        projected as unknown as Record<string, unknown>
      ).approvalCacheWriteWarning =
        "Approval cache update failed; dispatch gate may see stale status until the EventBridge sync propagates.";
    }
    return projected;
  }

  // Past this point, isDecision is always false — the decision path returned
  // above. Non-decision paths (submit, deprecate, content-only edits) follow.

  // Merge the input fields over the existing AgentApp projection, then run
  // through the factory so the Registry write goes through the canonical
  // input-boundary projection rule. Planned under the app's write lock
  // against a record read after the lock was taken: the preflight above runs
  // again on it, because the record read at the top of this function may
  // predate the previous lock holder's write. A status DECISION can appear
  // here only if the status moved while waiting for the lock; decisions never
  // write the manifest, so that is reported as a conflict.
  const { record, context: written } = await commitManifestMutation({
    appId: input.appId,
    access: { event, role: "editor" },
    plan: async (fresh) => {
      const p = await preflight(fresh);
      if (p.isDecision) {
        throw new Error(
          `Conflict: app ${input.appId} status changed concurrently. Please retry.`,
        );
      }
      const existingProjection = projectAgentApp(fresh);
      // Same guard as createApp: the Registry API rejects descriptions shorter
      // than 1 char, so an explicit-blank input (or an absent input over a legacy
      // record whose stored description is blank) falls back to the app name.
      const resolvedName = input.name ?? existingProjection.name;
      const resolvedDescription =
        (
          (input.description ?? existingProjection.description ?? "") as string
        ).trim() || resolvedName;
      const mergedAgentApp = {
        appId: input.appId,
        orgId: input.orgId ?? existingProjection.orgId,
        name: resolvedName,
        description: resolvedDescription,
        status: input.status ?? existingProjection.status,
        version: p.existingVersion + 1,
        createdAt: existingProjection.createdAt,
        updatedAt: new Date().toISOString(),
        sourceProjectId:
          input.sourceProjectId !== undefined
            ? input.sourceProjectId
            : existingProjection.sourceProjectId,
      };
      const skeleton = recordFromInput(mergedAgentApp);
      return {
        mutate: (manifest: AgentAppManifest) => {
          if (input.status !== undefined) manifest.status = input.status;
          if (input.routingConfig !== undefined)
            manifest.routingConfig = input.routingConfig;
          if (input.sourceProjectId !== undefined) {
            manifest.sourceProjectId = input.sourceProjectId;
          }
          manifest.orgId = mergedAgentApp.orgId;
          manifest.version = mergedAgentApp.version;
        },
        name: skeleton.name,
        description: skeleton.description,
        context: {
          existingProjection,
          resolvedDescription,
          mergedAgentApp,
          currentStatus: p.currentStatus,
          isStatusChange: p.isStatusChange,
          isSubmit: p.isSubmit,
        },
      };
    },
  });
  const {
    existingProjection,
    resolvedDescription,
    mergedAgentApp,
    currentStatus,
    isStatusChange,
    isSubmit,
  } = written;

  // Eventually-consistent mirror to AppsTable.#META — only the fields the
  // caller actually changed, plus the always-bumped updatedAt + version so
  // OrgIndex projections (Step 3) stay correct. Helper never throws.
  const metaPartial: Partial<
    Omit<AppMetaRow, "appId" | "createdAt" | "createdBy">
  > = {
    updatedAt: mergedAgentApp.updatedAt,
    version: mergedAgentApp.version,
  };
  if (input.name !== undefined) metaPartial.name = input.name;
  if (input.description !== undefined)
    metaPartial.description = resolvedDescription;
  if (input.status !== undefined) metaPartial.status = input.status;
  if (input.routingConfig !== undefined)
    metaPartial.routingConfig = input.routingConfig;
  await updateAppMetaFields(APPS_TABLE, input.appId, metaPartial);

  let finalRecord = record;
  if (isStatusChange) {
    if (isSubmit) {
      // Submit special-case: the only legal path from DRAFT towards
      // approval is the dedicated SubmitRegistryRecordForApproval
      // operation — UpdateRegistryRecordStatus rejects both DRAFT and
      // PENDING_APPROVAL as targets (decision 3d5843e9). No autoApproval is
      // configured, so this always lands on PENDING_APPROVAL.
      finalRecord = await getRegistryService().submitForApproval(input.appId);
      const refreshed = await getRegistryService().getResource(
        "agent",
        input.appId,
      );
      if (refreshed) finalRecord = refreshed;
    } else if (input.status !== "PUBLISHED") {
      // Propagate to Registry record status so the lifecycle state is authoritative
      // there, not just in the local manifest. Accepts Registry-native status values
      // (DEPRECATED — never DRAFT/PENDING_APPROVAL, and never APPROVED/REJECTED
      // which are handled by the decision short-circuit above) plus the
      // app-specific PUBLISHED which is stored in manifest only.
      finalRecord = await getRegistryService().updateResourceStatus(
        "agent",
        input.appId,
        input.status as RegistryRecordStatusValue,
        (input.statusReason ?? "").trim() ||
          "Status update via registry service",
        currentStatus,
      );
      // The mock/real updateResourceStatus response often omits fields
      // (name, customDescriptorContent) that updateResource already wrote —
      // re-fetch so the returned projection reflects both the content edit
      // AND the post-transition status rather than a partial merge of either.
      const refreshed = await getRegistryService().getResource(
        "agent",
        input.appId,
      );
      if (refreshed) finalRecord = refreshed;
    }
  }

  await emitEvent("app.updated", {
    appId: input.appId,
    userId,
    changes: input,
  });

  // Emit status-transition events (matches legacy resolver semantics).
  if (isStatusChange) {
    const previousStatus = String(
      existingProjection.status || "",
    ).toLowerCase();
    const newStatus = String(input.status).toLowerCase();
    const timestamp = new Date().toISOString();
    const correlationId = uuidv4();

    await emitEvent(`app.status.${previousStatus}_to_${newStatus}`, {
      appId: input.appId,
      orgId: existingProjection.orgId,
      previousStatus: existingProjection.status,
      newStatus: input.status,
      userId,
      timestamp,
      correlationId,
    });

    // Best-effort subscription fan-out — mirrors the legacy non-fatal contract.
    try {
      await publishAppStatusSubscription({
        appId: input.appId,
        previousStatus: existingProjection.status,
        newStatus: input.status!,
        timestamp,
      });
    } catch (err) {
      console.error("Failed to publish AppSync status event (non-fatal):", err);
    }
  }

  return await projectAgentAppNormalized(finalRecord);
}

/** Strings of an unknown value, in order, without duplicates. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === "string"))];
}

/**
 * Deletes an app and finishes the cascade (CIT-536, CIT-541).
 *
 * Guards, all before the first destructive write (a refusal has no side
 * effects):
 *   1. kind: only an app record. Any other recordId is "App not found", the
 *      same answer as a missing one.
 *   2. access: owner or admin (assertManifestOwnerAccess).
 *   3. publish state: refused while any signal says the app is published (the
 *      METADATA status, an apiId, a key row that is not REVOKED, or
 *      manifest.status). Deleting the METADATA row of a published app would
 *      lose the apiId and orphan the API Gateway endpoint, so an unreadable
 *      row or key listing fails closed. The caller unpublishes first.
 *   4. the delete audit row (scope app-delete), written before anything is
 *      destructive; a ledger failure refuses the delete.
 *
 * Cascade: revoke the authority unit (the row is kept), clear appId on the
 * bound workflows (kept), delete the REVOKED key rows, delete the registry
 * record (point of no return), then the agents-table projection row, the
 * METADATA row and the app.deleted event. Bound agents are never deleted.
 * Executions still running for the app's workflows only produce a warning.
 */
async function deleteApp(
  appId: string,
  userId: string,
  event: unknown,
): Promise<unknown> {
  const existing = await getRegistryService().getResource("agent", appId);
  if (!existing || resolveKind(existing) !== "app") {
    throw new Error("App not found");
  }
  const projection = projectAgentApp(existing);

  // Finding 6400b440: deleteApp is destructive and irreversible — gate it
  // at 'owner' (matching grant/revoke's requirement, NOT the editor-level
  // lifecycle mutations from 8f8fd119) BEFORE any side effect. Runs before
  // the publish-state read so a refused caller learns nothing about it.
  await assertManifestOwnerAccess(appId, existing, event);

  const manifest = readManifest(existing);
  const doc = getDocClient();
  const rows = await loadAppRows(doc, APPS_TABLE, appId);
  const signals = publishedSignals(rows, manifest.status);
  if (signals.length > 0) {
    throw new Error(
      `App ${appId} is published (${signals.join("; ")}). Unpublish it before deleting it.`,
    );
  }

  const warnings: string[] = [];
  const boundAgentIds = stringList(
    (manifest.agentBindings ?? []).map((b) => b?.agentId),
  );
  const unboundWorkflowIds = stringList(rows.meta?.workflowIds);
  const keyIds = rows.keyRows.map((k) => k.keyId);
  const executionWorkflowIds = stringList([
    ...unboundWorkflowIds,
    ...stringList(manifest.workflowIds),
  ]);
  if (executionWorkflowIds.length > 0) {
    const warning = runningExecutionsWarning(
      await countRunningExecutions(
        doc,
        process.env.EXECUTIONS_TABLE,
        executionWorkflowIds,
      ),
    );
    if (warning) warnings.push(warning);
  }

  // The ledger refuses a row without an organisation. A legacy record may
  // carry none, so fall back to the caller's own.
  const orgId = projection.orgId || (await extractOrgFromEvent(event)) || "";
  if (!orgId) {
    throw new Error(
      `Cannot delete app ${appId}: it has no organisation and the caller's organisation could not be determined, so the deletion cannot be recorded.`,
    );
  }
  const cascade = {
    workflowsUnbound: unboundWorkflowIds.length,
    keyRowsRemoved: keyIds.length,
    boundAgentsKept: boundAgentIds.length,
  };
  await recordDeleteAudit({
    kind: "app",
    recordId: appId,
    orgId,
    actor: { sub: userId, role: isAdminFromEvent(event) ? "admin" : "owner" },
    ids: { boundAgentIds, workflowIds: unboundWorkflowIds, keyIds },
    cascade,
    reason: `prior status ${existing.status ?? "unknown"}; ${cascade.workflowsUnbound} workflows unbound; ${cascade.keyRowsRemoved} key rows removed; ${cascade.boundAgentsKept} bound agents kept`,
  });

  // US-ARB-014: revoke the per-app fabricator authority unit BEFORE the
  // registry delete. If revoke throws an unrecoverable error we do NOT
  // continue to the delete — this prevents the dangerous state "record gone
  // but authority unit still active". Benign ConditionalCheckFailedException
  // (already revoked / missing) is swallowed inside revokeFabricatorAuthority.
  // The revoked row is kept as an audit record.
  await revokeFabricatorAuthority(appId);

  // CIT-286: clear workflow.appId on every bound workflow BEFORE the
  // registry record and #META row are deleted. Best-effort per-workflow;
  // errors are logged but not thrown. The workflows themselves are kept.
  await bindingServiceUnbindAll(getBindingDeps(), appId, { userId });

  // Revoked key rows hold hashes only. Removed before the registry delete so
  // a failure here is still retryable (the app record exists).
  await deleteRevokedKeyRows(doc, APPS_TABLE, appId, rows.keyRows);

  await getRegistryService().deleteResource("agent", appId);

  // Past the point of no return: the remaining steps never throw.
  if (!(await deleteAppProjectionRow(doc, AGENT_CONFIG_TABLE, appId))) {
    warnings.push(
      "The agents-table projection row of this app could not be removed and may need cleaning up.",
    );
  }

  // Eventually-consistent mirror: drop the AppsTable #META row so OrgIndex
  // (Step 3) stops surfacing the deleted app. Helper never throws.
  await deleteAppMeta(APPS_TABLE, appId);

  await emitEvent("app.deleted", {
    appId,
    orgId: projection.orgId,
    userId,
    cascade,
  });

  return { success: true, message: `App ${appId} deleted`, warnings };
}

// `event` is OPTIONAL and gates on 'editor' when present (finding
// c35137bb), following the SAME convention established by
// addAppComponent/updateAgentBinding (finding 8f8fd119): the AppSync
// dispatch call site always passes the real event, so the mutation is
// always gated on that path. There is no server-internal caller that
// invokes this function directly today (grep confirms the dispatch switch
// is the only call site) — the parameter is optional purely to match the
// established convention for these manifest-mutating handlers, not because
// an unguarded internal caller currently exists.
async function bindWorkflowToApp(
  appId: string,
  workflowId: string,
  userId: string,
  event?: unknown,
): Promise<unknown> {
  const record = await runWorkflowBindingUnderLock(
    appId,
    event,
    async (deps, lock) => {
      if (event !== undefined) {
        await assertCanCaptureWorkflow(deps, appId, workflowId, event);
      }
      await bindingServiceBind(
        deps,
        appId,
        workflowId,
        { userId },
        { heldLock: lock },
      );
    },
  );

  // Re-fetch the record to return the up-to-date projection.
  const updated = await getRegistryService().getResource("agent", appId);
  // `record` was read under the lock before the write: its status is the
  // status before the bind (CIT-865).
  await mirrorRegistryDemotion(appId, record.status, updated?.status);
  return await projectAgentAppNormalized(updated ?? record);
}

/**
 * CIT-721 (decision 8c1964d5): binding sets workflow.appId, after which the
 * workflow write gate judges the workflow by the app ACL (editor on the app)
 * instead of `registry:update`. The editor check on the app therefore cannot
 * stand in for write permission on the workflow. A caller may move a workflow
 * under an ACL only if they could already write it under its current one, so
 * a workflow that has no app yet needs the same staged `registry:update`
 * check that updateWorkflow applies to it (strict refuses; shadow logs
 * `role_gate_denied` and proceeds).
 *
 * The organisation test uses the app's organisation from the apps table, the
 * same value the binding service compares the workflow with, and not the
 * caller's org claim: the two can differ by case alone (utils/org-identity.ts),
 * and a claim comparison would skip this check for such a caller.
 *
 * Not gated here, because the binding service decides them: a workflow that
 * is missing or in another organisation than the app (its refusal is the same
 * either way, so the role error never tells a caller that such a workflow
 * exists), an app row without an organisation, and a
 * workflow already bound to this app (idempotent) or to another app (1:1).
 * A failed read throws, so the bind is not attempted.
 */
async function assertCanCaptureWorkflow(
  deps: BindingServiceDeps,
  appId: string,
  workflowId: string,
  event: unknown,
): Promise<void> {
  const result = await deps.docClient.send(
    new GetCommand({
      TableName: deps.workflowsTable,
      Key: { workflowId },
    }),
  );
  const row = result.Item;
  if (!row) return;
  const appResult = await deps.docClient.send(
    new GetCommand({
      TableName: deps.appsTable,
      Key: { appId },
    }),
  );
  const appOrgId = appResult.Item?.orgId;
  if (typeof appOrgId !== "string" || appOrgId === "") return;
  if (row.orgId !== appOrgId) return;
  const boundAppId = row.appId;
  if (
    typeof boundAppId === "string" &&
    boundAppId !== "" &&
    boundAppId !== "undefined"
  ) {
    return;
  }
  await assertWriteAllowed("workflow", event, {
    action: "update",
    appId: null,
  });
}

/**
 * Shared body of bindWorkflowToApp / unbindWorkflowFromApp (CIT-462 part B,
 * decision 0c1463eb). Both end in a registry mirror that rewrites the whole
 * manifest, so the caller's authorization must be decided on the same fresh
 * read that the write is built from:
 *
 *   1. a cheap pre-lock read + role check turns away callers with no access
 *      before they can take (and hold) the app's lock;
 *   2. under the lock, the record is read again and the role is re-checked,
 *      so a caller revoked while waiting for the lock is refused with no
 *      binding write;
 *   3. `run` does the DynamoDB transaction and the registry mirror under
 *      that same lock (the mirror receives it instead of re-acquiring).
 *
 * Throws {@link AppManifestConflictError} when the lock cannot be taken.
 * Returns the record read under the lock (fallback for the projection).
 */
async function runWorkflowBindingUnderLock(
  appId: string,
  event: unknown,
  run: (deps: BindingServiceDeps, lock: HeldAppLock) => Promise<void>,
): Promise<RegistryRecord> {
  const preRecord = await getRegistryService().getResource("agent", appId);
  if (!preRecord) {
    throw new Error("App not found");
  }
  // Kind guard (CIT-854): see commitManifestMutation's identical guard.
  // bindWorkflowToApp/unbindWorkflowFromApp write the manifest's
  // workflowIds mirror through this function, so an agent or tool record
  // must be refused the same way.
  if (resolveKind(preRecord) !== "app") {
    throw new Error("App not found");
  }
  if (event !== undefined) {
    await assertManifestAccess(appId, preRecord, event, "editor");
  }

  return withManifestLock(appId, async (lock) => {
    const record = await getRegistryService().getResource("agent", appId);
    if (!record) {
      throw new Error("App not found");
    }
    if (resolveKind(record) !== "app") {
      throw new Error("App not found");
    }
    if (event !== undefined) {
      await assertManifestAccess(appId, record, event, "editor");
    }
    // CIT-286: the binding service performs an atomic TransactWrite
    // (workflow.appId + #META.workflowIds) followed by the registry mirror.
    await run(getBindingDeps(), lock);
    return record;
  });
}

// `event` is OPTIONAL and gates on 'editor' when present (finding
// c35137bb), following the SAME convention as bindWorkflowToApp above —
// see that function's comment for the internal-caller rationale.
async function unbindWorkflowFromApp(
  appId: string,
  workflowId: string,
  userId: string,
  event?: unknown,
): Promise<unknown> {
  const record = await runWorkflowBindingUnderLock(appId, event, (deps, lock) =>
    bindingServiceUnbind(
      deps,
      appId,
      workflowId,
      { userId },
      { heldLock: lock },
    ),
  );

  // Re-fetch the record to return the up-to-date projection.
  const updated = await getRegistryService().getResource("agent", appId);
  // See bindWorkflowToApp: `record` holds the status before the unbind.
  await mirrorRegistryDemotion(appId, record.status, updated?.status);
  return await projectAgentAppNormalized(updated ?? record);
}

// Exported for reuse by intake-orchestration-resolver (via
// ensureAppAgentBindings) — the canonical READY-promotion core. Export-only
// refactor: behaviour is identical for the AppSync mutation path.
//
// `event` is OPTIONAL and gates on 'editor' when present (finding 8f8fd119).
// The AppSync dispatch call site always passes the real event. The ONLY
// caller that omits it is ensureAppAgentBindings, invoked from
// intake-orchestration-resolver as a server-internal step of the
// fabrication/import conversational flow — it runs after the user has
// already consented in-session to bind agents into an app THEY are actively
// operating on, driven by userId derived the same way the AppSync path
// derives it (getUserId from the SAME request's identity), not by an
// external caller supplying an arbitrary appId. That trust boundary is
// upstream of this function (the conversational flow itself), not a
// justification to skip authorization for the AppSync mutation path — hence
// gating whenever `event` IS supplied, unconditionally.
export async function updateAgentBinding(
  input: {
    appId: string;
    agentId: string;
    systemPromptAddition?: string;
    toolRestrictions?: string[];
    modelOverride?: string;
    status?: string;
  },
  userId: string,
  event?: unknown,
): Promise<unknown> {
  // Guard 1: an app cannot be bound as its own agent.
  if (input.agentId === input.appId) {
    throw new Error("ValidationError: an app cannot be bound as its own agent");
  }

  // Everything below runs under the app's write lock against a record read
  // after the lock was taken, so the binding (and the caller's editor role)
  // is validated against the latest manifest.
  const { record: updated } = await commitManifestMutation({
    appId: input.appId,
    access: event !== undefined ? { event, role: "editor" } : undefined,
    plan: async (record) => {
      // Guard 2 (CIT-486): the bound record must be readable, be an agent
      // (not an app/tool) and belong to the app's organisation or ALL_ORGS.
      // Checked against the app record read under the lock; fails closed.
      await assertAgentBindableToApp(input.agentId, record);

      const manifest = readManifest(record);
      const bindings = manifest.agentBindings || [];
      const idx = bindings.findIndex((b) => b.agentId === input.agentId);
      if (idx === -1) {
        throw new Error("Agent is not a component of this app");
      }

      // Transition to READY requires the underlying agent record to itself be
      // active (matches legacy validation — keeps a half-wired agent from being
      // flipped live). Consult the registry for the target agent's state.
      if (input.status === "READY") {
        // Bindings may carry a human-readable agentId (legacy DynamoDB agents) OR a
        // 12-char Registry recordId. The Registry SDK's GetRegistryRecord rejects
        // anything that isn't a recordId. Resolve first; treat a resolution failure
        // as "agent not found" so the user sees the normal activation-gate error
        // rather than a raw regex violation.
        let targetAgent;
        // True only for a genuine not-found (resolveRecordId's name-lookup
        // exhausted, or getResource returned null) — never for a
        // TypeMismatchError, which means a record DOES exist but is the wrong
        // type and must keep surfacing the activation-gate message as before.
        let notFoundInRegistry = false;
        try {
          const targetRecordId = await getRegistryService().resolveRecordId(
            "agent",
            input.agentId,
            appResolutionScope(record),
          );
          targetAgent = await getRegistryService().getResource(
            "agent",
            targetRecordId,
          );
          if (!targetAgent) {
            notFoundInRegistry = true;
          }
        } catch (err) {
          if (err instanceof TypeMismatchError) {
            throw new Error(
              "Agent must be active before it can be marked as ready",
            );
          }
          // A bounded resolveRecordId fallback that exhausted its time/page
          // budget (finding ce7daab8) is NOT the same failure as "not found" —
          // rethrow the structured RecordResolutionTimeoutError as-is so the
          // caller sees a distinct, actionable error (retry with the agent's
          // recordId/ARN) instead of a misleading activation-gate message.
          if (err instanceof RecordResolutionTimeoutError) {
            throw err;
          }
          // Distinguish 'not found' (resolveRecordId failure) from 'not active'.
          // A genuine not-found here means the agent may still exist ONLY in
          // the legacy DynamoDB agents table (finding 8304fa1b) — defer to the
          // legacy fallback below instead of failing immediately.
          if (err instanceof Error && /not found/i.test(err.message)) {
            notFoundInRegistry = true;
          } else {
            throw err;
          }
        }
        if (notFoundInRegistry) {
          // No Registry record resolved. Legacy agents live ONLY in the
          // DynamoDB agents table (env AGENT_CONFIG_TABLE) and therefore can
          // never have a Registry record — without this fallback they could
          // never pass the READY gate (finding 8304fa1b, decision 84ee7227
          // option (a)). Accept iff the legacy row's state is 'active'.
          const legacyRow = await getLegacyAgentRow(input.agentId);
          if (!legacyRow) {
            throw new Error("Agent not found in registry or legacy catalog");
          }
          if (legacyRow.state !== "active") {
            throw new Error(
              "Agent must be active before it can be marked as ready",
            );
          }
          console.info(
            "updateAgentBinding: READY gate satisfied by legacy agents table",
            { agentId: input.agentId },
          );
          // Record-approval dispatch gate (governance), attach action. No
          // Registry record exists on this path, so approval is derived from
          // the legacy row's denormalized registryStatus field (may be
          // undefined -> approval_absent_missing_status in strict mode). New
          // checkpoint — not grandfathered; see record-approval-check.ts.
          const legacyEnforcementMode = await getGovernanceEnforce(ENVIRONMENT);
          assertRecordApprovedForAction(
            { [REGISTRY_STATUS_FIELD]: legacyRow.registryStatus },
            "attach",
            legacyEnforcementMode,
          );
        } else {
          // The agent's state is derived from the AUTHORITATIVE record.status
          // via toInternalState — never from the descriptor's `state` mirror,
          // which drifts: the fabricator writes `state: 'inactive'` and
          // activation (SubmitRegistryRecordForApproval) flips only
          // record.status, so registry-fabricated agents carry a stale
          // inactive descriptor while being genuinely active. The inverse
          // drift (descriptor stuck 'active' on a DRAFT record) must equally
          // not let a half-wired agent flip live. Matches the state-authority
          // rule documented in agent-config-resolver's updateAgentConfig.
          if (
            getRegistryService().toInternalState(targetAgent?.status) !==
            "active"
          ) {
            throw new Error(
              "Agent must be active before it can be marked as ready",
            );
          }
          // Record-approval dispatch gate (governance), attach action. Checked
          // for the record being bound/attached (targetAgent, already fetched
          // above). New checkpoint — not grandfathered; see
          // record-approval-check.ts.
          const enforcementMode = await getGovernanceEnforce(ENVIRONMENT);
          assertRecordApprovedForAction(
            targetAgent ?? {},
            "attach",
            enforcementMode,
          );
        }
      }

      const updatedBinding = { ...bindings[idx] };
      if (input.systemPromptAddition !== undefined) {
        updatedBinding.systemPromptAddition = input.systemPromptAddition;
      }
      if (input.toolRestrictions !== undefined) {
        updatedBinding.toolRestrictions = input.toolRestrictions;
      }
      if (input.modelOverride !== undefined) {
        // Catalog validation on CHANGE only. A new, non-empty override that
        // differs from the currently-stored binding value must reference an
        // enabled catalog model. Unchanged/legacy values and the empty string
        // (which clears the override) are grandfathered — never re-validated.
        if (
          input.modelOverride !== "" &&
          input.modelOverride !== bindings[idx].modelOverride
        ) {
          await assertEnabledCatalogModel(input.modelOverride);
        }
        updatedBinding.modelOverride = input.modelOverride;
      }
      if (input.status !== undefined) {
        updatedBinding.status = input.status;
      }
      const updatedBindings = [...bindings];
      updatedBindings[idx] = updatedBinding;

      return {
        mutate: (m) => {
          m.agentBindings = updatedBindings;
          m.version = (m.version ?? 1) + 1;
        },
        context: undefined,
      };
    },
  });

  await emitEvent("app.agent.binding.updated", {
    appId: input.appId,
    agentId: input.agentId,
    userId,
  });

  return await projectAgentAppNormalized(updated);
}

// Exported for reuse by intake-orchestration-resolver (via
// ensureAppAgentBindings) — the canonical agent-binding core. Export-only
// refactor: behaviour is identical for the AppSync mutation path.
//
// `event` is OPTIONAL and gates on 'editor' when present (finding 8f8fd119)
// — same rationale as updateAgentBinding above: gate unconditionally
// whenever an event is supplied (the AppSync path always supplies one); the
// ensureAppAgentBindings internal-reuse call site is the only omitter, and
// that trust boundary lives upstream in the conversational fabrication flow.
export async function addAppComponent(
  appId: string,
  component: { type: string; data: string },
  userId: string,
  event?: unknown,
): Promise<unknown> {
  const { record: updated, context: componentId } =
    await commitManifestMutation({
      appId,
      access: event !== undefined ? { event, role: "editor" } : undefined,
      plan: async (record) => {
        const data =
          typeof component.data === "string"
            ? JSON.parse(component.data)
            : component.data;
        const now = new Date().toISOString();

        const manifest = readManifest(record);

        switch (component.type.toLowerCase()) {
          case "agent": {
            // CIT-486: same guard as updateAgentBinding, under the same lock.
            await assertAgentBindableToApp(data.agentId, record);
            // Creation-path catalog validation: a non-empty modelOverride supplied
            // at bind time must reference an enabled catalog model before we
            // persist. Absent/empty override → no validation (grandfathered; mirrors
            // updateAgentBinding).
            if (
              typeof data.modelOverride === "string" &&
              data.modelOverride !== ""
            ) {
              await assertEnabledCatalogModel(data.modelOverride);
            }
            const existing = manifest.agentBindings || [];
            const filtered = existing.filter((b) => b.agentId !== data.agentId);
            const binding = {
              agentId: data.agentId,
              status: "DESIGN",
              addedAt: now,
              ...(data.systemPromptAddition !== undefined && {
                systemPromptAddition: data.systemPromptAddition,
              }),
              ...(data.toolRestrictions !== undefined && {
                toolRestrictions: data.toolRestrictions,
              }),
              ...(data.modelOverride !== undefined && {
                modelOverride: data.modelOverride,
              }),
            };
            return {
              mutate: (m: AgentAppManifest) => {
                m.agentBindings = [...filtered, binding];
                m.version = (m.version ?? 1) + 1;
              },
              context: data.agentId as string,
            };
          }
          case "permission": {
            const validation = validatePermissionActions(data.actions || []);
            if (!validation.valid) {
              throw new Error(
                `Permission validation failed: ${validation.errors.join("; ")}`,
              );
            }
            const existing = manifest.permissions || [];
            const filtered = existing.filter(
              (p) => p.permissionId !== data.permissionId,
            );
            const permission = {
              permissionId: data.permissionId,
              actions: data.actions,
              resources: data.resources,
              ...(data.description !== undefined && {
                description: data.description,
              }),
            };
            return {
              mutate: (m: AgentAppManifest) => {
                m.permissions = [...filtered, permission];
                m.version = (m.version ?? 1) + 1;
              },
              context: data.permissionId as string,
            };
          }
          default:
            throw new Error(`Unsupported component type: ${component.type}`);
        }
      },
    });

  await emitEvent("app.component.added", {
    appId,
    componentType: component.type,
    componentId,
    userId,
  });

  return await projectAgentAppNormalized(updated);
}

/** Itemized outcome of `ensureAppAgentBindings` (partial success by design). */
export interface EnsureBindingsResult {
  /** Agents newly bound (or promoted from a stray DESIGN binding) to READY. */
  bound: string[];
  /** Agents that already had a READY binding — untouched. */
  alreadyBound: string[];
  /** Per-agent failures; the rest of the batch is unaffected. */
  failed: { agentId: string; error: string }[];
  /**
   * The app projection returned by the LAST successful core call (the same
   * shape the binding mutations return), or null when nothing was written.
   * Lets callers return a bindings-inclusive payload without an extra read.
   */
  finalApp: unknown | null;
}

/** Bounded retry for transient registry write conflicts (record UPDATING). */
const BINDING_CONFLICT_MAX_ATTEMPTS = 3;
const BINDING_CONFLICT_RETRY_DELAY_MS = 250;

function isRegistryConflict(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  const message = err instanceof Error ? err.message : String(err);
  return name === "ConflictException" || /conflict|updating/i.test(message);
}

async function withConflictRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= BINDING_CONFLICT_MAX_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (
        !isRegistryConflict(err) ||
        attempt === BINDING_CONFLICT_MAX_ATTEMPTS
      ) {
        throw err;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, BINDING_CONFLICT_RETRY_DELAY_MS * attempt),
      );
    }
  }
  throw lastError;
}

/**
 * Ensures every agent in `agentIds` is bound to the app at READY status,
 * reusing the canonical binding cores (`addAppComponent` for the bind,
 * `updateAgentBinding` for the READY promotion) — no binding invariant is
 * re-implemented here.
 *
 * Exported for the intake post-fabrication resolver, whose apps are created
 * with empty `agentBindings` and would otherwise fail the UI's
 * "All agents are READY" publish precondition with nothing to evaluate.
 *
 * Semantics:
 *  - idempotent: agents with an existing READY binding are skipped untouched
 *    (no duplicate, no reset of `addedAt`/config fields);
 *  - convergent: an existing DESIGN binding is promoted to READY without
 *    being re-added (heals a previous partial failure);
 *  - partial success: a per-agent failure (e.g. the READY activation gate)
 *    is itemized in `failed` and never aborts the rest or throws;
 *  - transient registry write conflicts are retried with a small bounded
 *    budget (the registry briefly holds records in UPDATING between the
 *    sequential per-agent writes).
 *
 * Throws only when the app record itself does not exist.
 */
export async function ensureAppAgentBindings(
  appId: string,
  agentIds: string[],
  userId: string,
): Promise<EnsureBindingsResult> {
  const result: EnsureBindingsResult = {
    bound: [],
    alreadyBound: [],
    failed: [],
    finalApp: null,
  };
  const uniqueIds = [...new Set(agentIds)];
  if (uniqueIds.length === 0) {
    return result;
  }

  const record = await getRegistryService().getResource("agent", appId);
  if (!record) {
    throw new Error("App not found");
  }
  // Kind guard (CIT-856): this helper has no access gate of its own and reads
  // the manifest's agentBindings, which an agent record's writer controls.
  if (resolveKind(record) !== "app") {
    throw new Error("App not found");
  }
  const existingBindings = readManifest(record).agentBindings || [];
  const statusByAgentId = new Map(
    existingBindings.map((b) => [b.agentId, b.status]),
  );

  for (const agentId of uniqueIds) {
    const existingStatus = statusByAgentId.get(agentId);
    if (existingStatus === "READY") {
      result.alreadyBound.push(agentId);
      continue;
    }
    try {
      if (existingStatus === undefined) {
        // Not bound yet — canonical bind (lands at DESIGN)…
        result.finalApp = await withConflictRetry(() =>
          addAppComponent(
            appId,
            { type: "agent", data: JSON.stringify({ agentId }) },
            userId,
          ),
        );
      }
      // …then canonical promotion to READY (activation-gated). An existing
      // DESIGN binding takes only this step, preserving its fields.
      result.finalApp = await withConflictRetry(() =>
        updateAgentBinding({ appId, agentId, status: "READY" }, userId),
      );
      result.bound.push(agentId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("ensureAppAgentBindings: bind failed", {
        appId,
        agentId,
        error: message,
      });
      result.failed.push({ agentId, error: message });
    }
  }

  return result;
}

async function removeAppComponent(
  appId: string,
  componentType: string,
  componentId: string,
  userId: string,
  event: unknown,
): Promise<unknown> {
  const { record: updated } = await commitManifestMutation({
    appId,
    access: { event, role: "editor" },
    plan: () => ({
      mutate: (m) => {
        switch (componentType) {
          case "agent":
            m.agentBindings = (m.agentBindings || []).filter(
              (b) => b.agentId !== componentId,
            );
            break;
          case "permission":
            m.permissions = (m.permissions || []).filter(
              (p) => p.permissionId !== componentId,
            );
            break;
          default:
            throw new Error(`Unsupported component type: ${componentType}`);
        }
        m.version = (m.version ?? 1) + 1;
      },
      context: undefined,
    }),
  });

  await emitEvent("app.component.removed", {
    appId,
    componentType,
    componentId,
    userId,
  });

  return await projectAgentAppNormalized(updated);
}

async function setAppConfigSchema(
  appId: string,
  schemaInput: string | object,
  version: number,
  userId: string,
  event: unknown,
): Promise<unknown> {
  const { record: updated } = await commitManifestMutation({
    appId,
    access: { event, role: "editor" },
    plan: (record) => {
      // Checked against the manifest read under the lock: a concurrent
      // write that bumped the version makes the caller's `version` stale.
      if ((readManifest(record).version ?? 1) !== version) {
        throw new Error(
          "Conflict: app was modified concurrently. Please retry.",
        );
      }

      const schema =
        typeof schemaInput === "string" ? JSON.parse(schemaInput) : schemaInput;
      if (
        typeof schema !== "object" ||
        schema === null ||
        Array.isArray(schema)
      ) {
        throw new Error("Invalid JSON Schema: schema must be a JSON object");
      }
      // Refuses regex keywords and oversized schemas, then runs the
      // meta-schema check (backend/src/utils/app-config-validator.ts).
      validateConfigSchemaDocument(schema);

      return {
        mutate: (m) => {
          m.configSchema = schema;
          m.version = version + 1;
        },
        context: undefined,
      };
    },
  });

  await emitEvent("app.config.schema.set", { appId, userId });

  return await projectAgentAppNormalized(updated);
}

async function setAppConfigValues(
  appId: string,
  valuesInput: string | object,
  version: number,
  userId: string,
  event: unknown,
): Promise<unknown> {
  const { record: updated } = await commitManifestMutation({
    appId,
    access: { event, role: "editor" },
    plan: (record) => {
      const manifest = readManifest(record);
      if ((manifest.version ?? 1) !== version) {
        throw new Error(
          "Conflict: app was modified concurrently. Please retry.",
        );
      }

      const values =
        typeof valuesInput === "string" ? JSON.parse(valuesInput) : valuesInput;

      if (manifest.configSchema) {
        // A stored schema that uses a refused keyword is refused here too,
        // before it is compiled.
        const errors = validateConfigValues(manifest.configSchema, values);
        if (errors !== null) {
          throw new Error(`Config validation failed: ${errors}`);
        }
      }

      return {
        mutate: (m) => {
          m.configValues = values;
          m.version = version + 1;
        },
        context: undefined,
      };
    },
  });

  await emitEvent("app.config.values.set", { appId, userId });

  return await projectAgentAppNormalized(updated);
}

async function setAppAuthConfig(
  appId: string,
  authConfigInput: string | object,
  userId: string,
  event: unknown,
): Promise<unknown> {
  const { record: updated } = await commitManifestMutation({
    appId,
    access: { event, role: "editor" },
    plan: () => {
      // Parsed after the access check, as before the write path was shared.
      const authConfig =
        typeof authConfigInput === "string"
          ? JSON.parse(authConfigInput)
          : authConfigInput;
      return {
        mutate: (m) => {
          m.authConfig = authConfig;
          m.version = (m.version ?? 1) + 1;
        },
        context: undefined,
      };
    },
  });

  await emitEvent("app.auth.config.set", { appId, userId });

  return await projectAgentAppNormalized(updated);
}

/**
 * `platformDecision`: the request is a status-only approve or reject, which
 * the platform admin decides for every organisation (ADR 0003 group (b)), so
 * the admin's own-organisation confinement does not apply to it.
 */
interface ManifestAccessOptions {
  platformDecision?: boolean;
}

/**
 * Shared manifest-access gate (finding 8b0e32a7 / CRE item 4, generalized
 * for finding 8f8fd119). Originally `assertManifestOwnerAccess` — hardcoded
 * to 'owner' for grantAppAccess/revokeAppAccess. Parameterised on
 * `requiredRole` so the SAME gate, reading the SAME store, can reserve the
 * editor-level lifecycle mutations (updateApp, addAppComponent,
 * createAppApiKey, ...) at 'editor' while grant/revoke keep requiring
 * 'owner' with byte-for-byte identical semantics (see the two thin
 * `assertManifestOwnerAccess`-shaped call sites below, which still request
 * 'owner'), and `listAppAccessEntries` requests 'viewer' (finding 603e732f).
 *
 * Historical note (finding 603e732f): `app-access-control.ts` used to
 * define `checkOperationAccess`/`checkAppAccess`, which reserved these
 * operations by role but read a SEPARATE DynamoDB ACCESS# store (appsTable
 * GroupIndex) that this resolver's writes never updated — that store had
 * ZERO production writers, and its own live reader (`listAppAccessEntries`)
 * was wired into this resolver's dispatch, so listing always returned `[]`
 * even when grants existed in the manifest. That entire module was deleted
 * (dead RBAC + booby trap, not a fail-open hole — its readers failed
 * closed) and `listAppAccessEntries` below was repointed to read the
 * manifest directly through this same gate. The canonical, write-consistent
 * store is the Registry record MANIFEST's `access` map: it is the ONLY
 * store this resolver's mutations actually update (via
 * writeManifestMutation), and it is read here the same way getApp's own
 * tenant gate reads the manifest's `orgId` — so a grant is immediately
 * visible to the next authorization check in-process (the split-brain
 * requirement). This is also why assertRowOrg (eval-comparison-resolver.ts)
 * is the wrong fit: it is an org-equality check on a plain DynamoDB row with
 * no role hierarchy, and apps are stored in the Registry manifest.
 *
 * Fails closed: any missing identity, missing app, or Cognito lookup
 * failure (via extractOrgFromEvent) results in a thrown "Access denied"
 * BEFORE any manifest read is used to authorize a write. Admin group
 * bypasses the role check; its write on another organisation's app is
 * confined to the admin's own organisation (CIT-657 PR 6, staged by the
 * role-gate mode), except a status-only approve or reject. Same-org membership alone is NOT sufficient — the caller must
 * hold `requiredRole` (or higher) in the manifest's `access` map, or (for
 * apps created before the owner-gate fix, whose manifests never had an
 * owner entry populated) be the app's recorded `createdBy` — see the
 * fallback below, unchanged from the owner-only version.
 */
export async function assertManifestAccess(
  appId: string,
  record: RegistryRecord,
  event: unknown,
  requiredRole: "viewer" | "editor" | "owner",
  options?: ManifestAccessOptions,
): Promise<void> {
  if (!(await callerMeetsManifestRole(record, event, requiredRole, options))) {
    throw new Error(
      `Access denied: requires ${requiredRole} role for app ${appId}`,
    );
  }
}

/**
 * Non-throwing form of {@link assertManifestAccess}: true when the caller is
 * an admin, or is in the manifest's own org and holds `requiredRole` (or
 * higher), including the implicit-creator-owner fallback. Same rule, same
 * fail-closed behaviour (missing/anonymous identity, unresolvable org or an
 * org mismatch all return false); only the reporting differs, so callers that
 * branch on the role (rather than refuse outright) share the one gate.
 */
async function callerMeetsManifestRole(
  record: RegistryRecord,
  event: unknown,
  requiredRole: "viewer" | "editor" | "owner",
  options?: ManifestAccessOptions,
): Promise<boolean> {
  if (isAdminFromEvent(event)) {
    // A viewer-role check guards a read; editor and owner guard a write. A
    // platform admin's write on another organisation's app is confined to the
    // admin's own organisation (CIT-657 PR 6), staged by the role-gate mode.
    if (
      requiredRole !== "viewer" &&
      !options?.platformDecision &&
      (await adminWriteRefused(
        event,
        "registry-agent-record-resolver#callerMeetsManifestRole",
        () => readManifest(record).orgId,
      ))
    ) {
      return false;
    }
    auditCrossOrg(
      event,
      "registry-agent-record-resolver#callerMeetsManifestRole",
      requiredRole === "viewer" ? "read" : "write",
      () => readManifest(record).orgId,
    );
    return true;
  }

  const callerId = getUserId(
    (event as { identity?: Parameters<typeof getUserId>[0] })?.identity,
  );
  if (!callerId || callerId === "anonymous") {
    return false;
  }

  const callerOrgId = await extractOrgFromEvent(event);
  const manifest = readManifest(record);
  // Exact match, or a case-only difference the organisations table proves is
  // one organisation (utils/org-identity.ts); anything else fails closed.
  if (
    !callerOrgId ||
    !(await orgMatcherFor(event)(callerOrgId, manifest.orgId))
  ) {
    return false;
  }

  // Role hierarchy, the same-org requirement and the backward-compat
  // implicit-creator-owner fallback (apps created before owner entries were
  // populated) live in utils/app-manifest-access.ts so the write gate applies
  // the identical rule. The organisation was matched above.
  return callerMeetsAppRole(
    manifest,
    callerId,
    callerOrgId,
    requiredRole,
    true,
  );
}

/**
 * Thin owner-role wrapper preserving the exact call shape/behaviour of the
 * pre-8f8fd119 `assertManifestOwnerAccess` for grantAppAccess/revokeAppAccess.
 * Grant/revoke must continue to require 'owner' — this is not weakened by
 * the generalization above.
 */
async function assertManifestOwnerAccess(
  appId: string,
  record: RegistryRecord,
  event: unknown,
): Promise<void> {
  return assertManifestAccess(appId, record, event, "owner");
}

async function grantAppAccess(
  appId: string,
  targetUserId: string,
  role: string,
  grantingUserId: string,
  event: unknown,
): Promise<unknown> {
  const now = new Date().toISOString();
  const { record: updated } = await commitManifestMutation({
    appId,
    access: { event, role: "owner" },
    plan: (record) => {
      // Under the manifest lock, against the fresh manifest: a concurrent
      // grant or revoke cannot make this check stale.
      const blocked = grantBlockedReason(
        readManifest(record),
        targetUserId,
        role,
      );
      if (blocked) {
        throw new Error(GRANT_BLOCKED_MESSAGES[blocked]);
      }
      return {
        mutate: (m) => {
          const access = m.access || {};
          access[targetUserId] = {
            role,
            grantedAt: now,
            grantedBy: grantingUserId,
          };
          m.access = access;
          m.version = (m.version ?? 1) + 1;
        },
        context: undefined,
      };
    },
  });

  await emitEvent("app.access.granted", {
    appId,
    userId: targetUserId,
    role,
    grantedBy: grantingUserId,
  });

  return await projectAgentAppNormalized(updated);
}

const GRANT_BLOCKED_MESSAGES: Record<GrantBlockedReason, string> = {
  last_owner:
    "ValidationError: cannot demote the last owner of an app; grant owner to another user first",
  creator_implicit_owner_ends:
    "ValidationError: granting the creator a role below owner would end their implicit owner role and leave the app with no owner; grant owner to another user first",
};

const REVOKE_BLOCKED_MESSAGES: Record<RevokeBlockedReason, string> = {
  last_owner:
    "ValidationError: cannot revoke the last owner of an app; grant owner to another user first",
  creator_would_regain_owner:
    "ValidationError: revoking the creator's access would restore their implicit owner role because the app has no owner; grant owner to another user first",
};

async function revokeAppAccess(
  appId: string,
  targetUserId: string,
  revokingUserId: string,
  event: unknown,
): Promise<unknown> {
  const { record: updated } = await commitManifestMutation({
    appId,
    access: { event, role: "owner" },
    plan: (record) => {
      // Under the manifest lock, against the fresh manifest: a concurrent
      // grant or revoke cannot make this check stale.
      const blocked = revokeBlockedReason(readManifest(record), targetUserId);
      if (blocked) {
        throw new Error(REVOKE_BLOCKED_MESSAGES[blocked]);
      }
      return {
        mutate: (m) => {
          const access = m.access || {};
          delete access[targetUserId];
          m.access = access;
          m.version = (m.version ?? 1) + 1;
        },
        context: undefined,
      };
    },
  });

  await emitEvent("app.access.revoked", {
    appId,
    userId: targetUserId,
    revokedBy: revokingUserId,
  });

  return await projectAgentAppNormalized(updated);
}

// ===========================================================================
// Non-AgentApp handlers — preserved DDB / EventBridge paths
// ===========================================================================

async function listAppApiKeys(appId: string, event: unknown): Promise<unknown> {
  // Viewer-gate (finding 13ffaca1 / board task a6ff10ff, ITEM2) — BEFORE any
  // read. Previously took no event at all, so ANY authenticated caller
  // could read any app's key metadata (no plaintext, but still cross-tenant
  // metadata disclosure) regardless of org. Same 'viewer' tier as
  // listAppAccessEntries/getApp/listApps — a non-mutating read.
  const record = await getRegistryService().getResource("agent", appId);
  if (!record) {
    throw new Error("App not found");
  }
  // Kind guard (CIT-854): this handler does not go through
  // commitManifestMutation, so it needs its own check.
  if (resolveKind(record) !== "app") {
    throw new Error("App not found");
  }
  await assertManifestAccess(appId, record, event, "viewer");

  return listAppApiKeysImpl(appId, getSharedDeps());
}

/**
 * GraphQL shape for `AppAccessEntry` (schema.graphql:1928) — kept as a
 * file-local type rather than importing from app-access-control.ts, since
 * that module's own `AccessEntry` type describes rows from the (now
 * unread) DynamoDB ACCESS# store, not the manifest.
 */
interface AppAccessEntryShape {
  userId: string;
  role: string;
  grantedBy: string;
  grantedAt: string;
}

/**
 * Lists app access entries (finding 603e732f). Previously delegated to
 * app-access-control.ts#listAppAccessEntries, which queried a DynamoDB
 * ACCESS# store that has ZERO production writers — grantAppAccess/
 * revokeAppAccess (above) write ONLY the Registry manifest's `access` map
 * via writeManifestMutation, so the old listing always returned `[]` even
 * when grants existed (a functional defect: a newly granted user never
 * appeared in their own app's access list). This now reads the SAME store
 * the grant/revoke mutations write, so listing agrees with what
 * assertManifestAccess would authorize.
 *
 * Includes the createdBy implicit-owner fallback assertManifestAccess
 * itself honours (see that function's doc comment): when the manifest has
 * no explicit `owner` entry yet (apps created before the owner-gate fix),
 * the recorded creator is surfaced as an implicit owner row so the list is
 * consistent with who the gate would actually authorize as owner — rather
 * than silently omitting them.
 *
 * Gated at 'viewer' — the lowest tier, matching listApps/getApp and the
 * OPERATION_ROLE_MAP's own historical 'viewer' classification for this
 * operation (app-access-control.ts). Viewer is the right tier because: (a)
 * listing does not mutate anything, unlike grant/revoke which stay 'owner'
 * gated; (b) a viewer legitimately needs to see the access list to know
 * who to ask for an elevated role, the same reason getApp/listApps are
 * viewer-gated reads; (c) 'editor' would be stricter than any other
 * sibling read on this dispatch surface for no corresponding risk — the
 * entries expose userId/role/grantedBy/grantedAt, not secrets (contrast
 * listAppApiKeys, which never returns plaintext keys either).
 */
async function listAppAccessEntries(
  appId: string,
  event: unknown,
): Promise<AppAccessEntryShape[]> {
  const record = await getRegistryService().getResource("agent", appId);
  if (!record) {
    throw new Error("App not found");
  }
  // Kind guard (CIT-854): see listAppApiKeys's identical guard.
  if (resolveKind(record) !== "app") {
    throw new Error("App not found");
  }

  await assertManifestAccess(appId, record, event, "viewer");

  const manifest = readManifest(record);
  const access = manifest.access ?? {};

  const entries: AppAccessEntryShape[] = Object.entries(access).map(
    ([entryUserId, entry]) => ({
      userId: entryUserId,
      role: entry.role,
      grantedBy: entry.grantedBy,
      grantedAt: entry.grantedAt,
    }),
  );

  // Implicit-creator-owner fallback (mirrors assertManifestAccess's own
  // fallback exactly): only applies when NO explicit owner entry exists
  // yet, and only surfaces the identity the system itself recorded as
  // createdBy — never client-suppliable. `grantedAt` uses the record's
  // own createdAt (server-stamped, never absent for a persisted record)
  // since there was never an explicit grant event to timestamp — schema
  // declares `grantedAt: AWSDateTime!` as non-null.
  const hasAnyOwnerEntry = entries.some((e) => e.role === "owner");
  if (!hasAnyOwnerEntry && manifest.createdBy) {
    entries.push({
      userId: manifest.createdBy,
      role: "owner",
      grantedBy: "system",
      grantedAt: (record.createdAt ?? new Date(0)).toISOString(),
    });
  }

  return entries;
}

async function getAppMetrics(
  appId: string,
  startTime: string,
  endTime: string,
  event: unknown,
): Promise<unknown> {
  // Viewer-gate (finding 13ffaca1 / board task a6ff10ff, ITEM2) — BEFORE any
  // read. Previously took no event at all, so ANY authenticated caller
  // could read any app's aggregated metrics regardless of org. Same
  // 'viewer' tier as listAppApiKeys/listAppAccessEntries/getApp/listApps.
  const record = await getRegistryService().getResource("agent", appId);
  if (!record) {
    throw new Error("App not found");
  }
  // Kind guard (CIT-854): see listAppApiKeys's identical guard.
  if (resolveKind(record) !== "app") {
    throw new Error("App not found");
  }
  await assertManifestAccess(appId, record, event, "viewer");

  return getAppMetricsImpl(appId, startTime, endTime, getSharedDeps());
}

async function publishAppStatusEvent(input: {
  appId: string;
  previousStatus: string;
  newStatus: string;
  timestamp: string;
}): Promise<unknown> {
  // IAM-authed passthrough: emit a structured event to the shared bus and
  // echo the payload so AppSync subscriptions receive a deterministic shape.
  // No registry interaction — matches the "existing EventBridge put preserved"
  // rule in the PR 3 contract.
  await emitEvent("app.status.published", input);
  return {
    appId: input.appId,
    previousStatus: input.previousStatus,
    newStatus: input.newStatus,
    timestamp: input.timestamp,
  };
}

async function createAppApiKey(
  appId: string,
  name: string,
  expiresIn: number | undefined,
  userId: string,
  event: unknown,
): Promise<unknown> {
  // Editor-gate (finding 8f8fd119) — createAppApiKey/rotateAppApiKey are the
  // highest-exposure ops in this finding: with no gate, ANY authenticated
  // caller could mint a plaintext key for ANY app in ANY org, i.e. silent
  // cross-tenant data-plane access. app-api-key-management.ts operates
  // purely on AppsTable APIKEY# rows and never touches the Registry
  // manifest, so the gate — and the record fetch it needs — lives here,
  // strictly BEFORE createAppApiKeyImpl (key generation + DDB write).
  const record = await getRegistryService().getResource("agent", appId);
  if (!record) {
    throw new Error("App not found");
  }
  // Kind guard (CIT-854): see listAppApiKeys's identical guard.
  if (resolveKind(record) !== "app") {
    throw new Error("App not found");
  }
  await assertManifestAccess(appId, record, event, "editor");

  const result = await createAppApiKeyImpl(
    appId,
    name,
    userId,
    getSharedDeps(),
    expiresIn,
  );
  // Shape to the AppApiKeyWithPlaintext GraphQL type — plaintext is returned
  // exactly once here at creation and is never persisted in retrievable form.
  return {
    keyId: result.keyId,
    name: result.name,
    prefix: result.prefix,
    status: result.status,
    createdAt: result.createdAt,
    expiresAt: result.expiresAt ?? null,
    lastUsedAt: null,
    apiKey: result.plaintext,
  };
}

async function revokeAppApiKey(
  appId: string,
  keyId: string,
  userId: string,
  event: unknown,
): Promise<unknown> {
  // Editor-gate (finding 8f8fd119) — BEFORE any revoke write. See
  // createAppApiKey above for why the record fetch lives in this wrapper.
  const record = await getRegistryService().getResource("agent", appId);
  if (!record) {
    throw new Error("App not found");
  }
  // Kind guard (CIT-854): see listAppApiKeys's identical guard.
  if (resolveKind(record) !== "app") {
    throw new Error("App not found");
  }
  await assertManifestAccess(appId, record, event, "editor");

  return revokeAppApiKeyImpl(appId, keyId, userId, getSharedDeps());
}

async function rotateAppApiKey(
  appId: string,
  keyId: string,
  userId: string,
  event: unknown,
): Promise<unknown> {
  // Editor-gate (finding 8f8fd119) — BEFORE any key generation/revocation.
  const record = await getRegistryService().getResource("agent", appId);
  if (!record) {
    throw new Error("App not found");
  }
  // Kind guard (CIT-854): see listAppApiKeys's identical guard.
  if (resolveKind(record) !== "app") {
    throw new Error("App not found");
  }
  await assertManifestAccess(appId, record, event, "editor");

  const result = await rotateAppApiKeyImpl(
    appId,
    keyId,
    userId,
    getSharedDeps(),
  );
  // Shape to AppApiKeyWithPlaintext — flatten result.newKey to the top level
  // and drop revokedKeyId. Plaintext is returned exactly once on rotation.
  return {
    keyId: result.newKey.keyId,
    name: result.newKey.name,
    prefix: result.newKey.prefix,
    status: result.newKey.status,
    createdAt: result.newKey.createdAt,
    expiresAt: null,
    lastUsedAt: null,
    apiKey: result.newKey.plaintext,
  };
}
// force-redeploy: appid-fix-v4
