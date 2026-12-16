/**
 * release-resolver.ts — cutAgentRelease assembly operation (slice 2).
 *
 * Assembles a content-addressed AgentRelease from its constituents at cut
 * time and writes it through the slice-1 store (release-store.ts, the SOLE
 * writer for AgentReleasesTable — this module never issues a raw DDB
 * command against that table, only against ExecutionSpecificationsTable/
 * EvalRunsTable/EvalSuitesTable for read-side validation and the suite
 * reference freeze).
 *
 * Snapshot vs pin-by-reference (design's Class A / Class B split, mirrored
 * from AgentReleaseConstituents in ../types):
 *   - Class B (mutable at cut time, so SNAPSHOTTED inline): agentConfig,
 *     promptVersions, modelConfigSnapshots, toolConfigs, policySnapshot.
 *     The caller supplies these already-resolved snapshots except
 *     agentConfig, which this resolver derives from the registry record
 *     itself (content = customDescriptorContent, digest = sha256 of that
 *     content) so the release can't drift from what was actually
 *     validated.
 *   - Class A (already frozen/terminal, so PINNED BY REFERENCE):
 *     execSpecId/execSpecVersion (an APPROVED ExecutionSpecification is
 *     terminal — see lifecycle.ts EXECSPEC_TRANSITIONS) and evalEvidence
 *     (evalRunId/evalSuiteId/evalSuiteVersion — EvalRun rows are
 *     append-only and the suite is frozen-by-reference via
 *     markEvalSuiteReferenced below, never snapshotted).
 *
 * Validation order — permission check, then EVERY structural/status/org
 * check, ALL before hashing or any write (design requirement: "validate
 * BEFORE hashing/storing"). The org check runs right after each load of a
 * registry record, exec spec or eval run, before its status check. A missing
 * row, a cross-org row and an unverifiable org all answer with one opaque
 * error (OpaqueReleaseCutNotFoundError: no status, no id), so a caller who
 * knows a foreign id learns nothing about it; the real cause is logged
 * server-side. Only an own-org row in the wrong status gets the status text.
 *
 * Bindings (utils/release-binding.ts, shared with the promotion paths): after
 * the organisation checks, the registry record must be the released agent's
 * own (CIT-639) and the execution spec's projectId must equal the agent's
 * sourceProjectId (CIT-662; an agent that names no project has none to bind).
 * environment-release-pointer-resolver.ts re-runs both on promotion.
 *
 * Org-check scope: RegistryRecord (via customDescriptorContent.orgId),
 * EvalRun (via its own orgId field), and EvalSuite (via its own orgId
 * field) all carry an orgId in this codebase and are checked against the
 * caller's org — each fails CLOSED (rejects) when the org cannot be
 * determined, never open. The registry record's descriptor-derived org
 * check in particular used to fail OPEN when the descriptor lacked an
 * orgId; it now rejects in that case, consistent with every other check
 * here.
 *
 * ExecutionSpecification does NOT carry an orgId field directly anywhere
 * in this codebase (see ../types.ts — it only has projectId). Its org is
 * the stored `organization` of its Project (the value project-resolver.ts
 * compares with the caller's org). Only a legacy project row with no
 * `organization` falls back to Project.owner -> lookupOwnerOrganization
 * (../utils/org-membership.ts, a GetItem on the authoritative
 * UserOrgMembership table, decision 00d40a31 — never the Cognito
 * attribute), the derivation used by intake-orchestration-resolver.ts's
 * resolveOrgId(). Consistent with this codebase's fail-closed gate
 * doctrine, if the project cannot be found, or its org cannot be
 * resolved, the cut is REFUSED — never warn-and-proceed.
 *
 * The release's own orgId field is DERIVED from callerOrgId, not trusted
 * from caller-supplied input — input.orgId is a forgeable label and is
 * never stored verbatim.
 *
 * ORDERING / PARTIAL FAILURE (store-then-freeze, never the reverse):
 * putRelease() is called BEFORE markEvalSuiteReferenced(). If the release
 * put succeeds but the suite-freeze update then fails, the release row
 * exists durably while its evidence's suite is still technically mutable
 * (not yet marked referenced) — a real residual risk, but a strictly
 * smaller one than the alternative ordering. Freezing first and then
 * failing to store the release would leave an over-frozen suite (harmless
 * — freezing is monotonic and idempotent, and a suite gains nothing but a
 * reference id it doesn't strictly need yet) while ALSO not producing the
 * release at all, so the caller has nothing to retry against and no
 * record of intent. Store-then-freeze means: (a) the release, once
 * stored, is the durable source of truth callers care about, and (b) a
 * freeze failure is NOT swallowed — it propagates as a thrown error (see
 * the try/finally-free straight propagation below), making the gap
 * observable to the caller/logs/alerting rather than silently returning a
 * "successful" release whose evidence isn't actually frozen yet. Retrying
 * the identical cutAgentRelease call is safe: putRelease is idempotent on
 * content hash (slice 1), and markEvalSuiteReferenced is idempotent on its
 * Set-based references[] update (eval-resolver.ts) — so a retry re-does
 * the (already-succeeded) store as a no-op and re-attempts the freeze.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { createHash } from "crypto";
import { hasPermission } from "../utils/auth";
import { extractOrgFromEvent, deriveRoles } from "../utils/auth-event";
import { lookupOwnerOrganization } from "../utils/org-membership";
import { putRelease } from "./release-store";
import { assertNotSeedScope } from "../utils/seed-scope";
import {
  agentProjectIdFromMeta,
  assertRecordBoundToAgent,
  assertSpecProjectBoundToAgent,
} from "./utils/release-binding";
import { RegistryService } from "../services/registry-service";
import type {
  AgentRelease,
  AgentReleaseConstituents,
  AuthContext,
  ContentSnapshot,
  EvalRun,
  EvalSuite,
  ExecutionSpecification,
  GovernanceEventIdentity,
  GovernanceResolverEvent,
  ModelConfigSnapshot,
  PolicySnapshot,
  Project,
} from "../types";

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);

function executionSpecsTable(): string {
  return process.env.EXECUTION_SPECS_TABLE!;
}
function evalRunsTable(): string {
  return process.env.EVAL_RUNS_TABLE!;
}
function evalSuitesTable(): string {
  return process.env.EVAL_SUITES_TABLE!;
}
function projectsTable(): string {
  return process.env.PROJECTS_TABLE!;
}

let registryServiceInstance: RegistryService | null = null;

/** Shared RegistryService instance, created on first call. Mirrors
 * agent-config-resolver.ts's getRegistryService() singleton — kept
 * file-local rather than imported to avoid coupling this resolver's
 * lifecycle to that module's env-var assumptions. */
function getRegistryService(): RegistryService {
  if (!registryServiceInstance) {
    const registryId = process.env.REGISTRY_ID;
    if (!registryId) {
      throw new Error(
        "REGISTRY_ID environment variable is required to cut a release",
      );
    }
    registryServiceInstance = new RegistryService({
      registryId,
      region: process.env.AWS_REGION || "us-east-1",
    });
  }
  return registryServiceInstance;
}

/** Test-only seam mirroring agent-config-resolver.ts's _resetRegistryService. */
export function _resetRegistryService(): void {
  registryServiceInstance = null;
}

function requireReleaseCutPermission(authContext: AuthContext): void {
  if (!hasPermission(authContext, "release:cut")) {
    throw new Error(
      "UnauthorizedError: release:cut permission required to cut agent releases",
    );
  }
}

/** Input to cutAgentRelease — everything the store's AgentReleaseInput
 * needs, but expressed as references to the mutable/frozen sources rather
 * than pre-resolved constituents (agentConfig, execSpecId/Version, and
 * evalEvidence are all DERIVED below, not accepted as caller-supplied
 * data, so a caller can't smuggle in a snapshot that doesn't match what
 * was actually validated). */
export interface CutAgentReleaseInput {
  orgId: string;
  agentTargetId: string;
  semver: string;
  registryRecordId: string;
  execSpecId: string;
  evalRunId: string;
  promptVersions: Record<string, ContentSnapshot>;
  modelConfigSnapshots: ModelConfigSnapshot[];
  toolConfigs: ContentSnapshot[];
  policySnapshot: PolicySnapshot;
  gitSha: string;
  region: string;
  runId: string;
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Deferred quality-gating seam (design: "leave a validateReleaseGate()
 * seam only if it costs nothing"). Intentionally a no-op, not called from
 * cutAgentRelease — environment pointer / dispatch integration / quality
 * gating / promotion / canary / rollback / diff are all out of scope for
 * slice 2. Exists purely so a future slice has a named place to hang gate
 * logic without an interface-shape migration.
 */
export function validateReleaseGate(): void {
  // Intentionally empty — see doc comment above.
}

async function getExecutionSpecification(
  specId: string,
): Promise<ExecutionSpecification | null> {
  const res = await docClient.send(
    new GetCommand({ TableName: executionSpecsTable(), Key: { specId } }),
  );
  return (res.Item as ExecutionSpecification | undefined) ?? null;
}

async function getEvalRun(evalRunId: string): Promise<EvalRun | null> {
  const res = await docClient.send(
    new GetCommand({ TableName: evalRunsTable(), Key: { evalRunId } }),
  );
  return (res.Item as EvalRun | undefined) ?? null;
}

async function getEvalSuite(suiteId: string): Promise<EvalSuite | null> {
  const res = await docClient.send(
    new GetCommand({ TableName: evalSuitesTable(), Key: { suiteId } }),
  );
  return (res.Item as EvalSuite | undefined) ?? null;
}

/** The shared Project type carries no `organization`; project-resolver.ts
 * writes it at createProject, and legacy rows have none. */
type ProjectWithOrg = Project & { organization?: string };

async function getProjectForOrgCheck(
  projectId: string,
): Promise<ProjectWithOrg | null> {
  const res = await docClient.send(
    new GetCommand({ TableName: projectsTable(), Key: { id: projectId } }),
  );
  return (res.Item as ProjectWithOrg | undefined) ?? null;
}

/**
 * Resolves the org an ExecutionSpecification was created under: the stored
 * `organization` of its Project (written at createProject, the value
 * project-resolver.ts compares with the caller's org for access). The
 * ExecutionSpecification has no org field of its own. Only a legacy project
 * row with no `organization` falls back to the indirect path
 * Project.owner -> lookupOwnerOrganization(owner) — the derivation used by
 * intake-orchestration-resolver.ts's resolveOrgId() — so a project that
 * stayed in its organisation is never re-judged by where its owner is today.
 *
 * Returns null (never throws) when the org cannot be determined — e.g.
 * the project row doesn't exist, or it has no organization and no owner, or
 * lookupOwnerOrganization can't resolve the owner's org (membership table
 * unconfigured, DynamoDB failure, or no membership row for the owner).
 * Callers of this function are responsible for treating null as a
 * rejection (fail closed), per this codebase's established gate doctrine
 * — never warn-and-proceed.
 */
async function resolveExecSpecOrgId(
  execSpec: ExecutionSpecification,
): Promise<string | null> {
  const project = await getProjectForOrgCheck(execSpec.projectId);
  if (!project) {
    return null;
  }
  if (typeof project.organization === "string" && project.organization) {
    return project.organization;
  }
  if (!project.owner) {
    return null;
  }
  return lookupOwnerOrganization(project.owner);
}

/**
 * Freezes the release's own evidence by marking the referenced eval suite
 * as referenced (adds evalRunId's suite reference, Set-semantics —
 * idempotent on retry). Duplicated here rather than imported from
 * eval-resolver.ts because that module's markEvalSuiteReferenced is itself
 * eval:approve-gated internally (requireEvalApprovePermission) and this
 * resolver's caller has already passed the DISTINCT release:cut gate —
 * re-running an internal eval:approve check against the SAME authContext
 * would incorrectly require the caller to hold both permissions to cut a
 * release. The write shape (Set-union UpdateExpression) is intentionally
 * identical to eval-resolver.ts's implementation.
 */
async function markEvalSuiteReferencedForRelease(
  suite: EvalSuite,
  referenceId: string,
): Promise<void> {
  const nextReferences = Array.from(
    new Set([...(suite.references ?? []), referenceId]),
  );
  await docClient.send(
    new UpdateCommand({
      TableName: evalSuitesTable(),
      Key: { suiteId: suite.suiteId },
      UpdateExpression: "SET #references = :refs",
      ExpressionAttributeNames: { "#references": "references" },
      ExpressionAttributeValues: { ":refs": nextReferences },
    }),
  );
}

/**
 * The ONLY error a caller can observe for a registry record, exec spec or eval
 * run that is missing, belongs to another org, or whose owning org cannot be
 * verified (Continuum 01a2484c4cfd). The three cases used to answer with
 * different texts (and a status), which told a caller who already knew a
 * foreign id that it exists, that it is another tenant's, and what status it
 * has. The message names the kind of input only: no id, no status, no org.
 * The real cause is logged server-side by `refuseOpaque`.
 */
export class OpaqueReleaseCutNotFoundError extends Error {
  constructor(label: string) {
    super(`ValidationError: ${label} not found`);
    this.name = "OpaqueReleaseCutNotFoundError";
  }
}

function refuseOpaque(
  label: string,
  cause: "not-found" | "cross-org" | "org-unverifiable",
  id: string,
): never {
  console.error("release-resolver: not-found (opaque)", { label, cause, id });
  throw new OpaqueReleaseCutNotFoundError(label);
}

export async function cutAgentRelease(
  input: CutAgentReleaseInput,
  authContext: AuthContext,
  callerOrgId: string,
): Promise<AgentRelease> {
  // Permission check FIRST — no DDB access, no Registry call, before any
  // other work (matches execspec-resolver.ts's approveExecutionSpecification
  // convention: "Permission check FIRST").
  requireReleaseCutPermission(authContext);
  // The all-organisations scope is the seeder's (CIT-744): a caller whose
  // organisation is the sentinel cuts nothing, whatever the descriptor says.
  assertNotSeedScope(callerOrgId, "cut a release");

  // ---- Registry record (agent config) validation ----
  const record = await getRegistryService().getResource(
    "agent",
    input.registryRecordId,
  );
  if (!record) {
    refuseOpaque("registry record", "not-found", input.registryRecordId);
  }
  const recordMeta = record.customDescriptorContent
    ? (JSON.parse(record.customDescriptorContent) as {
        orgId?: string;
        sourceProjectId?: unknown;
      })
    : ({} as { orgId?: string; sourceProjectId?: unknown });
  // Org check immediately after the load, before any status check, so a
  // foreign row never reveals its status. Fail CLOSED: a descriptor that
  // lacks an orgId is refused, not treated as an all-org bypass. A missing
  // orgId on a registry descriptor must never be interpreted as "no boundary
  // to enforce" - that is the fail-open hole that let a release pin a
  // descriptor with no verifiable org at all. Both refusals are opaque.
  if (!recordMeta.orgId) {
    refuseOpaque("registry record", "org-unverifiable", input.registryRecordId);
  }
  if (recordMeta.orgId !== callerOrgId) {
    refuseOpaque("registry record", "cross-org", input.registryRecordId);
  }
  // CIT-639: the snapshotted record must be the released agent's own record.
  // Without this a caller could snapshot another approved same-org agent's
  // record for agent A, so the release, its diff and A's own approval check
  // would be false. Runs after the org refusals so a foreign or unverifiable
  // record stays opaque, and before the status check so the APPROVED rule
  // applies to the agent being released. The error names no id (as CIT-301).
  assertRecordBoundToAgent(record.recordId, input.agentTargetId);
  if (record.status !== "APPROVED") {
    throw new Error(
      `ValidationError: registry record ${input.registryRecordId} must be APPROVED to cut a release (status: ${record.status})`,
    );
  }

  // ---- ExecutionSpecification validation ----
  const execSpec = await getExecutionSpecification(input.execSpecId);
  if (!execSpec) {
    refuseOpaque("exec spec", "not-found", input.execSpecId);
  }
  // Cross-org check: the exec spec has no orgId field directly, so its
  // projectId -> Project.organization is the org it was created under (a
  // legacy project with none falls back to Project.owner ->
  // lookupOwnerOrganization). Fail CLOSED at every step - project not
  // found, or its org not resolvable, is a refusal, never a
  // silent pass-through. It runs before the status check and all refusals
  // are opaque (see OpaqueReleaseCutNotFoundError).
  const execSpecOrgId = await resolveExecSpecOrgId(execSpec);
  if (!execSpecOrgId) {
    refuseOpaque("exec spec", "org-unverifiable", input.execSpecId);
  }
  if (execSpecOrgId !== callerOrgId) {
    refuseOpaque("exec spec", "cross-org", input.execSpecId);
  }
  // CIT-662: the spec must belong to the agent's project. Own-org rows only
  // reach here (both org checks above are opaque), so the error leaks nothing
  // across tenants. An agent that names no project has none to bind (see
  // utils/release-binding.ts). Before the status check, like the record
  // binding above.
  assertSpecProjectBoundToAgent(
    agentProjectIdFromMeta(recordMeta),
    execSpec.projectId,
  );
  if (execSpec.status !== "APPROVED") {
    throw new Error(
      `ValidationError: exec spec ${input.execSpecId} must be APPROVED to cut a release (status: ${execSpec.status})`,
    );
  }

  // ---- EvalRun validation ----
  const evalRun = await getEvalRun(input.evalRunId);
  if (!evalRun) {
    refuseOpaque("eval run", "not-found", input.evalRunId);
  }
  if (evalRun.orgId !== callerOrgId) {
    refuseOpaque("eval run", "cross-org", input.evalRunId);
  }
  if (evalRun.status !== "COMPLETED") {
    throw new Error(
      `ValidationError: eval run ${input.evalRunId} must be COMPLETED to cut a release (status: ${evalRun.status})`,
    );
  }
  // CIT-301: eval run must target the SAME agent being released — a caller
  // must not be able to pin an eval run from Agent-A as evidence for
  // Agent-B's release. The error is opaque (no ids leaked) to avoid
  // disclosing which agents exist.
  if (evalRun.agentTargetId !== input.agentTargetId) {
    throw new Error(
      "ValidationError: eval run targets a different agent than the release",
    );
  }
  const evalSuite = await getEvalSuite(evalRun.suiteId);
  if (!evalSuite) {
    throw new Error(
      `ValidationError: eval suite not found for eval run ${input.evalRunId}: ${evalRun.suiteId}`,
    );
  }
  if (evalSuite.orgId !== callerOrgId) {
    throw new Error(
      `SecurityError: eval suite ${evalSuite.suiteId} belongs to a different org — the freeze step must never write to a foreign-org suite`,
    );
  }
  if (evalSuite.version !== evalRun.suiteVersion) {
    throw new Error(
      `ValidationError: eval run ${input.evalRunId}'s suiteVersion (${evalRun.suiteVersion}) does not match the current suite version (${evalSuite.version})`,
    );
  }

  // CIT-766: the eval run is the release's evidence, so it must have started
  // after the record's content last changed. A run that began earlier
  // evaluated other content (or no content change was ever evaluated). Both
  // times must be readable; a missing or unparsable one refuses (fail closed).
  // The error names no id. Before the snapshot, putRelease and the suite
  // freeze, so a refused cut leaves nothing behind.
  const recordUpdatedMs =
    record.updatedAt === undefined ? NaN : new Date(record.updatedAt).getTime();
  const runStartedMs = Date.parse(evalRun.startedAt);
  if (
    Number.isNaN(recordUpdatedMs) ||
    Number.isNaN(runStartedMs) ||
    runStartedMs < recordUpdatedMs
  ) {
    throw new Error(
      "ValidationError: eval run did not start after the agent record's last change; start a new eval run for the current content (use a new idempotencyKey or agentTargetVersion, because a repeat start returns the old run) and cut again",
    );
  }

  // ---- Assembly: snapshot the mutable constituents, pin the frozen ones ----
  const agentConfigContent = record.customDescriptorContent ?? "{}";
  const constituents: AgentReleaseConstituents = {
    agentConfig: {
      sourceId: record.recordId,
      content: agentConfigContent,
      digest: sha256(agentConfigContent),
    },
    promptVersions: input.promptVersions,
    execSpecId: execSpec.specId,
    execSpecVersion: execSpec.version,
    modelConfigSnapshots: input.modelConfigSnapshots,
    toolConfigs: input.toolConfigs,
    policySnapshot: input.policySnapshot,
    evalEvidence: {
      evalRunId: evalRun.evalRunId,
      evalSuiteId: evalRun.suiteId,
      evalSuiteVersion: evalRun.suiteVersion,
    },
  };

  // ---- Store (create-only, content-addressed, idempotent — slice 1) ----
  // orgId is DERIVED from callerOrgId, never trusted from caller-supplied
  // input.orgId — that field is a forgeable label and must not become the
  // stored record of which org actually cut the release.
  const release = await putRelease({
    ...constituents,
    orgId: callerOrgId,
    agentTargetId: input.agentTargetId,
    semver: input.semver,
    createdAt: new Date().toISOString(),
    createdBy: authContext.userId,
    gitSha: input.gitSha,
    region: input.region,
    runId: input.runId,
  });

  // ---- Freeze the release's own evidence (fail-safe ordering — see
  // module doc comment: store-then-freeze, and a freeze failure here
  // propagates rather than being swallowed). ----
  await markEvalSuiteReferencedForRelease(evalSuite, evalRun.evalRunId);

  return release;
}

/** Merged view of every argument this resolver's fields receive. */
interface ReleaseResolverArguments {
  input: CutAgentReleaseInput;
  releaseId: string;
}

type ReleaseResolverEvent = GovernanceResolverEvent<ReleaseResolverArguments>;

function authContextFromEvent(event: ReleaseResolverEvent): AuthContext {
  const identity: GovernanceEventIdentity = event?.identity || {};
  return {
    userId: identity.sub || identity.username || "anonymous",
    username: identity.username,
    groups: identity["cognito:groups"] || [],
    roles: deriveRoles(event),
  };
}

/**
 * Truncate long string values in event.arguments so error logs cannot be
 * weaponised to exfiltrate long payloads. Mirrors execspec-resolver.ts /
 * eval-run-resolver.ts's sanitizeForLog convention.
 */
function sanitizeForLog(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    out[k] =
      typeof v === "string" && v.length > 200 ? v.slice(0, 200) + "…" : v;
  }
  return out;
}

export const handler = async (
  event: ReleaseResolverEvent,
): Promise<unknown> => {
  const fieldName = event?.info?.fieldName;
  const authContext = authContextFromEvent(event);
  try {
    switch (fieldName) {
      case "cutAgentRelease": {
        // Caller org is read from the event identity (custom:organization
        // claim, with the Cognito AdminGetUser fallback), NOT from
        // authContext — AuthContext carries no orgId field in this
        // codebase (see ../types.ts). A missing org is a validation
        // failure, not a silent all-org bypass: the security-critical
        // cross-org checks in cutAgentRelease compare against it directly.
        const callerOrgId = await extractOrgFromEvent(event);
        if (!callerOrgId) {
          throw new Error(
            "ValidationError: caller organization could not be determined",
          );
        }
        return await cutAgentRelease(
          event.arguments.input,
          authContext,
          callerOrgId,
        );
      }
      default:
        throw new Error(`Unsupported field: ${fieldName}`);
    }
  } catch (err: unknown) {
    console.error("release-resolver error", {
      fieldName,
      message: err instanceof Error ? err.message : undefined,
      args: sanitizeForLog(event?.arguments),
    });
    throw err;
  }
};
