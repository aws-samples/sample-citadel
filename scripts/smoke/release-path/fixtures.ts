/**
 * fixtures.ts — sentinel constants + idempotent arrange for the
 * release-path smoke fixture set.
 *
 * Seeds (create-if-absent, never update-in-place) every prerequisite
 * `cutAgentRelease` / `promoteEnvironmentReleasePointer` READ but never
 * write, per the field-by-field validation read directly out of
 * backend/src/lambda/release-resolver.ts and
 * environment-release-pointer-resolver.ts, EXCEPT the two prerequisites an
 * operator creates once per environment (CIT-728):
 *
 *   - a Project (owner = a user of SENTINEL_ORG, so
 *     resolveExecSpecOrgId's Project.owner -> lookupUserOrganization path
 *     resolves to SENTINEL_ORG). The harness only READS it (listProjects).
 *     createProject needs project:create, held only by project_manager and
 *     admin, and the fixture user is an architect only, so an operator
 *     creates the project once (RUNBOOK.md, step 1d).
 *   - an APPROVED agent registry record (RegistryService.createResource +
 *     submitForApproval, customDescriptorContent.orgId = the caller's org,
 *     exactly what cutAgentRelease's registry check reads). The harness only
 *     READS it (listAgentConfigs, by name, with its registryStatus). Without
 *     registry auto-approval a record is APPROVED only by an admin's
 *     decision, which the harness can neither make nor fake, so an operator
 *     creates the record and an admin approves it once (RUNBOOK.md, step
 *     1d). The registry assigns the record's id; that recordId is the
 *     agentTargetId everywhere below (see "AGENT IDENTITY").
 *
 *     The harness sends neither createProject nor createAgentConfig and
 *     writes neither row directly. When either is missing, or the record is
 *     not APPROVED, arrange() stops before it writes anything and says what
 *     the operator must do.
 *
 *   - an APPROVED ExecutionSpecification (createExecutionSpecification ->
 *     submitExecutionSpecification -> approveExecutionSpecification)
 *   - a DEDICATED THROWAWAY EvalSuite (createEvalSuite) + one EvalCase
 *     (addEvalCase), then FROZEN (freezeEvalSuite) — never the shipped
 *     seed suite. See the module docstring on SENTINEL_* below for why
 *     this is safe under the permanent-freeze constraint.
 *   - a COMPLETED EvalRun whose suiteVersion matches the frozen suite's
 *     version — seeded directly (there is no AppSync mutation that can
 *     drive a run to COMPLETED; startEvalRun only ever creates PENDING
 *     runs, and driving the real eval-runner/judge pipeline to COMPLETED
 *     is out of scope for this smoke fixture, per the approved design).
 *     This is the ONE direct-DynamoDB write in this file, and it targets
 *     EvalRunsTable, which is not the release-store or
 *     environment-release-pointer-store choke point — cutAgentRelease
 *     only ever GetItems that table.
 *     The row also carries `scoreAggregates` (SEEDED_SCORE_AGGREGATES): the
 *     release quality gate reads a candidate run's scores, and a bare
 *     COMPLETED run has none, so with the first-release policy in place
 *     (CIT-777) the gate would still refuse with THRESHOLD_FAILED. The scores
 *     are synthetic: this fixture proves the cut, the promotion and the
 *     dispatch read, not the scoring pipeline.
 *
 * IDEMPOTENCY / BOUNDED-ROW GUARANTEE (constraint: "re-running must
 * converge, not accumulate"):
 *   - EvalSuite / ExecutionSpecification IDs are server-minted
 *     (uuidv4) on every AppSync create call — there is no field in either of
 *     createEvalSuite / createExecutionSpecification that
 *     lets a caller pin a deterministic id. So "create-if-absent" here
 *     means "list, find-by-sentinel-name, create only if not found",
 *     never "create, ignore AlreadyExists" — the fixed set is enforced by
 *     this script's own lookup-before-create discipline, not by a
 *     database-level conditional key.
 *   - The EvalRun is the one row that CAN be pinned deterministically: it
 *     is seeded directly with a fixed evalRunId derived exactly the way
 *     eval-run-resolver.ts's deriveEvalRunId does (uuidv5 over
 *     `${suiteId}:${suiteVersion}:${agentTargetVersion}:${idempotencyKey}`
 *     using the same EVAL_RUN_NAMESPACE constant), keyed off the sentinel
 *     suite's own id/version, so re-running always recomputes the SAME
 *     evalRunId and the direct PutCommand is a create-if-absent
 *     (attribute_not_exists) no-op on repeat.
 *   - The eventual AgentRelease row cut against these fixtures is
 *     content-addressed (release-store.ts's computeReleaseHash over
 *     constituents only) — see run-smoke.ts's module doc for why holding
 *     every constituent constant here caps the AgentReleasesTable
 *     footprint at exactly one row forever.
 *
 * AGENT IDENTITY (CIT-639 binding rule, CIT-659): cutAgentRelease refuses a
 * registry record whose recordId is not the release's agentTargetId, and an
 * eval run whose agentTargetId is not the release's agentTargetId. The
 * registry assigns the recordId (createAgentConfig's `agentId` input is only
 * a hint), so it is NOT the sentinel agent name. arrange() therefore reads
 * the recordId from the registry and returns it as BOTH `registryRecordId`
 * and `agentTargetId`; the eval suite, the seeded EvalRun, the cut and the
 * pointer promotion all use that id. The sentinel name only finds the record.
 *
 * NAMESPACING (constraint: "everything must be obviously namespaced"):
 * every string this file creates or looks up carries the
 * `SMOKE-RELEASE-FIXTURE` marker and/or lives under SENTINEL_ORG, so a
 * table scan or console browse trivially distinguishes fixture rows from
 * real tenant data.
 */

import { randomUUID } from "crypto";
import { appsyncRequest } from "./appsync-client";
import { REQUIRED_ENV, readRequiredEnv, cognitoAuth } from "./env";
import { assertFirstReleasePolicy } from "./promotion-policy-preflight";
import { assertFixtureOrganisationExists } from "./organisation-preflight";
import { putEvalRunIfAbsent } from "./eval-runs-ddb";

// ---------------------------------------------------------------------------
// Sentinel constants
// ---------------------------------------------------------------------------

/** Never used for any shipped/seed suite — this org exists ONLY for this
 * fixture harness. Distinguishable at a glance in any table scan. */
export const SENTINEL_ORG = "SMOKE-RELEASE-FIXTURE-ORG";

/** The NAME of the (fictitious) agent this fixture cuts a release for. It
 * finds the agent's registry record. It is not the agentTargetId: that is the
 * registry-assigned recordId, which arrange() returns. */
export const SENTINEL_AGENT_NAME = "smoke-release-fixture-agent";

/** DeploymentEnvironment enum literal the pointer is promoted into.
 * DEV only — this harness never touches STAGING/PROD pointers. */
export const SENTINEL_ENVIRONMENT = "DEV" as const;

export const SENTINEL_PROJECT_NAME = "SMOKE-RELEASE-FIXTURE-PROJECT";
export const SENTINEL_SUITE_NAME = "SMOKE-RELEASE-FIXTURE-SUITE";
export const SENTINEL_CASE_NAME = "SMOKE-RELEASE-FIXTURE-CASE";
export const SENTINEL_SEMVER = "0.0.1-smoke";

/** Fixed idempotencyKey feeding deriveEvalRunId's hash — see module doc:
 * this is what lets the seeded EvalRun's id stay stable across reruns. */
export const SENTINEL_EVAL_IDEMPOTENCY_KEY =
  "SMOKE-RELEASE-FIXTURE-EVAL-IDEMPOTENCY-KEY-SCORED";
// The earlier key was "SMOKE-RELEASE-FIXTURE-EVAL-IDEMPOTENCY-KEY". The run it
// derived was seeded without scores, and a create-if-absent seed never updates
// an existing row, so a deployment that already holds that row would keep an
// unscored run for ever. A new key derives a new run id, which is seeded with
// the scores (CIT-777). The old row stays where it is and is never read.

/** Mirrors eval-run-resolver.ts's EVAL_RUN_NAMESPACE constant exactly —
 * deriveEvalRunId must be reproduced bit-for-bit here so the seeded run's
 * id is stable and matches the shape a real startEvalRun call would have
 * produced for the same suite/version/agentTargetVersion/idempotencyKey. */
const EVAL_RUN_NAMESPACE = "1b7e3b2a-6b7b-4b9a-9c9b-4b7b2a6b7b3a";

export const SENTINEL_AGENT_TARGET_VERSION = "v0.0.1-smoke";

/** Fixed provenance stamped on every constituent this harness snapshots
 * into the release — see run-smoke.ts. Constant content is what keeps
 * the eventual release content-addressed to a single row. */
export const SENTINEL_GIT_SHA = "0000000000000000000000000000000000smoke";
export const SENTINEL_REGION = "us-east-1";
export const SENTINEL_RUN_ID = "SMOKE-RELEASE-FIXTURE-RUN-ID";

// ---------------------------------------------------------------------------
// uuidv5 (RFC 4122) — reproduced locally, zero new dependency, to mirror
// deriveEvalRunId exactly without importing backend/src/lambda internals
// (which are esbuild-bundled for Lambda and not meant to be imported by
// a standalone script).
// ---------------------------------------------------------------------------

function uuidv5(name: string, namespace: string): string {
  const ns = namespace
    .replace(/-/g, "")
    .match(/.{2}/g)!
    .map((h) => parseInt(h, 16));
  const nameBytes = Buffer.from(name, "utf8");
  const data = Buffer.concat([Buffer.from(ns), nameBytes]);
  const hash = require("crypto").createHash("sha1").update(data).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8] & 0x3f) | 0x80; // variant
  const hex = hash.subarray(0, 16).toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

export function deriveSentinelEvalRunId(
  suiteId: string,
  suiteVersion: number,
): string {
  return uuidv5(
    `${suiteId}:${suiteVersion}:${SENTINEL_AGENT_TARGET_VERSION}:${SENTINEL_EVAL_IDEMPOTENCY_KEY}`,
    EVAL_RUN_NAMESPACE,
  );
}

// ---------------------------------------------------------------------------
// GraphQL documents
// ---------------------------------------------------------------------------

const LIST_PROJECTS = /* GraphQL */ `
  query ListProjects {
    listProjects {
      items {
        id
        name
        owner
      }
    }
  }
`;

const LIST_AGENT_CONFIGS = /* GraphQL */ `
  query ListAgentConfigs {
    listAgentConfigs {
      agentId
      name
      registryStatus
    }
  }
`;

const LIST_EXEC_SPECS = /* GraphQL */ `
  query ListExecutionSpecifications($projectId: ID!) {
    listExecutionSpecifications(projectId: $projectId) {
      specId
      status
      version
      structuredPayload
    }
  }
`;

const CREATE_EXEC_SPEC = /* GraphQL */ `
  mutation CreateExecSpec($input: ExecutionSpecificationInput!) {
    createExecutionSpecification(input: $input) {
      specId
      status
      version
    }
  }
`;

const SUBMIT_EXEC_SPEC = /* GraphQL */ `
  mutation SubmitExecSpec($specId: ID!) {
    submitExecutionSpecification(specId: $specId) {
      specId
      status
      version
    }
  }
`;

const APPROVE_EXEC_SPEC = /* GraphQL */ `
  mutation ApproveExecSpec($specId: ID!) {
    approveExecutionSpecification(specId: $specId) {
      specId
      status
      version
    }
  }
`;

const LIST_EVAL_SUITES = /* GraphQL */ `
  query ListEvalSuites($orgId: ID!, $agentTargetId: ID) {
    listEvalSuites(orgId: $orgId, agentTargetId: $agentTargetId) {
      suiteId
      name
      status
      version
      references
    }
  }
`;

const CREATE_EVAL_SUITE = /* GraphQL */ `
  mutation CreateEvalSuite($input: EvalSuiteInput!) {
    createEvalSuite(input: $input) {
      suiteId
      status
      version
    }
  }
`;

const LIST_EVAL_CASES = /* GraphQL */ `
  query ListEvalCases($suiteId: ID!) {
    listEvalCases(suiteId: $suiteId) {
      caseId
      name
    }
  }
`;

const ADD_EVAL_CASE = /* GraphQL */ `
  mutation AddEvalCase($suiteId: ID!, $input: EvalCaseInput!) {
    addEvalCase(suiteId: $suiteId, input: $input) {
      caseId
      name
    }
  }
`;

const FREEZE_EVAL_SUITE = /* GraphQL */ `
  mutation FreezeEvalSuite($suiteId: ID!) {
    freezeEvalSuite(suiteId: $suiteId) {
      suiteId
      status
      version
      references
    }
  }
`;

const GET_EVAL_RUN = /* GraphQL */ `
  query GetEvalRun($evalRunId: ID!) {
    getEvalRun(evalRunId: $evalRunId) {
      evalRunId
      status
      suiteId
      suiteVersion
      orgId
      agentTargetId
    }
  }
`;

// ---------------------------------------------------------------------------
// Arrange result shape
// ---------------------------------------------------------------------------

export interface ArrangeResult {
  callerOrgId: string;
  projectId: string;
  /** The registry-assigned id of the fixture agent's record. */
  registryRecordId: string;
  /** The id the release is cut for. cutAgentRelease requires it to equal
   * the registry record's recordId, so it is the same value. */
  agentTargetId: string;
  execSpecId: string;
  execSpecVersion: number;
  evalSuiteId: string;
  evalSuiteVersion: number;
  evalRunId: string;
}

// ---------------------------------------------------------------------------
// Direct-DynamoDB seed for the ONE row that AppSync cannot produce:
// a COMPLETED EvalRun. This is the sole write in this file that bypasses
// AppSync; it targets EvalRunsTable only, never AgentReleasesTable or
// EnvironmentReleasePointersTable (the two choke-point-guarded tables),
// so it does not touch — let alone weaken — either write boundary.
// ---------------------------------------------------------------------------

/**
 * The score aggregates the seeded run carries, in the shape the eval-run
 * aggregator stores (a JSON array of DimensionAggregate, EvalRun.scoreAggregates).
 * The release gate's absolute floors, at their defaults
 * (backend/src/lambda/utils/release-gate.ts DEFAULT_PROMOTION_POLICY), are
 * taskSuccessMin 0.9 over at least minSampleCount 5 scored cases, so five
 * passed cases clear them. The other dimensions are left out: the gate checks
 * policy_compliance, latency and cost only when the run has them.
 */
export const SEEDED_SCORE_AGGREGATES = JSON.stringify([
  {
    dimension: "task_success",
    scoredCount: 5,
    notApplicableCount: 0,
    unknownCount: 0,
    pendingCount: 0,
    passedCount: 5,
    passRate: 1,
  },
]);

async function seedCompletedEvalRunIfAbsent(
  evalRunId: string,
  orgId: string,
  suiteId: string,
  suiteVersion: number,
  agentTargetId: string,
): Promise<void> {
  const tableName = readRequiredEnv("EVAL_RUNS_TABLE");
  const region = readRequiredEnv("AWS_REGION");

  const now = new Date().toISOString();
  const run = {
    evalRunId,
    orgId,
    suiteId,
    suiteVersion,
    agentTargetId,
    agentTargetVersion: SENTINEL_AGENT_TARGET_VERSION,
    status: "COMPLETED",
    caseCount: 1,
    pendingCases: 0,
    startedAt: now,
    startedBy: "smoke-release-fixture",
    completedAt: now,
    scoreAggregates: SEEDED_SCORE_AGGREGATES,
    idempotencyKey: SENTINEL_EVAL_IDEMPOTENCY_KEY,
  };

  try {
    await putEvalRunIfAbsent(tableName, region, run);
  } catch (err: unknown) {
    const isConditionalCheckFailed =
      !!err &&
      typeof err === "object" &&
      (err as { name?: string }).name === "ConditionalCheckFailedException";
    if (!isConditionalCheckFailed) {
      throw err;
    }
    // Already seeded by a previous run — idempotent no-op.
  }
}

// ---------------------------------------------------------------------------
// Arrange
// ---------------------------------------------------------------------------

/**
 * Idempotently creates every prerequisite row cutAgentRelease /
 * promoteEnvironmentReleasePointer read, then asserts (via GetItem-through-
 * the-API reads, never a raw table read) that each predicate the resolvers
 * actually check holds. Never cuts a release — that is run-smoke.ts's job.
 */
export async function arrange(): Promise<ArrangeResult> {
  const token = await cognitoAuth();
  const callerOrgId = SENTINEL_ORG;

  // ---- Organisation: READ ONLY (CIT-805). A platform admin created it once
  // with createOrganization (RUNBOOK.md, step 1b). Checked before any AppSync
  // call and before the first write: a fixture organisation that the product
  // does not know stops the run with nothing written. ----
  await assertFixtureOrganisationExists(callerOrgId);

  // ---- Project: READ ONLY (CIT-728). An operator created it once, in the
  // fixture organisation (RUNBOOK.md, step 1d). listProjects is scoped to
  // the caller's organisation. The harness never calls createProject: that
  // needs project:create, which the architect group lacks. ----
  const existingProjects = await appsyncRequest<{
    listProjects: { items: { id: string; name: string; owner: string }[] };
  }>(token, LIST_PROJECTS);
  const projectId = existingProjects.listProjects.items.find(
    (p) => p.name === SENTINEL_PROJECT_NAME,
  )?.id;
  if (!projectId) {
    throw new Error(
      `Prerequisite missing: project ${SENTINEL_PROJECT_NAME} was not found in ` +
        `organisation ${callerOrgId}. This harness does not create projects ` +
        `(that needs project:create, which the fixture user's architect group ` +
        `does not hold). An operator creates it once, as a user of ` +
        `${callerOrgId} who holds project_manager or admin: see ` +
        `scripts/smoke/release-path/RUNBOOK.md ("One-time operator setup", ` +
        `step 1d). Nothing was written.`,
    );
  }

  // ---- Agent registry record: READ ONLY (CIT-728). An operator created it
  // once and an admin approved it (RUNBOOK.md, step 1d). The harness finds it
  // by name (listAgentConfigs is scoped to the caller's org) and takes its
  // REGISTRY-ASSIGNED recordId, which is what cutAgentRelease must be given as
  // agentTargetId (CIT-639 binding rule). It never calls createAgentConfig and
  // never decides an approval: without registry auto-approval only an admin
  // can, and cutAgentRelease refuses a record that is not APPROVED. ----
  const existingAgents = await appsyncRequest<{
    listAgentConfigs:
      | { agentId: string; name: string | null; registryStatus?: string | null }[]
      | null;
  }>(token, LIST_AGENT_CONFIGS);
  const agentRecord = (existingAgents.listAgentConfigs ?? []).find(
    (a) => a.name === SENTINEL_AGENT_NAME,
  );
  if (!agentRecord) {
    throw new Error(
      `Prerequisite missing: the agent registry record ${SENTINEL_AGENT_NAME} ` +
        `was not found in organisation ${callerOrgId}. This harness does not ` +
        `create agent records. An operator creates it once (as the fixture ` +
        `user, with createAgentConfig) and a platform admin approves it: see ` +
        `scripts/smoke/release-path/RUNBOOK.md ("One-time operator setup", ` +
        `step 1d). Nothing was written.`,
    );
  }
  if (agentRecord.registryStatus !== "APPROVED") {
    throw new Error(
      `Prerequisite not met: the agent registry record ${SENTINEL_AGENT_NAME} ` +
        `has registry status ${agentRecord.registryStatus ?? "none"}, but ` +
        `cutAgentRelease needs APPROVED. This harness does not approve ` +
        `records: a platform admin decides it (the console's /approvals page): ` +
        `see scripts/smoke/release-path/RUNBOOK.md ("One-time operator ` +
        `setup", step 1d). Nothing was written.`,
    );
  }
  const registryRecordId = agentRecord.agentId;
  const agentTargetId = registryRecordId;

  // ---- Promotion policy: READ ONLY (CIT-777). The fixture agent has no
  // baseline in DEV, so the quality gate refuses its first promotion unless
  // the fixture organisation's policy lets a first release pass on the
  // absolute floors. An operator sets that once (RUNBOOK.md, step 1e). Checked
  // here, before the first write, so a missing policy stops the run with
  // nothing written. ----
  await assertFirstReleasePolicy(
    callerOrgId,
    agentTargetId,
    SENTINEL_ENVIRONMENT,
  );

  // ---- APPROVED ExecutionSpecification ----
  const existingSpecs = await appsyncRequest<{
    listExecutionSpecifications: {
      specId: string;
      status: string;
      version: number;
      structuredPayload: string;
    }[];
  }>(token, LIST_EXEC_SPECS, { projectId });
  let execSpec = existingSpecs.listExecutionSpecifications.find((s) =>
    s.structuredPayload.includes("SMOKE-RELEASE-FIXTURE-EXEC-SPEC"),
  );
  if (!execSpec) {
    const bucketName = readRequiredEnv(
      "SMOKE_GOVERNANCE_TRANSCRIPTS_BUCKET_NAME",
    );
    const created = await appsyncRequest<{
      createExecutionSpecification: {
        specId: string;
        status: string;
        version: number;
      };
    }>(token, CREATE_EXEC_SPEC, {
      input: {
        projectId,
        sourceAdrIds: ["SMOKE-RELEASE-FIXTURE-ADR"],
        // The schema types this field AWSJSON, and AppSync parses an AWSJSON
        // value before the resolver sees it. The resolver
        // (execspec-resolver.ts) accepts only a string payload, so the value
        // sent is a JSON string literal that holds the JSON text: it
        // arrives as the string `{"marker":"..."}`. Sending the JSON text
        // itself would arrive as an object and be refused with
        // "structuredPayload is required".
        structuredPayload: JSON.stringify(
          JSON.stringify({ marker: "SMOKE-RELEASE-FIXTURE-EXEC-SPEC" }),
        ),
        narrativeS3Uri: `s3://${bucketName}/projects/${projectId}/smoke-release-fixture-narrative.md`,
      },
    });
    execSpec = { ...created.createExecutionSpecification, structuredPayload: "" };
  }
  // A spec is created as DRAFT, and the lifecycle allows DRAFT -> PENDING_REVIEW
  // -> APPROVED only: approving a DRAFT is refused. A rerun can find the
  // spec in either state.
  if (execSpec.status === "DRAFT") {
    const submitted = await appsyncRequest<{
      submitExecutionSpecification: { specId: string; status: string; version: number };
    }>(token, SUBMIT_EXEC_SPEC, { specId: execSpec.specId });
    execSpec = { ...execSpec, ...submitted.submitExecutionSpecification };
  }
  if (execSpec.status !== "APPROVED") {
    const approved = await appsyncRequest<{
      approveExecutionSpecification: { specId: string; status: string; version: number };
    }>(token, APPROVE_EXEC_SPEC, { specId: execSpec.specId });
    execSpec = { ...execSpec, ...approved.approveExecutionSpecification };
  }

  // ---- Throwaway EvalSuite (FROZEN) + one EvalCase ----
  // C1: this suite is authored under SENTINEL_ORG with a name that only
  // this harness ever uses. The freeze below appends to THIS suite's
  // references[] and no other — no shipped seed suite is ever touched.
  const existingSuites = await appsyncRequest<{
    listEvalSuites: {
      suiteId: string;
      name: string;
      status: string;
      version: number;
      references: string[];
    }[];
  }>(token, LIST_EVAL_SUITES, {
    orgId: callerOrgId,
    agentTargetId,
  });
  let suite = existingSuites.listEvalSuites.find(
    (s) => s.name === SENTINEL_SUITE_NAME,
  );
  if (!suite) {
    const created = await appsyncRequest<{
      createEvalSuite: { suiteId: string; status: string; version: number };
    }>(token, CREATE_EVAL_SUITE, {
      input: {
        orgId: callerOrgId,
        agentTargetId,
        name: SENTINEL_SUITE_NAME,
        description:
          "Throwaway eval suite owned by the release-path smoke fixture harness. Never a shipped/seed suite — safe to freeze permanently.",
        semver: SENTINEL_SEMVER,
      },
    });
    suite = { ...created.createEvalSuite, name: SENTINEL_SUITE_NAME, references: [] };
  }

  const existingCases = await appsyncRequest<{
    listEvalCases: { caseId: string; name: string }[];
  }>(token, LIST_EVAL_CASES, { suiteId: suite.suiteId });
  if (!existingCases.listEvalCases.some((c) => c.name === SENTINEL_CASE_NAME)) {
    await appsyncRequest(token, ADD_EVAL_CASE, {
      suiteId: suite.suiteId,
      input: {
        name: SENTINEL_CASE_NAME,
        description: "Throwaway case for the release-path smoke fixture.",
        kind: "CONVERSATION",
        input: { prompt: "smoke-release-fixture-prompt" },
        expectedOutcome: {
          mode: "CONTAINS",
          target: JSON.stringify("smoke"),
        },
      },
    });
  }

  if (suite.status !== "FROZEN") {
    const frozen = await appsyncRequest<{
      freezeEvalSuite: {
        suiteId: string;
        status: string;
        version: number;
        references: string[];
      };
    }>(token, FREEZE_EVAL_SUITE, { suiteId: suite.suiteId });
    suite = { ...suite, ...frozen.freezeEvalSuite };
  }

  // ---- COMPLETED EvalRun (suiteVersion pinned to the FROZEN suite's
  // current version) — the one direct-DynamoDB seed, see module doc. ----
  const evalRunId = deriveSentinelEvalRunId(suite.suiteId, suite.version);
  await seedCompletedEvalRunIfAbsent(
    evalRunId,
    callerOrgId,
    suite.suiteId,
    suite.version,
    agentTargetId,
  );

  return {
    callerOrgId,
    projectId,
    registryRecordId,
    agentTargetId,
    execSpecId: execSpec.specId,
    execSpecVersion: execSpec.version,
    evalSuiteId: suite.suiteId,
    evalSuiteVersion: suite.version,
    evalRunId,
  };
}

/**
 * Post-arrange assertions — reads every row back THROUGH THE API (never
 * the raw table) and checks the exact predicates release-resolver.ts /
 * environment-release-pointer-resolver.ts will themselves check at cut
 * time, so a broken arrange fails loudly here instead of surfacing as a
 * confusing rejection from run-smoke.ts.
 */
export async function assertArrangeInvariants(
  result: ArrangeResult,
): Promise<void> {
  const token = await cognitoAuth();

  const runCheck = await appsyncRequest<{
    getEvalRun: {
      evalRunId: string;
      status: string;
      suiteId: string;
      suiteVersion: number;
      orgId: string;
      agentTargetId: string;
    } | null;
  }>(token, GET_EVAL_RUN, { evalRunId: result.evalRunId });
  const run = runCheck.getEvalRun;
  if (!run) {
    throw new Error(
      `arrange invariant failed: eval run ${result.evalRunId} not found after seeding`,
    );
  }
  if (run.status !== "COMPLETED") {
    throw new Error(
      `arrange invariant failed: eval run ${result.evalRunId} status is ${run.status}, expected COMPLETED`,
    );
  }
  if (run.suiteVersion !== result.evalSuiteVersion) {
    throw new Error(
      `arrange invariant failed: eval run suiteVersion (${run.suiteVersion}) does not match frozen suite version (${result.evalSuiteVersion})`,
    );
  }
  if (run.orgId !== result.callerOrgId) {
    throw new Error(
      `arrange invariant failed: eval run orgId (${run.orgId}) does not match caller org (${result.callerOrgId})`,
    );
  }

  if (run.agentTargetId !== result.agentTargetId) {
    throw new Error(
      `arrange invariant failed: eval run agentTargetId (${run.agentTargetId}) does not match the fixture agent's registry recordId (${result.agentTargetId})`,
    );
  }

  const suitesCheck = await appsyncRequest<{
    listEvalSuites: { suiteId: string; status: string; version: number }[];
  }>(token, LIST_EVAL_SUITES, {
    orgId: result.callerOrgId,
    agentTargetId: result.agentTargetId,
  });
  const suite = suitesCheck.listEvalSuites.find(
    (s) => s.suiteId === result.evalSuiteId,
  );
  if (!suite || suite.status !== "FROZEN") {
    throw new Error(
      `arrange invariant failed: eval suite ${result.evalSuiteId} is not FROZEN`,
    );
  }

  console.log(
    "[fixtures] arrange invariants verified: suite FROZEN, run COMPLETED, suiteVersion match, org match, run targets the registry recordId.",
  );
}

export { REQUIRED_ENV };
