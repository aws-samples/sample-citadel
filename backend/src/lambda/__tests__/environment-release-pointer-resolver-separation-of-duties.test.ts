/**
 * CIT-697 (decision 34441a33 option B, staged by consensus option C): the
 * author of a release may not approve its promotion under strict governance
 * when the separation-of-duties mode parameter says strict. In shadow and
 * permissive the approval goes through and is counted; an unreadable
 * parameter reads strict.
 *
 * The mode is read through the real reader over a mocked SSM client. The
 * fixtures mirror environment-release-pointer-resolver.test.ts.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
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
const ssmMock = mockClient(SSMClient);

import {
  promoteEnvironmentReleasePointer,
  validatePromotionApproval,
  ReleaseApprovalRequiredError,
} from "../environment-release-pointer-resolver";
import * as governanceFlag from "../../utils/governance-flag";
import * as releaseGateEvidence from "../utils/release-gate-evidence";
import * as releaseGateFindingWriter from "../utils/release-gate-finding-writer";
import * as releasePromotionApprovalWriter from "../utils/release-promotion-approval-writer";
import { __resetSeparationOfDutiesModeForTest } from "../../utils/separation-of-duties-mode";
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

describe("promotion approval — separation of duties (CIT-697)", () => {
  // release() is authored by "architect-1"; authContextFor(role) is user-<role>.
  const author: AuthContext = {
    userId: "architect-1",
    username: "author",
    groups: [],
    roles: ["architect"],
  };
  const other = authContextFor("architect");
  const PARAM = "/citadel/governance/separation-of-duties/test";
  let logs: string[];

  beforeEach(() => {
    ssmMock.reset();
    __resetSeparationOfDutiesModeForTest();
    process.env.SEPARATION_OF_DUTIES_PARAMETER = PARAM;
    logs = [];
    jest.spyOn(console, "log").mockImplementation((l) => {
      logs.push(String(l));
    });
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest
      .spyOn(
        releasePromotionApprovalWriter,
        "writeReleasePromotionApprovalFinding",
      )
      .mockResolvedValue(undefined);
  });
  afterEach(() => {
    delete process.env.SEPARATION_OF_DUTIES_PARAMETER;
  });

  function stubMode(value: string): void {
    ssmMock
      .on(GetParameterCommand, { Name: PARAM })
      .resolves({ Parameter: { Value: value } });
  }
  function metricNames(): string[] {
    return logs
      .filter((l) => l.includes("CloudWatchMetrics"))
      .flatMap((l) =>
        (
          JSON.parse(l)._aws.CloudWatchMetrics as Array<{
            Metrics: Array<{ Name: string }>;
          }>
        ).flatMap((m) => m.Metrics.map((x) => x.Name)),
      );
  }
  function governance(mode: "strict" | "shadow" | "permissive"): void {
    jest.spyOn(governanceFlag, "getGovernanceEnforce").mockResolvedValue(mode);
  }
  function approvalWrites() {
    return jest.mocked(
      releasePromotionApprovalWriter.writeReleasePromotionApprovalFinding,
    );
  }

  test("strict governance + strict mode: the release author cannot approve its promotion", async () => {
    governance("strict");
    stubMode("strict");

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", author, {
        approved: true,
      }),
    ).rejects.toThrow(/SeparationOfDutiesError/);

    expect(approvalWrites()).not.toHaveBeenCalled();
    expect(metricNames()).toContain("SeparationOfDutiesRefused");
  });

  test("strict governance + strict mode: a different approver is recorded as before", async () => {
    governance("strict");
    stubMode("strict");

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", other, {
        approved: true,
      }),
    ).resolves.toBeUndefined();

    expect(approvalWrites()).toHaveBeenCalledTimes(1);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });

  test.each(["shadow", "permissive"])(
    "strict governance + %s mode: the author is allowed, recorded and counted",
    async (mode) => {
      governance("strict");
      stubMode(mode);

      await expect(
        validatePromotionApproval(release(), "PROD", "org-1", author, {
          approved: true,
        }),
      ).resolves.toBeUndefined();

      expect(approvalWrites()).toHaveBeenCalledTimes(1);
      expect(metricNames()).toContain("SeparationOfDutiesWouldBlock");
    },
  );

  test("an unreadable parameter reads strict: the author is refused", async () => {
    governance("strict");
    ssmMock.on(GetParameterCommand).rejects(new Error("AccessDenied"));

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", author, {
        approved: true,
      }),
    ).rejects.toThrow(/SeparationOfDutiesError/);
  });

  test("a denial (approved=false) by the author is still recorded: refusing a promotion is not an approval", async () => {
    governance("strict");
    stubMode("strict");

    await expect(
      validatePromotionApproval(release(), "PROD", "org-1", author, {
        approved: false,
        justification: "not ready",
      }),
    ).rejects.toBeInstanceOf(ReleaseApprovalRequiredError);

    expect(approvalWrites()).toHaveBeenCalledTimes(1);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });

  test.each(["shadow", "permissive"] as const)(
    "%s governance: approval is not required, so the author is not checked",
    async (gov) => {
      governance(gov);
      stubMode("strict");

      await expect(
        validatePromotionApproval(release(), "PROD", "org-1", author, {
          approved: true,
        }),
      ).resolves.toBeUndefined();

      expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
    },
  );

  test("a seed release has no author to compare and is not checked", async () => {
    governance("strict");
    stubMode("strict");

    await expect(
      validatePromotionApproval(
        release({ evidenceType: "seed", createdBy: "architect-1" }),
        "PROD",
        "org-1",
        author,
        { approved: true },
      ),
    ).resolves.toBeUndefined();
  });

  function stubPromotion(): void {
    ddbMock
      .on(GetCommand, { TableName: "citadel-agent-releases-test" })
      .resolves({ Item: release() });
    ddbMock
      .on(GetCommand, { TableName: POINTERS_TABLE })
      .resolves({ Item: undefined });
    stubLadderSatisfied();
    ddbMock.on(TransactWriteCommand).resolves({});
    stubEvidence(passingInputs());
    governance("strict");
    stubMode("strict");
    jest
      .spyOn(releaseGateFindingWriter, "writeReleaseGateFinding")
      .mockResolvedValue(undefined);
  }

  test("promoteEnvironmentReleasePointer: the author's approval is refused with zero pointer writes", async () => {
    stubPromotion();

    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "PROD",
          releaseId: "release-1",
          approval: { approved: true, justification: "self" },
        },
        author,
        "org-1",
      ),
    ).rejects.toThrow(/SeparationOfDutiesError/);

    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("promoteEnvironmentReleasePointer: a second approver moves the pointer", async () => {
    stubPromotion();

    const result = await promoteEnvironmentReleasePointer(
      {
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-1",
        approval: { approved: true, justification: "second pair of eyes" },
      },
      other,
      "org-1",
    );

    expect(result.releaseId).toBe("release-1");
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });
});
