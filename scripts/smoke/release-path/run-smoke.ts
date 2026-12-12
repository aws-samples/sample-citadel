/**
 * run-smoke.ts — exercises the REAL cutAgentRelease then
 * promoteEnvironmentReleasePointer mutations through AppSync, as the
 * dedicated fixture Cognito user, and asserts every stage.
 *
 * Why through AppSync and not by calling cutAgentRelease()/
 * promoteEnvironmentReleasePointer() as plain TS functions: the point of
 * this slice is to prove identity -> org extraction (extractOrgFromEvent
 * reading the real Cognito `custom:organization` claim) and the
 * permission gate (hasPermission reading the real `custom:role` claim)
 * work end-to-end, not just that the inner function's logic is correct
 * in isolation (that is what release-resolver.test.ts already covers
 * with mocked identities).
 *
 * IDEMPOTENCY (constraint: "re-running must converge, not accumulate"):
 * cutAgentRelease's constituents (agentConfig content, promptVersions,
 * modelConfigSnapshots, toolConfigs, policySnapshot, execSpecId/Version,
 * evalEvidence) are ALL held constant across runs by construction —
 * every value below is a literal SENTINEL_* constant or is read back from
 * the arranged fixtures (registryRecordId, execSpecId, evalRunId), none
 * of which vary run-to-run once arrange() has converged. Because
 * releaseId = sha256(constituents) (release-store.ts's computeReleaseHash,
 * excluding volatile fields like createdAt), every rerun of this script
 * hashes to the IDENTICAL releaseId, so putRelease's
 * attribute_not_exists(releaseId) conditional Put is a no-op on every run
 * after the first — see the "exactly one release row" explanation in
 * README.md. The pointer promotion is NOT content-addressed (it is
 * explicitly the mutable cursor) — its `version` field increments by
 * design on every successful promotion, which is the bounded, monitored
 * growth this fixture's README documents (one row, monotonic version),
 * not unbounded accumulation.
 *
 * ONE PROMOTION (CIT-777, decision D5 B): the harness promotes only when the
 * fixture agent has no DEV pointer. A later run finds the pointer, checks that
 * it names this run's release for this agent and organisation, says it did not
 * promote, and moves nothing. The pointer therefore stays at version 1 and
 * there is no repeat promotion: the second promotion of a release has a
 * baseline, and the real gate then compares the two runs case by case and
 * refuses with NOTHING_TO_COMPARE because the seeded run has no case results.
 * What this leaves unproved is listed in README.md ("What a run proves").
 */

import { appsyncRequest } from "./appsync-client";
import { cognitoAuth, readRequiredEnv } from "./env";
import {
  arrange,
  assertArrangeInvariants,
  ArrangeResult,
  SENTINEL_ENVIRONMENT,
  SENTINEL_GIT_SHA,
  SENTINEL_REGION,
  SENTINEL_RUN_ID,
  SENTINEL_SEMVER,
} from "./fixtures";

const CUT_AGENT_RELEASE = /* GraphQL */ `
  mutation CutAgentRelease($input: CutAgentReleaseInput!) {
    cutAgentRelease(input: $input) {
      releaseId
      orgId
      agentTargetId
      execSpecId
      execSpecVersion
      evalEvidence
    }
  }
`;

const PROMOTE_POINTER = /* GraphQL */ `
  mutation PromotePointer($input: SetEnvironmentReleasePointerInput!) {
    promoteEnvironmentReleasePointer(input: $input) {
      orgId
      agentTargetId
      environment
      releaseId
      previousReleaseId
      version
      promotedAt
    }
  }
`;

/**
 * The approval a promotion carries. Under strict governance mode (the
 * environment's /citadel/governance/enforce/dev) promoteEnvironmentReleasePointer
 * refuses a promotion without `approval: { approved: true }`
 * (validatePromotionApproval), and in shadow and permissive mode it records the
 * approval it is given. The harness promotes only its own fixture agent's
 * throwaway release into DEV, and says so in the justification, which the
 * ledger keeps with the decision. It decides nothing else: the quality gate
 * runs before the approval and is not touched.
 */
const SMOKE_PROMOTION_APPROVAL = {
  approved: true,
  justification:
    "release-path smoke harness: the fixture agent's throwaway release, DEV only",
} as const;

const GET_CURRENT_POINTER = /* GraphQL */ `
  query GetCurrentPointer(
    $agentTargetId: ID!
    $environment: DeploymentEnvironment!
  ) {
    getCurrentEnvironmentReleasePointer(
      agentTargetId: $agentTargetId
      environment: $environment
    ) {
      orgId
      agentTargetId
      releaseId
      previousReleaseId
      version
    }
  }
`;

interface CutAgentReleaseResult {
  releaseId: string;
  orgId: string;
  agentTargetId: string;
  execSpecId: string;
  execSpecVersion: number;
  evalEvidence: unknown;
}

interface PromotePointerResult {
  orgId: string;
  agentTargetId: string;
  environment: string;
  releaseId: string;
  previousReleaseId: string | null;
  version: number;
  promotedAt: string;
}

/**
 * Builds the CutAgentReleaseInput straight from the fixtures' arranged
 * ids — every Class B "caller-supplied" snapshot field is a constant
 * SENTINEL_* value so the release stays content-addressed to one row
 * across reruns (see module doc).
 *
 * agentTargetId and registryRecordId are both the fixture agent's
 * registry-assigned recordId: cutAgentRelease refuses a registry record
 * whose recordId is not the release's agentTargetId (CIT-639), and an eval
 * run that targets another agent. The agent NAME is neither.
 */
function buildCutInput(arranged: ArrangeResult) {
  return {
    // input.orgId is intentionally ignored by cutAgentRelease (it derives
    // orgId from the caller's identity, never from this field) — supplied
    // here only because the schema marks it required.
    orgId: arranged.callerOrgId,
    agentTargetId: arranged.agentTargetId,
    semver: SENTINEL_SEMVER,
    registryRecordId: arranged.registryRecordId,
    execSpecId: arranged.execSpecId,
    evalRunId: arranged.evalRunId,
    promptVersions: JSON.stringify({
      supervisor: {
        sourceId: "smoke-release-fixture-prompt",
        content: "SMOKE-RELEASE-FIXTURE prompt content",
        digest:
          "0000000000000000000000000000000000000000000000000000000000smoke",
      },
    }),
    modelConfigSnapshots: JSON.stringify([
      {
        slot: "supervisor",
        content: "SMOKE-RELEASE-FIXTURE-MODEL",
        digest:
          "1111111111111111111111111111111111111111111111111111111111smoke",
      },
    ]),
    toolConfigs: JSON.stringify([
      {
        sourceId: "smoke-release-fixture-tool",
        content: "{}",
        digest:
          "2222222222222222222222222222222222222222222222222222222222smoke",
      },
    ]),
    policySnapshot: JSON.stringify({
      enforcementMode: "shadow",
      ruleSetVersion: "smoke-release-fixture-v1",
      authorityUnitGrantIds: [],
    }),
    gitSha: SENTINEL_GIT_SHA,
    region: SENTINEL_REGION,
    runId: SENTINEL_RUN_ID,
  };
}

async function cutReleaseTwiceAndAssertIdempotent(
  arranged: ArrangeResult,
): Promise<string> {
  const token = await cognitoAuth();
  const input = buildCutInput(arranged);

  const first = await appsyncRequest<{ cutAgentRelease: CutAgentReleaseResult }>(
    token,
    CUT_AGENT_RELEASE,
    { input },
  );
  const firstReleaseId = first.cutAgentRelease.releaseId;

  if (first.cutAgentRelease.orgId !== arranged.callerOrgId) {
    throw new Error(
      `cutAgentRelease invariant failed: release.orgId (${first.cutAgentRelease.orgId}) ` +
        `!= caller org (${arranged.callerOrgId})`,
    );
  }

  const second = await appsyncRequest<{ cutAgentRelease: CutAgentReleaseResult }>(
    token,
    CUT_AGENT_RELEASE,
    { input },
  );
  if (second.cutAgentRelease.releaseId !== firstReleaseId) {
    throw new Error(
      `cutAgentRelease is not idempotent: first releaseId=${firstReleaseId}, ` +
        `second releaseId=${second.cutAgentRelease.releaseId}. Constituents ` +
        `must be identical across calls for content-addressing to collide.`,
    );
  }

  console.log(
    `[run-smoke] cutAgentRelease idempotent: releaseId=${firstReleaseId} stable across two calls.`,
  );
  return firstReleaseId;
}

interface CurrentPointer {
  orgId: string;
  agentTargetId: string;
  releaseId: string;
  previousReleaseId: string | null;
  version: number;
}

/**
 * Promotes the fixture's release into DEV once, or finds that it is there.
 *
 * - No DEV pointer: the first-release path. One promotion, with the approval
 *   strict mode asks for; the pointer must come back on this release at
 *   version 1 with no previous release.
 * - A DEV pointer: nothing is promoted. A second promotion has a baseline, and
 *   the gate would compare the run with itself case by case (NOTHING_TO_COMPARE
 *   for the seeded run). The pointer must belong to this organisation and this
 *   agent and name the release this run cut, which is content-addressed and so
 *   the same on every run; anything else stops the run, because the harness
 *   never moves a pointer that has a baseline and the dispatch check that
 *   follows needs this release to be the resolved one.
 */
async function promoteOnceAndAssert(
  arranged: ArrangeResult,
  releaseId: string,
): Promise<void> {
  const token = await cognitoAuth();
  const { agentTargetId, callerOrgId } = arranged;

  const before = await appsyncRequest<{
    getCurrentEnvironmentReleasePointer: CurrentPointer | null;
  }>(token, GET_CURRENT_POINTER, {
    agentTargetId,
    environment: SENTINEL_ENVIRONMENT,
  });
  const current = before.getCurrentEnvironmentReleasePointer;

  if (current) {
    if (current.orgId !== callerOrgId || current.agentTargetId !== agentTargetId) {
      throw new Error(
        `the ${SENTINEL_ENVIRONMENT} pointer belongs to another organisation or agent ` +
          `than the fixture's (organisation ${current.orgId}, agent ${current.agentTargetId}); ` +
          `the harness moves nothing.`,
      );
    }
    if (current.releaseId !== releaseId) {
      throw new Error(
        `the ${SENTINEL_ENVIRONMENT} pointer (releaseId=${current.releaseId}, ` +
          `version ${current.version}) does not name the release this run cut ` +
          `(releaseId=${releaseId}). The harness does not promote over a baseline ` +
          `(the gate would compare runs case by case; RUNBOOK.md step 1e), and it ` +
          `does not move a pointer it did not set.`,
      );
    }
    console.log(
      `[run-smoke] ${SENTINEL_ENVIRONMENT} pointer already names this run's release ` +
        `(releaseId=${current.releaseId}, version ${current.version}): did not promote.`,
    );
    return;
  }

  const promoted = await appsyncRequest<{
    promoteEnvironmentReleasePointer: PromotePointerResult;
  }>(token, PROMOTE_POINTER, {
    input: {
      agentTargetId,
      environment: SENTINEL_ENVIRONMENT,
      releaseId,
      approval: SMOKE_PROMOTION_APPROVAL,
    },
  });
  const pointer = promoted.promoteEnvironmentReleasePointer;

  if (pointer.releaseId !== releaseId) {
    throw new Error(
      `promoteEnvironmentReleasePointer invariant failed: pointer.releaseId ` +
        `(${pointer.releaseId}) != cut releaseId (${releaseId})`,
    );
  }
  if (pointer.version !== 1) {
    throw new Error(
      `promoteEnvironmentReleasePointer invariant failed: the first promotion ` +
        `of an empty pointer must give version 1 (after=${pointer.version})`,
    );
  }
  if (pointer.previousReleaseId !== null) {
    throw new Error(
      `promoteEnvironmentReleasePointer invariant failed: the first promotion ` +
        `has no previous release (previousReleaseId=${pointer.previousReleaseId})`,
    );
  }

  console.log(
    `[run-smoke] promoteEnvironmentReleasePointer verified: releaseId=${pointer.releaseId}, ` +
      `version 0 -> ${pointer.version}, previousReleaseId=${pointer.previousReleaseId}.`,
  );
}

async function main(): Promise<void> {
  console.log("[run-smoke] arranging prerequisites...");
  const arranged = await arrange();
  await assertArrangeInvariants(arranged);

  console.log("[run-smoke] cutting release via AppSync cutAgentRelease...");
  const releaseId = await cutReleaseTwiceAndAssertIdempotent(arranged);

  console.log(
    "[run-smoke] promoting environment release pointer via AppSync promoteEnvironmentReleasePointer...",
  );
  await promoteOnceAndAssert(arranged, releaseId);

  console.log(
    `[run-smoke] DONE. releaseId=${releaseId} agentTargetId=${arranged.agentTargetId} ` +
      `environment=${SENTINEL_ENVIRONMENT} org=${arranged.callerOrgId}. ` +
      `Next: run assert_dispatch_resolves.py --release-id ${releaseId} ` +
      `--agent-target-id ${arranged.agentTargetId} to verify dispatch-side resolution.`,
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[run-smoke] FAILED:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}

export { main, buildCutInput };
