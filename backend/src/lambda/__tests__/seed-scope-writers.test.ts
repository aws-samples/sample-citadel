/**
 * Nobody but the seeder writes the all-organisations release scope (CIT-744).
 *
 * The seeder (arbiter/seedConfig/seed_release.py) writes a seed release and a
 * pointer under the sentinel organisation "All Organizations". Every
 * TypeScript writer refuses that scope: the cut and promotion resolvers
 * refuse a caller whose organisation is the sentinel, and the two store choke
 * points refuse to put a release or a pointer under it, so no later caller can
 * reach it by another path. Every refusal happens before any AWS call.
 */
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import type { AgentReleaseInput, AuthContext } from "../../types";

process.env.AGENT_RELEASES_TABLE = "citadel-agent-releases-test";
process.env.ENVIRONMENT_RELEASE_POINTERS_TABLE =
  "citadel-environment-release-pointers-test";
process.env.ENVIRONMENT_RELEASE_POINTER_HISTORY_TABLE =
  "citadel-environment-release-pointer-history-test";
process.env.REGISTRY_ID = "registry-test";
process.env.ENVIRONMENT = "test";

const ddbMock = mockClient(DynamoDBDocumentClient);

const mockGetResource = jest.fn();
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
  })),
}));

import { putRelease } from "../release-store";
import {
  performAutoAbortCanary,
  setEnvironmentReleasePointer,
} from "../environment-release-pointer-store";
import {
  cutAgentRelease,
  handler as releaseHandler,
} from "../release-resolver";
import {
  abortCanary,
  handler as pointerHandler,
  promoteCanary,
  promoteEnvironmentReleasePointer,
  reweightCanary,
  startCanary,
} from "../environment-release-pointer-resolver";

const SENTINEL = "All Organizations";

function admin(): AuthContext {
  return {
    userId: "u-admin",
    username: "admin",
    groups: ["admin"],
    roles: ["admin"],
  };
}

function releaseInput(orgId: string): AgentReleaseInput {
  return {
    orgId,
    agentTargetId: "agent-1",
    semver: "1.0.0",
    createdAt: "2026-12-09T00:00:00.000Z",
    createdBy: "user-1",
    gitSha: "abc123",
    region: "us-east-1",
    runId: "run-1",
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
    evalEvidence: { evalRunId: "r", evalSuiteId: "s", evalSuiteVersion: 1 },
  };
}

function identityFor(org: string) {
  return {
    sub: "u-admin",
    "cognito:groups": ["admin"],
    claims: { "custom:organization": org },
  };
}

beforeEach(() => {
  ddbMock.reset();
  ddbMock.onAnyCommand().resolves({});
  mockGetResource.mockReset();
});

const REFUSED = /SecurityError: .*all-organisations/s;

describe("the stores refuse the all-organisations scope", () => {
  test("putRelease refuses a release under the sentinel and writes nothing", async () => {
    await expect(putRelease(releaseInput(SENTINEL))).rejects.toThrow(REFUSED);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test("putRelease still stores a tenant release", async () => {
    const release = await putRelease(releaseInput("org-1"));
    expect(release.orgId).toBe("org-1");
    expect(ddbMock.calls().length).toBeGreaterThan(0);
  });

  test("setEnvironmentReleasePointer refuses a pointer under the sentinel and writes nothing", async () => {
    await expect(
      setEnvironmentReleasePointer({
        orgId: SENTINEL,
        agentTargetId: "agent-1",
        environment: "DEV",
        releaseId: "rel-1",
        expectedVersion: null,
        promotedBy: "someone",
      }),
    ).rejects.toThrow(REFUSED);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test("setEnvironmentReleasePointer still writes a tenant pointer", async () => {
    await setEnvironmentReleasePointer({
      orgId: "org-1",
      agentTargetId: "agent-1",
      environment: "DEV",
      releaseId: "rel-1",
      expectedVersion: null,
      promotedBy: "someone",
    });
    expect(ddbMock.calls().length).toBeGreaterThan(0);
  });

  test("the automated abort path refuses the sentinel too", async () => {
    await expect(
      performAutoAbortCanary({
        orgId: SENTINEL,
        agentTargetId: "agent-1",
        environment: "DEV",
        releaseId: "rel-1",
        expectedVersion: 1,
      }),
    ).rejects.toThrow(REFUSED);
    expect(ddbMock.calls()).toHaveLength(0);
  });
});

describe("the mutations refuse a caller whose organisation is the sentinel", () => {
  const cutInput = {
    orgId: SENTINEL,
    agentTargetId: "agent-1",
    semver: "1.0.0",
    registryRecordId: "rec-1",
    execSpecId: "spec-1",
    evalRunId: "run-1",
    promptVersions: {},
    modelConfigSnapshots: [],
    toolConfigs: [],
    policySnapshot: {
      enforcementMode: "strict",
      ruleSetVersion: "1",
      authorityUnitGrantIds: [],
    },
    gitSha: "abc",
    region: "us-east-1",
    runId: "run",
  };

  test("cutAgentRelease", async () => {
    await expect(cutAgentRelease(cutInput, admin(), SENTINEL)).rejects.toThrow(
      REFUSED,
    );
    expect(ddbMock.calls()).toHaveLength(0);
    expect(mockGetResource).not.toHaveBeenCalled();
  });

  test("promoteEnvironmentReleasePointer", async () => {
    await expect(
      promoteEnvironmentReleasePointer(
        {
          agentTargetId: "agent-1",
          environment: "DEV",
          releaseId: "rel-1",
        } as never,
        admin(),
        SENTINEL,
      ),
    ).rejects.toThrow(REFUSED);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test("startCanary", async () => {
    await expect(
      startCanary(
        {
          agentTargetId: "agent-1",
          environment: "DEV",
          candidateReleaseId: "rel-2",
          percentBasisPoints: 100,
          stickiness: "conversation",
        } as never,
        admin(),
        SENTINEL,
      ),
    ).rejects.toThrow(REFUSED);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test("reweightCanary", async () => {
    await expect(
      reweightCanary(
        {
          agentTargetId: "agent-1",
          environment: "DEV",
          percentBasisPoints: 200,
        } as never,
        admin(),
        SENTINEL,
      ),
    ).rejects.toThrow(REFUSED);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test("promoteCanary", async () => {
    await expect(
      promoteCanary(
        { agentTargetId: "agent-1", environment: "DEV" } as never,
        admin(),
        SENTINEL,
      ),
    ).rejects.toThrow(REFUSED);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test("abortCanary", async () => {
    await expect(
      abortCanary(
        { agentTargetId: "agent-1", environment: "DEV" } as never,
        admin(),
        SENTINEL,
      ),
    ).rejects.toThrow(REFUSED);
    expect(ddbMock.calls()).toHaveLength(0);
  });
});

describe("through the AppSync handlers a sentinel organisation claim is refused", () => {
  test("cutAgentRelease", async () => {
    await expect(
      releaseHandler({
        info: { fieldName: "cutAgentRelease" },
        identity: identityFor(SENTINEL),
        arguments: { input: { agentTargetId: "agent-1" } },
      } as never),
    ).rejects.toThrow(REFUSED);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test.each([
    "promoteEnvironmentReleasePointer",
    "startCanary",
    "reweightCanary",
    "promoteCanary",
    "abortCanary",
  ])("%s", async (fieldName) => {
    await expect(
      pointerHandler({
        info: { fieldName },
        identity: identityFor(SENTINEL),
        arguments: { input: { agentTargetId: "agent-1", environment: "DEV" } },
      } as never),
    ).rejects.toThrow(REFUSED);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test("a tenant organisation is not refused by the scope check", async () => {
    // The cut proceeds to its first registry read, which this stub fails.
    mockGetResource.mockRejectedValue(new Error("registry read reached"));
    await expect(
      releaseHandler({
        info: { fieldName: "cutAgentRelease" },
        identity: identityFor("org-1"),
        arguments: {
          input: { agentTargetId: "agent-1", registryRecordId: "rec-1" },
        },
      } as never),
    ).rejects.toThrow(/registry read reached/);
  });
});
