/**
 * Agent Import Resolver (US-IMP) — registration with conflict resolution.
 *
 * In addition to the `importAgent` mutation, this resolver now serves the
 * account-level discovery queries `discoverAgents` (SCAN / PASTE / MANIFEST)
 * and `describeAgentCandidate`, dispatched by {@link handler} on the AppSync
 * field name. Discovery is read-only and NEVER org-filtered (it enumerates the
 * customer's account); `importAgent` remains org-scoped.
 *
 * `importAgent` registers an externally-owned agent into the Registry as a
 * DRAFT/inactive record. Invariants enforced here:
 *   - Imported agents are NEVER auto-activated (no SubmitRegistryRecordForApproval
 *     / APPROVED transition). They land as DRAFT/inactive and require an explicit
 *     activation later.
 *   - `origin.ownership` is always forced to 'external' — Citadel orchestrates
 *     imported agents but never owns the customer's infrastructure.
 *   - Tenant assignment (`orgId`) is derived from the AppSync identity, never
 *     from the input payload (backend is the sole source of truth for tenancy).
 *   - Dedupe is scoped to the caller's organization so one tenant can never
 *     link to, replace, or collide with another tenant's record.
 *
 * RegistryService lifecycle (getRegistryService / _resetRegistryService) and
 * the shared import-descriptor validator are reused from agent-config-resolver
 * so import and create stay in lock-step.
 */
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  BedrockAgentCoreControlClient,
  CreateGatewayTargetCommand,
  DeleteGatewayTargetCommand,
} from "@aws-sdk/client-bedrock-agentcore-control";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import {
  buildMCPServerTargetPayload,
  deleteTargetAndProvider,
} from "../utils/gateway-target-manager";
import { createOrUpsertApiKeyProvider } from "../utils/credential-provider-manager";
import {
  getRegistryService,
  validateImportDescriptor,
  validateImportInvokeIdentity,
} from "./agent-config-resolver";
import { RegistryThrottledError } from "../services/registry-service";
import { createADR } from "./adr-resolver";
import {
  extractOrgFromEvent,
  isAdminFromEvent,
  hasRoleFromEvent,
} from "../utils/auth-event";
import { auditCrossOrg } from "../utils/platform-admin-audit";
import { adminWriteRefused } from "../utils/platform-admin-confinement";
import { resolveKind, stripReservedManifestKeys } from "../utils/citadel-kind";
import { callerMayReadRecordById } from "../utils/record-visibility";
import { probeReachability } from "../utils/reachability-probe";
import { v4 as uuidv4 } from "uuid";
import { publishEvent, EventTypes } from "../utils/events";
import { grantFabricatorAuthority } from "./registry-agent-authority-lifecycle";
import { resolveEnforcementModeForOrgName } from "../utils/governance-flag";
import {
  storeAgentInvocationSecret,
  getAgentInvocationSecret,
  type StoreAgentInvocationSecretResult,
} from "../utils/credential-manager";
import { sanitizeUntrustedAgentOutput } from "../utils/sanitize-agent-output";
import type { AgentEvent, AuthContext } from "../types";
import {
  resolveSourceRef,
  tagScanDiscover,
  candidateFromManifest,
  getDiscoveryAdapterForSubstrate,
  UnsupportedSourceError,
  InvalidSourceRefError,
} from "../services/agent-discovery";
import { buildDefaultAgentSourceRegistry } from "../adapters/agent-source/registry-factory";
import {
  allowRolelessHttpSigvDuringGrace,
  evaluateImportInvokeIdentity,
  isHttpSigv4Invocation,
  isImportInvokeProtocol,
  stampPlatformTargetApproval,
} from "../utils/import-invoke-identity";
import { isCrossAccountRoleArn } from "../utils/trust-path";
import { PolicyManager } from "../utils/policy-manager";
import {
  importRoleContextFromEnv,
  mintImportInvokeRole,
  syncImportInvokeRole,
  usesPlatformInvokeRole,
  withEphemeralImportInvokeCredentials,
  type ImportRoleContext,
} from "../utils/import-invoke-role";
import { assumeInspectedCredentials } from "../utils/cross-account-trust-guard";
import type { CrossAccountHop } from "../utils/cross-account-hops";
import {
  rejectClientExternalId,
  resolveHopExternalId,
  resolveOrgExternalId,
  type ExternalIdHop,
} from "../utils/external-id";
import {
  vendImportCredentials,
  toInvokeCredentials,
} from "../adapters/agent-source/invoke-support";
import type { InvokeCredentials } from "../adapters/agent-source/invoke-support";
import type {
  AgentCandidate,
  AgentCapabilityDescriptor,
  Confidence,
  JsonSchema,
} from "../adapters/agent-source/types";
import type {
  AgentConfig,
  AgentCustomMetadata,
  AgentInvocationBlock,
  AgentInvocationProtocol,
  AgentInvocationAuthMode,
  AgentInvocationMode,
  AgentOrigin,
  AgentReachabilityMetadata,
  GatewayPublicationMetadata,
  ProposedManifestMetadata,
  RegistryRecord,
} from "../services/registry-service";
import { normaliseTags } from "../utils/tag-policy";
import { enforceTagPolicy } from "./tag-policy-check";

// Re-export the shared RegistryService singleton reset so the whole import
// surface (and tests) can be imported from this module.
export { _resetRegistryService } from "./agent-config-resolver";

/** How a detected import conflict should be resolved by the caller. */
export type ImportConflictResolution = "link" | "replace" | "copy";

/** Why an incoming import collided with an existing record. */
export type ImportConflictReason = "sourceArn" | "name";

/**
 * Returned (instead of an AgentConfig) when an import collides with an
 * existing record and the caller has not yet chosen how to resolve it. The
 * caller re-issues importAgent with `onConflict` set to one of `options`.
 */
export interface ImportConflictResult {
  conflict: true;
  existingId: string;
  reason: ImportConflictReason;
  options: ImportConflictResolution[];
}

/**
 * Flat result shape returned by the AppSync `importAgent` mutation (and the
 * {@link handler}). Always present: on success `agent` is populated and
 * `conflict` is false; on an unresolved collision `agent` is null and the
 * conflict fields ({@link ImportConflictResult}) are surfaced to the caller.
 */
export interface ImportAgentResult {
  agent: AgentConfig | null;
  conflict: boolean;
  existingId: string | null;
  reason: string | null;
  options: string[] | null;
}

/**
 * Flat AppSync input for the pre-activation TEST-INVOKE
 * ({@link testImportedAgent}). Mirrors the invocation-bearing fields of
 * {@link buildImportDescriptor}'s input, plus an optional `prompt`. There is no
 * `name`/`manifest`/`origin` because a test-invoke never creates a record — it
 * only needs enough to reach and call the candidate.
 */
export interface TestImportedAgentInput {
  invocationProtocol: string;
  invocationTarget: string;
  invocationAuthMode?: string;
  invocationAuthHeader?: string;
  /** RAW secret used for THIS test only — resolved transiently, never persisted. */
  invocationSecret?: string;
  invocationMode?: string;
  region?: string;
  account?: string;
  /**
   * Operator-supplied CROSS-ACCOUNT invoke role ARN (US-IMP Phase-2). When set
   * and in a DIFFERENT account than ACCOUNT_ID, the INVOKE paths assume it
   * (externalId-gated) so the dry-run runs under the target account's
   * credentials. Not a secret — the role must trust Citadel.
   */
  invocationRoleArn?: string;
  prompt?: string;
}

/**
 * Result of a pre-activation test-invoke. A reachable candidate returns
 * `{ ok:true, output:<sanitized> }`; an unreachable/erroring candidate returns
 * `{ ok:false, error }` — a failed invoke is a NORMAL result, not a thrown
 * error. `latencyMs` is always the wall-clock duration of the attempt.
 */
export interface ImportTestResult {
  ok: boolean;
  output: string | null;
  error: string | null;
  latencyMs: number;
}

/**
 * Result of a BACKEND-ONLY best-effort reachability probe
 * ({@link probeImportReachability}). `reachable` is true only when an HTTP
 * response was observed from a PUBLIC endpoint; a private/cross-account target
 * is honestly `classification:'unverifiable_private'` (NOT a false
 * 'unreachable'). `detail` is a short, secret-free note (e.g. 'HTTP 200', a
 * network error, or the VPC-out-of-scope note); `checkedAt` is the ISO 8601
 * probe time. Mirrors the persisted {@link AgentReachabilityMetadata} with
 * `detail` widened to `string | null` for the GraphQL response.
 */
export interface ImportReachabilityResult {
  reachable: boolean;
  classification: string;
  detail: string | null;
  checkedAt: string;
}

const CONFLICT_OPTIONS: readonly ImportConflictResolution[] = [
  "link",
  "replace",
  "copy",
];

const AGENT_METADATA_DEFAULTS: AgentCustomMetadata = {
  categories: [],
  icon: "",
  state: "inactive",
};

// --- Tier-3 manifest proposal (B2): Fabricator-queue enqueue ---------------

/**
 * SQS client for the Tier-3 manifest-proposal enqueue. Constructed once at
 * module load (no network I/O); mirrors the fabricator-request-resolver. The
 * queue URL is read at CALL time (not module load) so unit tests can set it
 * per case and the resolver stays import-safe when the env var is absent.
 */
const sqsClient = new SQSClient({});

/**
 * Resolve the Fabricator queue URL from the environment at call-time. The CDK
 * wires {@link process.env.FABRICATOR_QUEUE_URL} to the deterministic
 * `citadel-fabricator-queue-${env}` URL (the same cross-boundary,
 * no-cross-stack-ref mechanism the fabricator-request-resolver uses). Throws a
 * clear error when unset rather than enqueuing to `undefined`.
 */
function getFabricatorQueueUrl(): string {
  const url = process.env.FABRICATOR_QUEUE_URL;
  if (!url) {
    throw new Error("FABRICATOR_QUEUE_URL is not configured");
  }
  return url;
}

/**
 * Result of an async Tier-3 manifest-proposal request. `requestId` correlates
 * the asynchronous Fabricator result (delivered later as
 * `agent.import.manifest.proposed`); `status` is 'PENDING' on a successful
 * enqueue.
 */
export interface Tier3ProposalResult {
  requestId: string;
  status: string;
}

/**
 * SECRET-FREE signal envelope enqueued to the Fabricator for a Tier-3 manifest
 * proposal. SECURITY INVARIANT 1: it carries ONLY substrate / ARN /
 * display-name / Tier-1 capability NAMES (and an OPTIONAL Tier-2 probe shape
 * summary / OpenAPI fragment) — NEVER a secret or credential VALUE. It is
 * assembled field-by-field from an allow-list (never by spreading the describe
 * descriptor), so an `invocation.auth.secretRef` / token can never cross the
 * boundary.
 */
interface Tier3ProposalSignals {
  substrate: string;
  arn: string | null;
  displayName: string;
  tier1Hints: {
    name?: string;
    description?: string;
    version?: string;
    skills?: unknown;
    categories?: unknown;
    inputSchema?: unknown;
    outputSchema?: unknown;
    protocol?: string;
    fieldConfidence?: unknown;
  };
  tier2Probe?: string;
  openApiFragment?: unknown;
}

/**
 * Synthetic GLOBAL project that every import-triggered Architecture Decision
 * Record is keyed to. An agent import is an account/org-level governance event
 * with no owning Citadel project, so its ADRs need a stable, well-known
 * `projectId`. createADR stores `projectId` as a plain attribute (no
 * foreign-key / existence check), so a synthetic constant is safe; it is kept
 * human-readable rather than a UUID because createADR does not validate
 * `projectId` as a UUID.
 */
export const SYNTHETIC_IMPORT_PROJECT_ID = "citadel-imports-global";

/**
 * System principal under which import-triggered ADRs are written. The import
 * path is ITSELF the authorized governance trigger: the ADR is system-generated,
 * not a user `adr:create` action, so recording it must NOT require the importing
 * caller to hold the architect/admin role. createADR enforces `adr:create` and
 * performs its DynamoDB write inline (there is no lower-level write export to
 * call instead), so that check is satisfied with this dedicated, clearly
 * non-human system context rather than the caller's identity. The `system:`
 * userId becomes the ADR's `createdBy`, yielding a clean audit trail.
 */
const SYSTEM_IMPORT_ADR_AUTHOR: AuthContext = {
  userId: "system:agent-import",
  username: "system:agent-import",
  groups: [],
  roles: ["admin"],
};

/** Imported-agent metadata: standard agent metadata plus the importer identity. */
interface ImportedAgentMetadata extends AgentCustomMetadata {
  citadelKind?: "agent" | "app" | "tool";
  createdBy: string;
}

// --- AppSync event shape (minimal) -----------------------------------------

interface ImportEventIdentity {
  sub?: string;
  username?: string;
  claims?: Record<string, unknown>;
}

interface ImportAgentEvent {
  info?: { fieldName?: string };
  arguments?: {
    input?: unknown;
    ref?: unknown;
    agentId?: unknown;
    importId?: unknown;
    discoveryRoleArn?: unknown;
  };
  identity?: ImportEventIdentity;
}

// --- Narrowing helpers ------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * Like {@link asNonEmptyString} but returns the TRIMMED value. Used for every
 * ref, role ARN, protocol and auth mode that an authorization gate compares
 * against a fixed string (`startsWith("arn:")`, `isCrossAccountRoleArn`,
 * `=== "SIGV4"`): `resolveSourceRef` trims, so a gate that read the raw value
 * could be skipped by leading whitespace while the described target was not.
 * Trimming once at the point of entry keeps the gate and the action on the
 * same string.
 */
function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Copy of `block` with the named keys trimmed when they hold a string. A key
 * that is absent stays absent and a non-string value is left for the
 * validator to reject. Unlike {@link asTrimmedString} a blank string stays a
 * blank string, so "required" checks still see the field as present and empty.
 */
function withTrimmedStrings(
  block: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const copy = { ...block };
  for (const key of keys) {
    const value = copy[key];
    if (typeof value === "string") copy[key] = value.trim();
  }
  return copy;
}

/**
 * Normalises, once and before anything reads them, every reference the
 * invoke-identity rules compare or persist: the invocation's protocol, target,
 * invoke and analysis role ARNs and claimed account/region, the origin's
 * source ARN and claimed account/region, and the flat role fields. The
 * validator, the platform-target approval marker (bound to the target string),
 * the persisted record and the adapter then all see the same value. Returns a
 * copy; the caller's object is never written (a second import of the same
 * object must not carry our own stamps).
 */
function normaliseImportInvokeInput(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const root = withTrimmedStrings(input, [
    "invocationRoleArn",
    "invocationAnalysisRoleArn",
  ]);
  if (isRecord(root.invocation)) {
    root.invocation = withTrimmedStrings(root.invocation, [
      "protocol",
      "target",
      "roleArn",
      "analysisRoleArn",
      "account",
      "region",
    ]);
  }
  if (isRecord(root.origin)) {
    root.origin = withTrimmedStrings(root.origin, [
      "sourceArn",
      "account",
      "region",
    ]);
  }
  return root;
}

/** The trimmed string; any other value unchanged, for the validator to reject. */
function trimmedWhenString(value: unknown): unknown {
  return typeof value === "string" ? value.trim() : value;
}

function asStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
    ? (value as string[])
    : undefined;
}

function isConflictResolution(
  value: unknown,
): value is ImportConflictResolution {
  return value === "link" || value === "replace" || value === "copy";
}

// --- Best-effort import lifecycle event emission ---------------------------

/**
 * Emits an import lifecycle event (`agent.import.{registered,discovered,failed}`)
 * through the shared {@link publishEvent} helper (source `citadel.backend`,
 * bus from `EVENT_BUS_NAME`). BEST-EFFORT by contract: any failure is logged
 * and swallowed so a telemetry outage can NEVER fail — or alter the result
 * of — the underlying import mutation/query.
 *
 * The fixed `AgentEvent` envelope carries `correlationId` + ISO `timestamp`;
 * the import-specific fields live in `payload` (consistent with the existing
 * backend event schema). A `correlationId` is generated here when the caller
 * does not supply one (no request id is exposed on the AppSync event).
 */
async function emitImportEvent(
  eventType: string,
  payload: Record<string, unknown>,
  correlationId: string = uuidv4(),
): Promise<void> {
  try {
    const event: AgentEvent = {
      eventType,
      projectId: "",
      payload,
      timestamp: new Date().toISOString(),
      correlationId,
    };
    await publishEvent(event);
  } catch (err) {
    console.error(
      `agent-import-resolver: best-effort emit of ${eventType} failed (swallowed):`,
      err,
    );
  }
}

/** Unique substrates present in a discovery result, for the summary event. */
function uniqueSubstrates(candidates: FlatAgentCandidate[]): string[] {
  return [...new Set(candidates.map((c) => c.substrate))];
}

/**
 * Computes a non-colliding "imported copy" name. Returns
 * `"<base> (imported copy)"` when free, otherwise appends an incrementing
 * integer (`"<base> (imported copy 2)"`, `3`, …) until an unused name is
 * found. Exported for direct unit testing of the increment logic.
 */
export function buildImportCopyName(
  baseName: string,
  takenNames: Set<string>,
): string {
  const first = `${baseName} (imported copy)`;
  if (!takenNames.has(first)) return first;
  let n = 2;
  while (takenNames.has(`${baseName} (imported copy ${n})`)) n++;
  return `${baseName} (imported copy ${n})`;
}

// --- AppSync flat input → internal import descriptor -----------------------

/**
 * Maps the GraphQL `ImportConflictPolicy` enum (uppercase LINK/REPLACE/COPY)
 * onto the internal lower-case {@link ImportConflictResolution}. Returns
 * undefined for any absent/unrecognised value so the caller is re-prompted.
 */
function mapConflictPolicy(
  value: unknown,
): ImportConflictResolution | undefined {
  if (typeof value !== "string") return undefined;
  const lowered = value.toLowerCase();
  return isConflictResolution(lowered) ? lowered : undefined;
}

/**
 * Parses an AWSJSON `manifest`, which AppSync may deliver either as a JSON
 * string or as an already-parsed object. Falls back to `{}` when absent or
 * unparseable so imported records always classify as agents (not tools).
 */
function parseManifestInput(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isRecord(parsed)) return parsed;
    } catch {
      // fall through to the empty-manifest default
    }
  }
  return {};
}

/**
 * CIT-776: a stored invocation secret is never resolved from a reference the
 * client names. A reference is an ARN inside the organisation's secret
 * namespace, and the only check on it was that namespace, so any architect
 * could point a test, probe or import at another record's secret and a target
 * of their own. A caller attaches a secret by submitting `invocationSecret`
 * (raw, transient on test and probe, stored by the server on import). A blank
 * value counts as absent.
 */
const CLIENT_SECRET_REF_MESSAGE =
  "invocationSecretRef is not accepted: submit invocationSecret instead";

function rejectClientSecretRef(value: unknown): void {
  if (asNonEmptyString(value)) {
    throw new Error(CLIENT_SECRET_REF_MESSAGE);
  }
}

/**
 * Maps the flat AppSync `ImportAgentInput` into the nested import descriptor
 * consumed by {@link importAgent}: `{ name, manifest, invocation:{ protocol,
 * target, auth:{ mode, secretRef }, mode, region, account }, origin:{ sourceArn,
 * account, region, substrate, ownership:'external' }, categories, onConflict }`.
 *
 * `ownership` is forced to 'external' and `discoveredAt` is stamped at import
 * time. Validation stays the sole responsibility of `validateImportDescriptor`
 * inside {@link importAgent}, so malformed inputs (e.g. a missing protocol)
 * flow through unchanged and are rejected there with a field-specific error.
 */
export function buildImportDescriptor(input: unknown): Record<string, unknown> {
  const flat = isRecord(input) ? input : {};

  const auth: Record<string, unknown> = {
    mode: asTrimmedString(flat.invocationAuthMode) ?? "NONE",
  };
  const secretRef = asNonEmptyString(flat.invocationSecretRef);
  if (secretRef) auth.secretRef = secretRef;
  // Optional custom API-key header name (e.g. 'x-api-key'); set ONLY when
  // provided so existing imports keep an unchanged { mode[, secretRef] } auth.
  const authHeader = asNonEmptyString(flat.invocationAuthHeader);
  if (authHeader) auth.header = authHeader;

  const region = asTrimmedString(flat.region);
  const account = asTrimmedString(flat.account);

  const invocation: Record<string, unknown> = {
    protocol: trimmedWhenString(flat.invocationProtocol),
    target: trimmedWhenString(flat.invocationTarget),
    auth,
    mode: asNonEmptyString(flat.invocationMode) ?? "sync",
  };
  if (region) invocation.region = region;
  if (account) invocation.account = account;

  const origin: Record<string, unknown> = {
    substrate: flat.substrate,
    discoveredAt: new Date().toISOString(),
    ownership: "external",
  };
  const sourceArn = asTrimmedString(flat.sourceArn);
  if (sourceArn) origin.sourceArn = sourceArn;
  if (account) origin.account = account;
  if (region) origin.region = region;

  const descriptor: Record<string, unknown> = {
    name: flat.name,
    manifest: parseManifestInput(flat.manifest),
    invocation,
    origin,
    categories: asStringArray(flat.categories) ?? [],
  };
  // CIT-042: carry tags from the flat import descriptor when present.
  if (flat.tags !== undefined && flat.tags !== null) {
    descriptor.tags = flat.tags;
  }
  const onConflict = mapConflictPolicy(flat.onConflict);
  if (onConflict) descriptor.onConflict = onConflict;
  // RAW caller-submitted secret (transient): carried as a top-level field so
  // importAgent can persist it to Secrets Manager. Deliberately kept OUT of
  // `invocation`/`origin` so it can never be serialized into the Registry
  // record (description/customMetadata are built from those two sub-objects).
  const invocationSecret = asNonEmptyString(flat.invocationSecret);
  if (invocationSecret) descriptor.invocationSecret = invocationSecret;
  // Optional operator-supplied TARGET-account read-only ANALYSIS role ARN
  // (US-IMP Phase-2). Carried as a top-level descriptor field — mirroring
  // invocationSecret — so importAgent can stamp it onto invocation.analysisRoleArn.
  // Unlike a secret it is NOT sensitive (the role must trust Citadel and is
  // externalId-gated), so it is persisted verbatim; it is kept OFF the nested
  // invocation here so the flat→nested stamp stays single-sourced in importAgent.
  const invocationAnalysisRoleArn = asTrimmedString(
    flat.invocationAnalysisRoleArn,
  );
  if (invocationAnalysisRoleArn)
    descriptor.invocationAnalysisRoleArn = invocationAnalysisRoleArn;
  // Optional operator-supplied CROSS-ACCOUNT INVOKE role (US-IMP Phase-2
  // keystone). Carried as a top-level descriptor field — mirroring
  // invocationAnalysisRoleArn — so importAgent can stamp it onto
  // invocation.roleArn. Kept OFF the nested invocation here so the flat→nested
  // stamp stays single-sourced in importAgent. Not sensitive (the role must
  // trust Citadel and is externalId-gated). There is no external id input: the
  // platform presents the organisation's own id (CIT-504).
  const invocationRoleArn = asTrimmedString(flat.invocationRoleArn);
  if (invocationRoleArn) descriptor.invocationRoleArn = invocationRoleArn;
  return descriptor;
}

/** Type guard distinguishing an unresolved conflict from a mapped AgentConfig. */
function isConflictResult(
  value: AgentConfig | ImportConflictResult,
): value is ImportConflictResult {
  return (value as Partial<ImportConflictResult>).conflict === true;
}

/**
 * Wraps {@link importAgent}'s union return into the flat {@link ImportAgentResult}
 * shape expected by the GraphQL `ImportAgentResult` type: a mapped AgentConfig
 * becomes `{ agent, conflict:false }`; an {@link ImportConflictResult} becomes
 * `{ agent:null, conflict:true, existingId, reason, options }`.
 */
export function toImportAgentResult(
  result: AgentConfig | ImportConflictResult,
): ImportAgentResult {
  if (isConflictResult(result)) {
    return {
      agent: null,
      conflict: true,
      existingId: result.existingId,
      reason: result.reason,
      options: [...result.options],
    };
  }
  return {
    agent: result,
    conflict: false,
    existingId: null,
    reason: null,
    options: null,
  };
}

/**
 * AppSync entry point for the agent-import surface. Dispatches on the AppSync
 * field name:
 *   - `importAgent` (Mutation)         → flat {@link ImportAgentResult}
 *   - `discoverAgents` (Query)         → flat {@link FlatAgentCandidate}[]
 *   - `describeAgentCandidate` (Query) → AWSJSON string (serialized descriptor)
 *
 * The two discovery queries are account-level enumeration: they require a
 * caller holding the `admin` or `architect` role (they enumerate/inspect the
 * customer's AWS account, so authentication alone is insufficient) and are
 * NEVER org-filtered. `UnsupportedSourceError` / `InvalidSourceRefError` are
 * surfaced as clean GraphQL errors (message only).
 */
export const handler = async (
  event: ImportAgentEvent,
): Promise<
  | ImportAgentResult
  | FlatAgentCandidate[]
  | string
  | AgentConfig
  | ImportTestResult
  | ImportReachabilityResult
  | Tier3ProposalResult
  | GatewayPublicationResult
> => {
  const fieldName = event.info?.fieldName;
  // One correlationId per resolver invocation, shared by the discovery summary
  // event and the failure event for this call.
  const correlationId = uuidv4();
  try {
    switch (fieldName) {
      case "importAgent": {
        const descriptor = buildImportDescriptor(event.arguments?.input);
        const result = await importAgent(descriptor, event);
        return toImportAgentResult(result);
      }
      case "attestAgentImport": {
        // Authentication is required up-front (mirrors the discovery queries);
        // the admin/architect authorization gate lives inside attestAgentImport.
        requireAuthenticated(event);
        const agentId = asNonEmptyString(event.arguments?.agentId);
        if (!agentId) {
          throw new Error("attestAgentImport: agentId is required");
        }
        return await attestAgentImport(agentId, event, correlationId);
      }
      case "testImportedAgent": {
        // Authentication is required up-front (mirrors attestAgentImport); the
        // admin/architect authorization gate lives inside testImportedAgent.
        requireAuthenticated(event);
        return await testImportedAgent(event.arguments?.input, event);
      }
      case "probeAgentCandidate": {
        // Authentication is required up-front (mirrors testImportedAgent); the
        // admin/architect authorization gate lives inside probeAgentCandidate.
        requireAuthenticated(event);
        return await probeAgentCandidate(event.arguments?.input, event);
      }
      case "probeImportReachability": {
        // Authentication is required up-front (mirrors the sibling import
        // mutations); the admin/architect authorization gate lives inside
        // probeImportReachability.
        requireAuthenticated(event);
        const importId = asNonEmptyString(event.arguments?.importId);
        if (!importId) {
          throw new Error("probeImportReachability: importId is required");
        }
        return await probeImportReachability(importId, event);
      }
      case "publishImportToGateway": {
        // Authentication is required up-front (mirrors the sibling import
        // mutations); the admin/architect authorization gate lives inside
        // publishImportToGateway.
        requireAuthenticated(event);
        const importId = asNonEmptyString(event.arguments?.importId);
        if (!importId) {
          throw new Error("publishImportToGateway: importId is required");
        }
        return await publishImportToGateway(importId, event);
      }
      case "unpublishImportFromGateway": {
        // Authentication is required up-front (mirrors the sibling import
        // mutations); the admin/architect authorization gate lives inside
        // unpublishImportFromGateway.
        requireAuthenticated(event);
        const importId = asNonEmptyString(event.arguments?.importId);
        if (!importId) {
          throw new Error("unpublishImportFromGateway: importId is required");
        }
        return await unpublishImportFromGateway(importId, event);
      }
      case "proposeAgentManifestTier3": {
        // Authentication is required up-front (mirrors the sibling import
        // mutations); the admin/architect authorization gate lives inside
        // proposeAgentManifestTier3.
        requireAuthenticated(event);
        const ref = asTrimmedString(event.arguments?.ref);
        if (!ref) {
          throw new InvalidSourceRefError(
            "proposeAgentManifestTier3: ref is required",
          );
        }
        return await proposeAgentManifestTier3(
          ref,
          event,
          asTrimmedString(event.arguments?.discoveryRoleArn),
          correlationId,
        );
      }
      case "acceptProposedManifestTier3": {
        // Authentication is required up-front (mirrors the sibling import
        // mutations); the admin/architect (human) gate lives inside
        // acceptProposedManifestTier3.
        requireAuthenticated(event);
        const importId = asNonEmptyString(event.arguments?.importId);
        if (!importId) {
          throw new Error("acceptProposedManifestTier3: importId is required");
        }
        return await acceptProposedManifestTier3(importId, event);
      }
      case "discoverAgents": {
        requireAuthenticated(event);
        requireDiscoveryRole(event);
        const input = event.arguments?.input;
        const candidates = await discoverAgents(input, event);
        // Best-effort discovery summary — exactly one event per discovery call.
        const source = isRecord(input)
          ? (asNonEmptyString(input.source) ?? null)
          : null;
        await emitImportEvent(
          EventTypes.AGENT_IMPORT_DISCOVERED,
          {
            source,
            candidateCount: candidates.length,
            substrates: uniqueSubstrates(candidates),
          },
          correlationId,
        );
        return candidates;
      }
      case "describeAgentCandidate": {
        requireAuthenticated(event);
        requireDiscoveryRole(event);
        const ref = asTrimmedString(event.arguments?.ref);
        if (!ref) {
          throw new InvalidSourceRefError(
            "describeAgentCandidate: ref is required",
          );
        }
        // Optional CROSS-ACCOUNT describe (US-IMP Phase-2): when a discovery
        // role is supplied, the describe runs in the TARGET account under that
        // assumed READ-ONLY role (presenting the organisation's minted external
        // id); absent ⇒ same-account.
        const discoveryRoleArn = asTrimmedString(
          event.arguments?.discoveryRoleArn,
        );
        requireAdminForSameAccountDescribe(
          event,
          ref,
          discoveryRoleArn,
          "describeAgentCandidate",
        );
        // CIT-478: the id presented is the organisation's, never the client's.
        const discoveryExternalId = await resolveDiscoveryExternalId(
          event,
          discoveryRoleArn,
          "import-describe",
        );
        return await describeAgentCandidate(
          ref,
          discoveryRoleArn,
          discoveryExternalId,
          {
            hop: "import-describe",
            org: (await extractOrgFromEvent(event)) ?? undefined,
          },
        );
      }
      default:
        throw new Error(`Unknown field: ${String(fieldName)}`);
    }
  } catch (error) {
    console.error("agent-import-resolver error:", error);
    // Best-effort failure telemetry, emitted BEFORE rethrowing. The original
    // error is always what propagates to the caller — emission never alters it.
    const operation =
      fieldName === "importAgent"
        ? "import"
        : fieldName === "discoverAgents"
          ? "discover"
          : fieldName === "describeAgentCandidate"
            ? "describe"
            : undefined;
    if (operation) {
      const message = error instanceof Error ? error.message : String(error);
      await emitImportEvent(
        EventTypes.AGENT_IMPORT_FAILED,
        { operation, message },
        correlationId,
      );
    }
    // Surface discovery errors (unsupported substrate / unparseable ref) as
    // clean GraphQL errors — message only, no internal stack — so the caller
    // gets an actionable message instead of an opaque failure.
    if (
      error instanceof UnsupportedSourceError ||
      error instanceof InvalidSourceRefError
    ) {
      throw new Error(error.message);
    }
    throw error;
  }
};

// ===========================================================================
// Discovery queries: discoverAgents + describeAgentCandidate
// ===========================================================================

/**
 * Flat GraphQL `AgentCandidate` shape returned by `discoverAgents`. The
 * internal {@link AgentCandidate} nests provenance under `origin`; AppSync
 * exposes it flattened, so {@link toFlatCandidate} maps between the two.
 */
export interface FlatAgentCandidate {
  displayName: string;
  reference: string;
  substrate: string;
  sourceArn: string | null;
  region: string | null;
  account: string | null;
  ownership: string;
  discoveredAt: string;
}

/**
 * Guards the discovery queries: they enumerate the customer ACCOUNT (not a
 * single org), so they require an authenticated caller but are never
 * org-filtered. AppSync enforces the API auth mode before the resolver runs;
 * this is a defence-in-depth check that some principal is present, rejecting a
 * wholly anonymous invocation.
 */
function requireAuthenticated(event: ImportAgentEvent): void {
  const identity = event.identity;
  if (
    !identity ||
    typeof identity !== "object" ||
    Object.keys(identity).length === 0
  ) {
    throw new Error(
      "Unauthenticated: discovery queries require an authenticated caller",
    );
  }
}

/**
 * Authorization gate for the discovery queries (`discoverAgents`,
 * `describeAgentCandidate`). These enumerate/inspect the customer's AWS
 * ACCOUNT infrastructure, so authentication alone is insufficient — only the
 * `admin` or `architect` roles may run them. Admin is recognised via
 * {@link isAdminFromEvent} and architect via {@link hasRoleFromEvent} — both
 * read `cognito:groups` only (never `custom:role`, CIT-213). Throws an
 * authorization error otherwise.
 *
 * `importAgent` keeps its own org-scoped flow (tenant derived from the
 * caller's identity) and is gated separately, inline in {@link importAgent}
 * itself (gated per decision ff48d6f9, finding 234cda06), after its
 * required-org check — not by this helper.
 */
function requireDiscoveryRole(event: ImportAgentEvent): void {
  if (isAdminFromEvent(event) || hasRoleFromEvent(event, "architect")) {
    return;
  }
  throw new Error(
    "Unauthorized: discovery queries require the admin or architect role",
  );
}

/**
 * Same-account import test/probe/describe/scan run with THIS Lambda's own
 * identity (the platform account), which can invoke Citadel's own functions and
 * runtimes and enumerate its resources. Only the admin tier may use that
 * identity. An architect must supply a cross-account role (assumed with an
 * externalId), whose reach is limited to the customer's account.
 *
 * A role ARN counts as cross-account only when `ACCOUNT_ID` is known and
 * differs from the role's account; an unset `ACCOUNT_ID` therefore fails
 * closed to "same-account".
 */
function isSameAccountRole(roleArn: string | undefined): boolean {
  const trimmed = roleArn?.trim();
  return !trimmed || !isCrossAccountRoleArn(trimmed, process.env.ACCOUNT_ID);
}

/** The caller's stable identifier for provenance fields. */
function callerIdOf(event: ImportAgentEvent): string {
  return (
    asNonEmptyString(event.identity?.sub) ??
    asNonEmptyString(event.identity?.username) ??
    "import"
  );
}

/**
 * Test-invoke / probe counterpart of the import-time approval. The caller has
 * already passed the same-account admin gate; when the invocation is a
 * platform-account AgentCore runtime, Lambda function or Bedrock agent reached
 * without a cross-account role, mark the transient descriptor so the adapter
 * may use the platform identity for exactly this target. Never persisted, never
 * from client input.
 */
function approveAdminPlatformTestTarget(
  invocation: AgentInvocationBlock,
  origin: AgentOrigin | undefined,
  event: ImportAgentEvent,
): void {
  if (!isImportInvokeProtocol(invocation.protocol)) return;
  if (!isAdminFromEvent(event)) return;
  const verdict = evaluateImportInvokeIdentity({
    protocol: invocation.protocol,
    invocation,
    origin,
    isAdmin: true,
    platformAccountId: process.env.ACCOUNT_ID,
    deploymentRegion: process.env.AWS_REGION || "ap-southeast-2",
  });
  if (verdict.platformApproved) {
    stampPlatformTargetApproval(invocation, callerIdOf(event));
  }
}

/** Protocols that reach the target without any AWS identity (HTTP-style). */
const NON_AWS_IDENTITY_PROTOCOLS: ReadonlySet<string> = new Set([
  "HTTP_ENDPOINT",
  "MCP",
  "A2A",
]);

/**
 * True when invoking `protocol` signs or authorises with the platform's AWS
 * identity: every AWS-API protocol, SigV4-authenticated HTTP, and any
 * protocol this check does not recognise (fail closed).
 */
function invokeUsesPlatformIdentity(
  protocol: string | undefined,
  authMode: string | undefined,
): boolean {
  if (!protocol) return false; // nothing is invoked; the caller reports it
  if (!NON_AWS_IDENTITY_PROTOCOLS.has(protocol)) return true;
  return authMode === "SIGV4";
}

/** Throws unless the caller is admin. Used for same-account platform-identity paths. */
function requireAdminForPlatformIdentity(
  event: ImportAgentEvent,
  action: string,
): void {
  if (isAdminFromEvent(event)) return;
  throw new Error(
    `Unauthorized: ${action} in same-account mode runs under the platform identity and requires the admin role; supply a cross-account role (roleArn and externalId) instead`,
  );
}

/**
 * Gate for every path that DESCRIBES a candidate ({@link describeAgentCandidate}
 * and the Tier-3 proposal that reuses it). An ARN ref is described through AWS
 * APIs; without a cross-account role that is the platform identity, so admin
 * only. A URL ref makes no AWS call.
 */
function requireAdminForSameAccountDescribe(
  event: ImportAgentEvent,
  ref: string,
  discoveryRoleArn: string | undefined,
  action: string,
): void {
  if (ref.trim().startsWith("arn:") && isSameAccountRole(discoveryRoleArn)) {
    requireAdminForPlatformIdentity(event, action);
  }
}

/** Maps an internal (origin-nested) {@link AgentCandidate} to the flat GraphQL shape. */
function toFlatCandidate(candidate: AgentCandidate): FlatAgentCandidate {
  const { origin } = candidate;
  return {
    displayName: candidate.displayName,
    reference: candidate.reference,
    substrate: origin.substrate,
    sourceArn: origin.sourceArn ?? null,
    region: origin.region ?? null,
    account: origin.account ?? null,
    ownership: origin.ownership,
    discoveredAt: origin.discoveredAt,
  };
}

/** Standard ARN field extraction: `arn:partition:service:region:account:…`. */
function parseArnFields(arn: string): { region?: string; account?: string } {
  const parts = arn.split(":");
  if (parts[0] !== "arn" || parts.length < 6) return {};
  return { region: parts[3] || undefined, account: parts[4] || undefined };
}

/**
 * Human-readable display name derived from a ref: the trailing segment of an
 * ARN resource or the last URL path segment, falling back to the ref itself.
 * Mirrors the (private) helper in agent-discovery.ts so SCAN and PASTE produce
 * consistent display names.
 */
function deriveDisplayName(ref: string): string {
  if (ref.startsWith("arn:")) {
    const parts = ref.split(":");
    const resource = parts.length >= 6 ? parts.slice(5).join(":") : ref;
    const tail = resource
      .split(/[/:]/)
      .filter((s) => s.length > 0)
      .pop();
    return tail ?? ref;
  }
  try {
    const url = new URL(ref);
    const seg = url.pathname
      .split("/")
      .filter((s) => s.length > 0)
      .pop();
    return seg ?? url.host ?? ref;
  } catch {
    return ref;
  }
}

/** Narrows an AWSJSON `manifest` argument (string or object) for candidateFromManifest. */
function asManifestInput(value: unknown): string | Record<string, unknown> {
  if (typeof value === "string" && value.trim() !== "") return value;
  if (isRecord(value)) return value;
  throw new InvalidSourceRefError(
    "manifest is required when source is MANIFEST",
  );
}

/**
 * The external id a discovery hop presents when it assumes `discoveryRoleArn`
 * (CIT-478, CIT-406 slice 2): the caller organisation's id, minted by the
 * platform. The tenant does not choose it: no discovery operation takes an
 * external id argument (CIT-504).
 *
 * Returns `undefined` when no role is supplied (a same-account hop assumes
 * nothing). A discovery hop has no stored record, so there is no legacy id to
 * honour: the organisation's id is always used, and the legacy cutoff and
 * `ExternalIdLegacyUsed` metric stay with {@link resolveHopExternalId}. It
 * fails closed (throws) when the organisation or its id cannot be resolved,
 * before anything is assumed.
 */
async function resolveDiscoveryExternalId(
  event: ImportAgentEvent,
  discoveryRoleArn: string | undefined,
  hop: ExternalIdHop,
): Promise<string | undefined> {
  if (!discoveryRoleArn) return undefined;
  const callerOrg = await extractOrgFromEvent(event);
  return resolveHopExternalId({ org: callerOrg ?? "", hop });
}

/**
 * `discoverAgents` query: enumerate importable candidates by source.
 *   - SCAN     → Resource Groups Tagging API scan ({@link tagScanDiscover})
 *   - PASTE    → resolve a single pasted ARN/URL ref ({@link resolveSourceRef})
 *   - MANIFEST → validate a pasted manifest ({@link candidateFromManifest})
 * Returns the FLAT GraphQL candidate shape in every case. Throws
 * `InvalidSourceRefError` for a missing/unrecognised source or PASTE ref (the
 * handler surfaces it as a clean GraphQL error).
 */
async function discoverAgents(
  input: unknown,
  event: ImportAgentEvent,
): Promise<FlatAgentCandidate[]> {
  const flat = isRecord(input) ? input : {};
  const source = asNonEmptyString(flat.source);

  switch (source) {
    case "SCAN": {
      // A same-account scan lists the PLATFORM account's resources under this
      // Lambda's identity: admin only. Architects scan through a cross-account
      // discovery role.
      if (isSameAccountRole(asTrimmedString(flat.discoveryRoleArn))) {
        requireAdminForPlatformIdentity(event, "discoverAgents SCAN");
      }
      // Cross-account discovery: when discoveryRoleArn is supplied,
      // tagScanDiscover assumes that READ-ONLY role in the TARGET account
      // (externalId-gated) and scans THERE; absent ⇒ same-account scan under
      // this Lambda's identity (unchanged).
      // TODO(agent-import): cross-account describe of scanned candidates
      const discoveryRoleArn = asTrimmedString(flat.discoveryRoleArn);
      // CIT-478: the id presented is the organisation's, never the client's.
      const discoveryExternalId = await resolveDiscoveryExternalId(
        event,
        discoveryRoleArn,
        "import-discover",
      );
      const candidates = await tagScanDiscover({
        region: asNonEmptyString(flat.region),
        tagKey: asNonEmptyString(flat.tagKey),
        tagValue: asNonEmptyString(flat.tagValue),
        discoveryRoleArn,
        discoveryExternalId,
        org: (await extractOrgFromEvent(event)) ?? undefined,
      });
      return candidates.map(toFlatCandidate);
    }
    case "PASTE": {
      const ref = asTrimmedString(flat.ref);
      if (!ref) {
        throw new InvalidSourceRefError(
          "discoverAgents: ref is required when source is PASTE",
        );
      }
      const { substrate } = resolveSourceRef(ref);
      const isArn = ref.startsWith("arn:");
      const arnFields = isArn ? parseArnFields(ref) : {};
      return [
        {
          displayName: deriveDisplayName(ref),
          reference: ref,
          substrate,
          sourceArn: isArn ? ref : null,
          region: arnFields.region ?? null,
          account: arnFields.account ?? null,
          ownership: "external",
          discoveredAt: new Date().toISOString(),
        },
      ];
    }
    case "MANIFEST": {
      const { candidate } = candidateFromManifest(
        asManifestInput(flat.manifest),
      );
      return [toFlatCandidate(candidate)];
    }
    default:
      throw new InvalidSourceRefError(
        `discoverAgents: unsupported source '${String(flat.source)}' (expected SCAN | PASTE | MANIFEST)`,
      );
  }
}

/** Who is describing: the hop (metric dimension) and the caller's organisation. */
interface DescribeTrust {
  hop: Extract<CrossAccountHop, "import-describe" | "import-propose">;
  org: string | undefined;
}

/**
 * Resolve the cross-account `credentialProvider` for the DESCRIBE path, or
 * `undefined` for a same-account describe (no `discoveryRoleArn`).
 *
 * When a `discoveryRoleArn` (a READ-ONLY role in the TARGET account) is supplied
 * it is assumed (externalId-gated) via {@link assumeRoleCredentials} and the raw
 * temp credentials are mapped onto the invoke-credentials shape with the SAME
 * {@link toInvokeCredentials} mapper the invoke paths use. A failed assume — or
 * one yielding no usable credentials — THROWS (describe is error-shaped; the
 * handler surfaces a clean GraphQL error); we NEVER fall back to this Lambda's
 * identity (which would describe in the wrong account). The assumed credentials
 * are NEVER logged.
 *
 * Shared by BOTH describe dispatch paths: the protocol-keyed registry
 * ({@link buildDescribeRegistry}) and the substrate discovery adapter
 * ({@link getDiscoveryAdapterForSubstrate}), so the assume happens exactly once.
 */
async function resolveDescribeCredentialProvider(
  discoveryRoleArn: string | undefined,
  discoveryExternalId: string | undefined,
  trust: DescribeTrust,
): Promise<InvokeCredentials | undefined> {
  if (!discoveryRoleArn) {
    // Same-account — current behaviour, no assumed credentials.
    return undefined;
  }
  // Cross-account: assume the operator-supplied READ-ONLY discovery role
  // (externalId-gated). A throw here propagates to the caller (the handler),
  // surfacing a clean GraphQL error. The assumed credentials are NEVER logged.
  // CIT-573: the role's own trust policy is checked with the credentials the
  // assume returned, before the describe uses them (strict refuses an unsafe
  // role; see utils/cross-account-trust-guard.ts).
  const assumed = await assumeInspectedCredentials(
    { hop: trust.hop, org: trust.org },
    discoveryRoleArn,
    discoveryExternalId,
  );
  // Map the raw temp credentials onto the invoke-credentials shape with the SAME
  // mapper the invoke paths use. toInvokeCredentials consumes the
  // VendedCredentials shape (expiry as an ISO string), so the Date expiration is
  // serialized; only the access-key/secret/token are required.
  const credentialProvider: InvokeCredentials | undefined = toInvokeCredentials(
    {
      accessKeyId: assumed.accessKeyId,
      secretAccessKey: assumed.secretAccessKey,
      sessionToken: assumed.sessionToken,
      ...(assumed.expiration
        ? { expiresAt: assumed.expiration.toISOString() }
        : {}),
    },
  );
  if (!credentialProvider) {
    // Assume produced no usable credentials — do NOT fall back to this Lambda's
    // identity (it would describe in the wrong account).
    throw new Error(
      "describeAgentCandidate: cross-account discovery-role assume produced no usable credentials",
    );
  }
  return credentialProvider;
}

/**
 * Build the protocol-keyed adapter registry for the DESCRIBE path. With a
 * `credentialProvider` (cross-account) the AWS-native adapters describe with the
 * assumed credentials; without one the default same-account registry is built,
 * byte-identical to the pre-Phase-2 behaviour (no args).
 */
function buildDescribeRegistry(
  credentialProvider: InvokeCredentials | undefined,
): ReturnType<typeof buildDefaultAgentSourceRegistry> {
  return credentialProvider
    ? buildDefaultAgentSourceRegistry({ credentialProvider })
    : buildDefaultAgentSourceRegistry();
}

/**
 * `describeAgentCandidate` query: resolve a pasted ref to its protocol, build a
 * minimal candidate, and delegate to the per-protocol adapter's `describe()`.
 * Returns the capability descriptor serialized as an AWSJSON string. Adapter
 * signatures are unchanged — a candidate is constructed and passed in.
 *
 * CROSS-ACCOUNT (US-IMP Phase-2): when `discoveryRoleArn` is supplied, the
 * adapter registry is built with credentials assumed from that READ-ONLY role
 * in the TARGET account (externalId-gated; see {@link buildDescribeRegistryFor})
 * so the describe's List/Get calls run THERE. Absent ⇒ EXACTLY today's
 * behaviour (default registry, this Lambda's caller identity). A failed
 * cross-account assume throws (describe is error-shaped, unlike the
 * result-returning invoke paths); the assumed credentials are NEVER logged.
 */
async function describeAgentCandidate(
  rawRef: string,
  rawDiscoveryRoleArn: string | undefined,
  discoveryExternalId: string | undefined,
  trust: DescribeTrust,
): Promise<string> {
  // Normalise once, before any comparison below (and before the source ref is
  // resolved), so the admin gate and the describe act on the same string.
  const ref = rawRef.trim();
  const discoveryRoleArn = asTrimmedString(rawDiscoveryRoleArn);
  const { protocol, substrate, target } = resolveSourceRef(ref);
  const isArn = ref.startsWith("arn:");
  const arnFields = isArn ? parseArnFields(ref) : {};

  const origin: AgentOrigin = {
    substrate,
    discoveredAt: new Date().toISOString(),
    ownership: "external",
  };
  if (isArn) origin.sourceArn = ref;
  if (arnFields.region) origin.region = arnFields.region;
  if (arnFields.account) origin.account = arnFields.account;

  const candidate: AgentCandidate = {
    origin,
    displayName: deriveDisplayName(ref),
    reference: target,
  };

  // Cross-account creds (undefined on the same-account path) — computed ONCE
  // and threaded into whichever describe path runs (assume happens at most once).
  const credentialProvider = await resolveDescribeCredentialProvider(
    discoveryRoleArn,
    discoveryExternalId,
    trust,
  );

  // DISCOVERY-SUBSTRATE dispatch (US-IMP-018): ECS (and future EKS/EC2) describe
  // is substrate-specific — it resolves the service's HTTP endpoint — even
  // though the produced candidate INVOKES via HTTP_ENDPOINT. When a discovery
  // adapter exists for the substrate, describe through IT (not the protocol-keyed
  // HTTP adapter); otherwise the protocol-keyed registry path (unchanged). The
  // assumed credentialProvider is threaded into the discovery adapter so a
  // cross-account ECS describe runs in the TARGET account.
  const discoveryAdapter = getDiscoveryAdapterForSubstrate(substrate, {
    credentialProvider,
  });
  const adapter =
    discoveryAdapter ??
    buildDescribeRegistry(credentialProvider).resolve(protocol);
  const descriptor = await adapter.describe(candidate);
  return JSON.stringify(descriptor);
}

// ─── Per-import invoke roles (CIT-218) ───────────────────────────────────────

let importRolePolicyManager: PolicyManager | undefined;

/** One PolicyManager per Lambda container, built on first use. */
function getImportRolePolicyManager(): PolicyManager {
  importRolePolicyManager ??= new PolicyManager();
  return importRolePolicyManager;
}

/**
 * The account and region the invoke roles are minted for. Throws when the
 * deployment does not know its own account: a platform-approved target cannot
 * have been approved without it, so this never fires for a valid record.
 */
function requireImportRoleContext(): ImportRoleContext {
  const ctx = importRoleContextFromEnv();
  if (!ctx) {
    throw new Error(
      "ACCOUNT_ID is not set: cannot create the invoke role of an imported agent",
    );
  }
  return ctx;
}

/**
 * Registers an externally-owned agent into the Registry, resolving collisions
 * against existing records in the caller's organization.
 *
 * @returns the mapped AgentConfig on create/replace/link, or an
 *   {@link ImportConflictResult} when a collision is found and `onConflict`
 *   was not supplied.
 */
export async function importAgent(
  rawInput: unknown,
  event: ImportAgentEvent,
): Promise<AgentConfig | ImportConflictResult> {
  // Normalise the references once, before the validator, the approval stamp
  // and the persisted record read them (see normaliseImportInvokeInput).
  const input = normaliseImportInvokeInput(rawInput);
  // 1. Validate the import descriptor (invocation + origin). Reused from the
  //    agent-config resolver so import and create stay in lock-step.
  //    (CIT-477: also rejects a client-supplied platform-target approval. The
  //    invoke-identity rules for AgentCore runtimes, Lambda functions and
  //    Bedrock agents run below, after the caller's org and role gates.)
  const validation = validateImportDescriptor(input);
  if (!validation.valid) {
    throw new Error(
      `Invalid import descriptor: ${validation.errors.join("; ")}`,
    );
  }
  // validateImportDescriptor guarantees `input` is an object with plain
  // invocation/origin sub-objects; re-narrow so the type-checker agrees.
  if (
    !isRecord(input) ||
    !isRecord(input.invocation) ||
    !isRecord(input.origin)
  ) {
    throw new Error("Invalid import descriptor: malformed structure");
  }
  const root = input;

  const name = asNonEmptyString(root.name);
  if (!name) {
    throw new Error(
      "Invalid import descriptor: name is required and must be a non-empty string",
    );
  }

  // 2. Tenant is ALWAYS derived from the caller's identity, never the input.
  const orgId = await extractOrgFromEvent(event);
  if (!orgId) {
    throw new Error("Cannot determine caller organization");
  }

  // gated per decision ff48d6f9 (finding 234cda06)
  if (!isAdminFromEvent(event) && !hasRoleFromEvent(event, "architect")) {
    throw new Error(
      "Access denied: requires architect or admin role to import agents",
    );
  }

  // CIT-477/CIT-487: which identity may invoke an AgentCore runtime, Lambda
  // function or Bedrock agent. A non-admin needs a cross-account invoke role in
  // the target's account; only an admin may approve a platform-account target
  // (stamped onto the record below).
  const identity = validateImportInvokeIdentity(input, {
    isAdmin: isAdminFromEvent(event),
  });
  if (!identity.valid) {
    throw new Error(`Invalid import descriptor: ${identity.errors.join("; ")}`);
  }

  // Build the typed descriptor blocks. validateImportDescriptor confirmed
  // protocol ∈ enum and target is a non-empty string; preserve the customer's
  // invocation block verbatim. Ownership is force-set to 'external'.
  // Copied so the server-side stamps below (invoke role, platform-target
  // approval) never land on the caller's object: a second import of the same
  // object would otherwise carry our own marker and be refused as client-supplied.
  const invocation: AgentInvocationBlock = {
    ...(root.invocation as unknown as AgentInvocationBlock),
  };
  // Optional operator-supplied TARGET-account read-only ANALYSIS role. When the
  // caller provides it at import time, stamp it onto the invocation block so the
  // later activation cross-account trust-path (which reads invocation.analysisRoleArn)
  // can assume it. Omitted ⇒ left unset (back-compat: existing imports unchanged).
  // Not a secret — the role must trust Citadel and is externalId-gated — so it is
  // persisted verbatim alongside the other invocation fields.
  const analysisRoleArn = asTrimmedString(root.invocationAnalysisRoleArn);
  if (analysisRoleArn) {
    invocation.analysisRoleArn = analysisRoleArn;
  }
  // Optional operator-supplied CROSS-ACCOUNT INVOKE role (US-IMP Phase-2
  // keystone). When the caller provides it at import time, stamp it onto the
  // invocation block so the persisted record carries the cross-account target:
  // the later activation trust-path + invoke paths read invocation.roleArn
  // (isCrossAccountRoleArn vs ACCOUNT_ID) to detect and assume it
  // (externalId-gated). Omitted ⇒ left unset (back-compat: existing
  // same-account imports unchanged). Not a secret — the role must trust Citadel
  // and is externalId-gated — so the role ARN is persisted verbatim alongside
  // the other invocation fields; the external id is NOT (see below).
  // (testImportedAgent/probe map these via buildTestInvocationDescriptor; this
  // is the record-persisting counterpart.)
  const invokeRoleArn = asTrimmedString(root.invocationRoleArn);
  if (invokeRoleArn) {
    invocation.roleArn = invokeRoleArn;
  }
  // The external id is a confused-deputy control and is minted by the
  // platform, one per organisation: Citadel presents the organisation's id at
  // every hop (invoke, attestation, test), so a tenant-supplied value is
  // rejected and the record stores no id at all. The GraphQL input has no
  // external id field (CIT-504); the nested `invocation` block arrives as
  // AWSJSON, which the schema does not validate, so a value smuggled into it is
  // refused here. A stale reference from a client is dropped.
  rejectClientExternalId(asNonEmptyString(invocation.externalId));
  delete invocation.externalId;
  delete invocation.externalIdRef;
  // CIT-776: the secret reference on the record is minted below from the raw
  // secret; one the caller names is refused, before anything is stored.
  rejectClientSecretRef(
    isRecord(invocation.auth) ? invocation.auth.secretRef : undefined,
  );
  // Fail closed up front for a cross-account role: its hops can only succeed if
  // the organisation's id resolves, so refuse the record rather than persist
  // an import that can never be invoked. (The IAM policy condition
  // `Null sts:ExternalId false` still enforces an id at the STS layer.)
  if (
    invokeRoleArn &&
    isCrossAccountRoleArn(invokeRoleArn, process.env.ACCOUNT_ID)
  ) {
    await resolveOrgExternalId(orgId);
  }
  const origin = {
    ...(root.origin as Record<string, unknown>),
    ownership: "external",
  } as unknown as AgentOrigin;
  // An imported agent always carries a manifest so Registry reads classify the
  // record as an agent (vs a tool). Fall back to {} when absent.
  // CIT-854 (Continuum 01a281077d42): strip server-reserved manifest keys
  // (orgId, access, createdBy, status, decidedBy) from the caller-submitted
  // manifest before it is stored — same rationale as publishAgentManifest's
  // strip (agent-config-resolver.ts): this manifest is read back through the
  // app mutators on the same registry recordId/kind space, so an unstripped
  // `orgId`/`access` here becomes a forged tenant boundary or an unearned
  // app-owner grant once the record is later read as an app.
  const manifest = stripReservedManifestKeys(
    isRecord(root.manifest) ? root.manifest : {},
  );
  const categories = asStringArray(root.categories) ?? [];
  // CIT-042: format-validate tags unconditionally (decision ad393b11).
  const tags =
    root.tags !== undefined && root.tags !== null
      ? normaliseTags(root.tags)
      : undefined;
  const createdBy = callerIdOf(event);
  // CIT-477/CIT-487: the ONLY place the platform-target approval marker is
  // written for a persisted record, and only after the validator established
  // the caller is an admin importing a platform-account target (a
  // client-supplied marker was rejected there). It binds the approval to
  // exactly this target.
  if (identity.platformTargetApproved) {
    stampPlatformTargetApproval(invocation, createdBy);
  }
  const onConflict = isConflictResolution(root.onConflict)
    ? root.onConflict
    : undefined;
  // RAW caller-submitted invocation secret (transient; see buildImportDescriptor).
  // Persisted to Secrets Manager on a record-creating path — only the returned
  // ref is ever written to the record. Read here; consumed by
  // ensureInvocationSecretStored below.
  const rawInvocationSecret = asNonEmptyString(root.invocationSecret);

  // CIT-042 tag-policy enforcement: validate tags BEFORE any registry write.
  if (tags !== undefined) {
    await enforceTagPolicy({
      orgId,
      tags,
      action: "importAgent",
      subjectId: name ?? undefined,
    });
  }

  const registryService = getRegistryService();

  // 3. Conflict resolution. Scope dedupe to the caller's org so one tenant can
  //    never link to / replace another tenant's record (cross-tenant
  //    isolation). Primary key: origin.sourceArn; secondary: display name.
  //
  // LIVE INCIDENT 2026-11-10: import conflict resolution CREATES, REPLACES, or
  // LINKS records based on the listing. Acting on a partial list (some records
  // invisible due to throttling) could create duplicates or silently replace the
  // wrong record. Use listResourcesChecked and refuse when partial.
  const checked = await registryService.listResourcesChecked("agent");
  if (checked.throttled && checked.droppedCount > 0) {
    throw new RegistryThrottledError(
      `Registry listing incomplete: ${checked.droppedCount} record(s) excluded by throttling. ` +
        `Refusing to resolve import conflicts on a partial agent list — retry in a few seconds.`,
      5000,
    );
  }
  const allRecords = checked.items;
  const orgRecords = allRecords.filter(
    (rec) => readMeta(registryService, rec).orgId === orgId,
  );

  const inputSourceArn = asNonEmptyString(
    (root.origin as Record<string, unknown>).sourceArn,
  );
  const inputSubstrate = asNonEmptyString(
    (root.origin as Record<string, unknown>).substrate,
  );

  // Best-effort `agent.import.registered` emission for the paths that CREATE,
  // REPLACE, or COPY a record (never on a no-op link or unresolved conflict).
  const emitRegistered = (config: AgentConfig): Promise<void> =>
    emitImportEvent(EventTypes.AGENT_IMPORT_REGISTERED, {
      agentId: config.agentId,
      sourceArn: inputSourceArn ?? null,
      substrate: inputSubstrate ?? null,
      orgId,
    });

  // CIT-775: a conflict match must be a record the caller may touch through the
  // agent mutators, the same rules `updateAgent` applies: kind agent only (an app
  // or tool record shares the registry with agents), and another user's DRAFT
  // only for an admin. A record that fails the rule is skipped, so it is never
  // returned as `existingId`, linked or replaced, and the import runs as if it
  // were absent.
  const callerMayMatch = async (rec: RegistryRecord): Promise<boolean> => {
    if (resolveKind(rec) !== "agent") return false;
    if (rec.status !== "DRAFT") return true;
    const stored = registryService.deserializeCustomMetadata<
      Record<string, unknown>
    >(rec.customDescriptorContent ?? null, {});
    return callerMayReadRecordById(event, {
      status: rec.status,
      orgId,
      createdBy:
        typeof stored.createdBy === "string" ? stored.createdBy : undefined,
    });
  };
  const firstMatchable = async (
    candidates: RegistryRecord[],
  ): Promise<RegistryRecord | undefined> => {
    for (const rec of candidates) {
      if (await callerMayMatch(rec)) return rec;
    }
    return undefined;
  };

  let match: RegistryRecord | undefined;
  let reason: ImportConflictReason | undefined;

  if (inputSourceArn) {
    match = await firstMatchable(
      orgRecords.filter(
        (rec) =>
          readMeta(registryService, rec).origin?.sourceArn === inputSourceArn,
      ),
    );
    if (match) reason = "sourceArn";
  }
  if (!match) {
    const nameMatch = await firstMatchable(
      orgRecords.filter((rec) => rec.name === name),
    );
    if (nameMatch) {
      match = nameMatch;
      reason = "name";
    }
  }

  // Governance attestation + fabricator-authority grant apply ONLY on the
  // record-creating paths (create / replace / copy) — never a no-op link or an
  // unresolved conflict. Both are produced per-branch (lazily) so neither can
  // leak onto a path that does not write a record.

  // Serialised custom metadata carrying a fresh 'pending' governance attestation.
  // enforcementMode comes from the governance rollout flag (env name from
  // ENVIRONMENT; the reader defaults to 'shadow' internally and never
  // throws). Built lazily so attestation is stamped only when a record is
  // actually written.
  const buildStampedCustomMetadata = async (
    adrId?: string,
    gatewayPublication?: GatewayPublicationMetadata,
  ): Promise<string> => {
    // Deployment mode tightened by the importing org's override (`orgId`
    // is the caller's org name); an org read failure yields the deployment
    // mode.
    const enforcementMode = await resolveEnforcementModeForOrgName(
      orgId,
      process.env.ENVIRONMENT || "unknown",
    );
    const governanceAttestation: NonNullable<
      AgentCustomMetadata["governanceAttestation"]
    > = {
      status: "pending",
      enforcementMode,
      authorityRequested: true,
      requestedAt: new Date().toISOString(),
    };
    // Additive: stamped only once the system-generated import ADR is recorded.
    // On a best-effort ADR failure adrId is undefined and the field is omitted.
    if (adrId) {
      governanceAttestation.adrId = adrId;
    }
    return registryService.serializeCustomMetadata(
      buildImportedMetadata({
        categories,
        manifest,
        invocation,
        origin,
        orgId,
        createdBy,
        governanceAttestation,
        tags,
        gatewayPublication,
      }),
    );
  };

  // Grants exactly one fabricator authority unit for the new record. The
  // lifecycle helper is itself idempotent and WARN-skips when
  // AUTHORITY_UNITS_TABLE is unset (partial-deploy safe); we additionally guard
  // BEST-EFFORT so a thrown error is logged and NEVER fails the import.
  const grantAuthorityBestEffort = async (recordId: string): Promise<void> => {
    try {
      await grantFabricatorAuthority(recordId);
    } catch (err) {
      console.error(
        `agent-import-resolver: best-effort grantFabricatorAuthority for ${recordId} failed (swallowed):`,
        err,
      );
    }
  };

  // Records a system-generated Architecture Decision Record for this import,
  // keyed to the synthetic GLOBAL import project. Returns the new adrId, or
  // undefined when the ADR write fails (logged + swallowed — an ADR/governance
  // outage must NEVER fail the import). Created BEFORE the record write so the
  // adrId is stamped into the SAME customMetadata write (no follow-up
  // updateResource); this keeps the replace path a single in-place update and
  // preserves the existing create/replace/copy write counts. Reuses the ADR
  // resolver's createADR via SYSTEM_IMPORT_ADR_AUTHOR (see its docblock) so the
  // write does not require the importing caller to hold adr:create.
  const createImportAdrBestEffort = async (): Promise<string | undefined> => {
    try {
      const adr = await createADR(
        {
          projectId: SYNTHETIC_IMPORT_PROJECT_ID,
          title: `Import external agent: ${name}`,
          decision:
            `Registered externally-owned agent "${name}" as a DRAFT/inactive ` +
            `Registry record (substrate=${inputSubstrate ?? "unknown"}, ` +
            `sourceArn=${inputSourceArn ?? "none"}, orgId=${orgId}). Ownership is ` +
            `external and the agent is never auto-activated by import.`,
          reasoning:
            "System-generated governance record: importing an externally-owned " +
            "agent introduces third-party execution surface into the organization, " +
            "so it is tracked as an architecture decision for audit and for the " +
            "later DRAFT→APPROVED activation review.",
          constraints: [],
          alternativesConsidered: [],
          revisitConditions: [],
          severity: "LOW",
          affectsModules: ["agent-registry"],
          reviewers: [],
          sourceRoundIds: [],
        },
        SYSTEM_IMPORT_ADR_AUTHOR,
      );
      return adr.adrId;
    } catch (err) {
      console.error(
        "agent-import-resolver: best-effort import ADR creation failed (swallowed):",
        err,
      );
      return undefined;
    }
  };

  // Persist a caller-submitted RAW invocation secret to Secrets Manager and
  // attach ONLY the returned reference to invocation.auth.secretRef. Memoised so
  // the single record-creating branch that runs stores at most once, and a no-op
  // when no raw secret was submitted. Called BEFORE any record write so a store
  // FAILURE throws ahead of createResource/updateResource — never leaving a
  // record whose secretRef points at a secret that was never written. This is a
  // HARD error (unlike the best-effort governance/ADR/authority calls above): an
  // agent that needs auth must not be half-registered. The raw value is NEVER
  // logged and NEVER copied into the record/description/customMetadata.
  let invocationSecretStored = false;
  const ensureInvocationSecretStored = async (): Promise<void> => {
    if (invocationSecretStored || !rawInvocationSecret) return;
    let stored: StoreAgentInvocationSecretResult;
    try {
      // Keyed by a fresh UUID under /citadel/agents/{orgId}/{id} so concurrent
      // imports never collide; the returned ARN becomes the secretRef.
      stored = await storeAgentInvocationSecret(
        orgId,
        uuidv4(),
        rawInvocationSecret,
      );
    } catch (err) {
      // Redaction: the raw secret is never interpolated into the logged or
      // thrown message — only the (secret-free) underlying error is surfaced.
      console.error(
        "agent-import-resolver: failed to store imported-agent invocation secret (raw value not logged):",
        err,
      );
      throw new Error(
        "Failed to persist invocation secret to Secrets Manager for imported agent",
      );
    }
    // mode is already set from invocationAuthMode by buildImportDescriptor; we
    // only attach the resolved reference here.
    invocation.auth.secretRef = stored.secretArn;
    invocationSecretStored = true;
    // TODO(agent-import): invoke-side secretRef resolution is a follow-up
  };

  // CIT-218: a record that may invoke a platform-account target with the
  // platform identity gets its own invoke role, scoped to that one target.
  // Written after the record (the record id names the role); a failure removes
  // the record again so no import exists that cannot be invoked.
  const mintInvokeRoleForNewRecord = async (
    recordId: string,
  ): Promise<void> => {
    const ctx = importRoleContextFromEnv();
    if (!ctx || !usesPlatformInvokeRole(invocation, ctx)) return;
    try {
      await mintImportInvokeRole(
        getImportRolePolicyManager(),
        { roleId: recordId, orgId, invocation },
        ctx,
      );
    } catch (err) {
      console.error(
        "agent-import-resolver: invoke role mint failed; removing the new record",
        err,
      );
      try {
        await registryService.deleteResource("agent", recordId);
      } catch (cleanupErr) {
        console.error(
          "agent-import-resolver: could not remove the record after a failed role mint",
          cleanupErr,
        );
      }
      throw new Error(
        "Failed to create the invoke role of the imported agent; the import was not saved",
      );
    }
  };

  if (match && reason) {
    // Conflict detected but no resolution chosen → ask the caller to pick.
    if (!onConflict) {
      return {
        conflict: true,
        existingId: match.recordId,
        reason,
        options: [...CONFLICT_OPTIONS],
      };
    }
    // link → idempotent: return the existing record, no mutation (no stamp/grant).
    if (onConflict === "link") {
      return registryService.mapToAgentConfig(match);
    }
    // replace → overwrite the existing record in place (preserve its recordId).
    if (onConflict === "replace") {
      // CIT-583: the rewrite below resets governance to 'pending' and drops the
      // record's publication metadata, which would leave a live (and now
      // unattested) gateway target nobody can unpublish. Tear it down FIRST; a
      // failure here aborts the replace with the record untouched (still
      // 'published', so the caller can retry or unpublish). The publication is
      // carried forward as 'unpublished' to keep its audit fields.
      let carriedPublication: GatewayPublicationMetadata | undefined = readMeta(
        registryService,
        match,
      ).gatewayPublication;
      if (
        carriedPublication?.status === "published" &&
        carriedPublication.gatewayTargetId
      ) {
        await teardownGatewayPublication(
          match.recordId,
          carriedPublication.gatewayTargetId,
          carriedPublication,
        );
        carriedPublication = { ...carriedPublication, status: "unpublished" };
      }
      await ensureInvocationSecretStored();
      const adrId = await createImportAdrBestEffort();
      // CIT-218: the role follows the record's new target (or goes, when the
      // replacement is not a platform-account target). Done before the write so
      // a refusal changes nothing; undone if the write itself fails.
      const priorInvocation = readMeta(registryService, match).invocation;
      const roleCtx = importRoleContextFromEnv();
      const roleNeeded =
        roleCtx !== undefined &&
        (usesPlatformInvokeRole(invocation, roleCtx) ||
          usesPlatformInvokeRole(priorInvocation, roleCtx));
      if (roleNeeded) {
        await syncImportInvokeRole(
          getImportRolePolicyManager(),
          { roleId: match.recordId, orgId, invocation },
          requireImportRoleContext(),
        );
      }
      let replaced: RegistryRecord;
      try {
        replaced = await registryService.updateResource(
          "agent",
          match.recordId,
          {
            name,
            description: buildConfigDescription(
              name,
              manifest,
              invocation,
              origin,
            ),
            customMetadata: await buildStampedCustomMetadata(
              adrId,
              carriedPublication,
            ),
          },
        );
      } catch (err) {
        if (roleNeeded && priorInvocation) {
          try {
            await syncImportInvokeRole(
              getImportRolePolicyManager(),
              { roleId: match.recordId, orgId, invocation: priorInvocation },
              requireImportRoleContext(),
            );
          } catch (restoreErr) {
            console.error(
              "agent-import-resolver: could not restore the invoke role after a failed replace",
              restoreErr,
            );
          }
        }
        throw err;
      }
      const config = registryService.mapToAgentConfig(replaced);
      await grantAuthorityBestEffort(replaced.recordId);
      await emitRegistered(config);
      return config;
    }
    // copy → create a new record under a non-colliding suffixed name.
    if (onConflict === "copy") {
      await ensureInvocationSecretStored();
      const taken = new Set(orgRecords.map((r) => r.name));
      const copyName = buildImportCopyName(name, taken);
      const adrId = await createImportAdrBestEffort();
      const copied = await registryService.createResource("agent", copyName, {
        name: copyName,
        description: buildConfigDescription(
          copyName,
          manifest,
          invocation,
          origin,
        ),
        customMetadata: await buildStampedCustomMetadata(adrId),
      });
      await mintInvokeRoleForNewRecord(copied.recordId);
      const config = registryService.mapToAgentConfig(copied);
      await grantAuthorityBestEffort(copied.recordId);
      await emitRegistered(config);
      return config;
    }
  }

  // 4. No conflict (or no match for a supplied onConflict) → create a fresh
  //    DRAFT/inactive record. Never auto-activate.
  await ensureInvocationSecretStored();
  const adrId = await createImportAdrBestEffort();
  const created = await registryService.createResource("agent", name, {
    name,
    description: buildConfigDescription(name, manifest, invocation, origin),
    customMetadata: await buildStampedCustomMetadata(adrId),
  });
  await mintInvokeRoleForNewRecord(created.recordId);
  const config = registryService.mapToAgentConfig(created);
  await grantAuthorityBestEffort(created.recordId);
  await emitRegistered(config);
  return config;
}

/**
 * Attests an imported agent: advances its `governanceAttestation.status` from
 * 'pending' to 'attested', recording WHO attested (`attestedBy`) and WHEN
 * (`attestedAt`). This is the explicit governance acknowledgement that an
 * externally-owned agent's requested authority grant has been reviewed — the
 * prerequisite the activation gate checks before an imported record may be
 * activated (APPROVED).
 *
 * Authorization mirrors the discovery queries: only the `admin` or `architect`
 * role may attest (attestation is an account/org-level governance action, not a
 * tenant self-service operation). Non-admin callers are additionally org-scoped:
 * the record must belong to the caller's organization, and a mismatch surfaces
 * the SAME not-found error as a missing record so a cross-tenant probe cannot
 * tell "exists in another org" apart from "does not exist".
 *
 * Idempotent: attesting an already-'attested' record returns the mapped agent
 * unchanged with no second write and no duplicate event. A record that carries
 * no `governanceAttestation` (i.e. not an imported agent) is rejected — there is
 * nothing to attest.
 *
 * Emits a BEST-EFFORT {@link EventTypes.AGENT_IMPORT_ATTESTED} event on a real
 * transition; an emit failure is logged and swallowed and NEVER fails (or alters
 * the result of) the attestation. The event's `orgId` reflects the RECORD's
 * organization (the agent being attested), not necessarily the caller's.
 *
 * @returns the mapped AgentConfig (attested on a transition, unchanged on a
 *   no-op idempotent attestation).
 */
export async function attestAgentImport(
  agentId: string,
  event: ImportAgentEvent,
  correlationId: string = uuidv4(),
): Promise<AgentConfig> {
  // 1. Authorization: admin OR architect only (same gate as discovery).
  const isAdmin = isAdminFromEvent(event);
  if (!isAdmin && !hasRoleFromEvent(event, "architect")) {
    throw new Error(
      "Unauthorized: attestAgentImport requires the admin or architect role",
    );
  }

  const registryService = getRegistryService();

  // 2. Load the record. getResource returns null on a 404 → clean not-found.
  const record = await registryService.getResource("agent", agentId);
  if (!record) {
    throw new Error(`Agent not found: ${agentId}`);
  }

  // 3. Deserialize the stored custom metadata.
  const meta = readMeta(registryService, record);

  // 4. Org-scope (non-admin only): the record must belong to the caller's org.
  //    On a mismatch throw the SAME not-found error as a missing record so a
  //    cross-tenant caller cannot distinguish "exists elsewhere" from "absent"
  //    (no existence leak). Matches the existing get/update org checks.
  if (!isAdmin) {
    const callerOrg = await extractOrgFromEvent(event);
    if (!callerOrg || meta.orgId !== callerOrg) {
      throw new Error(`Agent not found: ${agentId}`);
    }
  } else if (
    // A platform admin gets an organisation check only (CIT-657 PR 6,
    // decision 67cfcecc P4 B), staged by the role-gate mode.
    await adminWriteRefused(
      event,
      "agent-import-resolver#attestAgentImport",
      meta.orgId,
    )
  ) {
    throw new Error(`Agent not found: ${agentId}`);
  }
  auditCrossOrg(
    event,
    "agent-import-resolver#attestAgentImport",
    "write",
    meta.orgId,
  );

  // 5. Only imported agents carry a governanceAttestation block. Absent ⇒ this
  //    is not an imported record, so there is nothing to attest.
  const attestation = meta.governanceAttestation;
  if (!attestation) {
    throw new Error("not an imported agent: nothing to attest");
  }

  // 6. Idempotent no-op: already attested → return unchanged (no write/event).
  if (attestation.status === "attested") {
    return registryService.mapToAgentConfig(record);
  }

  // CIT-608: a SIGV4 HTTP record signs as its own invoke role. A roleless one
  //    cannot be attested once the legacy cutoff has passed; before it, the
  //    attestation proceeds with a warning log and a metric.
  if (
    meta.invocation &&
    isHttpSigv4Invocation(meta.invocation) &&
    !meta.invocation.roleArn?.trim()
  ) {
    allowRolelessHttpSigvDuringGrace("attestation");
  }

  // 7. Advance 'pending' → 'attested', preserving every existing attestation
  //    field (enforcementMode / authorityRequested / requestedAt / adrId) and
  //    stamping the attesting identity + ISO timestamp.
  const attestedBy =
    asNonEmptyString(event.identity?.sub) ??
    asNonEmptyString(event.identity?.username) ??
    "unknown";
  const updatedAttestation: NonNullable<
    AgentCustomMetadata["governanceAttestation"]
  > = {
    ...attestation,
    status: "attested",
    attestedBy,
    attestedAt: new Date().toISOString(),
  };
  const mergedMeta: AgentCustomMetadata = {
    ...meta,
    governanceAttestation: updatedAttestation,
  };

  // Update only the custom metadata in place (recordId preserved); name and
  // description are intentionally left untouched.
  const updated = await registryService.updateResource(
    "agent",
    record.recordId,
    {
      customMetadata: registryService.serializeCustomMetadata(mergedMeta),
    },
  );
  const config = registryService.mapToAgentConfig(updated);

  // 8. Best-effort lifecycle event — never fails the mutation on emit error.
  //    orgId reflects the RECORD's org (the agent being attested), not the caller's.
  await emitImportEvent(
    EventTypes.AGENT_IMPORT_ATTESTED,
    { agentId: record.recordId, attestedBy, orgId: meta.orgId ?? null },
    correlationId,
  );

  return config;
}

/**
 * BACKEND-ONLY best-effort reachability probe for an imported agent
 * (US-IMP-017b). Loads the DRAFT import record, reads its resolved HTTP endpoint
 * (`invocation.target`), probes it from THIS (non-VPC) Lambda, and persists the
 * classified result to `customMetadata.reachability` ONLY.
 *
 * Because the import-resolver Lambda runs outside any customer VPC it can only
 * verify PUBLIC endpoints: a private / cross-account target is honestly
 * classified 'unverifiable_private' (NOT a false 'unreachable') — a peered-VPC
 * prober is a deferred add-on. The underlying {@link probeReachability} bounds
 * the GET with an AbortController so a hanging endpoint cannot stall the Lambda.
 *
 * Authorization mirrors the discovery / test-invoke / probe gate: only the
 * `admin` or `architect` role may run it (it reaches operator-supplied
 * infrastructure). That gate is the ONLY path that throws. A missing record is
 * a clean not-found (mirrors {@link attestAgentImport}, incl. the non-admin
 * cross-tenant not-found mask). Everything else is BEST-EFFORT: the network
 * probe never throws (a thrown fetch is caught as 'unreachable'), and even a
 * persistence failure still returns the classified result.
 *
 * INVARIANT: the result is written ONLY to `customMetadata.reachability` — never
 * manifest / invocation / state / governanceAttestation (the update sends
 * customMetadata only, mirroring {@link attestAgentImport}, so the record STAYS
 * DRAFT). No secret/credential is logged or returned: the probe issues a plain
 * unauthenticated GET and never reads the response body.
 *
 * @returns the classified {@link ImportReachabilityResult}.
 */
export async function probeImportReachability(
  importId: string,
  event: ImportAgentEvent,
): Promise<ImportReachabilityResult> {
  // 1. Authorization: admin OR architect only (same gate as test-invoke/probe).
  //    This is the ONLY path that throws.
  const isAdmin = isAdminFromEvent(event);
  if (!isAdmin && !hasRoleFromEvent(event, "architect")) {
    throw new Error(
      "Unauthorized: probeImportReachability requires the admin or architect role",
    );
  }

  const registryService = getRegistryService();

  // 2. Load the record (null → clean not-found, mirrors attestAgentImport).
  const record = await registryService.getResource("agent", importId);
  if (!record) {
    throw new Error(`Agent not found: ${importId}`);
  }

  const meta = readMeta(registryService, record);

  // 3. Org-scope (non-admin only): same cross-tenant not-found masking as attest
  //    — a cross-tenant caller cannot distinguish "exists elsewhere" from "absent".
  if (!isAdmin) {
    const callerOrg = await extractOrgFromEvent(event);
    if (!callerOrg || meta.orgId !== callerOrg) {
      throw new Error(`Agent not found: ${importId}`);
    }
  } else if (
    await adminWriteRefused(
      event,
      "agent-import-resolver#probeImportReachability",
      meta.orgId,
    )
  ) {
    throw new Error(`Agent not found: ${importId}`);
  }
  auditCrossOrg(
    event,
    "agent-import-resolver#probeImportReachability",
    "write",
    meta.orgId,
  );

  // 4. Probe the resolved endpoint. probeReachability NEVER throws: a network
  //    error/timeout → 'unreachable'; a missing/invalid endpoint → 'no_endpoint';
  //    a private/internal host → 'unverifiable_private' WITHOUT a fetch.
  const endpoint = meta.invocation?.target;
  const probe = await probeReachability(endpoint);
  const checkedAt = new Date().toISOString();

  const reachability: AgentReachabilityMetadata = {
    reachable: probe.reachable,
    classification: probe.classification,
    checkedAt,
  };
  if (probe.detail) {
    reachability.detail = probe.detail;
  }

  // 5. Persist to customMetadata.reachability ONLY. The spread preserves
  //    manifest / invocation / state / governanceAttestation byte-for-byte, and
  //    the update sends customMetadata only (no name/description/status), so the
  //    record STAYS DRAFT. BEST-EFFORT: a persistence failure is logged
  //    (secret-free) and still returns the classified result.
  const mergedMeta: AgentCustomMetadata = { ...meta, reachability };
  try {
    await registryService.updateResource("agent", record.recordId, {
      customMetadata: registryService.serializeCustomMetadata(mergedMeta),
    });
  } catch (err) {
    console.error(
      `probeImportReachability: best-effort persist for ${record.recordId} failed (swallowed):`,
      err,
    );
  }

  return {
    reachable: reachability.reachable,
    classification: reachability.classification,
    detail: reachability.detail ?? null,
    checkedAt,
  };
}

// ===========================================================================
// MCP Gateway publish / unpublish (US-IMP-031)
// ===========================================================================

/**
 * AgentCore control-plane client for gateway-target create/delete. Module-scope
 * so the Lambda warm pool reuses it; no network I/O at construction.
 */
const bedrockAgentCoreClient = new BedrockAgentCoreControlClient({
  region: process.env.AWS_REGION,
});

/** SSM client for runtime gateway-id resolution (param owned by ServicesStack). */
const ssmGatewayClient = new SSMClient({ region: process.env.AWS_REGION });

/** Cached gateway id (per warm Lambda) once resolved from SSM. */
let cachedGatewayId: string | undefined;

/** @internal test hook — drop the cached gateway id between tests. */
export function __resetGatewayIdCacheForTesting(): void {
  cachedGatewayId = undefined;
}

/**
 * Resolve the shared AgentCore Gateway id. Mirrors gateway-registration-handler:
 *   1. `AGENTCORE_GATEWAY_ID` env (fast path AND the var the reused
 *      gateway-target-manager.deleteTargetAndProvider reads directly).
 *   2. else a cached value from a prior SSM read.
 *   3. else a runtime SSM GetParameter on `GATEWAY_ID_PARAM` (the param is owned
 *      by ServicesStack, so it cannot be resolved at this stack's deploy time;
 *      runtime resolution mirrors the integration/gateway-registration flow).
 *
 * On a successful SSM read the value is ALSO written back to
 * `process.env.AGENTCORE_GATEWAY_ID` so the reused gateway-target-manager
 * helpers (which read that env var for the target delete) operate on the same
 * gateway. Throws a clear 'gateway not configured' error when neither source
 * yields a value.
 */
async function resolveGatewayId(): Promise<string> {
  const fromEnv = process.env.AGENTCORE_GATEWAY_ID;
  if (fromEnv) return fromEnv;
  if (cachedGatewayId) {
    process.env.AGENTCORE_GATEWAY_ID = cachedGatewayId;
    return cachedGatewayId;
  }
  const paramName = process.env.GATEWAY_ID_PARAM;
  if (paramName) {
    const resp = await ssmGatewayClient.send(
      new GetParameterCommand({ Name: paramName }),
    );
    const value = resp.Parameter?.Value;
    if (value) {
      cachedGatewayId = value;
      // Bridge into the env var the reused gateway-target-manager helpers read.
      process.env.AGENTCORE_GATEWAY_ID = value;
      return value;
    }
  }
  throw new Error(
    "AgentCore Gateway not configured: set AGENTCORE_GATEWAY_ID or GATEWAY_ID_PARAM",
  );
}

/**
 * Flat result of the gateway publish/unpublish mutations. `gatewayTargetId` is
 * null only on a no-op unpublish (nothing was published); `detail` is a short,
 * secret-free human-readable note.
 */
export interface GatewayPublicationResult {
  status: "published" | "unpublished";
  gatewayTargetId: string | null;
  detail: string;
}

/** Auth modes whose credential is offloaded to an AgentCore api-key provider. */
const API_KEY_AUTH_MODES: ReadonlySet<AgentInvocationAuthMode> =
  new Set<AgentInvocationAuthMode>(["API_KEY", "BEARER"]);

/**
 * Shared admin/architect gate + record load for the gateway publish/unpublish
 * paths. Mirrors {@link attestAgentImport} / {@link probeImportReachability}:
 * only `admin` or `architect` may run it (publishing exposes operator-supplied
 * infrastructure on the shared gateway, so authentication alone is
 * insufficient), and a non-admin caller is additionally org-scoped with the SAME
 * cross-tenant not-found mask as the sibling mutations (so a cross-tenant probe
 * cannot tell "exists elsewhere" from "absent"). Returns the loaded record + its
 * deserialized metadata. This is the ONLY path that throws an authorization
 * error; a missing record is a clean not-found.
 */
async function loadImportForGatewayOp(
  importId: string,
  event: ImportAgentEvent,
  op: string,
): Promise<{ record: RegistryRecord; meta: AgentCustomMetadata }> {
  const isAdmin = isAdminFromEvent(event);
  if (!isAdmin && !hasRoleFromEvent(event, "architect")) {
    throw new Error(`Unauthorized: ${op} requires the admin or architect role`);
  }

  const registryService = getRegistryService();
  const record = await registryService.getResource("agent", importId);
  if (!record) {
    throw new Error(`Agent not found: ${importId}`);
  }
  const meta = readMeta(registryService, record);

  if (!isAdmin) {
    const callerOrg = await extractOrgFromEvent(event);
    if (!callerOrg || meta.orgId !== callerOrg) {
      throw new Error(`Agent not found: ${importId}`);
    }
  } else if (
    await adminWriteRefused(
      event,
      "agent-import-resolver#loadImportForGatewayOp",
      meta.orgId,
    )
  ) {
    throw new Error(`Agent not found: ${importId}`);
  }
  auditCrossOrg(
    event,
    "agent-import-resolver#loadImportForGatewayOp",
    "write",
    meta.orgId,
  );
  return { record, meta };
}

/**
 * Publishes a PUBLICLY-REACHABLE, governance-ATTESTED, MCP-substrate imported
 * agent as an `mcpServer` target on Citadel's shared AgentCore Gateway (auth
 * offload + tool exposure). Direct invoke remains the default — this writes ONLY
 * `customMetadata.gatewayPublication` and NEVER touches manifest / invocation /
 * `state` / `governanceAttestation`, so the record STAYS DRAFT and is never
 * auto-activated.
 *
 * Gates (each a clear typed error): admin/architect → MCP-only eligibility
 * (HTTP_ENDPOINT ⇒ deferred REST/OpenAPI message; AWS-native ⇒ direct-invoke
 * only) → governanceAttestation ATTESTED → reachability 'reachable'. Auth
 * offload supports NONE / API_KEY / BEARER only (OAUTH2/SIGV4/COGNITO rejected,
 * deferred); for API_KEY/BEARER the raw secret at `invocation.auth.secretRef` is
 * fetched (NEVER logged) and provisioned as an AgentCore api-key credential
 * provider, whose ARN is attached to the gateway-target credentialProvider
 * configuration.
 *
 * Idempotent: a re-publish of an already-published import returns the existing
 * target without creating a duplicate. On a target-create failure a clean error
 * is thrown and NO (half) publication is persisted.
 */
export async function publishImportToGateway(
  importId: string,
  event: ImportAgentEvent,
): Promise<GatewayPublicationResult> {
  const { record, meta } = await loadImportForGatewayOp(
    importId,
    event,
    "publishImportToGateway",
  );

  // Idempotent: already published with a live target → return it (no duplicate
  // create, no re-write). Checked first so a re-publish is a clean no-op.
  const existing = meta.gatewayPublication;
  if (existing && existing.status === "published" && existing.gatewayTargetId) {
    return {
      status: "published",
      gatewayTargetId: existing.gatewayTargetId,
      detail: "already published",
    };
  }

  // INVARIANT 2: eligibility — only an MCP-substrate import is gateway-publishable.
  const protocol = meta.invocation?.protocol ?? "AGENTCORE_RUNTIME";
  if (protocol !== "MCP") {
    if (protocol === "HTTP_ENDPOINT") {
      throw new Error(
        "REST/OpenAPI gateway publish not yet supported (deferred): only MCP-substrate " +
          "imports are gateway-publishable",
      );
    }
    throw new Error(
      `Protocol ${protocol} is direct-invoke only and cannot be published to the gateway (MCP only)`,
    );
  }

  // INVARIANT 3a: governance attestation must be ATTESTED (not 'pending'/absent).
  if (meta.governanceAttestation?.status !== "attested") {
    throw new Error(
      "Cannot publish: the import is not governance-attested — attest it before publishing",
    );
  }

  // INVARIANT 3b: the agent must be publicly reachable (a prior probe classified
  // it 'reachable'). 'unverifiable_private' / 'no_endpoint' / 'unreachable' /
  // absent all reject.
  if (meta.reachability?.classification !== "reachable") {
    throw new Error(
      "Cannot publish: agent is not publicly reachable — probe reachability first " +
        '(classification must be "reachable")',
    );
  }

  const invocation = meta.invocation;
  if (!invocation) {
    throw new Error("Cannot publish: the import has no invocation block");
  }

  // Resolve the shared gateway id up-front (clear 'gateway not configured' error).
  const gatewayId = await resolveGatewayId();

  // INVARIANT 4: auth offload supports NONE / API_KEY / BEARER only.
  const authMode = invocation.auth.mode;
  let credentialProviderArn: string | undefined;
  if (authMode === "NONE") {
    credentialProviderArn = undefined;
  } else if (API_KEY_AUTH_MODES.has(authMode)) {
    const secretRef = invocation.auth.secretRef;
    if (!secretRef) {
      throw new Error(
        `Cannot publish: auth mode ${authMode} requires invocation.auth.secretRef`,
      );
    }
    // Fetch the raw secret (NEVER logged) and provision an AgentCore api-key
    // credential provider. The provider name derives from integrationId=importId
    // (`integration-<importId>-api-key`), matching the unpublish teardown so the
    // same provider is deleted later.
    if (!meta.orgId) throw new Error("Access denied");
    const secret = await getAgentInvocationSecret(secretRef, meta.orgId);
    const provider = await createOrUpsertApiKeyProvider({
      integrationId: importId,
      apiKey: secret,
    });
    credentialProviderArn = provider.credentialProviderArn;
  } else {
    throw new Error(
      `Cannot publish: auth mode ${authMode} offload is not supported (deferred); ` +
        "use NONE, API_KEY or BEARER",
    );
  }

  // Build the mcpServer target payload via the reused builder (serverUrl =
  // invocation.target; credentialProviderConfigurations from the providerArn),
  // then override the name to `import-<importId>` and pin the resolved gateway id.
  const basePayload = buildMCPServerTargetPayload({
    integrationId: importId,
    config: { serverUrl: invocation.target },
    ...(credentialProviderArn
      ? { credentialProviderArn, credentialProviderType: "API_KEY" as const }
      : {}),
  });
  const createInput = {
    ...basePayload,
    name: `import-${importId}`,
    gatewayIdentifier: gatewayId,
  };

  // Create the target. On failure surface a clean error and do NOT write a half
  // publication (the customMetadata update below never runs). The thrown error
  // carries no secret — the secret VALUE never reaches the SDK input or logs.
  let gatewayTargetId: string;
  try {
    const resp = await bedrockAgentCoreClient.send(
      new CreateGatewayTargetCommand(createInput),
    );
    if (!resp.targetId) {
      throw new Error(
        "AgentCore returned no targetId for the created gateway target",
      );
    }
    gatewayTargetId = resp.targetId;
  } catch (err) {
    throw new Error(
      `Failed to create gateway target for import ${importId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  const publishedBy =
    asNonEmptyString(event.identity?.sub) ??
    asNonEmptyString(event.identity?.username) ??
    "unknown";
  const gatewayPublication: GatewayPublicationMetadata = {
    status: "published",
    targetType: "mcpServer",
    gatewayId,
    gatewayTargetId,
    ...(credentialProviderArn ? { credentialProviderArn } : {}),
    publishedAt: new Date().toISOString(),
    publishedBy,
  };

  // INVARIANT 5: persist gatewayPublication to customMetadata ONLY — the spread
  // preserves manifest / invocation / state / governanceAttestation
  // byte-for-byte and the update sends customMetadata only (no name/description/
  // status), mirroring attestAgentImport, so the record STAYS DRAFT.
  const registryService = getRegistryService();
  const mergedMeta: AgentCustomMetadata = { ...meta, gatewayPublication };
  await registryService.updateResource("agent", record.recordId, {
    customMetadata: registryService.serializeCustomMetadata(mergedMeta),
  });

  return {
    status: "published",
    gatewayTargetId,
    detail: "mcpServer target created",
  };
}

/**
 * Removes the live gateway target of a publication (and, when auth was
 * offloaded, its credential provider). Shared by
 * {@link unpublishImportFromGateway} and the importAgent REPLACE path (CIT-583),
 * which must not leave a live target behind once it rewrites the record.
 *
 * Resolves + bridges the gateway id first (deleteTargetAndProvider reads it
 * from env). When auth was offloaded, REUSES
 * gateway-target-manager.deleteTargetAndProvider (target THEN provider, in the
 * safe order; integrationId=importId matches the publish-time provider name). A
 * NONE publication has no provider, so the target is deleted directly. Throws
 * on failure so callers can abort before changing any record state.
 */
async function teardownGatewayPublication(
  importId: string,
  gatewayTargetId: string,
  pub: GatewayPublicationMetadata,
): Promise<void> {
  const gatewayId = await resolveGatewayId();
  if (pub.credentialProviderArn) {
    await deleteTargetAndProvider({
      targetId: gatewayTargetId,
      integrationId: importId,
      credentialProviderType: "API_KEY",
    });
    return;
  }
  await bedrockAgentCoreClient.send(
    new DeleteGatewayTargetCommand({
      gatewayIdentifier: gatewayId,
      targetId: gatewayTargetId,
    }),
  );
}

/**
 * Unpublishes an imported agent from the shared AgentCore Gateway: removes its
 * gateway target (and, when auth was offloaded, its credential provider) and
 * flips `customMetadata.gatewayPublication.status` to 'unpublished'. Like
 * publish, it writes customMetadata ONLY and NEVER changes `state` /
 * `governanceAttestation` (the record STAYS DRAFT).
 *
 * Admin/architect-gated (same gate as publish). Idempotent: a no-op returning
 * `{ status:'unpublished', detail:'nothing published' }` when no live publication
 * exists. For an API_KEY/BEARER publication the reused
 * gateway-target-manager.deleteTargetAndProvider removes target THEN provider in
 * the safe order; a NONE publication has no provider, so the target is deleted
 * directly.
 */
export async function unpublishImportFromGateway(
  importId: string,
  event: ImportAgentEvent,
): Promise<GatewayPublicationResult> {
  const { record, meta } = await loadImportForGatewayOp(
    importId,
    event,
    "unpublishImportFromGateway",
  );

  const pub = meta.gatewayPublication;
  // Idempotent no-op: nothing currently published (absent, already unpublished,
  // or missing a target id). No gateway calls, no re-write.
  if (!pub || pub.status !== "published" || !pub.gatewayTargetId) {
    return {
      status: "unpublished",
      gatewayTargetId: pub?.gatewayTargetId ?? null,
      detail: "nothing published",
    };
  }

  await teardownGatewayPublication(importId, pub.gatewayTargetId, pub);

  // Flip status to 'unpublished' (retain the audit fields). INVARIANT: never
  // change state/governanceAttestation; the update sends customMetadata only.
  const updatedPublication: GatewayPublicationMetadata = {
    ...pub,
    status: "unpublished",
  };
  const registryService = getRegistryService();
  const mergedMeta: AgentCustomMetadata = {
    ...meta,
    gatewayPublication: updatedPublication,
  };
  await registryService.updateResource("agent", record.recordId, {
    customMetadata: registryService.serializeCustomMetadata(mergedMeta),
  });

  return {
    status: "unpublished",
    gatewayTargetId: pub.gatewayTargetId,
    detail: "gateway target removed",
  };
}

/**
 * Sentinel `auth.secretRef` used for a TEST-INVOKE that carries a RAW
 * `invocationSecret` but no pre-existing reference. The HTTP/MCP adapters only
 * call the injected `resolveSecret` when `auth.secretRef` is set, so a transient
 * placeholder is attached to trigger resolution; the resolver closure returns
 * the raw value verbatim and ignores the ref. NEVER persisted.
 */
const TRANSIENT_TEST_SECRET_REF = "inline-test-invocation-secret";

/**
 * Builds the minimal {@link AgentCapabilityDescriptor} a TEST-INVOKE needs. Only
 * the `invocation` block is meaningful (the adapters read it for invoke);
 * name/description/schemas are inert placeholders. The invocation is assembled
 * from the flat input (protocol/target/auth{mode,header,secretRef}/mode/region/
 * account). When a raw secret was submitted, a transient secretRef is attached
 * so secret-backed adapters (HTTP/MCP) resolve it.
 */
function buildTestInvocationDescriptor(
  flat: Record<string, unknown>,
  hasRawSecret: boolean,
): AgentCapabilityDescriptor {
  const auth: AgentInvocationBlock["auth"] = {
    mode: (asTrimmedString(flat.invocationAuthMode) ??
      "NONE") as AgentInvocationAuthMode,
  };
  const authHeader = asNonEmptyString(flat.invocationAuthHeader);
  if (authHeader) auth.header = authHeader;
  if (hasRawSecret) {
    // Transient ref so the adapter calls resolveSecret (which returns the raw
    // value): a clearly-labelled sentinel, never a client-named reference.
    auth.secretRef = TRANSIENT_TEST_SECRET_REF;
  }

  const invocation: AgentInvocationBlock = {
    protocol: trimmedWhenString(
      flat.invocationProtocol,
    ) as AgentInvocationProtocol,
    target: trimmedWhenString(flat.invocationTarget) as string,
    auth,
    mode: (asNonEmptyString(flat.invocationMode) ??
      "sync") as AgentInvocationMode,
  };
  const region = asTrimmedString(flat.region);
  const account = asTrimmedString(flat.account);
  if (region) invocation.region = region;
  if (account) invocation.account = account;
  // Optional operator-supplied CROSS-ACCOUNT invoke role (US-IMP Phase-2).
  // Carried onto the invocation block so the INVOKE paths can detect a
  // cross-account target (isCrossAccountRoleArn vs ACCOUNT_ID) and assume it
  // (externalId-gated, via vendImportCredentials). Absent ⇒ same-account
  // behaviour, unchanged. Never a secret — the role must trust Citadel.
  const roleArn = asTrimmedString(flat.invocationRoleArn);
  if (roleArn) invocation.roleArn = roleArn;
  // Optional read-only analysis role in the invoke role's account (CIT-573):
  // the trust guard reads the invoke role's trust policy through it before the
  // assume. Absent, strict mode refuses an uninspectable cross-account role.
  const analysisRoleArn = asTrimmedString(flat.invocationAnalysisRoleArn);
  if (analysisRoleArn) invocation.analysisRoleArn = analysisRoleArn;
  // The external id is the organisation's, minted by the platform and applied
  // when the role is assumed (see buildInvokeRegistryFor). The input carries no
  // external id field (CIT-504).

  const origin: AgentOrigin = {
    substrate: "test-invoke",
    discoveredAt: new Date().toISOString(),
    ownership: "external",
  };
  if (region) origin.region = region;
  if (account) origin.account = account;

  return {
    name: "import-test-candidate",
    description: "",
    version: "0.0.0",
    skills: [],
    categories: [],
    inputSchema: {},
    outputSchema: {},
    invocation,
    origin,
  };
}

/**
 * Cross-account-aware adapter-registry builder for the INVOKE paths
 * ({@link testImportedAgent} + {@link probeAgentCandidate}). Mirrors the message
 * handler's `resolveImportRegistry` (agent-message-handler.ts, commit 345f157):
 *
 *   - CROSS-ACCOUNT (`invocation.roleArn`'s account != `process.env.ACCOUNT_ID`,
 *     per {@link isCrossAccountRoleArn}, and present): assume the operator-supplied
 *     invoke role via {@link vendImportCredentials} (externalId-gated), map it
 *     through {@link toInvokeCredentials}, and build the registry whose AWS-native
 *     adapters use those assumed credentials. If the assume FAILS, or yields no
 *     usable credentials, THROW — we must NEVER silently fall back to this
 *     Lambda's own identity (which would invoke with the wrong account's
 *     credentials). The assumed credentials are NEVER logged.
 *     An HTTP_ENDPOINT SIGV4 target with a same-account role is assumed too
 *     (CIT-608): it never signs with this Lambda's identity.
 *   - SAME-ACCOUNT (or no `roleArn`): build the registry with NO
 *     `credentialProvider` — byte-identical to today (this Lambda's identity),
 *     the `resolveSecret` closure threaded through unchanged.
 *
 * UNLIKE the message handler (a void EventBridge handler whose throw becomes a
 * stored error response), the INVOKE paths are RESULT-RETURNING: each caller
 * invokes this INSIDE its existing try/catch so a cross-account assume failure
 * surfaces as the NORMAL failure result (testImportedAgent → `{ ok:false, error }`),
 * never a thrown 500. probeAgentCandidate calls it BEFORE its static describe()
 * (describe runs under the same assumed credentials), so there an assume failure
 * REFUSES the probe (throws) instead of degrading to a default-chain describe.
 */
async function buildInvokeRegistryFor(
  invocation: AgentInvocationBlock,
  resolveSecret: ((ref: string) => Promise<string>) | undefined,
  callerOrg: string | null | undefined,
): Promise<ReturnType<typeof buildDefaultAgentSourceRegistry>> {
  const roleArn = invocation.roleArn;
  // CIT-608: a SIGV4 HTTP target signs as its own role, same-account included.
  const assumeRole =
    !!roleArn &&
    (isCrossAccountRoleArn(roleArn, process.env.ACCOUNT_ID) ||
      isHttpSigv4Invocation(invocation));
  if (!assumeRole) {
    // Same-account (or no role) — current behaviour, no assumed credentials.
    return buildDefaultAgentSourceRegistry({ resolveSecret });
  }

  // Cross-account: assume the operator-supplied invoke role (externalId-gated).
  // A throw here propagates to the caller's try/catch and becomes a normal
  // failure result. The vended/assumed credentials are NEVER logged.
  // CIT-406: the id presented is the caller organisation's (minted by the
  // platform), never one supplied with the request. Fails closed when the
  // organisation or its id cannot be resolved.
  const externalId = await resolveHopExternalId({
    org: callerOrg ?? "",
    hop: "import-test",
  });
  const vended = await vendImportCredentials(
    { ...invocation, externalId },
    { hop: "import-test", org: callerOrg ?? undefined },
  );
  const credentialProvider: InvokeCredentials | undefined =
    toInvokeCredentials(vended);
  if (!credentialProvider) {
    // Assume produced no usable credentials — do NOT fall back to this Lambda's
    // identity (it would invoke with the wrong account's credentials).
    throw new Error(
      "Cross-account invoke-role assume produced no usable credentials",
    );
  }
  return buildDefaultAgentSourceRegistry({ resolveSecret, credentialProvider });
}

/**
 * Pre-activation TEST-INVOKE for an import candidate. Actually invokes the
 * operator-supplied target through the existing per-protocol agent-source
 * adapters and returns a SANITIZED result WITHOUT persisting anything (no
 * Registry record, no stored secret) — it is the dry-run that precedes the
 * DRAFT→APPROVED activation review.
 *
 * Authorization mirrors the discovery/attest gate: only the `admin` or
 * `architect` role may run a test-invoke (it executes operator-supplied,
 * arbitrary invocation paths against the customer account). A non-privileged
 * caller gets an authorization error — the ONLY outcome that THROWS. Every
 * other outcome, including an unreachable target, an unknown protocol, or an
 * adapter error, is a NORMAL result: `{ ok:false, error }` with the latency.
 *
 * Secret handling is TRANSIENT (RD1, least-privilege invariant 2): a RAW
 * `invocationSecret` is resolved by an in-memory closure that returns it
 * verbatim and is discarded when the call returns; a client-named
 * `invocationSecretRef` is refused (CIT-776). Nothing is written to Secrets Manager or the Registry. The raw value is NEVER
 * logged, and the candidate's UNTRUSTED output is ALWAYS passed through
 * {@link sanitizeUntrustedAgentOutput} before it is returned.
 */
export async function testImportedAgent(
  input: unknown,
  event: ImportAgentEvent,
): Promise<ImportTestResult> {
  // Authorization: admin OR architect only (same gate as discovery/attest).
  // This is the ONLY path that throws — every invoke outcome is a normal result.
  if (!isAdminFromEvent(event) && !hasRoleFromEvent(event, "architect")) {
    throw new Error(
      "Unauthorized: testImportedAgent requires the admin or architect role",
    );
  }

  const flat = isRecord(input) ? input : {};
  // Platform-identity gate (authorization, so it THROWS like the gate above):
  // without a cross-account invoke role the call would run as this Lambda.
  if (
    isSameAccountRole(asTrimmedString(flat.invocationRoleArn)) &&
    invokeUsesPlatformIdentity(
      asTrimmedString(flat.invocationProtocol),
      asTrimmedString(flat.invocationAuthMode),
    )
  ) {
    requireAdminForPlatformIdentity(event, "testImportedAgent");
  }
  // CIT-776: refused like the gates above, before any secret is read.
  rejectClientSecretRef(flat.invocationSecretRef);
  const rawSecret = asNonEmptyString(flat.invocationSecret);

  const start = Date.now();
  try {
    const protocol = asTrimmedString(flat.invocationProtocol);
    const target = asTrimmedString(flat.invocationTarget);
    if (!protocol)
      throw new Error("testImportedAgent: invocationProtocol is required");
    if (!target)
      throw new Error("testImportedAgent: invocationTarget is required");

    // Transient secret resolver — NEVER persisted. A RAW secret is returned
    // verbatim; else no resolver is wired (the adapter invokes without an auth
    // header).
    let resolveSecret: ((ref: string) => Promise<string>) | undefined;
    const callerOrgId = await extractOrgFromEvent(event);
    if (rawSecret) {
      resolveSecret = async () => rawSecret;
    }

    // Build the candidate's invocation descriptor first so its (possibly
    // cross-account) invocation.roleArn is available to select the registry.
    const descriptor = buildTestInvocationDescriptor(flat, Boolean(rawSecret));
    approveAdminPlatformTestTarget(
      descriptor.invocation,
      descriptor.origin,
      event,
    );
    // Cross-account-aware: a cross-account invocation.roleArn assumes the
    // operator-supplied invoke role (externalId-gated) and builds the registry
    // with the assumed credentials; otherwise it is the current same-account
    // registry. A cross-account assume failure THROWS and is caught below as a
    // normal { ok:false, error } result (never a thrown 500).
    const invokeCandidate = async (
      registry: ReturnType<typeof buildDefaultAgentSourceRegistry>,
    ) =>
      registry.resolve(descriptor.invocation.protocol).invoke(
        {
          prompt: asNonEmptyString(flat.prompt) ?? "ping",
          sessionId: `import-test-${uuidv4()}`,
        },
        descriptor,
      );
    // CIT-218: an approved platform-account target is invoked under a role
    // minted for this one test and scoped to this one target, never under the
    // Lambda's own identity. The role is deleted when the call returns.
    const platformCtx = importRoleContextFromEnv();
    const resp =
      platformCtx && usesPlatformInvokeRole(descriptor.invocation, platformCtx)
        ? await withEphemeralImportInvokeCredentials(
            getImportRolePolicyManager(),
            {
              orgId: callerOrgId ?? "",
              invocation: descriptor.invocation,
            },
            platformCtx,
            (credentialProvider) =>
              invokeCandidate(
                buildDefaultAgentSourceRegistry({
                  resolveSecret,
                  credentialProvider,
                }),
              ),
          )
        : await invokeCandidate(
            await buildInvokeRegistryFor(
              descriptor.invocation,
              resolveSecret,
              callerOrgId,
            ),
          );
    // The candidate is an UNTRUSTED foreign agent — neutralize injection markers
    // in its output before it re-enters our flow / reaches the caller.
    const sanitized = sanitizeUntrustedAgentOutput(resp.output);
    return {
      ok: true,
      output: sanitized.sanitized,
      error: null,
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    // A failed test-invoke is a NORMAL result (NOT a thrown error). The raw
    // secret is never interpolated into the message — only the underlying error.
    return {
      ok: false,
      output: null,
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - start,
    };
  }
}

/**
 * Default handshake prompt for a Tier-2 probe dry-run when the caller does not
 * supply one. Deliberately neutral and non-destructive — the probe only needs
 * to observe the candidate's response SHAPE, not perform real work.
 */
const PROBE_PROMPT =
  "Capability probe: reply with a short example of your normal output.";

/**
 * A capability descriptor enriched by a Tier-2 probe. ADDITIVE to
 * {@link AgentCapabilityDescriptor}: the probe records a sanitized
 * `outputSample` (a minimal observed-shape hint, NOT a fabricated schema) and,
 * on a dry-run that could not complete, a `probeNote`. Kept local to the
 * resolver — the adapter `types.ts` is the static-describe contract and is not
 * modified by this enrichment step.
 */
type ProbedDescriptor = AgentCapabilityDescriptor & {
  outputSample?: string;
  probeNote?: string;
};

/** True when a JSON Schema document is missing or carries no keys. */
function isEmptySchema(schema: JsonSchema | undefined): boolean {
  return !schema || Object.keys(schema).length === 0;
}

/**
 * True when an inferred field's confidence is a GAP for probing purposes:
 * explicitly 'low' or entirely absent. 'medium'/'high' are not gaps.
 */
function isLowOrAbsentConfidence(confidence: Confidence | undefined): boolean {
  return confidence === undefined || confidence === "low";
}

/**
 * Builds the minimal {@link AgentCandidate} the adapter's `describe()` needs:
 * the operator-supplied target becomes the candidate `reference` (the opaque
 * handle describe() resolves). region/account are carried onto the origin when
 * present; ownership is always 'external' (Citadel never owns the target).
 */
function buildProbeCandidate(
  flat: Record<string, unknown>,
  target: string,
): AgentCandidate {
  const origin: AgentOrigin = {
    substrate: "import-probe",
    discoveredAt: new Date().toISOString(),
    ownership: "external",
  };
  const region = asTrimmedString(flat.region);
  const account = asTrimmedString(flat.account);
  if (region) origin.region = region;
  if (account) origin.account = account;
  return { origin, displayName: deriveDisplayName(target), reference: target };
}

/**
 * Tier-2 SANDBOXED PROBE (US-IMP-021). Enriches an import candidate's STATIC
 * capability descriptor (the adapter's `describe()`, Tier-0/1) with an active
 * handshake/dry-run when the descriptor has GAPS, merging the observed result
 * back CONSERVATIVELY at confidence='medium'.
 *
 * Flow:
 *   1. describe() the candidate (static capability).
 *   2. Detect gaps: an empty `outputSchema`/`skills`, or a field whose
 *      `fieldConfidence` is low/absent.
 *   3. No gaps → return the static descriptor unchanged (high-confidence fields
 *      stay 'high'; NO dry-run).
 *   4. Gaps → ONE guarded `adapter.invoke` dry-run, reusing the SAME
 *      transient/secretRef resolution as {@link testImportedAgent}. The
 *      UNTRUSTED output is ALWAYS run through {@link sanitizeUntrustedAgentOutput}
 *      before merge. The sanitized text is recorded as an `outputSample` and
 *      `fieldConfidence.outputSchema` is raised to 'medium'. A real, populated
 *      high-confidence field is not a gap, so it is never reached/downgraded
 *      here. A full schema is NOT fabricated (Tier-3 LLM, out of scope).
 *   5. BEST-EFFORT: a dry-run that THROWS does not fail the probe — the
 *      describe-only descriptor is returned with a `probeNote`.
 *
 * Authorization mirrors the discovery/test-invoke gate: only `admin` or
 * `architect` may probe (it executes an operator-supplied invocation against
 * the customer account). A non-privileged caller is the ONLY outcome that
 * THROWS. Nothing is persisted (no Registry record, no stored secret); the raw
 * secret is NEVER logged.
 *
 * @returns the (possibly enriched) capability descriptor serialized as AWSJSON.
 */
export async function probeAgentCandidate(
  input: unknown,
  event: ImportAgentEvent,
): Promise<string> {
  // Authorization: admin OR architect only (same gate as test-invoke). This is
  // the ONLY path that throws — every dry-run outcome is a normal result.
  if (!isAdminFromEvent(event) && !hasRoleFromEvent(event, "architect")) {
    throw new Error(
      "Unauthorized: probeAgentCandidate requires the admin or architect role",
    );
  }

  const flat = isRecord(input) ? input : {};
  const protocol = asTrimmedString(flat.invocationProtocol);
  const target = asTrimmedString(flat.invocationTarget);
  if (!protocol)
    throw new Error("probeAgentCandidate: invocationProtocol is required");
  if (!target)
    throw new Error("probeAgentCandidate: invocationTarget is required");

  // Platform-identity gate: both the static describe and the dry-run invoke
  // run as this Lambda unless a cross-account invoke role is supplied.
  if (
    isSameAccountRole(asTrimmedString(flat.invocationRoleArn)) &&
    invokeUsesPlatformIdentity(
      protocol,
      asTrimmedString(flat.invocationAuthMode),
    )
  ) {
    requireAdminForPlatformIdentity(event, "probeAgentCandidate");
  }

  // CIT-776: refused like the gate above, before any secret is read.
  rejectClientSecretRef(flat.invocationSecretRef);
  const rawSecret = asNonEmptyString(flat.invocationSecret);

  // Transient secret resolver — NEVER persisted (identical to testImportedAgent):
  // a RAW secret is returned verbatim; else no resolver is wired.
  let resolveSecret: ((ref: string) => Promise<string>) | undefined;
  const callerOrgId = await extractOrgFromEvent(event);
  if (rawSecret) {
    resolveSecret = async () => rawSecret;
  }

  // The operator-supplied invocation block (carries the optional invoke role).
  // Built BEFORE describe so the same role governs the static describe and the
  // dry-run; rejects a client-supplied external id before any AWS call.
  const probeCandidate = buildTestInvocationDescriptor(
    flat,
    Boolean(rawSecret),
  );
  const probeInvocation = probeCandidate.invocation;
  approveAdminPlatformTestTarget(probeInvocation, probeCandidate.origin, event);

  // One registry for BOTH the static describe() and the dry-run. A cross-account
  // roleArn is assumed FIRST (org-minted externalId) and the adapters are built
  // with those credentials, so describe and signing never run as the platform.
  // An assume failure (or no usable credentials) THROWS here — the probe is
  // refused rather than falling back to this Lambda's default credential chain.
  // Same-account / no role: no credentialProvider (this Lambda's identity),
  // which the admin-only gate above already restricts.
  const probeRegistry = await buildInvokeRegistryFor(
    probeInvocation,
    resolveSecret,
    callerOrgId,
  );
  const adapter = probeRegistry.resolve(protocol as AgentInvocationProtocol);

  // 1. Static describe() — the Tier-0/1 capability descriptor.
  const descriptor = await adapter.describe(buildProbeCandidate(flat, target));

  // 2. Gap detection. A field is a gap when empty OR low/absent confidence.
  const outputSchemaGap =
    isEmptySchema(descriptor.outputSchema) ||
    isLowOrAbsentConfidence(descriptor.fieldConfidence?.outputSchema);
  const skillsGap =
    descriptor.skills.length === 0 ||
    isLowOrAbsentConfidence(descriptor.fieldConfidence?.skills);

  // 3. No gaps → static descriptor unchanged (high-confidence fields stay high).
  if (!outputSchemaGap && !skillsGap) {
    return JSON.stringify(descriptor);
  }

  // 4. ONE guarded dry-run. The invoke descriptor reuses the static capability
  //    fields but overlays the operator-supplied invocation block (built by the
  //    shared test-invoke helper) so the SAME transient/secretRef resolution
  //    applies and the dry-run reaches the operator's target with their auth.
  const invokeDescriptor: AgentCapabilityDescriptor = {
    ...descriptor,
    invocation: probeInvocation,
  };

  try {
    // The dry-run reuses the registry built above (assumed credentials when a
    // cross-account role was supplied), so it signs as the same identity.
    const dryRun = (registry: typeof probeRegistry) =>
      registry.resolve(probeInvocation.protocol).invoke(
        {
          prompt: asNonEmptyString(flat.prompt) ?? PROBE_PROMPT,
          sessionId: `import-probe-${uuidv4()}`,
        },
        invokeDescriptor,
      );
    // CIT-218: the describe above reads the target's configuration under this
    // Lambda's identity; the invoke of an approved platform-account target runs
    // under a role minted for this one probe and scoped to this one target.
    const platformCtx = importRoleContextFromEnv();
    const resp =
      platformCtx && usesPlatformInvokeRole(probeInvocation, platformCtx)
        ? await withEphemeralImportInvokeCredentials(
            getImportRolePolicyManager(),
            { orgId: callerOrgId ?? "", invocation: probeInvocation },
            platformCtx,
            (credentialProvider) =>
              dryRun(
                buildDefaultAgentSourceRegistry({
                  resolveSecret,
                  credentialProvider,
                }),
              ),
          )
        : await dryRun(probeRegistry);
    // The candidate is an UNTRUSTED foreign agent — neutralize injection markers
    // in its output BEFORE it is merged into / returned from the descriptor.
    const sanitized = sanitizeUntrustedAgentOutput(resp.output);

    // CONSERVATIVE merge at confidence='medium': record the sanitized response
    // as an observed-shape hint and bump ONLY a gap field's confidence. A real
    // high-confidence field is not a gap, so it is never reached here.
    const fieldConfidence: Record<string, Confidence> = {
      ...(descriptor.fieldConfidence ?? {}),
    };
    if (outputSchemaGap) {
      fieldConfidence.outputSchema = "medium";
    }
    const merged: ProbedDescriptor = {
      ...descriptor,
      fieldConfidence,
      outputSample: sanitized.sanitized,
    };
    return JSON.stringify(merged);
  } catch (err) {
    // 5. BEST-EFFORT: a failed dry-run never fails the probe. The raw secret is
    //    never interpolated — only the (secret-free) underlying error message.
    const detail = err instanceof Error ? err.message : String(err);
    const merged: ProbedDescriptor = {
      ...descriptor,
      probeNote: `probe dry-run could not complete: ${detail}`,
    };
    return JSON.stringify(merged);
  }
}

/**
 * A describe descriptor plus the OPTIONAL Tier-2/Tier-3 signal fields the
 * propose path may forward. ADDITIVE to {@link AgentCapabilityDescriptor}; kept
 * local to the resolver.
 */
type DescribedDescriptor = AgentCapabilityDescriptor & {
  outputSample?: unknown;
  openApiFragment?: unknown;
};

/**
 * Assemble the SECRET-FREE {@link Tier3ProposalSignals} from a describe
 * descriptor. Allow-lists ONLY name-level capability hints — the entire
 * `invocation` block is dropped except `protocol`, so an `auth.secretRef` /
 * token / target can never cross to the Fabricator (security invariant 1).
 * `substrate`/`arn` are re-derived from `ref` (never from the descriptor).
 */
function buildTier3ProposalSignals(
  ref: string,
  descriptor: DescribedDescriptor,
): Tier3ProposalSignals {
  const { substrate } = resolveSourceRef(ref);
  const isArn = ref.startsWith("arn:");
  const signals: Tier3ProposalSignals = {
    substrate,
    arn: isArn ? ref : null,
    displayName: asNonEmptyString(descriptor.name) ?? deriveDisplayName(ref),
    tier1Hints: {
      name: descriptor.name,
      description: descriptor.description,
      version: descriptor.version,
      skills: descriptor.skills,
      categories: descriptor.categories,
      inputSchema: descriptor.inputSchema,
      outputSchema: descriptor.outputSchema,
      protocol: descriptor.invocation?.protocol,
      fieldConfidence: descriptor.fieldConfidence,
    },
  };
  // OPTIONAL Tier-2 probe summary — included ONLY when the describe output
  // ALREADY carries a sandboxed-probe shape hint (no new invoke is performed
  // here). It is a sanitized observed-shape sample, never a secret.
  if (typeof descriptor.outputSample === "string") {
    signals.tier2Probe = descriptor.outputSample;
  }
  // OPTIONAL OpenAPI fragment — structural metadata only; forwarded when present.
  if (descriptor.openApiFragment !== undefined) {
    signals.openApiFragment = descriptor.openApiFragment;
  }
  return signals;
}

/**
 * SendMessage the Tier-3 manifest-proposal request to the Fabricator queue.
 * Body conforms to the B1 result-side contract: `requestId` / `correlationId` /
 * `importId` flow through so the Fabricator can echo them on the async
 * `agent.import.manifest.proposed` result and the B1 handler can correlate it
 * back to the DRAFT record. SECURITY INVARIANT 3/5: logs ONLY secret-free
 * identifiers — NEVER the body, the signals, or any credential.
 *
 * `orgId` (finding ce470ab0) is the ORIGINATING CALLER's server-derived
 * organisation, threaded through so the async result-side handler
 * (agent-import-manifest-result-handler.ts) can verify — once the
 * Fabricator echoes it back on the result event — that the record it is
 * about to park a proposal onto still belongs to the SAME org that
 * requested the proposal. Never a client-suppliable value: it is resolved
 * here from the request-side caller's identity, not read from `ref`/`event`
 * again on the result side (the result side has no AppSync identity at all
 * — it is an EventBridge consumer).
 */
async function sendManifestProposalToFabricator(
  requestId: string,
  correlationId: string,
  importId: string,
  signals: Tier3ProposalSignals,
  orgId: string | null,
): Promise<void> {
  const body = { requestId, correlationId, importId, signals, orgId };
  console.log(
    JSON.stringify({
      level: "info",
      msg: "agent-import: enqueuing Tier-3 manifest proposal",
      requestId,
      correlationId,
      importId,
      substrate: signals.substrate,
    }),
  );
  try {
    await sqsClient.send(
      new SendMessageCommand({
        QueueUrl: getFabricatorQueueUrl(),
        MessageBody: JSON.stringify(body),
        MessageAttributes: {
          requestType: { DataType: "String", StringValue: "manifest-proposal" },
          requestId: { DataType: "String", StringValue: requestId },
        },
      }),
    );
  } catch (err) {
    // The underlying SQS error carries no secret (the signals are secret-free);
    // log it WITHOUT the body.
    console.error(
      "agent-import: failed to enqueue Tier-3 manifest proposal:",
      err,
    );
    throw new Error(
      `Failed to send manifest proposal to Fabricator: ${String(err)}`,
    );
  }
}

/**
 * Tier-3 REQUEST step (B2): admin/architect-gated. Gathers SECRET-FREE signals
 * for `ref` by REUSING the describe path (cross-account aware) and enqueues a
 * `manifest-proposal` job to the Fabricator. The LLM-proposed manifest returns
 * ASYNCHRONOUSLY and is parked on the DRAFT import record as `proposedManifest`
 * (pending review) by the B1 result handler — this request NEVER mutates the
 * record and NEVER enqueues/logs a secret VALUE.
 *
 * Authorization mirrors the discovery/attest gate: only `admin` or `architect`
 * may propose (it inspects the customer's account via the describe path). A
 * same-account ARN ref (no cross-account `discoveryRoleArn`) is described under
 * the platform identity and is admin only (CIT-479). For a
 * CROSS-ACCOUNT candidate, supply `discoveryRoleArn`: a READ-ONLY role in the
 * TARGET account assumed for the signal-gathering describe, presenting the
 * caller organisation's minted external id (CIT-478). The operation takes no
 * external id argument (CIT-504).
 *
 * @returns `{ requestId, status: 'PENDING' }` on a successful enqueue.
 */
export async function proposeAgentManifestTier3(
  rawRef: string,
  event: ImportAgentEvent,
  rawDiscoveryRoleArn?: string,
  correlationId: string = uuidv4(),
): Promise<Tier3ProposalResult> {
  // Normalise once, before the gates and the describe below compare them.
  const ref = typeof rawRef === "string" ? rawRef.trim() : rawRef;
  const discoveryRoleArn = asTrimmedString(rawDiscoveryRoleArn);
  // 1. Authorization: admin OR architect only (same gate as discovery/attest).
  if (!isAdminFromEvent(event) && !hasRoleFromEvent(event, "architect")) {
    throw new Error(
      "Unauthorized: proposeAgentManifestTier3 requires the admin or architect role",
    );
  }
  if (!ref) {
    throw new InvalidSourceRefError(
      "proposeAgentManifestTier3: ref is required",
    );
  }

  // 1b. CIT-479: the describe below runs under this Lambda's identity unless a
  //     cross-account role is supplied, so a same-account ARN is admin only,
  //     the same gate the describeAgentCandidate dispatcher case applies.
  requireAdminForSameAccountDescribe(
    event,
    ref,
    discoveryRoleArn,
    "proposeAgentManifestTier3",
  );

  // 2. Gather SECRET-FREE signals by REUSING the describe path. describe()
  //    returns a capability descriptor (no secret VALUES); for a CROSS-ACCOUNT
  //    candidate describeAgentCandidate assumes the supplied READ-ONLY discovery
  //    role (externalId-gated) so the describe runs in the target account. We
  //    additionally allow-list ONLY safe fields into the enqueued signals.
  //    CIT-478: the id presented is the organisation's, never the client's.
  const orgExternalId = await resolveDiscoveryExternalId(
    event,
    discoveryRoleArn,
    "import-propose",
  );
  const descriptor = JSON.parse(
    await describeAgentCandidate(ref, discoveryRoleArn, orgExternalId, {
      hop: "import-propose",
      org: (await extractOrgFromEvent(event)) ?? undefined,
    }),
  ) as DescribedDescriptor;
  const signals = buildTier3ProposalSignals(ref, descriptor);

  // 2b. Server-derive the ORIGINATING CALLER's org (finding ce470ab0) —
  //     never trusted from the client — so it can be threaded through the
  //     Fabricator envelope and checked against the target record's org on
  //     the async result side. An admin caller may legitimately have no
  //     resolvable org; that is threaded through as `null` rather than
  //     defaulted to some sentinel, and the result-side handler treats a
  //     `null`/missing envelope orgId the same as a mismatch (skip, log,
  //     no write) — it is not a bypass.
  const callerOrgId = (await extractOrgFromEvent(event)) ?? null;

  // 3. Enqueue the proposal request. `importId := ref` flows through to the
  //    async result so the B1 handler targets the right DRAFT record.
  const requestId = uuidv4();
  await sendManifestProposalToFabricator(
    requestId,
    correlationId,
    ref,
    signals,
    callerOrgId,
  );

  return { requestId, status: "PENDING" };
}

/**
 * Tier-3 ACCEPT step (B2): the ONLY (human-gated) path that promotes a parked
 * `proposedManifest.manifest` into the record's TRUSTED manifest. The proposed
 * manifest was ALREADY recursively sanitized by the B1 result handler.
 *
 * SECURITY INVARIANT 2: this NEVER changes `status` / `state` /
 * `governanceAttestation` — the record STAYS DRAFT and is NEVER auto-activated.
 * Activation still requires the existing attest + DRAFT→APPROVED gate.
 *
 * Authorization mirrors the attest gate: only `admin` or `architect` (both
 * human roles) may accept; non-admins are additionally org-scoped with the same
 * cross-tenant not-found masking as `attestAgentImport`.
 *
 * Idempotent: accepting an already-'accepted' proposal is a no-op returning the
 * record. A missing proposal, or a non-promotable ('failed') marker, is a clear
 * error.
 *
 * @returns the mapped AgentConfig (promoted on a transition; unchanged on a
 *   no-op idempotent accept).
 */
export async function acceptProposedManifestTier3(
  importId: string,
  event: ImportAgentEvent,
): Promise<AgentConfig> {
  // 1. Authorization: admin OR architect (human) only (same gate as attest).
  const isAdmin = isAdminFromEvent(event);
  if (!isAdmin && !hasRoleFromEvent(event, "architect")) {
    throw new Error(
      "Unauthorized: acceptProposedManifestTier3 requires the admin or architect role",
    );
  }

  const registryService = getRegistryService();

  // 2. Load the record (null → clean not-found).
  const record = await registryService.getResource("agent", importId);
  if (!record) {
    throw new Error(`Agent not found: ${importId}`);
  }

  const meta = readMeta(registryService, record);

  // 3. Org-scope (non-admin only): same cross-tenant not-found masking as attest.
  if (!isAdmin) {
    const callerOrg = await extractOrgFromEvent(event);
    if (!callerOrg || meta.orgId !== callerOrg) {
      throw new Error(`Agent not found: ${importId}`);
    }
  } else if (
    await adminWriteRefused(
      event,
      "agent-import-resolver#acceptProposedManifestTier3",
      meta.orgId,
    )
  ) {
    throw new Error(`Agent not found: ${importId}`);
  }
  auditCrossOrg(
    event,
    "agent-import-resolver#acceptProposedManifestTier3",
    "write",
    meta.orgId,
  );

  // 4. Require a parked proposal. reviewState='accepted' + reviewedBy/reviewedAt
  //    are first-class on ProposedManifestMetadata, so no local widening is needed.
  const proposed: ProposedManifestMetadata | undefined = meta.proposedManifest;
  if (!proposed) {
    throw new Error(
      "No proposed manifest to accept: nothing is pending review",
    );
  }

  // 5. Idempotent no-op: already accepted → return the record unchanged.
  if (proposed.reviewState === "accepted") {
    return registryService.mapToAgentConfig(record);
  }

  // 6. Only a 'pending_review' proposal carrying a manifest body can be
  //    promoted. A 'failed' marker (no body) is a clear, non-promotable error.
  if (proposed.reviewState !== "pending_review" || !proposed.manifest) {
    throw new Error(
      `No proposed manifest pending review to accept (reviewState=${proposed.reviewState})`,
    );
  }

  // 7. PROMOTE the already-sanitized proposedManifest.manifest into the record's
  //    trusted manifest. INVARIANT 2: status/state/governanceAttestation are
  //    NEVER touched (spreading `meta` preserves them byte-for-byte); the update
  //    sends customMetadata ONLY (no name/status), mirroring attestAgentImport,
  //    so the record STAYS DRAFT.
  const reviewedBy =
    asNonEmptyString(event.identity?.sub) ??
    asNonEmptyString(event.identity?.username) ??
    "unknown";
  const updatedProposed: ProposedManifestMetadata = {
    ...proposed,
    reviewState: "accepted",
    reviewedBy,
    reviewedAt: new Date().toISOString(),
  };
  const mergedMeta: AgentCustomMetadata = {
    ...meta,
    // CIT-854 (Continuum 01a281077d42): the third manifest writer. The
    // sanitized proposal is still caller-influenced, so the server-reserved
    // keys are stripped here as at publishAgentManifest and importAgent.
    manifest: stripReservedManifestKeys(proposed.manifest),
    // reviewState='accepted' + reviewedBy/reviewedAt are first-class on
    // ProposedManifestMetadata now, so this assigns against the shared type
    // directly (no boundary cast). Behaviour is unchanged: status / state /
    // governanceAttestation are untouched, so the record STAYS DRAFT.
    proposedManifest: updatedProposed,
  };

  const updated = await registryService.updateResource(
    "agent",
    record.recordId,
    {
      customMetadata: registryService.serializeCustomMetadata(mergedMeta),
    },
  );
  return registryService.mapToAgentConfig(updated);
}

/** Deserializes a record's custom metadata against the agent defaults. */
function readMeta(
  registryService: ReturnType<typeof getRegistryService>,
  rec: RegistryRecord,
): AgentCustomMetadata {
  return registryService.deserializeCustomMetadata<AgentCustomMetadata>(
    rec.customDescriptorContent ?? null,
    AGENT_METADATA_DEFAULTS,
  );
}

function buildImportedMetadata(args: {
  categories: string[];
  manifest: Record<string, unknown>;
  invocation: AgentInvocationBlock;
  origin: AgentOrigin;
  orgId: string;
  createdBy: string;
  governanceAttestation?: AgentCustomMetadata["governanceAttestation"];
  tags?: Record<string, string>;
  gatewayPublication?: GatewayPublicationMetadata;
}): ImportedAgentMetadata {
  const meta: ImportedAgentMetadata = {
    citadelKind: "agent" as const,
    categories: args.categories,
    icon: "",
    state: "inactive",
    manifest: args.manifest,
    invocation: args.invocation,
    origin: args.origin,
    orgId: args.orgId,
    createdBy: args.createdBy,
  };
  // Additive: only present on the record-creating import paths.
  if (args.governanceAttestation) {
    meta.governanceAttestation = args.governanceAttestation;
  }
  // CIT-042: carry user-supplied tags when present.
  if (args.tags) {
    meta.tags = args.tags;
  }
  // CIT-583: a REPLACE carries the prior (now unpublished) gateway publication
  // forward so its audit fields survive the metadata rewrite.
  if (args.gatewayPublication) {
    meta.gatewayPublication = args.gatewayPublication;
  }
  return meta;
}

function buildConfigDescription(
  name: string,
  manifest: Record<string, unknown>,
  invocation: AgentInvocationBlock,
  origin: AgentOrigin,
): string {
  return JSON.stringify({ name, manifest, invocation, origin });
}
