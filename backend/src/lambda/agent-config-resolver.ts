import { summarizeAppSyncEvent } from "../utils/redact-auth";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  DeleteCommand,
  UpdateCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  RegistryService,
  RegistryRecordStatusValues,
  RegistryThrottledError,
} from "../services/registry-service";
import type {
  AgentInvocationProtocol,
  AgentCustomMetadata,
  AgentInvocationBlock,
  AgentOrigin,
  RegistryRecord,
  ListResourcesOptions,
  ListPendingApprovalsOptions,
} from "../services/registry-service";
import {
  callerOrgClaim,
  extractOrgFromEvent,
  isAdminFromEvent,
  hasRoleFromEvent,
  requireCallerOrg,
} from "../utils/auth-event";
import { adminWriteRefused } from "../utils/platform-admin-confinement";
import { assertRowOrg } from "../utils/row-org-access";
import { assertProjectOrgAccess } from "../utils/project-org-access";
import { extractUserIdFromEvent } from "../utils/auth";
import {
  assertMayWriteRecordById,
  callerMayReadRecordById,
  isRecordVisible,
  viewerFromEvent,
} from "../utils/record-visibility";
import { isSystemOrg } from "../utils/org-constants";
import {
  hydrateInvocationExternalId,
  redactInvocationExternalIdFromConfig,
} from "../utils/invocation-external-id";
import { getGovernanceEnforce } from "../utils/governance-flag";
import { evaluateImportActivationGate } from "../utils/import-activation-gate";
import { removeImportInvokeRole } from "../utils/import-invoke-role";
import { PolicyManager } from "../utils/policy-manager";
import { publishEvent } from "../utils/events";
import {
  LedgerWriteError,
  recordDeleteAudit,
} from "../utils/governance-ledger-writer";
import {
  AgentReferrerLookupError,
  describeReferrers,
  findAgentReferrers,
} from "../utils/agent-referrers";
import { normaliseTags } from "../utils/tag-policy";
import {
  assertAddedIntegrationsAllowed,
  declaredIntegrationsPatch,
  readDeclaredIntegrations,
  storedDeclaredIntegrations,
} from "../utils/agent-declared-integrations";
import {
  descriptorHoldsConfig,
  humanDescriptionForSave,
} from "../utils/agent-record-description";
import { enforceTagPolicy } from "./tag-policy-check";
import {
  computeTrustPath,
  accountIdFromArn,
  isCrossAccountRoleArn,
  extractManifestPermissionClaims,
  type EffectivePermissionsSummary,
  type TrustPathResult,
} from "../utils/trust-path";
import { emitMetrics } from "../utils/emf";
import { auditCrossOrg, foreignOrgs } from "../utils/platform-admin-audit";
import { assumeInspectedAnalysisClient } from "../utils/cross-account-trust-guard";
import {
  extractCitadelKind,
  resolveKind,
  stripReservedManifestKeys,
} from "../utils/citadel-kind";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import { parsePublicHttpsUrl, UrlRejectedError } from "../utils/url-safety";
import {
  evaluateImportInvokeIdentity,
  isHttpSigv4Invocation,
  isImportInvokeProtocol,
} from "../utils/import-invoke-identity";
import {
  isReservedWorkflowNodeId,
  RESERVED_WORKFLOW_NODE_IDS,
} from "../utils/validation";

/** Trust-path summary persisted into governanceAttestation by the activation path. */
interface TrustPathAttestationSummary {
  checkedAt: string;
  clean: boolean;
  findings: string[];
  /**
   * Phase-2 marker: `true` when `invocation.roleArn` was detected as
   * cross-account and the same-account {@link computeTrustPath} check was
   * therefore skipped. Additive/optional so same-account summaries serialize
   * byte-identically to Phase-1.
   */
  crossAccount?: boolean;
  /**
   * The invoke-role ARN recorded on the import record: the ARN the attestation
   * was bound to. IAM resolves a role by name inside the account it runs in, so
   * the check only counts when the role it returned has exactly this ARN.
   */
  roleArnCompared?: string;
  /**
   * The ARN IAM returned for the role it resolved. Absent when no lookup ran
   * (refused before IAM) or the lookup returned none.
   */
  resolvedRoleArn?: string;
  /**
   * What the auto-attest rested on. 'iam': the role's real policies matched the
   * manifest claims. 'manifest': the policies disagreed with the manifest but
   * the governance mode (shadow / permissive) let the attestation through
   * anyway, so it rests on the operator's claims. Absent when not attested.
   */
  attestedFrom?: "iam" | "manifest";
  /** Claim-vs-IAM differences (present whenever the IAM inspection ran). */
  discrepancies?: string[];
  /** Compact effective-permission summary derived from IAM. */
  effective?: AttestationEffectiveSummary;
}

/** Bounded copy of {@link EffectivePermissionsSummary} kept on the record. */
interface AttestationEffectiveSummary {
  inlinePolicyNames: string[];
  attachedPolicyArns: string[];
  allowedActions: string[];
  allowedResources: string[];
  wildcardActions: string[];
  wildcardResources: boolean;
  /** True when allowedActions / allowedResources were cut to the stored cap. */
  truncated?: boolean;
}

const MAX_STORED_EFFECTIVE_ENTRIES = 100;

function compactEffective(
  effective: EffectivePermissionsSummary,
): AttestationEffectiveSummary {
  const truncated =
    effective.allowedActions.length > MAX_STORED_EFFECTIVE_ENTRIES ||
    effective.allowedResources.length > MAX_STORED_EFFECTIVE_ENTRIES;
  return {
    inlinePolicyNames: effective.inlinePolicyNames,
    attachedPolicyArns: effective.attachedPolicyArns,
    allowedActions: effective.allowedActions.slice(
      0,
      MAX_STORED_EFFECTIVE_ENTRIES,
    ),
    allowedResources: effective.allowedResources.slice(
      0,
      MAX_STORED_EFFECTIVE_ENTRIES,
    ),
    wildcardActions: effective.wildcardActions,
    wildcardResources: effective.wildcardResources,
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * The registry-service governanceAttestation shape augmented with the additive
 * `trustPath` summary stamped by the lazy activation-time IAM trust-path check.
 * Declared locally (NOT in registry-service) so that module stays unchanged;
 * the extra field is serialized verbatim via serializeCustomMetadata.
 */
type GovernanceAttestationWithTrustPath = NonNullable<
  AgentCustomMetadata["governanceAttestation"]
> & {
  trustPath?: TrustPathAttestationSummary;
  /** See {@link TrustPathAttestationSummary.attestedFrom}; set on auto-attest. */
  attestedFrom?: "iam" | "manifest";
};

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const AGENT_CONFIG_TABLE = process.env.AGENT_CONFIG_TABLE!;

/**
 * Role required, in addition to admin, to delete an agent config or publish
 * its manifest (decision 31ee5b5d). Mirrors agent-code-resolver.ts's
 * REQUIRED_WRITE_ROLE: destructive/publishing agent-lifecycle mutations are
 * architect-reserved, the same trust tier used for comparable mutations
 * elsewhere in this codebase (agent-import-resolver.ts gates import/attest/
 * activate/gateway-publish on isAdminFromEvent || hasRoleFromEvent(event,
 * 'architect')). NOT applied to create or activateProjectAgents — those
 * remain org-membership-gated only.
 *
 * CIT-640 extends it to updateAgentConfigRegistry for the destructive cases:
 * deprecating an agent, and changing any record whose registry status is not
 * DRAFT (see assertMayChangeAgent). A DRAFT is not role-gated: any member may
 * author one, but only its creator or an admin may change it (CIT-767, the
 * by-id visibility check in updateAgentConfigRegistry).
 */
const REQUIRED_WRITE_ROLE = "architect";

// ---------------------------------------------------------------------------
// Feature flag + Registry Service initialization (task 6.1)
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
 * When enabled, listAgentConfigsRegistry reads from the DynamoDB cache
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

interface AgentConfig {
  agentId: string;
  /** Human-readable agent name (Registry top-level or legacy config.name). */
  name?: string;
  /**
   * Absent when the source metadata never stamped an orgId — PR-3 no
   * longer collapses this to "". See `orgUnknown`.
   */
  orgId?: string;
  /**
   * Set when the source metadata never stamped an orgId (unstamped/legacy
   * record). Distinct from an explicit empty-string orgId — PR-3 fail-closed
   * fix: a record flagged `orgUnknown` is never treated as cross-org shared.
   */
  orgUnknown?: boolean;
  config: string | Record<string, unknown>;
  /** Human-readable description surfaced from the Registry record. */
  description?: string;
  state: "active" | "inactive" | "maintenance" | "pending" | string;
  categories?: string[] | string;
  createdAt?: string;
  updatedAt?: string;
  /** Raw Registry status (CIT-043 visibility filtering). */
  registryStatus?: string;
  /**
   * "incomplete" when the config cannot yield a supervisor tool (the row is
   * then projected inactive whatever its Registry status). Read from the
   * agents-table projection row; absent on a complete config.
   */
  configStatus?: string;
  /**
   * Back-pointer to the Registry recordId carried on DynamoDB cache rows
   * that mirror a registry record (set by syncNameKeyedRow). Absent on
   * true legacy rows and on registry-mapped rows.
   */
  registryRecordId?: string;
  /** AppSync caller identity who created this record (CIT-043 ownership). */
  createdBy?: string;
  /** Admin who approved/rejected this record. Absent on legacy records. */
  decidedBy?: string;
  /** ISO timestamp of the approval/rejection decision. Absent on legacy records. */
  decidedAt?: string;
  /** Reason supplied when this record was rejected. Absent on legacy records. */
  statusReason?: string;
  /** User-supplied resource tags (CIT-042). */
  tags?: Record<string, string>;
}

/** Merged create/update mutation input (config required only on create). */
/**
 * Registry metadata keys the platform owns (CIT-607). `updateAgentConfig`
 * refuses them as client input and carries the stored values forward verbatim.
 */
const SERVER_OWNED_METADATA_KEYS = [
  "invocation",
  "origin",
  "governanceAttestation",
  "platformTargetApproval",
  "gatewayPublication",
  "citadelKind",
  "createdBy",
] as const;

interface AgentConfigMutationInput {
  agentId: string;
  config?: string | Record<string, unknown>;
  state?: string;
  categories?: string[] | string;
  icon?: string;
  appId?: string;
  tags?: unknown;
}

/** Minimal slice of the AppSync event needed for org/admin extraction. */
type OrgScopedEvent = { identity?: Record<string, unknown> };

/** AppSync event shape as dispatched to this resolver's handler. */
interface AgentConfigResolverEvent extends OrgScopedEvent {
  info: { fieldName: string };
  arguments: Record<string, unknown>;
}

/** Loose manifest shape as parsed from AWSJSON; validated at runtime. */
export interface RawAgentManifest {
  name?: unknown;
  description?: unknown;
  version?: unknown;
}

/**
 * Parses a mutation input's `config` field when it arrives as a string,
 * enforcing that it is valid JSON that decodes to an object (not a bare
 * string/number/array/null). Objects pass through untouched. Shared by every
 * create/update/import write path in this file so a prose (non-JSON) config
 * is rejected uniformly with the same message, following this file's
 * existing `ValidationError: <message>` convention (see
 * `Cannot determine caller organization`-style throws above).
 */
function parseConfigOrThrow(
  config: string | Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (typeof config !== "string") {
    return config;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(config);
  } catch {
    throw new Error("ValidationError: config must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("ValidationError: config must be valid JSON");
  }
  return parsed as Record<string, unknown>;
}

/** The values of the GraphQL enum `AgentState` (schema.graphql). */
const AGENT_STATE_ENUM = ["active", "inactive", "maintenance"] as const;
type AgentStateEnum = (typeof AGENT_STATE_ENUM)[number];

/**
 * Maps a stored agent state to a value of the GraphQL enum `AgentState`.
 *
 * - an enum value is kept;
 * - an absent state (undefined, null, "") keeps the long-standing default
 *   `active` of the legacy rows;
 * - `pending`, which registry-sync stores for a PENDING_APPROVAL record, is
 *   served as `active`, the state the registry path gives that status
 *   (RegistryService.toInternalState);
 * - any other value is not known: it is served as `inactive` (not runnable),
 *   logged and counted, never passed through. AppSync would otherwise null
 *   the whole element, because `AgentConfig.state` is `AgentState!`.
 */
export function toSchemaAgentState(
  stored: unknown,
  agentId?: unknown,
): AgentStateEnum {
  if (stored === undefined || stored === null || stored === "") {
    return "active";
  }
  if (
    typeof stored === "string" &&
    (AGENT_STATE_ENUM as readonly string[]).includes(stored)
  ) {
    return stored as AgentStateEnum;
  }
  if (stored === "pending") return "active";
  const env = process.env.ENVIRONMENT || "unknown";
  console.warn(
    JSON.stringify({
      msg: "agent_state_unmapped",
      agentId: typeof agentId === "string" ? agentId : undefined,
      stored: String(
        typeof stored === "object" ? JSON.stringify(stored) : stored,
      ).slice(0, 64),
      servedAs: "inactive",
    }),
  );
  emitMetrics({
    namespace: "Citadel/Resolvers",
    dimensions: { Environment: env },
    metrics: [{ name: "AgentStateUnmapped", value: 1, unit: "Count" }],
  });
  return "inactive";
}

/**
 * Makes one AgentConfig safe to hand to AppSync: `state` is a value of the
 * enum and the other non-null fields (`agentId`, `orgId`, `config`) are
 * present. Returns null for an element without an agentId, which has no
 * identity to serve. A blank orgId is served as "" (the same as the
 * system-shared marker); the caller's org filter has run before this point.
 */
function toSchemaSafeAgentConfig(
  agent: AgentConfig | null | undefined,
): AgentConfig | null {
  if (!agent || typeof agent !== "object") return null;
  if (typeof agent.agentId !== "string" || agent.agentId.length === 0) {
    console.warn(JSON.stringify({ msg: "agent_row_without_id_skipped" }));
    return null;
  }
  return {
    ...agent,
    orgId: typeof agent.orgId === "string" ? agent.orgId : "",
    config: toAwsJsonConfig(agent.config, agent.agentId),
    state: toSchemaAgentState(agent.state, agent.agentId),
  };
}

function toSchemaSafeAgentConfigList(
  agents: (AgentConfig | null | undefined)[],
): AgentConfig[] {
  return agents
    .map(toSchemaSafeAgentConfig)
    .filter((a): a is AgentConfig => a !== null);
}

export const handler = async (
  event: AgentConfigResolverEvent,
  context?: LambdaContextLike,
) => {
  console.log("Event:", JSON.stringify(summarizeAppSyncEvent(event)));

  const fieldName = event.info.fieldName;

  try {
    const registryEnabled = isRegistryEnabled();

    switch (fieldName) {
      case "listAgentConfigs":
        return toSchemaSafeAgentConfigList(
          registryEnabled
            ? await listAgentConfigsRegistry(event, context)
            : await listAgentConfigs(),
        );

      case "getAgentConfig":
        return toSchemaSafeAgentConfig(
          registryEnabled
            ? await getAgentConfigRegistry(
                event.arguments.agentId as string,
                event,
              )
            : await getAgentConfig(event.arguments.agentId as string),
        );

      case "createAgentConfig":
        return registryEnabled
          ? await createAgentConfigRegistry(
              event.arguments.input as AgentConfigMutationInput,
              event,
            )
          : await createAgentConfig(
              event.arguments.input as AgentConfigMutationInput,
            );

      case "updateAgentConfig":
        return registryEnabled
          ? await updateAgentConfigRegistry(
              event.arguments.input as AgentConfigMutationInput,
              event,
            )
          : await updateAgentConfig(
              event.arguments.input as AgentConfigMutationInput,
            );

      case "deleteAgentConfig":
        return registryEnabled
          ? await deleteAgentConfigRegistry(
              event.arguments.agentId as string,
              event,
            )
          : await deleteAgentConfig(event.arguments.agentId as string, event);

      case "publishAgentManifest":
        return registryEnabled
          ? await publishAgentManifestRegistry(
              event.arguments.agentId as string,
              event.arguments.manifest as string,
              event,
            )
          : await publishAgentManifest(
              event.arguments.agentId as string,
              event.arguments.manifest as string,
            );

      case "searchAgentConfigs":
        return toSchemaSafeAgentConfigList(
          await searchAgentConfigsRegistry(
            event.arguments.query as string,
            event,
          ),
        );

      case "listPendingApprovals":
        return await listPendingApprovalsHandler(event);

      case "activateProjectAgents": {
        const projectId = event.arguments.projectId as string;
        const projectOrg = await assertProjectOrgAccess(
          projectId,
          event,
          "write",
        );
        auditCrossOrg(
          event,
          "agent-config-resolver#handler",
          "write",
          projectOrg,
        );
        // Filter the project's agent records by the caller's organisation, so
        // a legacy row with no orgId or another organisation's linked row is
        // neither submitted nor named (CIT-666). A platform admin is not
        // filtered. A non-admin with no organisation claim is refused.
        const callerOrg = isAdminFromEvent(event)
          ? undefined
          : await requireCallerOrg(event, "AgentConfigResolver");
        return await activateProjectAgents(
          projectId,
          callerOrg,
          callerOrg === undefined
            ? { event, site: "agent-config-resolver#handler" }
            : undefined,
        );
      }

      default:
        throw new Error(`Unknown field: ${fieldName}`);
    }
  } catch (error) {
    console.error("Error:", error);
    throw error;
  }
};

/**
 * Registry-first get: checks Registry for the agent, falls back to DynamoDB
 * if not found or if Registry is unavailable. Returns null when neither
 * source has the record.
 *
 * Error handling per design:
 * - Registry returns null (404) → fall back to DynamoDB
 * - Registry throws (unavailable / transient error) → log warning, fall
 *   back to DynamoDB so get queries can degrade gracefully
 * - Registry throws a TRANSIENT error and DynamoDB has no row either → throw
 *   an AgentLookupError. A registry record has no legacy row, so null here
 *   would read as "this agent does not exist" when nothing is known about it;
 *   clients show "Could not load agent" (retryable) instead of "Missing agent".
 */
/**
 * Thrown by getAgentConfigRegistry when the registry could not be read and the
 * legacy table has no answer, so the agent's existence is unknown. Distinct
 * from a null result, which means the agent was not found.
 */
export class AgentLookupError extends Error {
  constructor(agentId: string) {
    super(
      `AgentLookupError: could not look up agent ${agentId}: the registry is temporarily unavailable; retry`,
    );
    this.name = "AgentLookupError";
  }
}

/**
 * Whether a registry read error says nothing about the record: a 5xx,
 * throttling, timeout or network failure. A definitive answer (not found, a
 * rejected id such as a legacy human-readable agentId) is not transient.
 */
function isTransientRegistryError(err: unknown): boolean {
  const e = err as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  } | null;
  const status = e?.$metadata?.httpStatusCode;
  if (typeof status === "number" && (status >= 500 || status === 429)) {
    return true;
  }
  return [
    "RegistryThrottledError",
    "ThrottlingException",
    "TooManyRequestsException",
    "ServiceUnavailableException",
    "InternalServerException",
    "TimeoutError",
    "NetworkingError",
    "ECONNRESET",
  ].includes(e?.name ?? "");
}

export async function getAgentConfigRegistry(
  agentId: string,
  event?: OrgScopedEvent,
): Promise<AgentConfig | null> {
  const registryService = getRegistryService();
  const callerOrgId =
    event !== undefined ? await extractOrgFromEvent(event) : null;
  const admin = event !== undefined ? isAdminFromEvent(event) : false;
  let registryReadFailedTransiently = false;
  try {
    const record = await registryService.getResource("agent", agentId);
    if (record) {
      // Kind guard: non-agent records (apps, tools) are not agent configs.
      const kind = resolveKind(record);
      if (kind !== "agent") {
        return null;
      }
      const mapped = registryService.mapToAgentConfig(record);
      // Cross-org access is reported as not-found (404-style, not 403) so we
      // don't leak existence to other orgs. Admins bypass.
      // PR-3: blank/absent orgId (and orgUnknown) must fail closed here too —
      // `mapped.orgId &&` was falsy for "" and undefined alike, letting any
      // non-admin in any org read an unstamped record by id.
      if (
        !admin &&
        !callerMayConsiderOrg(mapped.orgId, mapped.orgUnknown, callerOrgId)
      ) {
        return null;
      }
      // CIT-738: a by-id read follows the visibility rule too, so existence
      // of a DRAFT or PENDING_APPROVAL record does not leak either.
      if (
        event !== undefined &&
        !(await callerMayReadRecordById(event, {
          status: mapped.registryStatus ?? undefined,
          orgId: mapped.orgId,
          createdBy: mapped.createdBy,
          orgUnknown: mapped.orgUnknown,
        }))
      ) {
        return null;
      }
      auditCrossOrg(
        event,
        "agent-config-resolver#getAgentConfigRegistry",
        "read",
        mapped.orgId,
      );
      return mapped;
    }
  } catch (err) {
    console.warn(
      `Registry getResource failed for agent ${agentId}, falling back to DynamoDB:`,
      err,
    );
    registryReadFailedTransiently = isTransientRegistryError(err);
  }
  // Fallback to DynamoDB for legacy records (or on Registry error)
  const legacy = await getAgentConfig(agentId);
  if (!legacy) {
    if (registryReadFailedTransiently) throw new AgentLookupError(agentId);
    return null;
  }
  if (
    !admin &&
    !callerMayConsiderOrg(legacy.orgId, legacy.orgUnknown, callerOrgId)
  ) {
    return null;
  }
  if (
    event !== undefined &&
    !(await callerMayReadRecordById(event, {
      status: legacy.registryStatus ?? undefined,
      orgId: legacy.orgId,
      createdBy: legacy.createdBy,
      orgUnknown: legacy.orgUnknown,
    }))
  ) {
    return null;
  }
  auditCrossOrg(
    event,
    "agent-config-resolver#getAgentConfigRegistry",
    "read",
    legacy.orgId,
  );
  return legacy;
}

// ---------------------------------------------------------------------------
// Projection read helpers (CIT-244 PR3)
// ---------------------------------------------------------------------------

const cwClient = new CloudWatchClient({});

/**
 * Extracts the config-payload `name` from an AgentConfig's config field.
 * Shared by both the projection and registry list paths for dedup.
 */
function extractAgentName(c: AgentConfig): string | undefined {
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
 * Emits a ListSource metric to CloudWatch for observability. Best-effort:
 * metric failures never propagate to the caller.
 */
function emitListSourceMetric(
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
              { Name: "Kind", Value: "agent" },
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
      console.error("emitListSourceMetric: best-effort metric failed:", err);
    });
  console.info(
    JSON.stringify({ msg: "list_source", kind: "agent", source, count }),
  );
}

/**
 * Scans the agents cache table for projection rows (attribute_exists(projectionVersion)
 * AND citadelKind = 'agent'), applies org + visibility filters, and maps
 * to the AgentConfig API shape. Returns an empty array when no projection
 * rows exist.
 */
/**
 * Fail-closed pre-filter: whether a non-admin caller in `callerOrgId` is
 * allowed to even consider `candidateOrgId` (before the finer-grained
 * `isRecordVisible` status check runs). Shared by every list/search org
 * pre-filter below (PR-3: previously each repeated an empty-string
 * fail-open escape hatch, which treated a blank orgId as a cross-tenant
 * wildcard — only the explicit `ALL_ORGS` sentinel is).
 */
function callerMayConsiderOrg(
  candidateOrgId: string | undefined,
  orgUnknown: boolean | undefined,
  callerOrgId: string | null,
): boolean {
  if (orgUnknown === true) return false;
  if (isSystemOrg(candidateOrgId)) return true;
  return candidateOrgId !== undefined && candidateOrgId === callerOrgId;
}

async function listAgentConfigsFromProjection(
  callerOrgId: string | null,
  admin: boolean,
  viewer: {
    isAdmin: boolean;
    roles: string[];
    orgId: string | null;
    userId: string | null;
  },
): Promise<AgentConfig[]> {
  try {
    const result = await docClient.send(
      new ScanCommand({
        TableName: AGENT_CONFIG_TABLE,
        FilterExpression: "attribute_exists(#pv) AND #ck = :ck",
        ExpressionAttributeNames: {
          "#pv": "projectionVersion",
          "#ck": "citadelKind",
        },
        ExpressionAttributeValues: {
          ":ck": "agent",
        },
      }),
    );
    const items = (result.Items || []).filter(
      (item) => !isSeedPointerRow(item),
    );
    if (items.length === 0) return [];

    // Map DynamoDB items to AgentConfig shape and apply the same filters
    // as the registry path. PR-3: do not collapse an absent orgId column to
    // "" — carry orgUnknown so the fail-closed pre-filter below treats it
    // correctly instead of as an explicit (if harmless) blank string.
    const configs: AgentConfig[] = items.map((item) => ({
      agentId: item.agentId,
      name: typeof item.name === "string" ? item.name : undefined,
      orgId: typeof item.orgId === "string" ? item.orgId : undefined,
      ...(typeof item.orgId === "string" ? {} : { orgUnknown: true }),
      config: toAwsJsonConfig(item.config, item.agentId),
      description:
        typeof item.description === "string" ? item.description : undefined,
      state: item.state || "active",
      categories: item.categories || [],
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      registryStatus:
        typeof item.registryStatus === "string"
          ? item.registryStatus
          : undefined,
      configStatus:
        typeof item.configStatus === "string" ? item.configStatus : undefined,
      registryRecordId:
        typeof item.registryRecordId === "string"
          ? item.registryRecordId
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

    return configs.filter((a) => {
      if (!admin && !callerMayConsiderOrg(a.orgId, a.orgUnknown, callerOrgId))
        return false;
      return isRecordVisible(viewer, {
        status: a.registryStatus ?? undefined,
        orgId: a.orgId,
        createdBy: a.createdBy,
      });
    });
  } catch (err) {
    console.error(
      "listAgentConfigsFromProjection: scan failed, will fall back to registry:",
      err,
    );
    return [];
  }
}

/**
 * Dual-source list: fetches agent configs from both Registry and DynamoDB,
 * merges them with Registry records taking precedence on duplicate agentIds.
 *
 * Results are filtered to the caller's organization unless the caller is a
 * group admin (`cognito:groups` includes `admin`), in which case the full
 * list (across all orgs) is returned — matching the "All Organizations" admin UX. Agents with an
 * empty orgId ('') are system-shared (e.g. seeded demo agents) and are
 * visible to every org-scoped caller. A non-admin caller without an orgId
 * receives an empty list with a warning, so anonymous / api-key callers
 * never see cross-tenant data.
 */
export async function listAgentConfigsRegistry(
  event?: OrgScopedEvent,
  context?: LambdaContextLike,
): Promise<AgentConfig[]> {
  const callerOrgId =
    event !== undefined ? await extractOrgFromEvent(event) : null;
  const admin = event !== undefined ? isAdminFromEvent(event) : false;

  if (!admin && !callerOrgId) {
    console.warn(
      "listAgentConfigsRegistry: no caller orgId and not admin; returning empty list",
    );
    return [];
  }

  // Build a Viewer for CIT-043 record-level visibility filtering.
  const viewer =
    event !== undefined
      ? await viewerFromEvent(event)
      : { isAdmin: false, roles: [], orgId: null, userId: null };

  // ─── Projection read path (CIT-244) ────────────────────────────────────
  // When the LIST_FROM_PROJECTION flag is on, scan the cache table for
  // projection rows (those with projectionVersion set and citadelKind='agent')
  // instead of issuing N+1 Registry GetRegistryRecord calls.
  if (isListFromProjection()) {
    const projectionConfigs = await listAgentConfigsFromProjection(
      callerOrgId,
      admin,
      viewer,
    );
    if (projectionConfigs.length > 0) {
      // Merge legacy rows that have no registryRecordId (genuinely local-only)
      const allDynamoConfigs = await listAgentConfigs();
      const dynamoConfigs = allDynamoConfigs.filter((a) => {
        if (!admin && !callerMayConsiderOrg(a.orgId, a.orgUnknown, callerOrgId))
          return false;
        return isRecordVisible(viewer, {
          status: a.registryStatus,
          orgId: a.orgId,
          createdBy: a.createdBy,
        });
      });

      const projectionIds = new Set(projectionConfigs.map((c) => c.agentId));
      const projectionNames = new Set(
        projectionConfigs
          .map(extractAgentName)
          .filter((n): n is string => typeof n === "string" && n.length > 0),
      );

      const legacyOnly = dynamoConfigs.filter((c) => {
        if (projectionIds.has(c.agentId)) return false;
        if (c.registryRecordId) return false;
        const n = extractAgentName(c);
        if (n && projectionNames.has(n)) return false;
        return true;
      });

      const result = [...projectionConfigs, ...legacyOnly];
      auditCrossOrg(
        event,
        "agent-config-resolver#listAgentConfigsRegistry",
        "read",
        () => result.map((c) => c.orgId),
      );
      emitListSourceMetric("projection", result.length);
      return result;
    }
    // Projection returned 0 rows → fall through to registry path
  }

  // ─── Registry N+1 read path (original) ─────────────────────────────────

  // 1. Fetch Registry records and map to AgentConfig
  const registryService = getRegistryService();
  const budgetOptions = budgetOptionsFrom(context);
  const registryRecords = budgetOptions
    ? await registryService.listResources("agent", budgetOptions)
    : await registryService.listResources("agent");
  // Kind gate: exclude app and tool records from the agent-config list.
  const agentOnlyRecords = registryRecords.filter((r) => {
    const kind = resolveKind(r);
    return kind === "agent";
  });
  const allRegistryConfigs = agentOnlyRecords.map((record) =>
    registryService.mapToAgentConfig(record),
  );
  // Org filter (existing) + status/ownership visibility (CIT-043).
  const registryConfigs = allRegistryConfigs.filter((a) => {
    if (!admin && !callerMayConsiderOrg(a.orgId, a.orgUnknown, callerOrgId))
      return false;
    return isRecordVisible(viewer, {
      status: a.registryStatus ?? undefined,
      orgId: a.orgId,
      createdBy: a.createdBy,
    });
  });

  // 2. Fetch DynamoDB legacy records — apply isRecordVisible for items that
  //    carry registryStatus (none do today, but items without it stay visible
  //    per policy: legacy records predate governance).
  const allDynamoConfigs = await listAgentConfigs();
  const dynamoConfigs = allDynamoConfigs.filter((a) => {
    if (!admin && !callerMayConsiderOrg(a.orgId, a.orgUnknown, callerOrgId))
      return false;
    return isRecordVisible(viewer, {
      status: a.registryStatus,
      orgId: a.orgId,
      createdBy: a.createdBy,
    });
  });

  // 3. Build dedup sets from Registry so the merge step can identify
  //    DynamoDB cache rows that duplicate registry records. Three signals:
  //    (a) config-payload name (the stable human identifier shared by both
  //        representations), (b) registry recordId (12-char IDs that may
  //        appear as agentId on cache rows written by registry-sync), and
  //    (c) registryRecordId back-pointer on name-keyed cache rows written
  //        by syncNameKeyedRow.
  const registryNames = new Set(
    registryConfigs
      .map(extractAgentName)
      .filter((n): n is string => typeof n === "string" && n.length > 0),
  );
  const registryRecordIds = new Set(registryConfigs.map((c) => c.agentId));

  // 4. Filter DynamoDB records to genuinely-legacy rows only.
  //    A cache row is NOT legacy if:
  //    - its agentId equals a registry recordId (recordId-keyed mirror), OR
  //    - it carries a registryRecordId back-pointer (name-keyed mirror), OR
  //    - its config-payload name matches a registry agent's name.
  //    Dedup by agentId AND by name to prevent any remaining duplicates.
  const seenAgentIds = new Set<string>();
  const seenNames = new Set<string>();
  const legacyOnly = dynamoConfigs.filter((c) => {
    // Skip recordId-keyed mirror rows.
    if (registryRecordIds.has(c.agentId)) return false;
    // Skip name-keyed rows that back-point to a registry record.
    if (c.registryRecordId) return false;
    // Skip rows whose config name matches a registry agent.
    const n = extractAgentName(c);
    if (n && registryNames.has(n)) return false;
    // Dedup within legacy results by agentId.
    if (seenAgentIds.has(c.agentId)) return false;
    seenAgentIds.add(c.agentId);
    // Dedup within legacy results by name.
    if (n) {
      if (seenNames.has(n)) return false;
      seenNames.add(n);
    }
    return true;
  });

  // 5. Return merged list
  const merged = [...registryConfigs, ...legacyOnly];
  auditCrossOrg(
    event,
    "agent-config-resolver#listAgentConfigsRegistry",
    "read",
    () => merged.map((c) => c.orgId),
  );
  emitListSourceMetric("registry", merged.length);
  return merged;
}

/**
 * Registry-backed create: serializes custom metadata and creates a Registry
 * resource. Returns the mapped AgentConfig.
 *
 * The caller's organization is pulled from the AppSync event (JWT
 * `custom:organization` claim) and stored inside customMetadata. Input
 * payloads never carry orgId — per D1(a) the backend is the sole source
 * of truth for tenant assignment.
 */
export async function createAgentConfigRegistry(
  input: AgentConfigMutationInput,
  event?: OrgScopedEvent,
): Promise<AgentConfig> {
  const registryService = getRegistryService();

  const orgId = await extractOrgFromEvent(event);
  if (!orgId) {
    throw new Error("Cannot determine caller organization");
  }

  // CIT-042 tag-policy enforcement: validate tags BEFORE the registry write.
  const normalisedTags =
    input.tags !== undefined ? normaliseTags(input.tags) : undefined;
  if (normalisedTags !== undefined) {
    await enforceTagPolicy({
      orgId,
      tags: normalisedTags,
      action: "createAgent",
      subjectId: input.agentId,
    });
  }

  const parsedConfig = parseConfigOrThrow(input.config) ?? {};
  const parsedConfigName = parsedConfig.name as string | undefined;
  if (isReservedWorkflowNodeId(parsedConfigName)) {
    throw new Error(
      `ValidationError: Agent name "${parsedConfigName}" is reserved and cannot be used: it collides with a top-level attribute of the workflow tracking record used during orchestration (${RESERVED_WORKFLOW_NODE_IDS.join(", ")}). Choose a different name.`,
    );
  }
  const config: string =
    typeof input.config === "string"
      ? input.config
      : JSON.stringify(parsedConfig);

  const customMetadata = registryService.serializeCustomMetadata({
    citadelKind: "agent" as const,
    categories: input.categories || [],
    icon: input.icon || "",
    state: input.state || "active",
    appId: input.appId || undefined,
    orgId,
    createdBy: extractUserIdFromEvent(event),
    ...(normalisedTags !== undefined ? { tags: normalisedTags } : {}),
  } as AgentCustomMetadata);

  const record = await registryService.createResource("agent", input.agentId, {
    name: (parsedConfig.name as string | undefined) || input.agentId,
    description: config,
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
    // path for activation is SubmitRegistryRecordForApproval, which
    // auto-advances to APPROVED when the registry has autoApproval, else
    // lands on PENDING_APPROVAL (finding adde5b79).
    //
    // Every call from here on uses record.recordId, NOT input.agentId: the
    // registry assigns the recordId (createResource parses it from the ARN),
    // so input.agentId is only a client hint. Using it would let a caller who
    // supplies another tenant's recordId submit, deprecate or read THAT
    // record instead of the one just created.
    if (registryStatus === RegistryRecordStatusValues.APPROVED) {
      await registryService.submitForApproval(record.recordId);
    } else {
      // record.status (DRAFT for a fresh record) routes this through the
      // validated-transition gate, as the update path does.
      await registryService.updateResourceStatus(
        "agent",
        record.recordId,
        registryStatus,
        undefined,
        record.status,
      );
    }
    // Re-fetch after status transition so the returned state reflects the
    // post-SubmitForApproval record (PENDING_APPROVAL or APPROVED) rather
    // than the stale DRAFT snapshot from createResource above.
    const refreshed = await registryService.getResource(
      "agent",
      record.recordId,
    );
    return registryService.mapToAgentConfig(refreshed ?? record);
  }

  return registryService.mapToAgentConfig(record);
}

/**
 * Governance activation gate for imported agents (US-IMP governance retrofit).
 *
 * Applied at the APPROVED (activation) transition for an IMPORTED, not-yet-
 * attested Registry record. An imported record is one whose deserialized
 * customMetadata carries a `governanceAttestation` block (stamped by the import
 * resolver); non-imported agents never have it, so the gate is a pure no-op for
 * them.
 *
 * Trigger — ALL of:
 *   (i)   target status is APPROVED  → enforced by the CALL-SITE (this helper is
 *         only invoked on the APPROVED transition), so it assumes (i) holds.
 *   (ii)  record is imported          → `governanceAttestation` present.
 *   (iii) not yet attested            → `governanceAttestation.status !== 'attested'`.
 *
 * On trigger:
 *   - strict              → THROW before the caller writes APPROVED status.
 *   - shadow | permissive → best-effort "would-block" telemetry event, then
 *                           return so the caller proceeds with activation.
 *
 * When NOT triggered (no attestation, or already attested) this returns
 * immediately WITHOUT reading the governance flag or emitting any event, so the
 * behaviour of every non-imported / already-attested activation is byte-
 * identical to the pre-gate code path.
 *
 * `getGovernanceEnforce` fails open to 'shadow' internally on a read
 * failure (never throws) — and this gate only blocks when mode ===
 * 'strict', so a defaulted 'shadow' behaves identically to a configured
 * 'shadow' or the historical 'permissive' default here: no new blocking.
 * See `backend/src/utils/governance-flag.ts`'s module doc for why the
 * fallback was moved from 'permissive' to 'shadow' (visibility, not
 * enforcement, was the defect being fixed) and why 'strict' was
 * deliberately NOT chosen as the fallback (it would have newly blocked
 * this exact gate during a transient SSM outage).
 */
async function enforceImportActivationGate(
  registryService: RegistryService,
  agentId: string,
  customDescriptorContent: string | undefined,
  orgId?: string,
): Promise<void> {
  // The decision (imported? attested? which mode? blocked?) is shared with the
  // dispatch gate in agent-message-handler (CIT-579); only the telemetry below
  // is specific to activation.
  const decision = await evaluateImportActivationGate(
    registryService,
    customDescriptorContent,
    orgId,
  );
  // (ii) not imported, or (iii) already attested → no-op.
  if (!decision.applies) {
    return;
  }
  if (decision.blocked) {
    throw new Error(
      `Activation blocked: governance attestation pending for imported agent ${agentId}`,
    );
  }

  // shadow | permissive → emit best-effort telemetry that the gate WOULD have
  // blocked this activation, then proceed. A telemetry outage must never fail
  // (or alter the result of) the activation, so the emit is swallowed on error.
  try {
    await publishEvent({
      eventType: "agent.import.activation_gate",
      projectId: "",
      agentId,
      payload: {
        agentId,
        attestationStatus: decision.attestationStatus,
        mode: decision.mode,
        wouldBlock: true,
      },
      timestamp: new Date().toISOString(),
      ...(orgId ? { orgId } : {}),
    });
  } catch (err) {
    console.error(
      `agent-config-resolver: best-effort activation-gate event for ${agentId} failed (swallowed):`,
      err,
    );
  }
}

/**
 * Decide the attestation to persist from a computed trust path.
 *
 * Auto-attest requires ALL of: the legacy hop checks are clean, the role's real
 * IAM policies were read (`tp.iam.status === 'ok'`), and those policies agree
 * with the manifest's permission claims. A result with no IAM inspection at all
 * is never attested (fail closed).
 *
 * On a claim-vs-IAM mismatch the governance enforcement mode (the same flag the
 * activation gate consults) decides: strict refuses the auto-attest so manual
 * attestation is required; shadow / permissive log, emit the
 * `TrustPathAttestMismatch` metric and keep the pre-existing outcome
 * (attested, but `attestedFrom: 'manifest'` records that it rests on claims).
 */
async function buildTrustPathAttestation(args: {
  agentId: string;
  existing: GovernanceAttestationWithTrustPath;
  tp: TrustPathResult;
  crossAccount: boolean;
  /** The invoke-role ARN recorded on the import record. */
  recordedRoleArn: string;
}): Promise<GovernanceAttestationWithTrustPath> {
  const { agentId, existing, tp, crossAccount, recordedRoleArn } = args;
  const checkedAt = new Date().toISOString();
  const findings = [...tp.findings];
  const iam = tp.iam;
  const discrepancies = iam?.status === "ok" ? iam.discrepancies : [];
  let attestedFrom: "iam" | "manifest" | undefined;

  if (!iam) {
    findings.push("iam-inspection-unavailable: manual attestation required");
  } else if (
    tp.clean &&
    iam.status === "ok" &&
    tp.roleArnBinding?.matched !== false
  ) {
    if (discrepancies.length === 0) {
      attestedFrom = "iam";
    } else {
      const env = process.env.ENVIRONMENT || "unknown";
      const mode = await getGovernanceEnforce(env);
      console.warn("agent-config-resolver: trust-path attestation mismatch", {
        agentId,
        mode,
        discrepancies,
      });
      emitMetrics({
        namespace: "Citadel/Resolvers",
        dimensions: { Environment: env, Mode: mode },
        metrics: [{ name: "TrustPathAttestMismatch", value: 1, unit: "Count" }],
        properties: { agentId, discrepancyCount: discrepancies.length },
      });
      if (mode === "strict") {
        findings.push(
          `attest-refused: ${discrepancies.length} discrepancies between the manifest claims and the role's IAM policies; manual attestation required`,
        );
      } else {
        attestedFrom = "manifest";
      }
    }
  }

  const summary: TrustPathAttestationSummary = {
    checkedAt,
    clean: findings.length === 0,
    ...(crossAccount ? { crossAccount: true } : {}),
    roleArnCompared: recordedRoleArn,
    ...(tp.roleArnBinding?.resolvedRoleArn
      ? { resolvedRoleArn: tp.roleArnBinding.resolvedRoleArn }
      : {}),
    findings,
    ...(attestedFrom ? { attestedFrom } : {}),
    ...(iam ? { discrepancies } : {}),
    ...(iam?.effective ? { effective: compactEffective(iam.effective) } : {}),
  };
  return attestedFrom
    ? {
        ...existing,
        status: "attested",
        attestedBy: "system:trust-path",
        attestedAt: checkedAt,
        attestedFrom,
        trustPath: summary,
      }
    : { ...existing, trustPath: summary };
}

/**
 * Registry-backed update: updates the Registry resource with new metadata.
 * If state is being changed, also updates the Registry status via toRegistryStatus.
 * Returns the mapped AgentConfig.
 *
 * orgId is never changed by an update: we preserve existingMeta.orgId and
 * never stamp the caller's org onto a record that has none (such a record is
 * only reachable by a platform admin). Input payloads never carry orgId.
 */
export async function updateAgentConfigRegistry(
  input: AgentConfigMutationInput,
  event?: OrgScopedEvent,
): Promise<AgentConfig> {
  const registryService = getRegistryService();

  // CIT-607: the registry metadata blocks below are written by the platform
  // only. A client that sends one is refused, never silently merged.
  const suppliedServerOwned = SERVER_OWNED_METADATA_KEYS.filter(
    (k) => (input as unknown as Record<string, unknown>)[k] !== undefined,
  );
  if (suppliedServerOwned.length > 0) {
    throw new Error(
      `ValidationError: ${suppliedServerOwned.join(", ")} is set by the platform and cannot be supplied`,
    );
  }

  // Fetch existing record to merge with
  const existing = await registryService.getResource("agent", input.agentId);
  if (!existing) {
    throw new Error(`Agent config not found: ${input.agentId}`);
  }

  // Decision 3d5843e9 (supersedes a3fb5542; finding 462c17ad): the AWS
  // registry rejects DRAFT as an UpdateRegistryRecordStatus target, so the
  // Catalog Deactivate action ('inactive') can no longer be honoured for a
  // registry-backed record — silently substituting a different transition
  // (e.g. deprecate) would surprise a caller who explicitly asked to
  // deactivate (reversible) rather than deprecate (irreversible). Fail with
  // a structured, actionable error BEFORE any registry call. The deprecate
  // intent is expressed via `state: "maintenance"` (see desiredRegistryStatus
  // below) — the one AgentState enum value not already claimed by
  // active/inactive and not sent by any current frontend write path — and is
  // routed through the same validated REGISTRY_TRANSITIONS gate used for
  // every other transition.
  if (input.state === "inactive") {
    throw new Error(
      "ValidationError: Deactivation is not supported for registry records; use Deprecate (irreversible)",
    );
  }

  const existingMeta = registryService.deserializeCustomMetadata<{
    categories: string[];
    icon: string;
    state: string;
    appId?: string;
    manifest?: Record<string, unknown>;
    orgId?: string;
    tags?: Record<string, string>;
  }>(existing.customDescriptorContent ?? null, {
    categories: [],
    icon: "",
    state: "active",
    appId: undefined,
    manifest: undefined,
    orgId: undefined,
    tags: undefined,
  });

  // The whole stored metadata object. The typed view above only names the
  // fields this mutation edits; every other key (invocation, origin,
  // governanceAttestation, gatewayPublication, citadelKind, createdBy, ...) is
  // carried forward unchanged by the merge below (CIT-607, CIT-583).
  const storedMeta = registryService.deserializeCustomMetadata<
    Record<string, unknown>
  >(existing.customDescriptorContent ?? null, {});

  // Tenancy reconciliation BEFORE any mutation (finding 1fcfd11e): compare the
  // caller's org against the EXISTING record's orgId via assertRowOrg (admin
  // bypass), unconditionally. assertRowOrg fails closed on a row WITHOUT an
  // orgId, so a non-admin cannot update an unowned record (and so cannot
  // claim it by having this function stamp their org onto it); only a
  // platform admin may touch one. A record whose orgId differs from the
  // caller's is rejected the same way.
  await assertRowOrg({ orgId: existingMeta.orgId }, event, "write");

  // Kind guard: apps and tools share the registry and its recordId namespace
  // with agents, so a caller must not be able to mutate a non-agent record
  // through the agent mutator. Checked after the org gate so a cross-org
  // caller learns nothing about the record's kind. Reported as not-found.
  if (resolveKind(existing) !== "agent") {
    throw new Error(`Agent config not found: ${input.agentId}`);
  }

  // CIT-767: a write by id follows the by-id read rule (CIT-738) for a DRAFT.
  // Only the creator or an admin may change another user's DRAFT; anyone else
  // gets the text of a missing record, so the record's existence does not leak
  // and nothing is written. A record that is not DRAFT keeps the CIT-640 role
  // gate below. Runs after the org gate and kind guard, before the role gate.
  // Every by-id agent mutator shares this helper (CIT-774).
  await assertMayWriteRecordById(
    event,
    {
      status: existing.status,
      orgId: existingMeta.orgId,
      createdBy:
        typeof storedMeta.createdBy === "string"
          ? storedMeta.createdBy
          : undefined,
      orgUnknown: existingMeta.orgId === undefined,
    },
    `Agent config not found: ${input.agentId}`,
  );

  // CIT-640 role gate, after the org gate and kind guard (so a cross-org
  // caller learns nothing) and before any trust-path or tag work. Deprecating
  // is terminal, and a write to a record that is not DRAFT demotes or ends it
  // (APPROVED and REJECTED fall back to DRAFT on a content write, and a state
  // equal to the current status still reaches updateResource), so both need
  // admin or architect, even when the call carries no content. A DRAFT is not
  // role-gated; the visibility rule above limits it to its creator or an admin.
  // A null or empty state means "no state change" (the same truthiness test
  // as desiredRegistryStatus below), so it never reaches toRegistryStatus.
  const isDeprecateRequest =
    !!input.state &&
    registryService.toRegistryStatus(input.state) ===
      RegistryRecordStatusValues.DEPRECATED;
  if (isDeprecateRequest) {
    assertMayChangeAgent(input.agentId, event, "deprecate");
  } else if (existing.status !== "DRAFT") {
    // Raw string, like the approval-invalidated check at the end of this
    // function, so a test that stubs the registry-service module without the
    // status enum still works. A record with no status fails closed.
    assertMayChangeAgent(input.agentId, event, "edit");
  }

  // CIT-042 tag-policy enforcement: validate tags ONLY when input.tags is
  // present (decision ad393b11). Update without tags → skip enforcement.
  if (input.tags !== undefined) {
    // Derive orgId for enforcement: prefer the existing record's orgId; fall
    // back to the caller's JWT org for legacy records.
    const enforcementOrg =
      typeof existingMeta.orgId === "string" && existingMeta.orgId.length > 0
        ? existingMeta.orgId
        : ((await extractOrgFromEvent(event)) ?? undefined);
    if (enforcementOrg) {
      await enforceTagPolicy({
        orgId: enforcementOrg,
        tags: normaliseTags(input.tags),
        action: "updateAgent",
        subjectId: input.agentId,
      });
    }
  }

  // Merge config. `input.config` is validated here (create/update write path);
  // `existing.description` (legacy free-text description) is intentionally
  // NOT re-validated — a state-only toggle with no input.config must not
  // start throwing on a pre-existing malformed legacy record.
  if (input.config !== undefined) {
    parseConfigOrThrow(input.config);
  }
  // The external id of an imported agent's cross-account role is never
  // persisted in the description, whether a client echoes it back or a legacy
  // record still carries it (the stored copy is read from customMetadata or
  // Secrets Manager instead).
  const newConfig = redactInvocationExternalIdFromConfig(
    input.config
      ? typeof input.config === "string"
        ? input.config
        : JSON.stringify(input.config)
      : existing.description,
  );

  // Parse the merged config to extract the agent's display name. Some legacy
  // records carry a free-text description rather than a JSON blob in the
  // description field — for those records we fall back to {} and reuse the
  // existing record's name. Never throw here: a state-only toggle (e.g. the
  // Activate / Deactivate button) has no input.config and must not blow up
  // on a malformed legacy description.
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
  const parsedNewConfigName = parsedNewConfig.name as string | undefined;
  if (isReservedWorkflowNodeId(parsedNewConfigName)) {
    throw new Error(
      `ValidationError: Agent name "${parsedNewConfigName}" is reserved and cannot be used: it collides with a top-level attribute of the workflow tracking record used during orchestration (${RESERVED_WORKFLOW_NODE_IDS.join(", ")}). Choose a different name.`,
    );
  }

  // Preserve the existing orgId verbatim. Never derive it from input (that
  // field is backend-owned) and never stamp the caller's org onto a record
  // that has none: the org gate above only lets an admin reach an unowned
  // record, and an admin's org must not become that record's tenant.
  const preservedOrgId = existingMeta.orgId;

  // CIT-847: the integrations a save declares go into the descriptor, which
  // registry-sync projects to the agents-table row and the brokers read. Each
  // id the save adds must belong to the RECORD's organisation (never the
  // config's, never the caller's); the check runs before any write or
  // attestation work. A config that does not mention the list leaves the stored
  // declaration alone, and so does a state-only update.
  const declaredIntegrations =
    input.config !== undefined
      ? readDeclaredIntegrations(input.config)
      : undefined;
  let declaredPatch: Record<string, unknown> = {};
  if (declaredIntegrations !== undefined) {
    await assertAddedIntegrationsAllowed({
      ids: declaredIntegrations,
      alreadyDeclared: storedDeclaredIntegrations(storedMeta),
      orgId: preservedOrgId,
      table: process.env.INTEGRATIONS_TABLE,
      docClient,
    });
    declaredPatch = declaredIntegrationsPatch(storedMeta, declaredIntegrations);
  }

  // CIT-851: a record whose descriptor holds the configuration keeps its human
  // description in the record's `description`; the form's config JSON never
  // goes there. A legacy record (no descriptor config) keeps the config blob.
  // An Activate without a config leaves the stored description as it is.
  const recordDescription =
    input.config !== undefined && descriptorHoldsConfig(storedMeta)
      ? humanDescriptionForSave({
          formConfig: input.config,
          existingDescription: existing.description,
          descriptor: storedMeta,
        })
      : newConfig;

  // Desired Registry status computed up-front: the lazy trust-path attestation
  // below only fires on the APPROVED (activation) transition, and the gate
  // further down consumes the same value.
  const desiredRegistryStatus = input.state
    ? registryService.toRegistryStatus(input.state)
    : undefined;

  // US-IMP lazy IAM trust-path attestation. On the APPROVED activation of an
  // IMPORTED (governanceAttestation present), still-'pending' record whose
  // invocation.roleArn is set, inspect that role's IAM trust path in-process
  // and — when it is clean — auto-attest so the activation gate passes in this
  // same request. Best-effort: any failure (unresolvable / cross-account role,
  // IAM denial) is logged and swallowed, leaving the attestation 'pending' so
  // the gate governs unchanged. Roleless-imported and non-imported records
  // never reach computeTrustPath, so their behaviour is byte-identical.
  const importView = registryService.deserializeCustomMetadata<{
    governanceAttestation?: GovernanceAttestationWithTrustPath;
    invocation?: AgentInvocationBlock;
    origin?: AgentOrigin;
    manifest?: Record<string, unknown>;
  }>(existing.customDescriptorContent ?? null, {
    governanceAttestation: undefined,
    invocation: undefined,
    origin: undefined,
    manifest: undefined,
  });
  // The operator's permission claims, compared with the role's real IAM
  // policies by computeTrustPath({ attestFromIam }).
  const manifestPermissionClaims = extractManifestPermissionClaims(
    importView.manifest,
  );

  let importAttestationToPersist:
    GovernanceAttestationWithTrustPath | undefined;
  let gateContentOverride: string | undefined;
  const existingAttestation = importView.governanceAttestation;
  const invocationRoleArn = importView.invocation?.roleArn;
  if (
    input.state &&
    desiredRegistryStatus === RegistryRecordStatusValues.APPROVED &&
    desiredRegistryStatus !== existing.status &&
    existingAttestation &&
    existingAttestation.status === "pending" &&
    typeof invocationRoleArn === "string" &&
    invocationRoleArn.length > 0
  ) {
    // Phase-2 cross-account awareness. When invocation.roleArn lives in a
    // DIFFERENT account than this deployment (ACCOUNT_ID), the same-account,
    // in-process computeTrustPath cannot introspect it — its GetRole runs in the
    // home account and would just fail. Detection is best-effort: when
    // ACCOUNT_ID is not configured (or the role ARN account is unparseable)
    // isCrossAccountRoleArn returns false and the same-account branch below runs
    // byte-identically to Phase-1, so same-account behaviour is unchanged.
    if (isCrossAccountRoleArn(invocationRoleArn, process.env.ACCOUNT_ID)) {
      // Phase-2 cross-account FULL introspection. When the operator supplied a
      // READ-ONLY analysisRoleArn in the TARGET account, assume it
      // (externalId-gated) to obtain a cross-account IAM client and run the SAME
      // trust-path check there — then behave exactly like the same-account
      // success path (auto-attest clean / pending+findings). With NO
      // analysisRoleArn, keep the original 276ea59 manual-attestation finding.
      // Either way the summary carries crossAccount:true. BEST-EFFORT: any
      // assume / introspection failure records a finding and leaves the
      // attestation 'pending' so the gate governs — activation is NEVER crashed,
      // and the temporary credentials never reach this scope (the helper
      // encapsulates them) so they cannot be logged.
      const analysisRoleArn = importView.invocation?.analysisRoleArn;
      // The analysis role is operator-supplied and IAM looks a role up by name
      // inside the account the client runs in. An analysis role in any other
      // account than the recorded invoke role's could answer for a same-named
      // decoy, so refuse before assuming it.
      const invokeAccountId = accountIdFromArn(invocationRoleArn);
      const analysisAccountId = accountIdFromArn(analysisRoleArn);
      if (
        typeof analysisRoleArn === "string" &&
        analysisRoleArn.length > 0 &&
        analysisAccountId !== invokeAccountId
      ) {
        console.warn(
          `agent-config-resolver: analysis role account differs from the invoke role account for ${input.agentId}; refusing the trust-path attestation`,
        );
        const summary: TrustPathAttestationSummary = {
          checkedAt: new Date().toISOString(),
          clean: false,
          crossAccount: true,
          roleArnCompared: invocationRoleArn,
          findings: [
            `analysis-account-mismatch: analysis role account ${analysisAccountId ?? "<unparseable>"} differs from invoke role account ${invokeAccountId ?? "<unparseable>"}; manual attestation required`,
          ],
        };
        importAttestationToPersist = {
          ...existingAttestation,
          trustPath: summary,
        };
      } else if (
        typeof analysisRoleArn === "string" &&
        analysisRoleArn.length > 0
      ) {
        try {
          // The organisation's minted external id; a record imported before
          // that keeps its stored id (Secrets Manager first, inline second)
          // until the legacy cutoff.
          const analysisInvocation = importView.invocation
            ? await hydrateInvocationExternalId(
                importView.invocation,
                existingMeta.orgId,
                "import-attest",
              )
            : undefined;
          // CIT-573: the analysis role's own trust policy is checked with the
          // credentials the assume returned, before they read the invoke role.
          const crossAccountIamClient = await assumeInspectedAnalysisClient(
            { hop: "import-attest", org: existingMeta.orgId },
            analysisRoleArn,
            analysisInvocation?.externalId,
          );
          const tp = await computeTrustPath(invocationRoleArn, {
            iamClient: crossAccountIamClient,
            bindRoleArn: true,
            attestFromIam: { claims: manifestPermissionClaims },
          });
          importAttestationToPersist = await buildTrustPathAttestation({
            agentId: input.agentId,
            existing: existingAttestation,
            tp,
            crossAccount: true,
            recordedRoleArn: invocationRoleArn,
          });
        } catch (err) {
          // Best-effort: never log credentials (none reach this scope — the
          // helper owns the STS temp creds). Record a finding and leave
          // 'pending' for the gate / manual attestation.
          console.error(
            `agent-config-resolver: cross-account analysis-role trust-path for ` +
              `${input.agentId} failed (best-effort, leaving 'pending'):`,
            err instanceof Error ? err.message : String(err),
          );
          const summary: TrustPathAttestationSummary = {
            checkedAt: new Date().toISOString(),
            clean: false,
            crossAccount: true,
            roleArnCompared: invocationRoleArn,
            findings: [
              "cross-account analysis-role assume failed; manual attestation required",
            ],
          };
          importAttestationToPersist = {
            ...existingAttestation,
            trustPath: summary,
          };
        }
      } else {
        const summary: TrustPathAttestationSummary = {
          checkedAt: new Date().toISOString(),
          clean: false,
          crossAccount: true,
          roleArnCompared: invocationRoleArn,
          findings: [
            "cross-account-role: automated trust-path unavailable; manual attestation required",
          ],
        };
        importAttestationToPersist = {
          ...existingAttestation,
          trustPath: summary,
        };
      }
    } else {
      try {
        const tp = await computeTrustPath(invocationRoleArn, {
          bindRoleArn: true,
          attestFromIam: { claims: manifestPermissionClaims },
        });
        importAttestationToPersist = await buildTrustPathAttestation({
          agentId: input.agentId,
          existing: existingAttestation,
          tp,
          crossAccount: false,
          recordedRoleArn: invocationRoleArn,
        });
      } catch (err) {
        // Best-effort: leave the attestation 'pending' and let the gate govern.
        console.error(
          `agent-config-resolver: trust-path attestation for ${input.agentId} failed ` +
            `(best-effort, leaving 'pending'):`,
          err,
        );
      }
    }
  }

  // Merge custom metadata: start from the stored record and overlay only the
  // fields this mutation edits, so keys the update does not own survive
  // (CIT-607). The refreshed governanceAttestation is folded in only when the
  // trust-path attestation actually ran.
  const baseMeta = {
    categories:
      input.categories !== undefined
        ? input.categories
        : existingMeta.categories,
    icon: input.icon !== undefined ? input.icon : existingMeta.icon,
    state: input.state || existingMeta.state,
    appId: input.appId !== undefined ? input.appId : existingMeta.appId,
    manifest: existingMeta.manifest,
    orgId: preservedOrgId,
    tags:
      input.tags !== undefined ? normaliseTags(input.tags) : existingMeta.tags,
  };
  const updatedMeta = registryService.serializeCustomMetadata({
    ...storedMeta,
    ...baseMeta,
    ...declaredPatch,
    ...(importAttestationToPersist
      ? { governanceAttestation: importAttestationToPersist }
      : {}),
  } as unknown as AgentCustomMetadata);
  if (importAttestationToPersist) {
    // The gate reads attestation status from this content; hand it the freshly
    // attested view so a same-request auto-attest lets activation proceed.
    gateContentOverride = updatedMeta;
  }

  // Status transition BEFORE metadata write (finding adde5b79 ordering
  // requirement): if the transition below fails, updateResource (metadata)
  // never runs, so a failed activation leaves no partial metadata drift.
  // Gate on the actual Registry status, not the metadata — customMetadata.state
  // can drift out of sync with record.status (e.g. when deserialize falls back
  // to its 'active' default for records missing the field). The user-facing
  // state is derived from record.status via toInternalState, so that's what
  // must change for the toggle to actually take effect.
  if (
    input.state &&
    desiredRegistryStatus &&
    desiredRegistryStatus !== existing.status
  ) {
    // Governance activation gate (US-IMP): runs ONLY on the APPROVED transition
    // for an imported, unattested record. A no-op for every other record and
    // transition, so all non-activation / non-imported update paths are
    // unchanged. In strict mode it throws here, BEFORE any status write.
    // When the lazy trust-path auto-attested above, gateContentOverride carries
    // the attested metadata so this gate sees 'attested' and is a no-op.
    if (desiredRegistryStatus === RegistryRecordStatusValues.APPROVED) {
      await enforceImportActivationGate(
        registryService,
        input.agentId,
        gateContentOverride ?? existing.customDescriptorContent ?? undefined,
        preservedOrgId,
      );
    }

    // Activation (-> APPROVED) must go through SubmitRegistryRecordForApproval,
    // never a direct UpdateRegistryRecordStatus(APPROVED) — the AWS registry
    // rejects DRAFT -> APPROVED (finding adde5b79). DRAFT submits directly.
    // Decision 3d5843e9 (finding 462c17ad): a REJECTED record can no longer
    // be resubmitted via the removed REJECTED -> DRAFT step added in #182 —
    // UpdateRegistryRecordStatus rejects DRAFT as a target outright, so that
    // step always failed at the registry call. Fail closed with a structured
    // error instead. APPROVED is already active and is a no-op handled by
    // the outer `desiredRegistryStatus !== existing.status` guard above.
    // Every other transition (e.g. -> DEPRECATED) is unaffected and keeps
    // using updateResourceStatus directly.
    if (desiredRegistryStatus === RegistryRecordStatusValues.APPROVED) {
      if (existing.status === RegistryRecordStatusValues.REJECTED) {
        throw new Error(
          "ValidationError: Rejected records cannot be resubmitted; create a new record",
        );
      }
      await registryService.submitForApproval(input.agentId);
    } else {
      // Route through the validated-transition gate: pass existing.status as
      // currentStatus so registry-service.updateResourceStatus enforces
      // REGISTRY_TRANSITIONS (decision 3d5843e9) instead of silently
      // coercing an unvalidated transition. The only non-APPROVED target
      // reachable here is DEPRECATED (deprecate intent, state:"maintenance"
      // — see toRegistryStatus); 'inactive' is rejected above before this
      // block is ever reached.
      await registryService.updateResourceStatus(
        "agent",
        input.agentId,
        desiredRegistryStatus,
        undefined,
        existing.status,
      );
    }

    // Status transition succeeded — now write metadata, then re-fetch so the
    // returned state reflects the post-transition record.
    //
    // Exception: after submitForApproval (APPROVED path) with NO content fields
    // in the input AND no governance attestation to persist, skip the
    // UpdateRegistryRecord. The registry treats any content write as an edit
    // and demotes PENDING_APPROVAL → DRAFT, defeating the submit. Non-submit
    // transitions (e.g. DEPRECATED via updateResourceStatus) are safe because
    // those statuses are not demoted by a content write.
    const wasSubmit =
      desiredRegistryStatus === RegistryRecordStatusValues.APPROVED;
    const hasContentFields =
      input.config !== undefined ||
      input.categories !== undefined ||
      input.icon !== undefined ||
      input.appId !== undefined ||
      input.tags !== undefined;
    const hasPendingAttestation = importAttestationToPersist !== undefined;

    if (!wasSubmit || hasContentFields || hasPendingAttestation) {
      const record = await registryService.updateResource(
        "agent",
        input.agentId,
        {
          name: (parsedNewConfig.name as string | undefined) || existing.name,
          description: recordDescription,
          customMetadata: updatedMeta,
        },
      );
      const refreshed = await registryService.getResource(
        "agent",
        input.agentId,
      );
      return registryService.mapToAgentConfig(refreshed ?? record);
    }

    // Submit-only (no content, no attestation): re-fetch the post-submit
    // record directly.
    const refreshed = await registryService.getResource("agent", input.agentId);
    return registryService.mapToAgentConfig(refreshed ?? existing);
  }

  const record = await registryService.updateResource("agent", input.agentId, {
    name: (parsedNewConfig.name as string | undefined) || existing.name,
    description: recordDescription,
    customMetadata: updatedMeta,
  });

  // updateResource now returns the settled status (decision b9910580): GA
  // demotes APPROVED/REJECTED -> DRAFT on any content edit. Surface this
  // loss via a log line rather than hiding it or auto-resubmitting — the
  // GraphQL AgentConfig type has no message/warnings field to carry it, so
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
        agentId: input.agentId,
        from: existing.status,
        to: record.status,
      }),
    );
  }

  return registryService.mapToAgentConfig(record);
}

/**
 * Role check shared by both delete paths and the destructive update cases:
 * admin, or the architect role (decision 31ee5b5d, CIT-640). Callers run it
 * after the org gate so a cross-org caller never learns whether they merely
 * lack the role. It reads the token's groups directly and is not staged by
 * the role-gate mode.
 */
function assertMayChangeAgent(
  agentId: string,
  event: OrgScopedEvent | undefined,
  action: "delete" | "deprecate" | "edit",
): void {
  if (
    !isAdminFromEvent(event) &&
    !hasRoleFromEvent(event, REQUIRED_WRITE_ROLE)
  ) {
    throw new Error(
      `Access denied: requires ${REQUIRED_WRITE_ROLE} role to ${action} agent ${agentId}`,
    );
  }
}

/** True when the record's descriptor says it is published to the gateway. */
function isGatewayPublished(record: {
  customDescriptorContent?: string | null;
}): boolean {
  if (!record.customDescriptorContent) return false;
  try {
    const parsed: unknown = JSON.parse(record.customDescriptorContent);
    const publication =
      parsed && typeof parsed === "object"
        ? (parsed as { gatewayPublication?: { status?: unknown } })
            .gatewayPublication
        : undefined;
    return publication?.status === "published";
  } catch {
    // intentional-empty-catch: an unreadable descriptor carries no
    // publication; the kind guard has already accepted the record.
    return false;
  }
}

let importRolePolicyManager: PolicyManager | undefined;

/** One PolicyManager per Lambda container, built on first use. */
function getImportRolePolicyManager(): PolicyManager {
  importRolePolicyManager ??= new PolicyManager();
  return importRolePolicyManager;
}

/**
 * Registry-backed delete: deletes the resource from the Registry.
 * Returns success/failure object matching the existing shape.
 *
 * Fetch-then-verify, fail-closed (finding 1fcfd11e): loads the target record
 * and reconciles its `customMetadata.orgId` against the caller's org via
 * `assertRowOrg` (admin bypass) BEFORE any delete — mirrors
 * `assertAgentCodeAccess` in agent-code-resolver.ts. Additionally requires
 * `isAdminFromEvent || hasRoleFromEvent(event, REQUIRED_WRITE_ROLE)` (decision
 * 31ee5b5d), checked only after the org gate passes so a cross-org caller
 * never learns whether they merely lack the role. A record not found in the
 * Registry is treated as a normal delete failure (no gate to run).
 *
 * Refusals, each returned as `{success:false, message}` with nothing deleted:
 *   - an imported agent still published to the gateway (unpublish first);
 *   - an app binding or workflow node still references the agent. The
 *     message lists the referrers. Nothing is unbound automatically, since
 *     removing a binding is a content edit that demotes an approved app;
 *   - the references cannot be checked in full (fail closed);
 *   - the audit row cannot be written (fail closed).
 *
 * Order once the guards pass: audit row (agent-delete scope), Registry
 * delete, then removal of the agents-table projection row. The projection
 * delete is idempotent; a failure there is reported in the message, not
 * thrown, because the Registry record is already gone.
 */
export async function deleteAgentConfigRegistry(
  agentId: string,
  event?: OrgScopedEvent,
): Promise<{ success: boolean; message?: string }> {
  const registryService = getRegistryService();
  try {
    const existing = await registryService.getResource("agent", agentId);
    if (!existing) {
      return {
        success: false,
        message: `Failed to delete agent config: Agent config not found: ${agentId}`,
      };
    }

    const mapped = registryService.mapToAgentConfig(existing);
    await assertRowOrg(mapped, event, "write");

    // Kind guard (after the org gate): apps and tools share the registry's
    // recordId namespace, so the agent mutator must not delete them.
    if (resolveKind(existing) !== "agent") {
      throw new Error(`Agent config not found: ${agentId}`);
    }

    // CIT-774: a DRAFT may be deleted only by its creator or an admin (the
    // by-id read rule); anyone else gets the not-found text, and no audit row
    // or delete follows.
    await assertMayWriteRecordById(
      event,
      {
        status: mapped.registryStatus ?? undefined,
        orgId: mapped.orgId,
        createdBy: mapped.createdBy,
        orgUnknown: mapped.orgUnknown,
      },
      `Agent config not found: ${agentId}`,
    );

    assertMayChangeAgent(agentId, event, "delete");

    if (isGatewayPublished(existing)) {
      return {
        success: false,
        message: `Cannot delete agent ${agentId}: it is published to the AgentCore Gateway. Unpublish it from the gateway first.`,
      };
    }

    let referrers;
    try {
      referrers = await findAgentReferrers({
        agentId,
        agentName: existing.name || undefined,
        orgId: mapped.orgId,
        docClient,
        getAppRecord: (appId) => registryService.getResource("agent", appId),
      });
    } catch (err) {
      if (!(err instanceof AgentReferrerLookupError)) throw err;
      console.error("deleteAgentConfigRegistry: reference lookup failed", err);
      return {
        success: false,
        message: `Cannot delete agent ${agentId}: references to it could not be checked (${err.message}). Nothing was deleted.`,
      };
    }
    if (referrers.length > 0) {
      return {
        success: false,
        message: `Cannot delete agent ${agentId}: it is still used by ${describeReferrers(referrers)}. Remove those references first; nothing was deleted.`,
      };
    }

    // The audit row is written BEFORE the first destructive write and is
    // fail-closed: a ledger failure aborts with nothing deleted. A record
    // with no org of its own is filed under the caller's org.
    const auditOrgId =
      (typeof mapped.orgId === "string" && mapped.orgId) ||
      (await extractOrgFromEvent(event)) ||
      "";
    try {
      await recordDeleteAudit({
        kind: "agent",
        recordId: agentId,
        orgId: auditOrgId,
        actor: {
          sub: extractUserIdFromEvent(event),
          role: isAdminFromEvent(event) ? "admin" : REQUIRED_WRITE_ROLE,
        },
        cascade: { appReferrers: 0, workflowReferrers: 0 },
        reason: `prior registry status ${existing.status}`,
      });
    } catch (err) {
      if (!(err instanceof LedgerWriteError)) throw err;
      console.error("deleteAgentConfigRegistry: audit row failed", err);
      return {
        success: false,
        message: `Cannot delete agent ${agentId}: the audit record could not be written (${err.message}). Nothing was deleted.`,
      };
    }

    // CIT-218: the invoke role of a platform-account import goes with the
    // record, so no role outlives the agent it was minted for. A failure keeps
    // the record (the delete can be retried); a role that is already gone is
    // success.
    const storedInvocation = registryService.deserializeCustomMetadata<{
      invocation?: { protocol?: string };
    }>(existing.customDescriptorContent ?? null, {}).invocation;
    if (isImportInvokeProtocol(storedInvocation?.protocol)) {
      try {
        await removeImportInvokeRole(getImportRolePolicyManager(), agentId);
      } catch (err) {
        console.error(
          "deleteAgentConfigRegistry: invoke role delete failed",
          err,
        );
        return {
          success: false,
          message: `Cannot delete agent ${agentId}: its invoke role could not be removed. The agent was not deleted; retry the delete.`,
        };
      }
    }

    await registryService.deleteResource("agent", agentId);

    // The Registry record is gone. Remove the agents-table projection row
    // explicitly instead of waiting for a DELETED sync event.
    let projectionNote = "";
    try {
      await docClient.send(
        new DeleteCommand({ TableName: AGENT_CONFIG_TABLE, Key: { agentId } }),
      );
    } catch (err) {
      console.error(
        "deleteAgentConfigRegistry: projection row delete failed",
        err,
      );
      projectionNote = ` The agents-table row could not be removed (${err instanceof Error ? err.message : String(err)}); it is stale and can be deleted by hand.`;
    }
    return {
      success: true,
      message: `Agent config ${agentId} deleted successfully.${projectionNote}`,
    };
  } catch (error) {
    console.error("Error deleting agent config from Registry:", error);
    return {
      success: false,
      message: `Failed to delete agent config: ${error}`,
    };
  }
}

/**
 * Registry-backed manifest publish: validates the manifest, fetches the
 * existing record, updates custom metadata with the new manifest, and
 * calls updateResource. Returns the mapped AgentConfig.
 *
 * Fetch-then-verify, fail-closed (finding 1fcfd11e): the existing record is
 * reconciled against the caller's org via `assertRowOrg` (admin bypass)
 * BEFORE any mutation — mirrors `assertAgentCodeAccess` in
 * agent-code-resolver.ts. Additionally requires `isAdminFromEvent ||
 * hasRoleFromEvent(event, REQUIRED_WRITE_ROLE)` (decision 31ee5b5d), checked
 * only after the org gate passes.
 */
export async function publishAgentManifestRegistry(
  agentId: string,
  manifestStr: string,
  event?: OrgScopedEvent,
): Promise<AgentConfig> {
  // Parse the AWSJSON manifest string
  let manifest: RawAgentManifest;
  try {
    manifest = JSON.parse(manifestStr);
  } catch {
    throw new Error("Invalid manifest JSON: unable to parse");
  }

  // Validate required fields
  const validation = validateManifest(manifest);
  if (!validation.valid) {
    throw new Error(
      `Manifest validation failed: ${validation.errors.join("; ")}`,
    );
  }

  // CIT-854 (Continuum 01a281077d42): strip server-reserved manifest keys
  // (orgId, access, createdBy, status, decidedBy) from the caller-submitted
  // manifest before it is stored. This manifest is read back by the app
  // mutators (updateApp, grantAppAccess, the API-key handlers) through the
  // same registry recordId/kind space; an unstripped `orgId` or `access`
  // entry here becomes a forged tenant boundary or an unearned app-owner
  // grant once that record is later read as an app.
  manifest = stripReservedManifestKeys(manifest) as unknown as RawAgentManifest;

  const registryService = getRegistryService();

  // Verify agent exists in Registry
  const existing = await registryService.getResource("agent", agentId);
  if (!existing) {
    throw new Error(`Agent config not found: ${agentId}`);
  }

  // Tenancy + role gate BEFORE any mutation (finding 1fcfd11e).
  const mapped = registryService.mapToAgentConfig(existing);
  await assertRowOrg(mapped, event, "write");

  // Kind guard (after the org gate): apps and tools share the registry's
  // recordId namespace, so the agent mutator must not rewrite their manifest.
  if (resolveKind(existing) !== "agent") {
    throw new Error(`Agent config not found: ${agentId}`);
  }

  // CIT-774: a DRAFT may be changed only by its creator or an admin (the
  // by-id read rule); anyone else gets the not-found text. Runs before the
  // role gate, as in updateAgentConfigRegistry (CIT-767).
  await assertMayWriteRecordById(
    event,
    {
      status: mapped.registryStatus ?? undefined,
      orgId: mapped.orgId,
      createdBy: mapped.createdBy,
      orgUnknown: mapped.orgUnknown,
    },
    `Agent config not found: ${agentId}`,
  );

  if (
    !isAdminFromEvent(event) &&
    !hasRoleFromEvent(event, REQUIRED_WRITE_ROLE)
  ) {
    throw new Error(
      `Access denied: requires ${REQUIRED_WRITE_ROLE} role to publish manifest for agent ${agentId}`,
    );
  }

  // Deserialize existing custom metadata and merge in the new manifest
  const existingMeta = registryService.deserializeCustomMetadata<{
    categories: string[];
    icon: string;
    state: string;
    appId?: string;
    manifest?: Record<string, unknown>;
    orgId?: string;
    tags?: Record<string, string>;
  }>(existing.customDescriptorContent ?? null, {
    categories: [],
    icon: "",
    state: "active",
    appId: undefined,
    manifest: undefined,
    orgId: undefined,
    tags: undefined,
  });

  const updatedMeta = registryService.serializeCustomMetadata({
    ...existingMeta,
    manifest,
  } as AgentCustomMetadata);

  const record = await registryService.updateResource("agent", agentId, {
    name: existing.name,
    description: existing.description,
    customMetadata: updatedMeta,
  });

  return registryService.mapToAgentConfig(record);
}

/**
 * Admin-only pending-approvals queue. Global admin model — no org filtering
 * (finding 59e5a79c: pending-approval visibility is intentionally
 * cross-org for platform administrators).
 */
export async function listPendingApprovalsHandler(
  event: AgentConfigResolverEvent,
): Promise<{ items: unknown[]; nextToken?: string }> {
  if (!isAdminFromEvent(event)) {
    throw new Error("Unauthorized: admin role required");
  }
  const registryService = getRegistryService();
  const opts: ListPendingApprovalsOptions = {};
  if (event.arguments.limit != null) {
    opts.limit = event.arguments.limit as number;
  }
  if (event.arguments.nextToken != null) {
    opts.nextToken = event.arguments.nextToken as string;
  }
  const result = await registryService.listPendingApprovals(opts);
  return { items: result.items, nextToken: result.nextToken };
}

/**
 * Searches for agent configs via Registry semantic search.
 * Returns results mapped to the AgentConfig GraphQL type, filtered to the
 * caller's organization (admin sees all) — exactly as
 * `listAgentConfigsRegistry` filters results (finding 1fcfd11e: this search
 * path previously returned unfiltered cross-org results). A non-admin caller
 * with no resolvable org gets an empty list and the search is skipped
 * entirely, mirroring `listAgentConfigsRegistry`'s no-org short-circuit.
 */
export async function searchAgentConfigsRegistry(
  query: string,
  event?: OrgScopedEvent,
): Promise<AgentConfig[]> {
  const callerOrgId =
    event !== undefined ? await extractOrgFromEvent(event) : null;
  const admin = event !== undefined ? isAdminFromEvent(event) : false;

  if (!admin && !callerOrgId) {
    console.warn(
      "searchAgentConfigsRegistry: no caller orgId and not admin; returning empty list",
    );
    return [];
  }

  const viewer =
    event !== undefined
      ? await viewerFromEvent(event)
      : { isAdmin: false, roles: [], orgId: null, userId: null };

  const registryService = getRegistryService();
  const records = await registryService.searchResources("agent", query);
  const configs = records.map((record) =>
    registryService.mapToAgentConfig(record),
  );
  const visible = configs.filter((a) => {
    if (!admin && !callerMayConsiderOrg(a.orgId, a.orgUnknown, callerOrgId))
      return false;
    return isRecordVisible(viewer, {
      status: a.registryStatus ?? undefined,
      orgId: a.orgId,
      createdBy: a.createdBy,
    });
  });
  auditCrossOrg(
    event,
    "agent-config-resolver#searchAgentConfigsRegistry",
    "read",
    () => visible.map((c) => c.orgId),
  );
  return visible;
}

/** Per-agent error class for the activation result. */
export type ActivationErrorClass =
  "throttled" | "refused" | "not_found" | "rejected" | "unknown";

/** Per-agent failure detail in a bulk activation. */
export interface ActivationFailure {
  name: string;
  errorClass: ActivationErrorClass;
  message: string;
}

/** Result of a bulk activation, grouped by per-agent outcome. */
export interface ActivateAgentsResult {
  activated: string[];
  failed: string[];
  alreadyActive: string[];
  /**
   * Agents whose submit succeeded but the record landed in PENDING_APPROVAL
   * (manual review mode). The UI should tell the user to approve them on
   * the Approvals page, then come back and activate again.
   */
  submitted?: string[];
  /**
   * Per-agent error details (parallel to `failed`). Present only when the
   * caller processes agents sequentially with error classification.
   */
  failureDetails?: ActivationFailure[];
  /**
   * True when the operation was aborted because the agent list was
   * incomplete due to registry throttling. The UI should show a "retry"
   * message rather than "failed".
   */
  throttled?: boolean;
}

/**
 * Parses a Registry record's customDescriptorContent JSON and returns its
 * `sourceProjectId` when present. Malformed/missing metadata yields
 * `undefined` rather than throwing — a single bad record must not abort the
 * whole bulk operation.
 */
function _extractSourceProjectId(
  customDescriptorContent: string | undefined,
): string | undefined {
  if (!customDescriptorContent) return undefined;
  try {
    const parsed = JSON.parse(customDescriptorContent);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.sourceProjectId === "string"
    ) {
      return parsed.sourceProjectId;
    }
  } catch {
    // Malformed metadata — treat as "no project" and skip.
  }
  return undefined;
}

/**
 * Finds Registry agent records fabricated for a project by querying the
 * DDB GSI `sourceProjectId-index` on AgentConfigTable, then fetching the
 * full Registry record for each hit. Replaces the previous approach of
 * listing ALL 243+ registry records via listResourcesChecked.
 *
 * The GSI is populated by the existing cache writer (registry-sync.ts:528)
 * on every EventBridge event. Pre-existing rows are backfilled via
 * `reconcile-legacy-rows.ts --backfill-source-project-id`.
 *
 * Individual getResource failures are dropped (logged) rather than
 * propagated — the GSI already gave us the authoritative list, so a
 * single failed GET is a missing detail, not a partial list.
 */
export async function findProjectAgentRecords(
  projectId: string,
  orgId?: string,
  adminWrite?: { event: unknown; site: string },
): Promise<RegistryRecord[]> {
  const registryService = getRegistryService();

  // ── Step 1: Query the DDB GSI for cache rows belonging to this project ──
  const gsiItems: Record<string, unknown>[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const resp = await docClient.send(
      new QueryCommand({
        TableName: AGENT_CONFIG_TABLE,
        IndexName: "sourceProjectId-index",
        KeyConditionExpression: "sourceProjectId = :pid",
        ExpressionAttributeValues: { ":pid": projectId },
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }),
    );
    if (resp.Items) gsiItems.push(...resp.Items);
    exclusiveStartKey = resp.LastEvaluatedKey as
      Record<string, unknown> | undefined;
  } while (exclusiveStartKey);

  // ── Step 2: Filter by orgId at the GSI level (cheap, avoids registry calls) ──
  // PR-3: the prior check `rowOrg !== "" && rowOrg !== "All Organizations"`
  // was the same fail-open escape removed elsewhere in this file — a blank
  // or absent orgId row passed through to any caller. Route through the
  // shared fail-closed helper instead, and stop hard-coding the ALL_ORGS
  // literal.
  let candidates = gsiItems.filter((item) => {
    if (!item.registryRecordId) return false;
    if (orgId !== undefined) {
      const rowOrgId = typeof item.orgId === "string" ? item.orgId : undefined;
      const rowOrgUnknown = typeof item.orgId === "string" ? undefined : true;
      if (!callerMayConsiderOrg(rowOrgId, rowOrgUnknown, orgId)) {
        return false;
      }
    }
    return true;
  });

  // A platform admin is not filtered by organisation, but its write is
  // confined to its own organisation (CIT-657 PR 6), staged by the role-gate
  // mode: strict drops the records of other organisations, shadow and
  // permissive keep them and record a would-block. A record without an
  // organisation is not another organisation's.
  if (adminWrite) {
    const callerOrg = callerOrgClaim(adminWrite.event);
    const isForeign = (item: Record<string, unknown>): boolean =>
      foreignOrgs(callerOrg, item.orgId).length > 0;
    const foreign = candidates.filter(isForeign);
    if (
      foreign.length > 0 &&
      (await adminWriteRefused(
        adminWrite.event,
        adminWrite.site,
        foreign.map((item) => item.orgId),
      ))
    ) {
      candidates = candidates.filter((item) => !isForeign(item));
    }
  }

  // ── Step 3: Targeted getResource for each candidate's full record ────────
  // Kind gate: the GSI has no record-kind filter, and getResource('agent', id)
  // returns BOTH agent and app kinds. We must keep only records whose resolved
  // kind is exactly 'agent' — reusing resolveKind (same inference used by
  // getAgentConfigRegistry and listAgentConfigsRegistry). Non-agent records
  // (apps, tools) are dropped with structured logging so the caller never
  // accidentally submits an app for approval (regression from #534).
  const records: RegistryRecord[] = [];
  const droppedByKind: Record<string, number> = {};
  let getResourceCalls = 0;
  for (const item of candidates) {
    const recordId = item.registryRecordId as string;
    try {
      getResourceCalls++;
      const full = await registryService.getResource("agent", recordId);
      if (full) {
        const kind = resolveKind(full);
        if (kind === "agent") {
          records.push(full);
        } else {
          droppedByKind[kind] = (droppedByKind[kind] ?? 0) + 1;
        }
      }
    } catch (err) {
      // Drop individual failures (same resilience as the old N+1 path).
      // Throttle errors are NOT propagated — the GSI already gave us the
      // authoritative list, so a single failed GET is a missing detail,
      // not a partial list.
      const errorClass =
        err instanceof Error ? err.constructor.name : "unknown";
      console.warn(
        `[findProjectAgentRecords] getResource failed for ${recordId} [${errorClass}]: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  console.log(
    JSON.stringify({
      op: "findProjectAgentRecords",
      projectId,
      gsiHits: gsiItems.length,
      afterOrgFilter: candidates.length,
      registryGetCalls: getResourceCalls,
      returned: records.length,
      droppedByKind,
    }),
  );

  return records;
}

/**
 * Activates every fabricated agent belonging to a project in one operation.
 *
 * Fabricated agents carry their originating `sourceProjectId` inside the
 * Registry record's customDescriptorContent JSON. We query the DDB GSI
 * `sourceProjectId-index` on AgentConfigTable for cache rows matching
 * `projectId`, then issue targeted GetRegistryRecord calls for the full
 * record of each. This replaces the previous full-registry enumeration
 * (243+ records) with ~6 targeted lookups.
 *
 * LIVE INCIDENT 2026-11-10: agents are now processed SEQUENTIALLY with a
 * 250 ms inter-call delay (matching the pace used by scripts) to avoid
 * triggering registry rate limits. Per-agent failures are classified by
 * error class (throttled / refused / not_found / rejected / unknown) so
 * the UI can show "retry" for throttled agents instead of "failed".
 *
 * The RegistryThrottledError catch is retained defensively. The GSI-based
 * findProjectAgentRecords no longer throws it, but the catch ensures safe
 * behaviour if a future change reintroduces the condition.
 */
export async function activateProjectAgents(
  projectId: string,
  orgId?: string,
  adminWrite?: { event: unknown; site: string },
): Promise<ActivateAgentsResult> {
  const registryService = getRegistryService();
  const result: ActivateAgentsResult = {
    activated: [],
    failed: [],
    alreadyActive: [],
    submitted: [],
    failureDetails: [],
  };

  let records: RegistryRecord[];
  try {
    records = await findProjectAgentRecords(projectId, orgId, adminWrite);
  } catch (err) {
    if (err instanceof RegistryThrottledError) {
      return {
        ...result,
        throttled: true,
      };
    }
    throw err;
  }

  if (records.length === 0) {
    throw new Error(
      `ValidationError: No agents found for project ${projectId}`,
    );
  }

  /** Inter-agent delay to stay below registry rate limits (250 ms). */
  const INTER_CALL_DELAY_MS = 250;

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const name = record.name || record.recordId;

    if (record.status === RegistryRecordStatusValues.APPROVED) {
      result.alreadyActive.push(name);
      continue;
    }

    // Inter-call delay between mutation calls (skip before the first).
    if (i > 0) {
      await new Promise<void>((resolve) =>
        setTimeout(resolve, INTER_CALL_DELAY_MS),
      );
    }

    try {
      // Governance activation gate (US-IMP): strict-blocks imported, unattested
      // agents BEFORE the status write. The throw is caught below so a blocked
      // agent lands in `failed` without aborting activation of the rest of the
      // batch; shadow/permissive emits telemetry and proceeds as before.
      const recordMeta = registryService.deserializeCustomMetadata<{
        orgId?: string;
      }>(record.customDescriptorContent ?? null, { orgId: undefined });
      await enforceImportActivationGate(
        registryService,
        record.recordId,
        record.customDescriptorContent ?? undefined,
        recordMeta.orgId ?? undefined,
      );
      // Activation must go through SubmitRegistryRecordForApproval, never a
      // direct UpdateRegistryRecordStatus(APPROVED) — the AWS registry
      // rejects DRAFT -> APPROVED (finding adde5b79). Decision 3d5843e9
      // (finding 462c17ad): the REJECTED -> DRAFT resubmit step added in
      // #182 is removed — UpdateRegistryRecordStatus rejects DRAFT as a
      // target outright, so that step always failed at the registry call.
      // Fail this record into `failed` with a structured, actionable reason
      // instead of attempting the doomed resubmit.
      if (record.status === RegistryRecordStatusValues.REJECTED) {
        throw new Error(
          "ValidationError: Rejected records cannot be resubmitted; create a new record",
        );
      }
      const refreshed = await registryService.submitForApproval(
        record.recordId,
      );
      // Route based on the post-submit status: auto-approved -> activated,
      // manual review -> submitted (new list for the intake to distinguish).
      if (refreshed?.status === RegistryRecordStatusValues.PENDING_APPROVAL) {
        result.submitted!.push(name);
      } else {
        result.activated.push(name);
      }
    } catch (err) {
      const errorClass = classifyActivationError(err);
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `Failed to activate agent "${name}" [${errorClass}]: ${message}`,
      );
      result.failed.push(name);
      result.failureDetails!.push({ name, errorClass, message });
    }
  }

  return result;
}

/**
 * Classifies an activation error into a UI-friendly error class.
 * 'throttled' signals the UI to show "retry" rather than "failed".
 */
function classifyActivationError(err: unknown): ActivationErrorClass {
  if (RegistryService.isThrottlingError(err)) {
    return "throttled";
  }
  const name = (err as { name?: string })?.name ?? "";
  const message = err instanceof Error ? err.message : String(err);
  const statusCode = (err as { $metadata?: { httpStatusCode?: number } })
    ?.$metadata?.httpStatusCode;

  if (name === "ResourceNotFoundException" || statusCode === 404) {
    return "not_found";
  }
  if (message.includes("Rejected records")) {
    return "rejected";
  }
  if (
    name === "AccessDeniedException" ||
    name === "UnauthorizedClientException" ||
    message.includes("governance") ||
    message.includes("attestation")
  ) {
    return "refused";
  }
  return "unknown";
}

/**
 * Safely convert a DynamoDB item's `config` value to a JSON string suitable
 * for the GraphQL AWSJSON scalar.  Handles:
 *  - string values (already serialised) — returned as-is
 *  - object/array values — JSON.stringify'd
 *  - null / undefined / missing — returns "{}" and warns once per item
 */
function toAwsJsonConfig(value: unknown, agentId?: string): string {
  if (typeof value === "string") return value;
  if (value != null && typeof value === "object") return JSON.stringify(value);
  console.warn(
    `toAwsJsonConfig: missing or null config for agent "${agentId ?? "unknown"}", defaulting to "{}"`,
  );
  return "{}";
}

/**
 * True for the thin pointer row the seeder writes alongside a canonical
 * recordId-keyed agent row. The pointer is keyed by the agent slug and carries
 * `_canonicalRecordId` and/or `registryRecordId` but no config/name of its
 * own, so listing it shows the same agent twice. Matches when the row has a
 * `_canonicalRecordId`, or has a `registryRecordId` and no config.
 * Read-side only: pointer rows are never deleted or rewritten.
 */
export function isSeedPointerRow(
  item: Record<string, unknown> | null | undefined,
): boolean {
  if (!item) return false;
  const canonical = item._canonicalRecordId;
  if (typeof canonical === "string" && canonical.length > 0) return true;
  const registryRecordId = item.registryRecordId;
  const hasRegistryRecordId =
    typeof registryRecordId === "string" && registryRecordId.length > 0;
  const config = item.config;
  const hasConfig = config !== undefined && config !== null && config !== "";
  return hasRegistryRecordId && !hasConfig;
}

/** Canonical recordId a seed pointer row refers to, if any. */
function seedPointerTarget(item: Record<string, unknown>): string | undefined {
  const canonical = item._canonicalRecordId;
  if (typeof canonical === "string" && canonical.length > 0) return canonical;
  const registryRecordId = item.registryRecordId;
  return typeof registryRecordId === "string" && registryRecordId.length > 0
    ? registryRecordId
    : undefined;
}

async function listAgentConfigs(): Promise<AgentConfig[]> {
  const result = await docClient.send(
    new ScanCommand({
      TableName: AGENT_CONFIG_TABLE,
    }),
  );

  return (result.Items || [])
    .filter((item) => !isSeedPointerRow(item))
    .map((item) => ({
      agentId: item.agentId,
      name: typeof item.name === "string" ? item.name : undefined,
      orgId: typeof item.orgId === "string" ? item.orgId : undefined,
      ...(typeof item.orgId === "string" ? {} : { orgUnknown: true }),
      config: toAwsJsonConfig(item.config, item.agentId),
      state: item.state || "active",
      categories: item.categories || [],
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      // Surface registry back-pointer so the merge step can detect cache
      // rows that mirror a registry record (set by syncNameKeyedRow).
      registryRecordId:
        typeof item.registryRecordId === "string"
          ? item.registryRecordId
          : undefined,
      registryStatus:
        typeof item.registryStatus === "string"
          ? item.registryStatus
          : undefined,
    }));
}

async function getAgentConfig(
  agentId: string,
  opts: { resolvePointers?: boolean } = {},
): Promise<AgentConfig | null> {
  const first = await docClient.send(
    new GetCommand({
      TableName: AGENT_CONFIG_TABLE,
      Key: { agentId },
    }),
  );

  if (!first.Item) {
    return null;
  }

  let result = first;
  // A seed pointer row has no config of its own: serve the canonical row it
  // points at, never the thin pointer. Mutating callers opt out.
  if (opts.resolvePointers !== false && isSeedPointerRow(first.Item)) {
    const canonicalId = seedPointerTarget(first.Item);
    if (!canonicalId || canonicalId === agentId) return null;
    const canonical = await docClient.send(
      new GetCommand({
        TableName: AGENT_CONFIG_TABLE,
        Key: { agentId: canonicalId },
      }),
    );
    if (!canonical.Item || isSeedPointerRow(canonical.Item)) return null;
    result = canonical;
  }
  if (!result.Item) return null;

  // PR-3: preserve the absent/blank distinction instead of collapsing to ""
  // (the collapse made an unstamped row read as the system-shared marker).
  return {
    agentId: result.Item.agentId,
    orgId:
      typeof result.Item.orgId === "string" ? result.Item.orgId : undefined,
    ...(typeof result.Item.orgId === "string" ? {} : { orgUnknown: true }),
    config: toAwsJsonConfig(result.Item.config, result.Item.agentId),
    state: result.Item.state || "active",
    categories: result.Item.categories || [],
    createdAt: result.Item.createdAt,
    updatedAt: result.Item.updatedAt,
    // CIT-738: carry the governance status and owner so getAgentConfigRegistry
    // can apply the by-id visibility rule to the legacy fallback.
    ...(typeof result.Item.registryStatus === "string"
      ? { registryStatus: result.Item.registryStatus }
      : {}),
    ...(typeof result.Item.createdBy === "string"
      ? { createdBy: result.Item.createdBy }
      : {}),
  };
}

async function createAgentConfig(
  input: AgentConfigMutationInput,
): Promise<AgentConfig> {
  const now = new Date().toISOString();
  const config = parseConfigOrThrow(input.config) ?? {};
  const configName = config.name as string | undefined;
  if (isReservedWorkflowNodeId(configName)) {
    throw new Error(
      `ValidationError: Agent name "${configName}" is reserved and cannot be used: it collides with a top-level attribute of the workflow tracking record used during orchestration (${RESERVED_WORKFLOW_NODE_IDS.join(", ")}). Choose a different name.`,
    );
  }

  const agentConfig: AgentConfig = {
    agentId: input.agentId,
    orgId: "",
    config,
    state: input.state || "active",
    categories: input.categories || [],
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: AGENT_CONFIG_TABLE,
      Item: agentConfig,
    }),
  );

  return {
    ...agentConfig,
    config: JSON.stringify(config),
  };
}

async function updateAgentConfig(
  input: AgentConfigMutationInput,
): Promise<AgentConfig> {
  const existing = await getAgentConfig(input.agentId, {
    resolvePointers: false,
  });
  if (!existing) {
    throw new Error(`Agent config not found: ${input.agentId}`);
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
    ? parseConfigOrThrow(input.config)
    : existingConfig;
  const newConfigName = (newConfig as Record<string, unknown> | undefined)
    ?.name as string | undefined;
  if (isReservedWorkflowNodeId(newConfigName)) {
    throw new Error(
      `ValidationError: Agent name "${newConfigName}" is reserved and cannot be used: it collides with a top-level attribute of the workflow tracking record used during orchestration (${RESERVED_WORKFLOW_NODE_IDS.join(", ")}). Choose a different name.`,
    );
  }

  // D-02: Optimistic locking — increment version and use conditional write
  const currentVersion =
    (existing as AgentConfig & { version?: number }).version || 0;
  const nextVersion = currentVersion + 1;

  const updatedConfig: AgentConfig = {
    agentId: input.agentId,
    orgId: existing.orgId || "",
    config: newConfig,
    state: input.state || existing.state,
    categories:
      input.categories !== undefined ? input.categories : existing.categories,
    createdAt: existing.createdAt,
    updatedAt: now,
  };

  try {
    await docClient.send(
      new PutCommand({
        TableName: AGENT_CONFIG_TABLE,
        Item: { ...updatedConfig, version: nextVersion },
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
      throw new Error(
        `Conflict: agent config ${input.agentId} was modified concurrently. Please retry.`,
      );
    }
    throw error;
  }

  return {
    ...updatedConfig,
    config: JSON.stringify(newConfig),
  };
}

/**
 * Legacy (non-Registry) delete. Gated like the Registry path (organisation,
 * role, kind) so it is no weaker when REGISTRY_ENABLED is off. It writes no
 * audit row and runs no reference check: it is kept for deployments without
 * the Registry, and the stack sets REGISTRY_ENABLED=true.
 */
async function deleteAgentConfig(
  agentId: string,
  event?: OrgScopedEvent,
): Promise<{ success: boolean; message?: string }> {
  try {
    const found = await docClient.send(
      new GetCommand({ TableName: AGENT_CONFIG_TABLE, Key: { agentId } }),
    );
    const row = found.Item;
    if (!row) {
      return {
        success: false,
        message: `Failed to delete agent config: Agent config not found: ${agentId}`,
      };
    }

    await assertRowOrg(row, event, "write");

    // Kind guard (after the org gate). Rows written before kinds existed
    // carry none and are agents; a row stamped app or tool is not.
    const kind =
      typeof row.citadelKind === "string"
        ? row.citadelKind
        : extractCitadelKind({
            config: typeof row.config === "string" ? row.config : undefined,
          });
    if (kind !== undefined && kind !== "agent") {
      throw new Error(`Agent config not found: ${agentId}`);
    }

    // CIT-774: the same creator-only DRAFT rule as the Registry path. A row
    // with no registryStatus (a legacy row) is not DRAFT and is not judged.
    await assertMayWriteRecordById(
      event,
      {
        status:
          typeof row.registryStatus === "string"
            ? row.registryStatus
            : undefined,
        orgId: typeof row.orgId === "string" ? row.orgId : undefined,
        createdBy:
          typeof row.createdBy === "string" ? row.createdBy : undefined,
        orgUnknown: typeof row.orgId !== "string",
      },
      `Agent config not found: ${agentId}`,
    );

    assertMayChangeAgent(agentId, event, "delete");

    await docClient.send(
      new DeleteCommand({
        TableName: AGENT_CONFIG_TABLE,
        Key: { agentId },
      }),
    );

    return {
      success: true,
      message: `Agent config ${agentId} deleted successfully`,
    };
  } catch (error) {
    console.error("Error deleting agent config:", error);
    return {
      success: false,
      message: `Failed to delete agent config: ${error}`,
    };
  }
}

// ─── Manifest Validation ─────────────────────────────────────

export function validateManifest(manifest: RawAgentManifest): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (typeof manifest.name !== "string" || manifest.name.trim() === "") {
    errors.push("name is required and must be a non-empty string");
  }
  if (
    typeof manifest.description !== "string" ||
    manifest.description.trim() === ""
  ) {
    errors.push("description is required and must be a non-empty string");
  }
  if (typeof manifest.version !== "string" || manifest.version.trim() === "") {
    errors.push("version is required and must be a non-empty string");
  }

  return { valid: errors.length === 0, errors };
}

// ─── Import Descriptor Validation (US-IMP-001) ───────────────

/**
 * The nine invocation protocols recognised by the import pipeline. Typed as
 * AgentInvocationProtocol[] so every entry must be a valid protocol and the
 * list stays in lock-step with the union in registry-service.ts.
 */
const IMPORT_INVOCATION_PROTOCOLS: readonly AgentInvocationProtocol[] = [
  "AGENTCORE_RUNTIME",
  "BEDROCK_AGENT",
  "LAMBDA_INVOKE",
  "HTTP_ENDPOINT",
  "MCP",
  "A2A",
  "STEP_FUNCTIONS",
  "SAGEMAKER_ENDPOINT",
  "SQS_ASYNC",
];

/** Narrowing helper: true when `value` is a non-null, non-array object. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates the invocation + origin blocks of an agent import descriptor
 * (US-IMP-001). Sits beside validateManifest and follows the same
 * `{ valid, errors }` contract.
 *
 * Requires:
 *   - `invocation.protocol` is one of the nine AgentInvocationProtocol values
 *   - `invocation.target` is a non-empty string
 *   - `origin.ownership === 'external'`
 *
 * Each missing/invalid field contributes a specific, field-naming error so
 * callers (and the UI) can pinpoint exactly what is wrong. Accepts `unknown`
 * and narrows internally — never throws on malformed input.
 *
 * CIT-477/CIT-487: `invocation.platformTargetApproval` is a server-stamped
 * marker and is rejected whenever a client supplies it. When `caller` is given,
 * an AGENTCORE_RUNTIME, LAMBDA_INVOKE or BEDROCK_AGENT target is also checked
 * against the invoke-identity rules (see utils/import-invoke-identity.ts): a
 * non-admin needs a cross-account invoke role in the target's account; an admin
 * may import a platform-account target without one, reported as
 * `platformTargetApproved`. Without `caller` (manifest candidates, which
 * register nothing) only the structural rules run.
 */
export function validateImportDescriptor(
  descriptor: unknown,
  caller?: { isAdmin: boolean },
): {
  valid: boolean;
  errors: string[];
  /**
   * True when `caller` is an admin importing a platform-account AgentCore
   * runtime, Lambda function or Bedrock agent without an invoke role. The import path stamps the server-side
   * approval marker from this; nothing else may.
   */
  platformTargetApproved?: boolean;
} {
  const errors: string[] = [];
  let platformTargetApproved = false;

  const root = isPlainObject(descriptor) ? descriptor : {};
  const invocation = isPlainObject(root.invocation)
    ? root.invocation
    : undefined;
  const origin = isPlainObject(root.origin) ? root.origin : undefined;

  const protocol = invocation?.protocol;
  if (
    typeof protocol !== "string" ||
    !IMPORT_INVOCATION_PROTOCOLS.includes(protocol as AgentInvocationProtocol)
  ) {
    errors.push(
      `invocation.protocol is required and must be one of: ${IMPORT_INVOCATION_PROTOCOLS.join(", ")}`,
    );
  }

  const target = invocation?.target;
  if (typeof target !== "string" || target.trim() === "") {
    errors.push("invocation.target is required and must be a non-empty string");
  }

  // Write-path URL validation: reject private-network targets at mutation
  // time for HTTP_ENDPOINT and MCP protocols (belt-and-suspenders with the
  // runtime SSRF gate in resolveAndPin). Other protocols (Lambda, SQS,
  // A2A, …) are ARN-based and validated by arn-safety, not URL parsing.
  // Only applies when the target parses as a URL — non-URL strings (like
  // bare ARNs) are left to protocol-specific validation.
  if (
    typeof target === "string" &&
    target.trim() !== "" &&
    typeof protocol === "string" &&
    (protocol === "HTTP_ENDPOINT" || protocol === "MCP")
  ) {
    try {
      const u = new URL(target);
      // Only enforce HTTPS + private-IP checks on values that parse as URLs.
      // A non-URL target (e.g. a hostname) won't reach here.
      if (u.protocol === "http:" || u.protocol === "https:") {
        parsePublicHttpsUrl(target);
      }
    } catch (err) {
      if (err instanceof UrlRejectedError) {
        errors.push(
          "invocation.target must be a valid public HTTPS URL for HTTP_ENDPOINT/MCP protocols",
        );
      }
      // URL parse failure for non-URL targets is acceptable — skip.
    }
  }

  if (origin?.ownership !== "external") {
    errors.push("origin.ownership is required and must be 'external'");
  }

  if (invocation && invocation.platformTargetApproval !== undefined) {
    errors.push(
      "invocation.platformTargetApproval is stamped by the platform and cannot be supplied",
    );
  }

  if (caller) {
    const identity = validateImportInvokeIdentity(descriptor, caller);
    errors.push(...identity.errors);
    platformTargetApproved = identity.platformTargetApproved;
  }

  return {
    valid: errors.length === 0,
    errors,
    ...(platformTargetApproved && errors.length === 0
      ? { platformTargetApproved: true }
      : {}),
  };
}

/**
 * CIT-477/CIT-487 invoke-identity rules for an import descriptor whose protocol
 * falls back to the platform identity (AGENTCORE_RUNTIME, LAMBDA_INVOKE,
 * BEDROCK_AGENT; see utils/import-invoke-identity.ts). Other protocols pass
 * untouched. Split out of {@link validateImportDescriptor} so the import path
 * can run it AFTER its authentication/authorization gates: an unprivileged
 * caller must be told "access denied", not which identity rules a descriptor
 * would hit.
 */
export function validateImportInvokeIdentity(
  descriptor: unknown,
  caller: { isAdmin: boolean },
): { valid: boolean; errors: string[]; platformTargetApproved: boolean } {
  const root = isPlainObject(descriptor) ? descriptor : {};
  const invocation = isPlainObject(root.invocation)
    ? root.invocation
    : undefined;
  // Normalised once, here: the protocol, target and every claim the rules
  // compare are read trimmed, as the invoke role already was, so a padded
  // value cannot slip past a comparison that a trimmed one would fail.
  const protocol = trimmedWhenString(invocation?.protocol);
  const rawTarget = invocation?.target;
  // CIT-608: a SIGV4 HTTP target is signed as the record's own invoke role,
  // so registering one without a role is refused for every caller.
  if (
    invocation &&
    isHttpSigv4Invocation({
      protocol,
      auth: isPlainObject(invocation.auth) ? invocation.auth : undefined,
    }) &&
    !(
      nonBlankString(root.invocationRoleArn) ??
      nonBlankString(invocation.roleArn)
    )
  ) {
    return {
      valid: false,
      errors: [
        "HTTP_ENDPOINT with SIGV4 auth requires an invoke role (invocationRoleArn): the request is signed with credentials assumed from that role, never the platform's",
      ],
      platformTargetApproved: false,
    };
  }
  if (
    !invocation ||
    !isImportInvokeProtocol(protocol) ||
    typeof rawTarget !== "string" ||
    rawTarget.trim() === ""
  ) {
    return { valid: true, errors: [], platformTargetApproved: false };
  }
  const target = rawTarget.trim();
  const rawOrigin = isPlainObject(root.origin) ? root.origin : undefined;
  const origin = rawOrigin && {
    ...rawOrigin,
    sourceArn: trimmedWhenString(rawOrigin.sourceArn),
    account: trimmedWhenString(rawOrigin.account),
    region: trimmedWhenString(rawOrigin.region),
  };
  // The flat invocationRoleArn wins over a nested roleArn, the same order
  // importAgent stamps them onto the persisted block.
  const verdict = evaluateImportInvokeIdentity({
    protocol,
    invocation: {
      target,
      roleArn:
        nonBlankString(root.invocationRoleArn) ??
        nonBlankString(invocation.roleArn),
      account: invocation.account,
      region: invocation.region,
    },
    origin,
    isAdmin: caller.isAdmin,
    platformAccountId: process.env.ACCOUNT_ID,
    deploymentRegion: process.env.AWS_REGION || "ap-southeast-2",
  });
  return {
    valid: verdict.errors.length === 0,
    errors: verdict.errors,
    platformTargetApproved: verdict.platformApproved,
  };
}

/** The trimmed string; any other value unchanged. */
function trimmedWhenString(value: unknown): unknown {
  return typeof value === "string" ? value.trim() : value;
}

/** The trimmed string, or undefined when not a non-blank string. */
function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

// ─── Publish Agent Manifest ──────────────────────────────────

async function publishAgentManifest(
  agentId: string,
  manifestStr: string,
): Promise<unknown> {
  // Parse the AWSJSON manifest string
  let manifest: RawAgentManifest;
  try {
    manifest = JSON.parse(manifestStr);
  } catch {
    throw new Error("Invalid manifest JSON: unable to parse");
  }

  // Validate required fields
  const validation = validateManifest(manifest);
  if (!validation.valid) {
    throw new Error(
      `Manifest validation failed: ${validation.errors.join("; ")}`,
    );
  }

  // Verify agent exists
  const existing = await docClient.send(
    new GetCommand({
      TableName: AGENT_CONFIG_TABLE,
      Key: { agentId },
    }),
  );

  if (!existing.Item) {
    throw new Error(`Agent config not found: ${agentId}`);
  }

  // Store manifest in agent config item
  const now = new Date().toISOString();
  const result = await docClient.send(
    new UpdateCommand({
      TableName: AGENT_CONFIG_TABLE,
      Key: { agentId },
      UpdateExpression: "SET #manifest = :manifest, #updatedAt = :updatedAt",
      ExpressionAttributeNames: {
        "#manifest": "manifest",
        "#updatedAt": "updatedAt",
      },
      ExpressionAttributeValues: {
        ":manifest": manifest,
        ":updatedAt": now,
      },
      ReturnValues: "ALL_NEW",
    }),
  );

  const item = result.Attributes!;
  return {
    agentId: item.agentId,
    orgId: typeof item.orgId === "string" ? item.orgId : undefined,
    ...(typeof item.orgId === "string" ? {} : { orgUnknown: true }),
    config: toAwsJsonConfig(item.config, item.agentId),
    state: item.state || "active",
    categories: item.categories || [],
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    manifest: item.manifest,
  };
}
