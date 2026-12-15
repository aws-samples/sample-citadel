/**
 * environment-release-pointer-resolver.test.ts — promoteEnvironmentReleasePointer
 * mutation and the two read queries.
 *
 * Structural mirror of release-resolver.test.ts's conventions: mocked DDB
 * client, authContext fixtures per role, direct function calls (not the
 * AppSync `handler` dispatch, except where explicitly noted).
 *
 * The store module (environment-release-pointer-store.ts) is exercised
 * through its real, unmocked exports — this suite never mocks
 * setEnvironmentReleasePointer/getEnvironmentReleasePointer directly, only
 * the DynamoDB client underneath, so the optimistic-locking guarantee
 * stays load-bearing for these tests too.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import type { AuthContext, AgentRelease, EvalSuite } from "../../types";

process.env.AGENT_RELEASES_TABLE = "citadel-agent-releases-test";
process.env.ENVIRONMENT_RELEASE_POINTERS_TABLE =
  "citadel-environment-release-pointers-test";
process.env.ENVIRONMENT_RELEASE_POINTER_HISTORY_TABLE =
  "citadel-environment-release-pointer-history-test";
process.env.EVAL_RUNS_TABLE = "citadel-eval-runs-test";
process.env.EVAL_SUITES_TABLE = "citadel-eval-suites-test";
process.env.EVAL_RUN_CASE_RESULTS_TABLE = "citadel-eval-run-case-results-test";
process.env.GOVERNANCE_LEDGER_TABLE = "citadel-governance-ledger-test";
process.env.PROMOTION_POLICY_CONFIG_TABLE =
  "citadel-promotion-policy-config-test";
process.env.EXECUTION_SPECS_TABLE = "citadel-execution-specifications-test";
process.env.ENVIRONMENT = "test";

const ddbMock = mockClient(DynamoDBDocumentClient);

import {
  promoteEnvironmentReleasePointer,
  getCurrentEnvironmentReleasePointer,
  listEnvironmentReleasePointers,
  getEnvironmentReleasePointerHistory,
  validateReleaseGate,
  validatePromotionApproval,
  ReleaseApprovalRequiredError,
  PromotionLadderError,
  handler,
} from "../environment-release-pointer-resolver";
import * as governanceFlag from "../../utils/governance-flag";
import * as releaseGateEvidence from "../utils/release-gate-evidence";
import * as releaseGateFindingWriter from "../utils/release-gate-finding-writer";
import * as releasePromotionApprovalWriter from "../utils/release-promotion-approval-writer";
import * as promotionPolicyStore from "../utils/promotion-policy-store";
import * as events from "../../utils/events";
import type { ReleaseGateInputs } from "../utils/release-gate";

function evalSuite(overrides: Partial<EvalSuite> = {}): EvalSuite {
  return {
    suiteId: "suite-1",
    orgId: "org-1",
    version: 1,
    status: "FROZEN",
    ...overrides,
  } as EvalSuite;
}

function authContextFor(role: string): AuthContext {
  return {
    userId: `user-${role}`,
    username: role,
    groups: [],
    roles: [role],
  };
}

function release(overrides: Partial<AgentRelease> = {}): AgentRelease {
  return {
    releaseId: "release-1",
    orgId: "org-1",
    agentTargetId: "agent-1",
    semver: "1.0.0",
    agentConfig: { sourceId: "agent-1", content: "{}", digest: "d" },
    promptVersions: {},
    execSpecId: "spec-1",
    execSpecVersion: 1,
    modelConfigSnapshots: [],
    toolConfigs: [],
    policySnapshot: {
      enforcementMode: "strict",
      ruleSetVersion: "1",
      authorityUnitGrantIds: [],
    },
    evalEvidence: {
      evalRunId: "run-1",
      evalSuiteId: "suite-1",
      evalSuiteVersion: 1,
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    createdBy: "architect-1",
    gitSha: "abc123",
    region: "us-east-1",
    runId: "runid-1",
    ...overrides,
  };
}

const POINTERS_TABLE = "citadel-environment-release-pointers-test";
const ENV_PREDECESSOR: Record<string, "DEV" | "STAGING" | null> = {
  DEV: null,
  STAGING: "DEV",
  PROD: "STAGING",
};

/**
 * Stub the immediately-lower env's CURRENT pointer to reference
 * `releaseId`, satisfying the G1 ladder adjacency check for a promotion
 * INTO `environment`. MUST be called AFTER any generic pointers-table
 * stub in the same test so the specific-key match wins (aws-sdk-client-
 * mock: the last matching behavior wins). No-op for DEV (ladder entry).
 */
function stubLadderPredecessor(
  environment: "DEV" | "STAGING" | "PROD",
  releaseId: string,
  agentTargetId = "agent-1",
  orgId = "org-1",
): void {
  const predecessor = ENV_PREDECESSOR[environment];
  if (!predecessor) return;
  ddbMock
    .on(GetCommand, {
      TableName: POINTERS_TABLE,
      Key: {
        orgId,
        agentTargetId_environment: `${agentTargetId}#${predecessor}`,
      },
    })
    .resolves({
      Item: {
        orgId,
        agentTargetId,
        environment: predecessor,
        releaseId,
        previousReleaseId: null,
        promotedAt: "2026-01-01T00:00:00.000Z",
        promotedBy: "user-x",
        version: 1,
      },
    });
}

/**
 * Default every pointer-table read to "no pointer". promoteEnvironmentReleasePointer
 * reads the target pointer BEFORE adjacency and the gate (CIT-482), so a test
 * that refuses early still needs that read to resolve. Call BEFORE any
 * specific-key stub (the last matching behavior wins).
 */
function stubNoPointers(): void {
  ddbMock
    .on(GetCommand, { TableName: POINTERS_TABLE })
    .resolves({ Item: undefined });
}

/** Satisfy adjacency for a promotion into EITHER STAGING or PROD by
 * stubbing BOTH the DEV and STAGING predecessor keys to `releaseId`. A
 * PROD promote reads only STAGING, a STAGING promote reads only DEV, so
 * stubbing both is env-agnostic and harmless. Declared AFTER any generic
 * pointers stub so the specific-key match wins. */
function stubLadderSatisfied(
  releaseId = "release-1",
  agentTargetId = "agent-1",
  orgId = "org-1",
): void {
  stubLadderPredecessor("STAGING", releaseId, agentTargetId, orgId);
  stubLadderPredecessor("PROD", releaseId, agentTargetId, orgId);
}

beforeEach(() => {
  ddbMock.reset();
  jest.restoreAllMocks();
  governanceFlag.__resetGovernanceFlagCacheForTest();
  // Default mode for tests that do not care about it. These tests never
  // stub SSM, so the real reader would hit its fail-closed 'strict' default
  // and the quality gate would refuse every promotion; pinning 'shadow'
  // preserves this suite's pre-existing non-blocking baseline. Tests that
  // exercise a specific mode override this with their own mockResolvedValue.
  jest
    .spyOn(governanceFlag, "getGovernanceEnforce")
    .mockResolvedValue("shadow");
  // Default: no promotion-policy config row exists for any org, so
  // resolvePromotionPolicy resolves ok:true/DEFAULT_PROMOTION_POLICY for
  // every test that doesn't explicitly stub/mock policy resolution
  // itself — preserves this suite's pre-existing behaviour (every test
  // written before decision ada70113 implicitly assumed
  // DEFAULT_PROMOTION_POLICY).
  ddbMock
    .on(GetCommand, { TableName: "citadel-promotion-policy-config-test" })
    .resolves({ Item: undefined });
  // The release's exec spec resolves by default (CIT-662 re-check at
  // promotion); the default release names no project, so any project agrees.
  ddbMock
    .on(GetCommand, { TableName: "citadel-execution-specifications-test" })
    .resolves({ Item: { specId: "spec-1", projectId: "project-1" } });
});

/** Convenience: stub the evidence resolver to return a fixed
 * ReleaseGateInputs shape (Slice 3 tests exercise the WIRING —
 * evidence-resolution correctness is Slice 2's own test file). */
function stubEvidence(inputs: ReleaseGateInputs) {
  jest
    .spyOn(releaseGateEvidence, "resolveReleaseGateEvidence")
    .mockResolvedValue({ ok: true, inputs });
}

function passingInputs(): ReleaseGateInputs {
  return {
    hasBaseline: true,
    comparisonVerdict: {
      verdictStatus: "PASS",
      anyMaterialRegression: false,
      materiallyRegressedDimensions: [],
      dimensions: [],
    } as never,
    candidateAggregates: [
      {
        dimension: "task_success",
        passRate: 1.0,
        scoredCount: 10,
        passedCount: 10,
      },
    ] as never,
    pinnedSuiteVersion: 1,
    liveSuite: evalSuite(),
    runCompletedAt: "2026-01-01T00:00:00.000Z",
    now: "2026-01-01T01:00:00.000Z",
    policy: {
      taskSuccessMin: 0.9,
      policyComplianceMin: 1.0,
      latencyP95TargetMs: 5000,
      avgCostBudgetUsd: 1.0,
      minSampleCount: 5,
      requiredGateClasses: [],
      maxEvidenceAgeDays: 7,
      allowNoBaselineOnAbsoluteFloors: false,
    },
  };
}

function failingInputs(): ReleaseGateInputs {
  return {
    ...passingInputs(),
    comparisonVerdict: {
      verdictStatus: "REGRESSED",
      anyMaterialRegression: true,
      materiallyRegressedDimensions: ["task_success"],
      dimensions: [],
    } as never,
  };
}

describe("validateReleaseGate — real async signature", () => {
  const architect = authContextFor("architect");

  test("has a real async signature — returns a Promise, not undefined", () => {
    stubEvidence(passingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");

    const result = validateReleaseGate(release(), "PROD", "org-1", architect);
    expect(result).toBeInstanceOf(Promise);
    return result;
  });

  test("PASS verdict resolves without throwing in every mode", async () => {
    stubEvidence(passingInputs());
    for (const mode of ["permissive", "shadow", "strict"] as const) {
      jest
        .spyOn(governanceFlag, "getGovernanceEnforce")
        .mockResolvedValue(mode);
      await expect(
        validateReleaseGate(release(), "PROD", "org-1", architect),
      ).resolves.toBeUndefined();
    }
  });
});

describe("validateReleaseGate — mode literal contract (guards Python/TS drift)", () => {
  const architect = authContextFor("architect");

  test.each(["permissive", "shadow", "strict"] as const)(
    "mode=%s is a recognized literal accepted by validateReleaseGate",
    async (mode) => {
      stubEvidence(passingInputs());
      jest
        .spyOn(governanceFlag, "getGovernanceEnforce")
        .mockResolvedValue(mode);
      await expect(
        validateReleaseGate(release(), "PROD", "org-1", architect),
      ).resolves.toBeUndefined();
    },
  );

  test("permissive: FAIL verdict does NOT block, and writes the same finding shadow writes (CIT-562)", async () => {
    stubEvidence(failingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");
    const writeSpy = jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).resolves.toBeUndefined();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][0]).toMatchObject({
      decision: "deny",
      mode: "permissive",
    });
  });

  test("shadow: FAIL verdict writes a finding but does NOT block", async () => {
    stubEvidence(failingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("shadow");
    const writeSpy = jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).resolves.toBeUndefined();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][0]).toMatchObject({
      decision: "deny",
      mode: "shadow",
    });
  });

  test("strict: FAIL verdict writes a finding AND blocks (throws)", async () => {
    stubEvidence(failingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    const writeSpy = jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).rejects.toThrow(/ReleaseGateError|quality gate/i);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][0]).toMatchObject({
      decision: "deny",
      mode: "strict",
    });
  });

  test("the verdict is computed IDENTICALLY across all three modes — evidence resolver called once per mode with the same inputs", async () => {
    const evidence = passingInputs();
    const evidenceSpy = jest
      .spyOn(releaseGateEvidence, "resolveReleaseGateEvidence")
      .mockResolvedValue({ ok: true, inputs: evidence });

    for (const mode of ["permissive", "shadow", "strict"] as const) {
      jest
        .spyOn(governanceFlag, "getGovernanceEnforce")
        .mockResolvedValue(mode);
      await validateReleaseGate(release(), "PROD", "org-1", architect);
    }

    // Called once per mode iteration — same evidence, same evaluation
    // path, not skipped for permissive.
    expect(evidenceSpy).toHaveBeenCalledTimes(3);
  });

  test("PASS verdict: never blocks in any mode; a finding is written in every mode (CIT-562)", async () => {
    stubEvidence(passingInputs());
    const writeSpy = jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    for (const mode of ["permissive", "shadow", "strict"] as const) {
      jest
        .spyOn(governanceFlag, "getGovernanceEnforce")
        .mockResolvedValue(mode);
      await expect(
        validateReleaseGate(release(), "PROD", "org-1", architect),
      ).resolves.toBeUndefined();
    }
    expect(writeSpy).toHaveBeenCalledTimes(3);
    expect(writeSpy.mock.calls.map((c) => c[0].mode)).toEqual([
      "permissive",
      "shadow",
      "strict",
    ]);
    for (const call of writeSpy.mock.calls) {
      expect(call[0]).toMatchObject({ decision: "permit" });
    }
  });
});

describe("validateReleaseGate — ordering and failure independence (design item 5)", () => {
  const architect = authContextFor("architect");

  // UPDATED for finding 23971f32 (fail-closed in both modes): previously
  // this asserted the refusal came from the FAIL verdict specifically
  // (ReleaseGateError), independent of the write's own error surfacing.
  // Under unified fail-closed, a write failure now propagates AS ITSELF
  // rather than being swallowed — so for a FAIL verdict, the promotion
  // is refused either way (the caller never proceeds), but the thrown
  // error is the ledger write's own error, not a ReleaseGateError. The
  // load-bearing guarantee this test protects — "the promotion never
  // slips through" — still holds; only the specific rejection identity
  // changed, which is intentional (see the resolver's module doc,
  // ORDERING AND FAILURE section).
  test("strict, FAIL verdict: the promotion is still refused when the ledger write fails — surfaces the write's own error under fail-closed", async () => {
    stubEvidence(failingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockRejectedValue(new Error("GOVERNANCE_LEDGER_TABLE unavailable"));

    // Must still refuse the promotion — a telemetry failure must never
    // let it proceed. Fail-closed means the caller sees the write's own
    // error rather than a ReleaseGateError in this scenario.
    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).rejects.toThrow(/GOVERNANCE_LEDGER_TABLE unavailable/);
  });

  test("shadow: a failed finding write is surfaced (thrown), not swallowed — it is the SOLE record of a would-block", async () => {
    stubEvidence(failingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("shadow");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockRejectedValue(new Error("GOVERNANCE_LEDGER_TABLE unavailable"));

    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).rejects.toThrow(/GOVERNANCE_LEDGER_TABLE unavailable/);
  });

  // Finding 23971f32 regression coverage: the PREVIOUS strict-mode
  // try/catch swallowed exactly this case (a PASS verdict, so `shouldBlock`
  // is false, so nothing else would have thrown) — a passing promotion
  // would have proceeded UNRECORDED. USER DECISION: fail-closed in BOTH
  // modes means a write failure must abort the promotion regardless of
  // the underlying verdict.
  test("strict, PASS verdict: a failed finding write now aborts the promotion — fail-closed, not swallowed (finding 23971f32 regression)", async () => {
    stubEvidence(passingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockRejectedValue(new Error("GOVERNANCE_LEDGER_TABLE unavailable"));

    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).rejects.toThrow(/GOVERNANCE_LEDGER_TABLE unavailable/);
  });

  test("shadow, PASS verdict: a failed finding write aborts the promotion — same fail-closed posture as strict", async () => {
    stubEvidence(passingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("shadow");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockRejectedValue(new Error("GOVERNANCE_LEDGER_TABLE unavailable"));

    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).rejects.toThrow(/GOVERNANCE_LEDGER_TABLE unavailable/);
  });

  // Dedupe must never abort — the ConditionalCheckFailedException swallow
  // lives inside writeReleaseGateFinding itself (see
  // release-gate-finding-writer.test.ts's own dedupe coverage); this
  // asserts the caller-side contract: a resolved (non-rejected) write
  // call — which is what a dedupe-swallowed write looks like from
  // validateReleaseGate's point of view — never blocks a PASS promotion.
  test("dedupe (writer resolves normally on a swallowed ConditionalCheckFailedException) does NOT abort the promotion", async () => {
    stubEvidence(passingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    const writeSpy = jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).resolves.toBeUndefined();
    expect(writeSpy).toHaveBeenCalledTimes(1);
  });

  test("permissive: attempts the finding write, but a ledger outage is logged and does not stop the promotion", async () => {
    stubEvidence(failingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");
    const writeSpy = jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockRejectedValue(new Error("GOVERNANCE_LEDGER_TABLE unavailable"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).resolves.toBeUndefined();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("permissive"),
      expect.objectContaining({
        releaseId: "release-1",
        error: "GOVERNANCE_LEDGER_TABLE unavailable",
      }),
    );
  });

  test.each(["shadow", "strict"] as const)(
    "%s: a ledger outage still stops a PASS promotion (fail-closed is unchanged)",
    async (mode) => {
      stubEvidence(passingInputs());
      jest
        .spyOn(governanceFlag, "getGovernanceEnforce")
        .mockResolvedValue(mode);
      jest
        .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
        .mockRejectedValue(new Error("GOVERNANCE_LEDGER_TABLE unavailable"));

      await expect(
        validateReleaseGate(release(), "PROD", "org-1", architect),
      ).rejects.toThrow("GOVERNANCE_LEDGER_TABLE unavailable");
    },
  );
});

describe("promoteEnvironmentReleasePointer — gate wiring position + zero-write-on-refusal (design item 1)", () => {
  const architect = authContextFor("architect");

  test("strict FAIL: pointer write is never attempted — zero PutCommand calls, not merely an unchanged value", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    stubEvidence(failingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-1",
        },
        architect,
        "org-1",
      ),
    ).rejects.toThrow(/ReleaseGateError|quality gate/i);

    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("shadow FAIL: pointer write STILL proceeds (shadow never blocks)", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});
    stubEvidence(failingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("shadow");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    const result = await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-1",
      },
      architect,
      "org-1",
    );
    expect(result.releaseId).toBe("release-1");
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  test("PASS verdict: pointer write proceeds and a PERMIT finding is written in shadow/strict", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});
    stubEvidence(passingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    const writeSpy = jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);
    // Strict mode requires an explicit approval (decision 8165b7e5) —
    // supply one so this PASS-verdict test exercises the gate-write
    // assertion below without tripping the (separately tested) approval
    // requirement.
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    const result = await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-1",
        approval: { approved: true },
      },
      architect,
      "org-1",
    );
    expect(result.releaseId).toBe("release-1");
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][0]).toMatchObject({ decision: "permit" });
  });

  test("gate runs AFTER permission/existence/org checks — an unauthorized caller never reaches evidence resolution", async () => {
    const evidenceSpy = jest.spyOn(
      releaseGateEvidence,
      "resolveReleaseGateEvidence",
    );

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-1",
        },
        authContextFor("developer"),
        "org-1",
      ),
    ).rejects.toThrow(/UnauthorizedError/);

    expect(evidenceSpy).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("gate runs AFTER existence/org checks — a nonexistent release never reaches evidence resolution", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: undefined });
    const evidenceSpy = jest.spyOn(
      releaseGateEvidence,
      "resolveReleaseGateEvidence",
    );

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-missing",
        },
        architect,
        "org-1",
      ),
    ).rejects.toThrow(/ValidationError/);

    expect(evidenceSpy).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });
});

describe("validateReleaseGate", () => {
  test("legacy zero-arg no-op form no longer applies — the real signature requires release/environment/orgId/authContext", () => {
    // Retained as documentation that the seam's SHAPE changed in Slice 3:
    // validateReleaseGate is no longer callable with zero arguments. A
    // TypeScript compile error is the real enforcement here (see
    // tsc --noEmit); this test only documents intent for a reader
    // skimming the suite.
    expect(typeof validateReleaseGate).toBe("function");
    expect(validateReleaseGate.length).toBeGreaterThanOrEqual(4);
  });
});

describe("promoteEnvironmentReleasePointer — permission gate", () => {
  test("rejects a caller without release:promote before touching DynamoDB", async () => {
    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "STAGING",
          releaseId: "release-1",
        },
        authContextFor("developer"),
        "org-1",
      ),
    ).rejects.toThrow(/UnauthorizedError/);

    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("architect role (release:promote) is allowed through the gate", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({
        Item: release(),
      });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});

    const result = await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "STAGING",
        releaseId: "release-1",
      },
      authContextFor("architect"),
      "org-1",
    );

    expect(result.releaseId).toBe("release-1");
  });
});

describe("promoteEnvironmentReleasePointer — release existence + org validation", () => {
  const architect = authContextFor("architect");

  test("rejects when the target release does not exist", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({
        Item: undefined,
      });

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "STAGING",
          releaseId: "release-missing",
        },
        architect,
        "org-1",
      ),
    ).rejects.toThrow(/ValidationError/);

    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("rejects when the target release belongs to a different org", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({
        Item: release({ orgId: "org-OTHER" }),
      });

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "STAGING",
          releaseId: "release-1",
        },
        architect,
        "org-1",
      ),
    ).rejects.toThrow(/SecurityError/);

    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("rejects a release cut for a different agent and writes nothing", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({
        Item: release({ orgId: "org-1", agentTargetId: "agent-OTHER" }),
      });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "DEV",
          releaseId: "release-1",
        },
        architect,
        "org-1",
      ),
    ).rejects.toThrow(/ValidationError.*different agent/);

    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("accepts a same-org, existing release and writes the pointer", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({
        Item: release({ orgId: "org-1" }),
      });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});

    const result = await promoteEnvironmentReleasePointer(
      { agentTargetId: "agent-1", environment: "PROD", releaseId: "release-1" },
      architect,
      "org-1",
    );

    expect(result.orgId).toBe("org-1");
    expect(result.environment).toBe("PROD");
    expect(result.releaseId).toBe("release-1");
    expect(result.previousReleaseId).toBeNull();
    expect(result.version).toBe(1);
  });
});

describe("promoteEnvironmentReleasePointer — CIT-662 binding re-checked at promotion", () => {
  const architect = authContextFor("architect");
  const SPECS_TABLE = "citadel-execution-specifications-test";
  const RECORD_MISMATCH =
    "ValidationError: registry record belongs to a different agent than the release";
  const PROJECT_MISMATCH =
    "ValidationError: exec spec belongs to a different project than the agent";

  function wire(opts: {
    release: Partial<AgentRelease>;
    specProjectId?: string | null;
  }): void {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release({ orgId: "org-1", ...opts.release }) });
    ddbMock.on(GetCommand, { TableName: SPECS_TABLE }).resolves(
      opts.specProjectId === null
        ? { Item: undefined }
        : {
            Item: {
              specId: "spec-1",
              projectId: opts.specProjectId ?? "project-1",
            },
          },
    );
    stubNoPointers();
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});
  }

  function promote() {
    return promoteEnvironmentReleasePointer(
      { agentTargetId: "agent-1", environment: "DEV", releaseId: "release-1" },
      architect,
      "org-1",
    );
  }

  test("refuses a pre-fix release whose registry record is not the released agent's, with zero writes", async () => {
    wire({
      release: {
        agentConfig: { sourceId: "agent-B", content: "{}", digest: "d" },
      },
    });
    await expect(promote()).rejects.toThrow(RECORD_MISMATCH);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("the record refusal names neither agent id", async () => {
    wire({
      release: {
        agentConfig: { sourceId: "agent-B", content: "{}", digest: "d" },
      },
    });
    const err = await promote().then(
      () => new Error("should have thrown"),
      (e: unknown) => e as Error,
    );
    expect(err.message).toBe(RECORD_MISMATCH);
  });

  test("refuses a release whose spec project differs from the agent's project, with zero writes", async () => {
    wire({
      release: {
        agentConfig: {
          sourceId: "agent-1",
          content: JSON.stringify({
            orgId: "org-1",
            sourceProjectId: "project-2",
          }),
          digest: "d",
        },
      },
      specProjectId: "project-1",
    });
    await expect(promote()).rejects.toThrow(PROJECT_MISMATCH);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("promotes a compliant release (record is the agent's, projects agree)", async () => {
    wire({
      release: {
        agentConfig: {
          sourceId: "agent-1",
          content: JSON.stringify({
            orgId: "org-1",
            sourceProjectId: "project-1",
          }),
          digest: "d",
        },
      },
      specProjectId: "project-1",
    });
    const moved = await promote();
    expect(moved.releaseId).toBe("release-1");
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  test("no-project rule: a release whose agent names no project promotes against an own-org spec", async () => {
    wire({
      release: {
        agentConfig: {
          sourceId: "agent-1",
          content: JSON.stringify({ orgId: "org-1" }),
          digest: "d",
        },
      },
      specProjectId: "project-1",
    });
    const moved = await promote();
    expect(moved.releaseId).toBe("release-1");
  });

  test("refuses when the release's exec spec can no longer be read, with zero writes", async () => {
    wire({
      release: {
        agentConfig: { sourceId: "agent-1", content: "{}", digest: "d" },
      },
      specProjectId: null,
    });
    await expect(promote()).rejects.toThrow(
      "ValidationError: exec spec not found",
    );
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("refuses when the snapshotted agent config is not readable JSON", async () => {
    wire({
      release: {
        agentConfig: { sourceId: "agent-1", content: "not json", digest: "d" },
      },
    });
    await expect(promote()).rejects.toThrow(/ValidationError/);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("the binding is refused before any gate evidence is read", async () => {
    const evidence = jest.spyOn(
      releaseGateEvidence,
      "resolveReleaseGateEvidence",
    );
    wire({
      release: {
        agentConfig: { sourceId: "agent-B", content: "{}", digest: "d" },
      },
    });
    await expect(promote()).rejects.toThrow(RECORD_MISMATCH);
    expect(evidence).not.toHaveBeenCalled();
  });
});

describe("promoteEnvironmentReleasePointer — moving an existing pointer", () => {
  const architect = authContextFor("architect");

  test("retains previousReleaseId from the current pointer and bumps version", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({
        Item: release({ orgId: "org-1", releaseId: "release-2" }),
      });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({
        Item: {
          orgId: "org-1",
          agentTargetId: "agent-1",
          environment: "STAGING",
          releaseId: "release-1",
          previousReleaseId: null,
          promotedAt: "2026-01-01T00:00:00.000Z",
          promotedBy: "user-architect-old",
          version: 1,
        },
      });
    ddbMock.on(TransactWriteCommand).resolves({});
    // G1: DEV predecessor must reference the release being promoted to STAGING.
    stubLadderPredecessor("STAGING", "release-2");

    const result = await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "STAGING",
        releaseId: "release-2",
      },
      architect,
      "org-1",
    );

    expect(result.previousReleaseId).toBe("release-1");
    expect(result.releaseId).toBe("release-2");
    expect(result.version).toBe(2);

    const transactInput = ddbMock.commandCalls(TransactWriteCommand)[0].args[0]
      .input as {
      TransactItems: { Put: { TableName: string; [k: string]: unknown } }[];
    };
    const putCall = transactInput.TransactItems.map((t) => t.Put).find(
      (p) => p.TableName === "citadel-environment-release-pointers-test",
    )!;
    expect(putCall.ConditionExpression).toBe(
      "attribute_not_exists(orgId) OR #version = :expectedVersion",
    );
    expect(putCall.ExpressionAttributeValues).toMatchObject({
      ":expectedVersion": 1,
    });
  });

  test("surfaces ConcurrentPromotionError as a distinct, catchable error when two promotions race", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({
        Item: release({ orgId: "org-1", releaseId: "release-2" }),
      });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({
        Item: {
          orgId: "org-1",
          agentTargetId: "agent-1",
          environment: "STAGING",
          releaseId: "release-1",
          previousReleaseId: null,
          promotedAt: "2026-01-01T00:00:00.000Z",
          promotedBy: "user-architect-old",
          version: 1,
        },
      });
    const conditionalError = Object.assign(
      new Error("The conditional request failed"),
      { name: "ConditionalCheckFailedException" },
    );
    ddbMock.on(TransactWriteCommand).rejects(conditionalError);
    // G1: DEV predecessor must reference release-2 so the flow reaches
    // the store's transactional write where the race is surfaced.
    stubLadderPredecessor("STAGING", "release-2");

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "STAGING",
          releaseId: "release-2",
        },
        architect,
        "org-1",
      ),
    ).rejects.toThrow(/ConcurrentPromotionError/);
  });
});

describe("promoteEnvironmentReleasePointer — pointer read precedes the quality gate (CIT-482)", () => {
  const architect = authContextFor("architect");
  const PROD_KEY = {
    orgId: "org-1",
    agentTargetId_environment: "agent-1#PROD",
  };

  function prodPointer(releaseId: string, version: number) {
    return {
      orgId: "org-1",
      agentTargetId: "agent-1",
      environment: "PROD",
      releaseId,
      previousReleaseId: null,
      promotedAt: "2026-01-01T00:00:00.000Z",
      promotedBy: "user-architect-old",
      version,
    };
  }

  test("a promotion that lands during the gate does not become the lock baseline: the write carries the version read BEFORE the gate", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release({ releaseId: "release-2" }) });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
        Key: PROD_KEY,
      })
      .resolves({ Item: prodPointer("release-1", 1) });
    stubLadderSatisfied("release-2");
    ddbMock.on(TransactWriteCommand).resolves({});
    jest
      .spyOn(releaseGateEvidence, "resolveReleaseGateEvidence")
      .mockImplementation(async () => {
        // A competing promotion commits while the gate is evaluating.
        ddbMock
          .on(GetCommand, {
            TableName: "citadel-environment-release-pointers-test",
            Key: PROD_KEY,
          })
          .resolves({ Item: prodPointer("release-9", 2) });
        return { ok: true, inputs: passingInputs() };
      });

    await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-2",
      },
      architect,
      "org-1",
    );

    const transactInput = ddbMock.commandCalls(TransactWriteCommand)[0].args[0]
      .input as {
      TransactItems: { Put: { TableName: string; [k: string]: unknown } }[];
    };
    const putCall = transactInput.TransactItems.map((t) => t.Put).find(
      (p) => p.TableName === "citadel-environment-release-pointers-test",
    )!;
    expect(putCall.ExpressionAttributeValues).toMatchObject({
      ":expectedVersion": 1,
    });
  });

  test("the pointer is read before the gate evidence is resolved", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release({ releaseId: "release-2" }) });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
        Key: PROD_KEY,
      })
      .resolves({ Item: prodPointer("release-1", 1) });
    stubLadderSatisfied("release-2");
    ddbMock.on(TransactWriteCommand).resolves({});
    let pointerReadsBeforeGate = -1;
    jest
      .spyOn(releaseGateEvidence, "resolveReleaseGateEvidence")
      .mockImplementation(async () => {
        pointerReadsBeforeGate = ddbMock
          .commandCalls(GetCommand)
          .filter(
            (c) =>
              c.args[0].input.TableName ===
                "citadel-environment-release-pointers-test" &&
              (c.args[0].input.Key as { agentTargetId_environment?: string })
                .agentTargetId_environment === "agent-1#PROD",
          ).length;
        return { ok: true, inputs: passingInputs() };
      });

    await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-2",
      },
      architect,
      "org-1",
    );

    expect(pointerReadsBeforeGate).toBe(1);
  });
});

describe("getCurrentEnvironmentReleasePointer", () => {
  test("returns null when nothing has been promoted yet", async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });

    const result = await getCurrentEnvironmentReleasePointer(
      "org-1",
      "agent-1",
      "PROD",
    );

    expect(result).toBeNull();
  });

  test("returns the current pointer row for an agent+environment", async () => {
    const pointer = {
      orgId: "org-1",
      agentTargetId: "agent-1",
      environment: "PROD" as const,
      releaseId: "release-9",
      previousReleaseId: "release-8",
      promotedAt: "2026-01-01T00:00:00.000Z",
      promotedBy: "user-architect",
      version: 4,
    };
    ddbMock.on(GetCommand).resolves({ Item: pointer });

    const result = await getCurrentEnvironmentReleasePointer(
      "org-1",
      "agent-1",
      "PROD",
    );

    expect(result).toEqual(pointer);
  });
});

describe("listEnvironmentReleasePointers", () => {
  test("returns every environment's pointer for the agent", async () => {
    const staging = {
      orgId: "org-1",
      agentTargetId: "agent-1",
      environment: "STAGING" as const,
      releaseId: "release-5",
      previousReleaseId: null,
      promotedAt: "2026-01-01T00:00:00.000Z",
      promotedBy: "user-architect",
      version: 1,
    };
    const prod = {
      ...staging,
      environment: "PROD" as const,
      releaseId: "release-3",
      version: 2,
    };
    ddbMock.on(QueryCommand).resolves({ Items: [staging, prod] });

    const result = await listEnvironmentReleasePointers("org-1", "agent-1");

    expect(result).toEqual([staging, prod]);
  });
});

describe("handler — AppSync dispatch", () => {
  test("routes promoteEnvironmentReleasePointer through the custom:organization claim", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({
        Item: release({ orgId: "org-1" }),
      });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});

    const event = {
      info: { fieldName: "promoteEnvironmentReleasePointer" },
      identity: {
        sub: "user-1",
        "cognito:groups": ["architect"],
        "custom:organization": "org-1",
      },
      arguments: {
        input: {
          agentTargetId: "agent-1",
          environment: "STAGING",
          releaseId: "release-1",
        },
      },
    };

    const result = (await handler(event as never)) as { releaseId: string };
    expect(result.releaseId).toBe("release-1");
  });

  test("rejects when the caller organization cannot be determined", async () => {
    const event = {
      info: { fieldName: "promoteEnvironmentReleasePointer" },
      identity: { sub: "user-1", "cognito:groups": ["architect"] },
      arguments: {
        input: {
          agentTargetId: "agent-1",
          environment: "STAGING",
          releaseId: "release-1",
        },
      },
    };

    await expect(handler(event as never)).rejects.toThrow(/ValidationError/);
  });

  test("throws for an unsupported field name", async () => {
    const event = {
      info: { fieldName: "somethingElse" },
      identity: {},
      arguments: {},
    };
    await expect(handler(event as never)).rejects.toThrow(/Unsupported field/);
  });
});

describe("validateReleaseGate — decision ada70113 (per-org promotion policy)", () => {
  const architect = authContextFor("architect");

  test("unreadable promotion policy refuses promotion BEFORE any pointer write — zero PutCommands, evidence resolution never reached", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    stubNoPointers();
    stubLadderSatisfied();
    jest
      .spyOn(promotionPolicyStore, "resolvePromotionPolicy")
      .mockResolvedValue({ ok: false, reason: "UNREADABLE" });
    const evidenceSpy = jest.spyOn(
      releaseGateEvidence,
      "resolveReleaseGateEvidence",
    );
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-1",
        },
        architect,
        "org-1",
      ),
    ).rejects.toThrow(/ReleaseGateError|quality gate/i);

    expect(evidenceSpy).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("unreadable promotion policy fails closed in shadow mode too (finding recorded, decision=deny)", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});
    jest
      .spyOn(promotionPolicyStore, "resolvePromotionPolicy")
      .mockResolvedValue({ ok: false, reason: "UNREADABLE" });
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("shadow");
    const writeSpy = jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    // Shadow never blocks, but the finding must still record a deny
    // decision derived from the UNREADABLE policy resolution.
    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).resolves.toBeUndefined();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][0]).toMatchObject({
      decision: "deny",
      reasons: ["UNREADABLE"],
    });
  });

  test("absent promotion policy config preserves today's behaviour byte-identically on the gate inputs (real resolvePromotionPolicy, no stub)", async () => {
    // Deliberately does NOT stub promotionPolicyStore.resolvePromotionPolicy
    // — the real module runs, issues a real GetCommand against
    // PROMOTION_POLICY_CONFIG_TABLE, and the shared ddbMock has no
    // matching stub for that table, so aws-sdk-client-mock resolves an
    // empty response ({}), i.e. Item: undefined -> absent row ->
    // DEFAULT_PROMOTION_POLICY. This is the exact PromotionPolicy value
    // validateReleaseGate always passed to resolveReleaseGateEvidence
    // before this change, so evidence resolution — and therefore the
    // gate's downstream inputs — are unchanged when no config row exists.
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    const evidenceSpy = jest
      .spyOn(releaseGateEvidence, "resolveReleaseGateEvidence")
      .mockResolvedValue({ ok: true, inputs: passingInputs() });
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).resolves.toBeUndefined();

    expect(evidenceSpy).toHaveBeenCalledTimes(1);
    const policyArg = evidenceSpy.mock.calls[0][3];
    expect(policyArg).toEqual({
      taskSuccessMin: 0.9,
      policyComplianceMin: 1.0,
      latencyP95TargetMs: 5000,
      avgCostBudgetUsd: 1.0,
      minSampleCount: 5,
      requiredGateClasses: [],
      maxEvidenceAgeDays: 7,
      allowNoBaselineOnAbsoluteFloors: false,
      canaryMaxBasisPoints: 2500,
    });
  });

  test("resolvePromotionPolicy is called with (callerOrgId, release.agentTargetId), not orgId alone", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release({ agentTargetId: "agent-42" }) });
    const policySpy = jest
      .spyOn(promotionPolicyStore, "resolvePromotionPolicy")
      .mockResolvedValue({ ok: true, policy: passingInputs().policy });
    jest
      .spyOn(releaseGateEvidence, "resolveReleaseGateEvidence")
      .mockResolvedValue({ ok: true, inputs: passingInputs() });
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");

    await validateReleaseGate(
      release({ agentTargetId: "agent-42" }),
      "PROD",
      "org-9",
      architect,
    );

    expect(policySpy).toHaveBeenCalledWith("org-9", "agent-42", "PROD");
  });

  test("a config row with a wrong-primitive-type field (string where number expected) refuses promotion BEFORE any pointer write — real resolvePromotionPolicy, not stubbed", async () => {
    // Command-layer probe per verify_policy_config feedback: exercises
    // the REAL resolvePromotionPolicy (no spy/mock on the store module)
    // against a config row shaped exactly like the failing repro
    // ({orgId:"org-1", policy:{taskSuccessMin:"0.99"}}) to prove the
    // org's tightened floor can never be silently bypassed by a
    // type-mismatched field falling through to the default.
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, { TableName: "citadel-promotion-policy-config-test" })
      .resolves({
        Item: {
          orgId: "org-1",
          policy: { taskSuccessMin: "0.99" },
        },
      });
    stubNoPointers();
    stubLadderSatisfied();
    const evidenceSpy = jest.spyOn(
      releaseGateEvidence,
      "resolveReleaseGateEvidence",
    );
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-1",
        },
        architect,
        "org-1",
      ),
    ).rejects.toThrow(/ReleaseGateError|quality gate/i);

    expect(evidenceSpy).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });
});

describe("validatePromotionApproval — decision 8165b7e5 (interim human approval)", () => {
  const architect = authContextFor("architect");

  test("strict, approval absent: throws ReleaseApprovalRequiredError, no finding written", async () => {
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    const writeSpy = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    await expect(
      validatePromotionApproval(
        release(),
        "PROD",
        "org-1",
        architect,
        undefined,
      ),
    ).rejects.toBeInstanceOf(ReleaseApprovalRequiredError);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  test("strict, approved=false: denial finding written THEN error thrown", async () => {
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    const calls: string[] = [];
    const writeSpy = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockImplementation(async () => {
        calls.push("write");
      });

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", architect, {
        approved: false,
        justification: "not ready",
      }),
    ).rejects.toBeInstanceOf(ReleaseApprovalRequiredError);

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][0]).toMatchObject({
      decision: "deny",
      decidedBy: "user-architect",
      justification: "not ready",
    });
    expect(calls).toEqual(["write"]);
  });

  test("strict, approved=true: approval finding recorded (category/decision/decidedBy from identity/justification), does not throw", async () => {
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    let captured: unknown;
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockImplementation(async (input) => {
        captured = input;
      });

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", architect, {
        approved: true,
        justification: "reviewed by ops",
      }),
    ).resolves.toBeUndefined();

    expect(captured).toMatchObject({
      decision: "permit",
      decidedBy: "user-architect", // from identity, NOT from input
      justification: "reviewed by ops",
      orgId: "org-1",
      releaseId: "release-1",
      environment: "PROD",
    });
  });

  test("shadow, approved=false: finding recorded (deny) but does NOT block (block:false)", async () => {
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("shadow");
    const writeSpy = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", architect, {
        approved: false,
        justification: "still evaluating",
      }),
    ).resolves.toBeUndefined();

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][0]).toMatchObject({ decision: "deny" });
  });

  test("shadow, approved=true: finding recorded (permit), does not block", async () => {
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("shadow");
    const writeSpy = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", architect, {
        approved: true,
      }),
    ).resolves.toBeUndefined();

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][0]).toMatchObject({ decision: "permit" });
  });

  test("shadow, approval absent: not required, nothing recorded", async () => {
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("shadow");
    const writeSpy = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    await expect(
      validatePromotionApproval(
        release(),
        "PROD",
        "org-1",
        architect,
        undefined,
      ),
    ).resolves.toBeUndefined();

    expect(writeSpy).not.toHaveBeenCalled();
  });

  test("permissive: a supplied approval is recorded like shadow records it, and never blocks (CIT-562)", async () => {
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");
    const writeSpy = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", architect, {
        approved: false,
        justification: "recorded in permissive",
      }),
    ).resolves.toBeUndefined();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][0]).toMatchObject({
      decision: "deny",
      justification: "recorded in permissive",
    });
  });

  test("permissive: no approval supplied records nothing and does not block", async () => {
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");
    const writeSpy = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    await expect(
      validatePromotionApproval(
        release(),
        "PROD",
        "org-1",
        architect,
        undefined,
      ),
    ).resolves.toBeUndefined();
    expect(writeSpy).not.toHaveBeenCalled();
  });

  test("permissive: an approval-finding write failure is logged and does not stop the promotion", async () => {
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockRejectedValue(new Error("GOVERNANCE_LEDGER_TABLE unavailable"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", architect, {
        approved: true,
      }),
    ).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("permissive"),
      expect.objectContaining({ releaseId: "release-1" }),
    );
  });

  test("approval-finding write failure (AccessDenied) propagates uncaught — fail-closed", async () => {
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    const accessDenied = new Error("AccessDenied");
    accessDenied.name = "AccessDeniedException";
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockRejectedValue(accessDenied);

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", architect, {
        approved: true,
      }),
    ).rejects.toThrow("AccessDenied");
  });

  test("dedupe ConditionalCheckFailedException from the writer proceeds without throwing", async () => {
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    // The real writer swallows ConditionalCheckFailedException itself
    // (release-promotion-approval-writer.ts) — validatePromotionApproval
    // only needs to not re-throw when the writer resolves normally after
    // its own internal dedupe swallow, which we simulate here by simply
    // resolving.
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", architect, {
        approved: true,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("promoteEnvironmentReleasePointer — approval wiring (decision 8165b7e5)", () => {
  const architect = authContextFor("architect");

  function stubGatePass() {
    stubEvidence(passingInputs());
  }

  test("strict without approval: ReleaseApprovalRequiredError, zero pointer PutCommands", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    stubGatePass();
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);
    const approvalWriteSpy = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-1",
        },
        architect,
        "org-1",
      ),
    ).rejects.toBeInstanceOf(ReleaseApprovalRequiredError);

    expect(approvalWriteSpy).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("strict approved=false: denial finding written, then error, zero pointer writes", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    stubGatePass();
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);
    const approvalWriteSpy = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-1",
          approval: { approved: false, justification: "blocked by ops" },
        },
        architect,
        "org-1",
      ),
    ).rejects.toBeInstanceOf(ReleaseApprovalRequiredError);

    expect(approvalWriteSpy).toHaveBeenCalledTimes(1);
    expect(approvalWriteSpy.mock.calls[0][0]).toMatchObject({
      decision: "deny",
    });
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("strict approved=true: approval finding (category/decision/decidedBy from identity/justification) written, then pointer moves", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});
    stubGatePass();
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);
    let capturedApprovalItem: unknown;
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockImplementation(async (input) => {
        capturedApprovalItem = input;
      });

    const result = await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-1",
        approval: {
          approved: true,
          justification: "approved by release manager",
        },
      },
      architect,
      "org-1",
    );

    expect(capturedApprovalItem).toMatchObject({
      decision: "permit",
      decidedBy: "user-architect", // server-derived identity, not input
      justification: "approved by release manager",
    });
    expect(result.releaseId).toBe("release-1");
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  test("shadow with approved=false: deny finding recorded (block:false must NOT block), pointer still moves", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});
    stubGatePass();
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("shadow");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);
    const approvalWriteSpy = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    const result = await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-1",
        approval: { approved: false, justification: "shadow deny" },
      },
      architect,
      "org-1",
    );

    // shadow's disposition.block is false — a deny must be RECORDED but
    // must NOT block. Assert exactly that: the finding was written with
    // decision=deny, and the promotion still completed (pointer moved).
    expect(approvalWriteSpy).toHaveBeenCalledTimes(1);
    expect(approvalWriteSpy.mock.calls[0][0]).toMatchObject({
      decision: "deny",
    });
    expect(result.releaseId).toBe("release-1");
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  test("permissive: the approval finding is recorded, and the pointer moves regardless of approved value", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});
    stubGatePass();
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");
    const approvalWriteSpy = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    const result = await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-1",
        approval: { approved: false },
      },
      architect,
      "org-1",
    );

    expect(approvalWriteSpy).toHaveBeenCalledTimes(1);
    expect(approvalWriteSpy.mock.calls[0][0]).toMatchObject({
      decision: "deny",
    });
    expect(result.releaseId).toBe("release-1");
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  test("approval-finding write failure (AccessDenied mock): promotion aborts, zero pointer writes", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    stubGatePass();
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);
    const accessDenied = new Error("AccessDenied");
    accessDenied.name = "AccessDeniedException";
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockRejectedValue(accessDenied);

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-1",
          approval: { approved: true },
        },
        architect,
        "org-1",
      ),
    ).rejects.toThrow("AccessDenied");

    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("dedupe ConditionalCheck on approval writer: proceeds, pointer moves", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});
    stubGatePass();
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);
    // The real writer swallows ConditionalCheckFailedException itself —
    // simulate the writer's post-swallow resolved state so the resolver
    // is exercised on the "proceeds" branch.
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    const result = await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-1",
        approval: { approved: true },
      },
      architect,
      "org-1",
    );

    expect(result.releaseId).toBe("release-1");
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });
});

describe("validatePromotionApproval — candidate-vs-stable diff embedding (additive)", () => {
  const architect = authContextFor("architect");

  test("embeds a diff when a current stable pointer exists and differs from the candidate", async () => {
    ddbMock.reset();
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({
        Item: {
          orgId: "org-1",
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-stable",
          previousReleaseId: null,
          promotedAt: "2026-01-01T00:00:00.000Z",
          promotedBy: "user-1",
          version: 1,
        },
      });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-agent-releases-test",
        Key: { releaseId: "release-stable" },
      })
      .resolves({
        Item: release({ releaseId: "release-stable", execSpecVersion: 1 }),
      });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-agent-releases-test",
        Key: { releaseId: "release-candidate" },
      })
      .resolves({
        Item: release({ releaseId: "release-candidate", execSpecVersion: 2 }),
      });
    ddbMock
      .on(GetCommand, { TableName: "citadel-eval-runs-test" })
      .resolves({ Item: undefined });

    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    let captured: unknown;
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockImplementation(async (input) => {
        captured = input;
      });

    await validatePromotionApproval(
      release({ releaseId: "release-candidate", execSpecVersion: 2 }),
      "PROD",
      "org-1",
      architect,
      { approved: true },
    );

    expect(captured).toMatchObject({ decision: "permit" });
    const diff = (
      captured as {
        diff?: { releaseIdA: string; releaseIdB: string; changes: unknown[] };
      }
    ).diff;
    expect(diff).toBeDefined();
    expect(diff!.releaseIdA).toBe("release-stable");
    expect(diff!.releaseIdB).toBe("release-candidate");
    expect(diff!.changes.length).toBeGreaterThan(0);
  });

  test("omits the diff field (never throws) when there is no current stable pointer yet", async () => {
    ddbMock.reset();
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({ Item: undefined });

    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    let captured: unknown;
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockImplementation(async (input) => {
        captured = input;
      });

    await expect(
      validatePromotionApproval(
        release({ releaseId: "release-candidate" }),
        "PROD",
        "org-1",
        architect,
        { approved: true },
      ),
    ).resolves.toBeUndefined();

    expect(captured).not.toHaveProperty("diff");
  });

  test("omits the diff field when the current stable pointer already IS the candidate (no delta)", async () => {
    ddbMock.reset();
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({
        Item: {
          orgId: "org-1",
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-candidate",
          previousReleaseId: null,
          promotedAt: "2026-01-01T00:00:00.000Z",
          promotedBy: "user-1",
          version: 1,
        },
      });

    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    let captured: unknown;
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockImplementation(async (input) => {
        captured = input;
      });

    await validatePromotionApproval(
      release({ releaseId: "release-candidate" }),
      "PROD",
      "org-1",
      architect,
      { approved: true },
    );

    expect(captured).not.toHaveProperty("diff");
  });

  test("a diff-computation failure never blocks or fails the approval write", async () => {
    ddbMock.reset();
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({
        Item: {
          orgId: "org-1",
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-stable",
          previousReleaseId: null,
          promotedAt: "2026-01-01T00:00:00.000Z",
          promotedBy: "user-1",
          version: 1,
        },
      });
    // Simulate an infra failure resolving the stable release row itself.
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .rejects(new Error("DynamoDB unavailable"));

    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    let captured: unknown;
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockImplementation(async (input) => {
        captured = input;
      });

    await expect(
      validatePromotionApproval(
        release({ releaseId: "release-candidate" }),
        "PROD",
        "org-1",
        architect,
        { approved: true },
      ),
    ).resolves.toBeUndefined();

    expect(captured).not.toHaveProperty("diff");
    expect(captured).toMatchObject({ decision: "permit" });
  });

  // Feedback-round-1 finding: the whole-payload MAX_APPROVAL_DIFF_BYTES
  // (256KB) cap at environment-release-pointer-resolver.ts's
  // resolveCandidateVsStableDiff was applied but never exercised by a
  // test — the truncated-stub branch was uncovered.
  test("caps an oversized serialized diff at the whole-payload boundary and embeds the truncated stub", async () => {
    ddbMock.reset();
    // A huge prompt (well past release-diff.ts's own per-constituent
    // MAX_CONSTITUENT_DIFF_BYTES) drives the FULLY SERIALIZED diff past
    // this resolver's independent 256KB whole-payload cap even after
    // per-constituent truncation kicks in, because releaseDiff still
    // enumerates one changed constituent with a truncated summary —
    // this test asserts the resolver's OWN cap, not release-diff.ts's.
    // To be certain the whole-payload cap (not just the per-constituent
    // one) is what's under test, spread the size across many small
    // changed prompts instead of one giant one: each prompt is small
    // enough to dodge per-constituent truncation, but hundreds of them
    // blow the whole-payload cap.
    const manyPrompts: Record<
      string,
      { sourceId: string; content: string; digest: string }
    > = {};
    const manyPromptsAfter: Record<
      string,
      { sourceId: string; content: string; digest: string }
    > = {};
    for (let i = 0; i < 2000; i++) {
      manyPrompts[`prompt-${i}`] = {
        sourceId: `src-${i}`,
        content: `before-${i}`,
        digest: `d-before-${i}`,
      };
      manyPromptsAfter[`prompt-${i}`] = {
        sourceId: `src-${i}`,
        content: `after-${i}-${"x".repeat(80)}`,
        digest: `d-after-${i}`,
      };
    }

    ddbMock
      .on(GetCommand, {
        TableName: "citadel-environment-release-pointers-test",
      })
      .resolves({
        Item: {
          orgId: "org-1",
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-stable",
          previousReleaseId: null,
          promotedAt: "2026-01-01T00:00:00.000Z",
          promotedBy: "user-1",
          version: 1,
        },
      });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-agent-releases-test",
        Key: { releaseId: "release-stable" },
      })
      .resolves({
        Item: release({
          releaseId: "release-stable",
          promptVersions: manyPrompts,
        }),
      });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-agent-releases-test",
        Key: { releaseId: "release-candidate" },
      })
      .resolves({
        Item: release({
          releaseId: "release-candidate",
          promptVersions: manyPromptsAfter,
        }),
      });
    ddbMock
      .on(GetCommand, { TableName: "citadel-eval-runs-test" })
      .resolves({ Item: undefined });

    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    let captured: unknown;
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockImplementation(async (input) => {
        captured = input;
      });

    await expect(
      validatePromotionApproval(
        release({
          releaseId: "release-candidate",
          promptVersions: manyPromptsAfter,
        }),
        "PROD",
        "org-1",
        architect,
        { approved: true },
      ),
    ).resolves.toBeUndefined();

    // Approval write must succeed regardless of diff size.
    expect(captured).toMatchObject({ decision: "permit" });
    const diff = (captured as { diff?: unknown }).diff;
    expect(diff).toEqual({
      releaseIdA: "release-stable",
      releaseIdB: "release-candidate",
      truncated: true,
    });
  });
});

describe("promoteEnvironmentReleasePointer — ladder adjacency (G1, consensus decision 1)", () => {
  const architect = authContextFor("architect");

  function stubAgentRelease(releaseId = "release-1") {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release({ releaseId }) });
  }

  function stubPredecessorPointer(
    predecessor: "DEV" | "STAGING",
    releaseId: string | null,
  ) {
    ddbMock
      .on(GetCommand, {
        TableName: POINTERS_TABLE,
        Key: {
          orgId: "org-1",
          agentTargetId_environment: `agent-1#${predecessor}`,
        },
      })
      .resolves({
        Item:
          releaseId === null
            ? undefined
            : {
                orgId: "org-1",
                agentTargetId: "agent-1",
                environment: predecessor,
                releaseId,
                previousReleaseId: null,
                promotedAt: "2026-01-01T00:00:00.000Z",
                promotedBy: "user-x",
                version: 1,
              },
      });
  }

  test("STAGING promotion is refused with PromotionLadderError when DEV's current pointer references a DIFFERENT release", async () => {
    stubNoPointers();
    stubAgentRelease("release-1");
    stubPredecessorPointer("DEV", "release-OTHER");
    const evidenceSpy = jest.spyOn(
      releaseGateEvidence,
      "resolveReleaseGateEvidence",
    );

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "STAGING",
          releaseId: "release-1",
        },
        architect,
        "org-1",
      ),
    ).rejects.toBeInstanceOf(PromotionLadderError);

    // Adjacency runs BEFORE the gate — evidence resolution never reached,
    // and nothing is written.
    expect(evidenceSpy).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("STAGING promotion is refused when DEV has no pointer at all", async () => {
    stubNoPointers();
    stubAgentRelease("release-1");
    stubPredecessorPointer("DEV", null);

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "STAGING",
          releaseId: "release-1",
        },
        architect,
        "org-1",
      ),
    ).rejects.toBeInstanceOf(PromotionLadderError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test("PROD promotion is refused when STAGING's current pointer references a different release", async () => {
    stubNoPointers();
    stubAgentRelease("release-1");
    stubPredecessorPointer("STAGING", "release-OTHER");

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-1",
        },
        architect,
        "org-1",
      ),
    ).rejects.toBeInstanceOf(PromotionLadderError);
  });

  test("STAGING promotion PROCEEDS when DEV's current pointer references the same release", async () => {
    stubAgentRelease("release-1");
    stubPredecessorPointer("DEV", "release-1");
    ddbMock
      .on(GetCommand, {
        TableName: POINTERS_TABLE,
        Key: { orgId: "org-1", agentTargetId_environment: "agent-1#STAGING" },
      })
      .resolves({ Item: undefined });
    ddbMock.on(TransactWriteCommand).resolves({});
    stubEvidence(passingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");

    const result = await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "STAGING",
        releaseId: "release-1",
      },
      architect,
      "org-1",
    );
    expect(result.releaseId).toBe("release-1");
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  test("DEV promotion is the ladder entry — NO adjacency required, proceeds with no predecessor pointer", async () => {
    stubAgentRelease("release-1");
    ddbMock
      .on(GetCommand, { TableName: POINTERS_TABLE })
      .resolves({ Item: undefined });
    ddbMock.on(TransactWriteCommand).resolves({});
    stubEvidence(passingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");

    const result = await promoteEnvironmentReleasePointer(
      { agentTargetId: "agent-1", environment: "DEV", releaseId: "release-1" },
      architect,
      "org-1",
    );
    expect(result.environment).toBe("DEV");
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });
});

describe("validateReleaseGate — gate-time prod≥staging monotonicity (G2, fail-closed)", () => {
  const architect = authContextFor("architect");

  test("PROD promotion under a per-env policy WEAKER than STAGING fails closed (synthetic FAIL, evidence never reached)", async () => {
    // Real resolvePromotionPolicy over a config row whose PROD floor is
    // LOWER than STAGING's — a monotonicity inversion. taskSuccessMin
    // STAGING=0.95 vs PROD=0.80.
    ddbMock
      .on(GetCommand, { TableName: "citadel-promotion-policy-config-test" })
      .resolves({
        Item: {
          orgId: "org-1",
          perEnvironmentPolicyOverrides: {
            STAGING: { taskSuccessMin: 0.95 },
            PROD: { taskSuccessMin: 0.8 },
          },
        },
      });
    const evidenceSpy = jest.spyOn(
      releaseGateEvidence,
      "resolveReleaseGateEvidence",
    );
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("strict");
    const writeSpy = jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);

    await expect(
      validateReleaseGate(release(), "PROD", "org-1", architect),
    ).rejects.toThrow(/ReleaseGateError|quality gate/i);

    // Monotonicity is evaluated over the resolved policies BEFORE any
    // evidence read — fail-closed short-circuit.
    expect(evidenceSpy).not.toHaveBeenCalled();
    // The refusal is recorded as a deny finding.
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0][0]).toMatchObject({ decision: "deny" });
  });

  test("PROD promotion under a per-env policy STRICTER than STAGING passes monotonicity and reaches evidence resolution", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-promotion-policy-config-test" })
      .resolves({
        Item: {
          orgId: "org-1",
          perEnvironmentPolicyOverrides: {
            STAGING: { taskSuccessMin: 0.9 },
            PROD: { taskSuccessMin: 0.95 },
          },
        },
      });
    const evidenceSpy = jest
      .spyOn(releaseGateEvidence, "resolveReleaseGateEvidence")
      .mockResolvedValue({ ok: true, inputs: passingInputs() });
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");

    await validateReleaseGate(release(), "PROD", "org-1", architect);

    // Monotonicity held, so evidence resolution proceeds; the PROD floor
    // (0.95) is the resolved policy passed to the evidence resolver.
    expect(evidenceSpy).toHaveBeenCalledTimes(1);
    expect(evidenceSpy.mock.calls[0][3]).toMatchObject({
      taskSuccessMin: 0.95,
    });
  });

  test("DEV promotion has no predecessor, so monotonicity is skipped entirely", async () => {
    ddbMock
      .on(GetCommand, { TableName: "citadel-promotion-policy-config-test" })
      .resolves({
        Item: {
          orgId: "org-1",
          perEnvironmentPolicyOverrides: {
            // A deliberately inverted ladder — must be irrelevant for DEV.
            STAGING: { taskSuccessMin: 0.99 },
            DEV: { taskSuccessMin: 0.5 },
          },
        },
      });
    const evidenceSpy = jest
      .spyOn(releaseGateEvidence, "resolveReleaseGateEvidence")
      .mockResolvedValue({ ok: true, inputs: passingInputs() });
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");

    await validateReleaseGate(release(), "DEV", "org-1", architect);
    expect(evidenceSpy).toHaveBeenCalledTimes(1);
  });
});

describe("promoteEnvironmentReleasePointer — RELEASE_POINTER_MOVED event (G5, best-effort post-commit)", () => {
  const architect = authContextFor("architect");

  function stubHappyPromotion() {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, { TableName: POINTERS_TABLE })
      .resolves({ Item: undefined });
    ddbMock.on(TransactWriteCommand).resolves({});
    stubEvidence(passingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");
  }

  test("emits RELEASE_POINTER_MOVED with the moved-pointer payload AFTER a successful move", async () => {
    stubHappyPromotion();
    const publishSpy = jest
      .spyOn(events, "publishEvent")
      .mockResolvedValue(undefined);

    const result = await promoteEnvironmentReleasePointer(
      { agentTargetId: "agent-1", environment: "DEV", releaseId: "release-1" },
      architect,
      "org-1",
    );

    expect(result.releaseId).toBe("release-1");
    expect(publishSpy).toHaveBeenCalledTimes(1);
    const emitted = publishSpy.mock.calls[0][0];
    expect(emitted.eventType).toBe(events.EventTypes.RELEASE_POINTER_MOVED);
    expect(emitted.agentId).toBe("agent-1");
    expect(emitted.payload).toMatchObject({
      orgId: "org-1",
      agentTargetId: "agent-1",
      environment: "DEV",
      releaseId: "release-1",
      version: 1,
    });
  });

  test("a publish failure is swallowed — the committed move is still returned (never blocking)", async () => {
    stubHappyPromotion();
    jest
      .spyOn(events, "publishEvent")
      .mockRejectedValue(new Error("EventBridge unavailable"));

    const result = await promoteEnvironmentReleasePointer(
      { agentTargetId: "agent-1", environment: "DEV", releaseId: "release-1" },
      architect,
      "org-1",
    );

    // The move succeeded and is returned despite the emit failure.
    expect(result.releaseId).toBe("release-1");
    expect(result.version).toBe(1);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  test("the event is emitted only AFTER the pointer write commits (post-commit ordering)", async () => {
    const order: string[] = [];
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, { TableName: POINTERS_TABLE })
      .resolves({ Item: undefined });
    ddbMock.on(TransactWriteCommand).callsFake(() => {
      order.push("write");
      return {};
    });
    stubEvidence(passingInputs());
    jest
      .spyOn(governanceFlag, "getGovernanceEnforce")
      .mockResolvedValue("permissive");
    jest.spyOn(events, "publishEvent").mockImplementation(async () => {
      order.push("emit");
    });

    await promoteEnvironmentReleasePointer(
      { agentTargetId: "agent-1", environment: "DEV", releaseId: "release-1" },
      architect,
      "org-1",
    );

    expect(order).toEqual(["write", "emit"]);
  });
});

describe("handler — environmentReleasePointerHistory query (G6)", () => {
  test("routes to the history reader and returns rows, scoped to the caller's org", async () => {
    const historyRows = [
      {
        orgId: "org-1",
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-1",
        previousReleaseId: null,
        promotedAt: "2026-01-01T00:00:00.000Z",
        promotedBy: "user-1",
        version: 1,
      },
    ];
    ddbMock
      .on(QueryCommand, {
        TableName: "citadel-environment-release-pointer-history-test",
      })
      .resolves({ Items: historyRows });

    const event = {
      info: { fieldName: "environmentReleasePointerHistory" },
      identity: {
        sub: "user-1",
        "cognito:groups": ["architect"],
        "custom:organization": "org-1",
      },
      arguments: {
        agentTargetId: "agent-1",
        environment: "PROD",
        until: "2026-06-01T00:00:00.000Z",
      },
    };

    const result = await handler(event as never);
    expect(result).toEqual(historyRows);
  });

  test("getEnvironmentReleasePointerHistory passes `until` through to the reader", async () => {
    const querySpy = ddbMock
      .on(QueryCommand, {
        TableName: "citadel-environment-release-pointer-history-test",
      })
      .resolves({ Items: [] });

    await getEnvironmentReleasePointerHistory(
      "org-1",
      "agent-1",
      "PROD",
      "2026-06-01T00:00:00.000Z",
    );

    const input = ddbMock.commandCalls(QueryCommand)[0].args[0].input;
    expect(input.KeyConditionExpression).toContain(
      "BETWEEN :prefix AND :upper",
    );
    void querySpy;
  });
});

describe("promotion ledger rows name the promotion attempt (CIT-754)", () => {
  const LEDGER_TABLE = "citadel-governance-ledger-test";
  const userA = { ...authContextFor("architect"), userId: "user-a" };
  const userB = { ...authContextFor("architect"), userId: "user-b" };

  function stubPointerAtVersion(version: number | undefined): void {
    ddbMock
      .on(GetCommand, { TableName: POINTERS_TABLE })
      .resolves({
        Item:
          version === undefined
            ? undefined
            : {
                orgId: "org-1",
                agentTargetId: "agent-1",
                environment: "PROD",
                releaseId: "release-other",
                previousReleaseId: null,
                promotedAt: "2026-01-01T00:00:00.000Z",
                promotedBy: "user-a",
                version,
              },
      });
    stubLadderSatisfied();
  }

  function setup(): void {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock.on(TransactWriteCommand).resolves({});
    ddbMock.on(PutCommand).resolves({});
    stubEvidence(passingInputs());
  }

  function promoteAs(user: AuthContext) {
    return promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-1",
        approval: { approved: true, justification: "ok" },
      },
      user,
      "org-1",
    );
  }

  function ledgerRows(): Record<string, unknown>[] {
    return ddbMock
      .commandCalls(PutCommand)
      .map((c) => c.args[0].input)
      .filter((i) => i.TableName === LEDGER_TABLE)
      .map((i) => i.Item as Record<string, unknown>);
  }

  function rowsOf(category: string): Record<string, unknown>[] {
    return ledgerRows().filter((r) => r.category === category);
  }

  test("passes the current pointer's version to both finding writers", async () => {
    setup();
    stubPointerAtVersion(3);
    const gate = jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);
    const approval = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    await promoteAs(userA);

    expect(gate.mock.calls[0][0]).toMatchObject({ expectedPointerVersion: 3 });
    expect(approval.mock.calls[0][0]).toMatchObject({
      expectedPointerVersion: 3,
    });
  });

  test("passes null when the environment has no pointer yet", async () => {
    setup();
    stubPointerAtVersion(undefined);
    const gate = jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);
    const approval = jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);

    await promoteAs(userA);

    expect(gate.mock.calls[0][0]).toMatchObject({
      expectedPointerVersion: null,
    });
    expect(approval.mock.calls[0][0]).toMatchObject({
      expectedPointerVersion: null,
    });
  });

  test("a second promotion of the same release after the pointer moved writes its own approval and gate rows, naming its own approver", async () => {
    setup();
    stubPointerAtVersion(1);
    await promoteAs(userA);
    stubPointerAtVersion(3); // PROD moved to another release in between
    await promoteAs(userB);

    const approvals = rowsOf("release-promotion-approval");
    expect(approvals).toHaveLength(2);
    expect(approvals.map((r) => r.decided_by)).toEqual(["user-a", "user-b"]);
    expect(new Set(approvals.map((r) => r.findingId)).size).toBe(2);

    const gates = rowsOf("release-promotion");
    expect(gates).toHaveLength(2);
    expect(new Set(gates.map((r) => r.findingId)).size).toBe(2);
  });

  test("a later approver against the same pointer version gets its own approval row", async () => {
    setup();
    stubPointerAtVersion(2);
    await promoteAs(userA);
    await promoteAs(userB);

    const approvals = rowsOf("release-promotion-approval");
    expect(approvals.map((r) => r.decided_by)).toEqual(["user-a", "user-b"]);
    expect(new Set(approvals.map((r) => r.findingId)).size).toBe(2);
  });

  test("a retry by the same user against the same pointer version writes the same ids (still dedupes)", async () => {
    setup();
    stubPointerAtVersion(2);
    await promoteAs(userA);
    await promoteAs(userA);

    const approvals = rowsOf("release-promotion-approval");
    expect(approvals).toHaveLength(2);
    expect(approvals[0].findingId).toBe(approvals[1].findingId);
    const gates = rowsOf("release-promotion");
    expect(gates[0].findingId).toBe(gates[1].findingId);
  });
});
