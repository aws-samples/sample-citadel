/**
 * release-resolver.test.ts — cutAgentRelease assembly operation (slice 2).
 *
 * Structural mirror of eval-run-resolver.test.ts's conventions: mocked DDB
 * client, authContext fixtures per role, direct function calls (not the
 * AppSync `handler` dispatch, except where explicitly noted).
 *
 * Slice 1 (release-store.ts / release-hash.ts) is exercised through its
 * real, unmocked exports — this suite never mocks putRelease/getRelease
 * directly, only the DynamoDB client underneath them, so the create-only
 * and idempotency guarantees stay load-bearing for these tests too.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import fc from "fast-check";
import { mockClient } from "aws-sdk-client-mock";
import type {
  AuthContext,
  EvalRun,
  EvalSuite,
  ExecutionSpecification,
} from "../../types";
import type { RegistryRecord } from "../../services/registry-service";

process.env.AGENT_RELEASES_TABLE = "citadel-agent-releases-test";
process.env.EXECUTION_SPECS_TABLE = "citadel-execution-specifications-test";
process.env.EVAL_RUNS_TABLE = "citadel-eval-runs-test";
process.env.EVAL_SUITES_TABLE = "citadel-eval-suites-test";
process.env.PROJECTS_TABLE = "citadel-projects-test";
process.env.USER_POOL_ID = "us-west-2_testpool";
process.env.USER_ORG_MEMBERSHIP_TABLE = "citadel-user-org-membership-test";

/** UUID-shaped `Project.owner` values (owner IS the creator's Cognito sub —
 * the UserOrgMembership partition key). */
const OWNER_IN_ORG_1 = "11111111-1111-4111-8111-111111111111";
const OWNER_IN_ORG_OTHER = "22222222-2222-4222-8222-222222222222";
const OWNER_UNKNOWN = "33333333-3333-4333-8333-333333333333";

/** UserOrgMembership rows keyed by owner sub (decision 00d40a31: the
 * authoritative user↔org link; the Cognito attribute is never read). */
const MEMBERSHIP_ROWS: Record<string, { sub: string; orgName: string }> = {
  [OWNER_IN_ORG_1]: { sub: OWNER_IN_ORG_1, orgName: "org-1" },
  [OWNER_IN_ORG_OTHER]: { sub: OWNER_IN_ORG_OTHER, orgName: "org-OTHER" },
};

function membershipGet(input: { Key?: Record<string, unknown> }): {
  Item?: unknown;
} {
  const sub = input.Key?.sub as string | undefined;
  const row = sub ? MEMBERSHIP_ROWS[sub] : undefined;
  return row ? { Item: row } : {};
}
process.env.REGISTRY_ENABLED = "true";
process.env.REGISTRY_ID = "test-registry";

const ddbMock = mockClient(DynamoDBDocumentClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);

// registry-service is mocked at module level: cutAgentRelease only needs
// getResource(type, id), the same surface agent-config-resolver.ts uses.
const mockGetResource = jest.fn();
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
  })),
}));

import {
  cutAgentRelease,
  validateReleaseGate,
  handler,
} from "../release-resolver";

function authContextFor(role: string): AuthContext {
  return {
    userId: `user-${role}`,
    username: role,
    groups: [],
    roles: [role],
  };
}

function approvedRegistryRecord(
  overrides: Partial<RegistryRecord> = {},
  metaOverrides: Record<string, unknown> = {},
): RegistryRecord {
  return {
    recordId: "agent-1",
    name: "intake-agent",
    status: "APPROVED",
    // Last changed before the default eval run starts (CIT-766).
    updatedAt: new Date("2026-07-31T00:00:00.000Z"),
    customDescriptorContent: JSON.stringify({
      orgId: "org-1",
      manifest: { name: "intake-agent" },
      ...metaOverrides,
    }),
    ...overrides,
  };
}

function approvedExecSpec(
  overrides: Partial<ExecutionSpecification> = {},
): ExecutionSpecification {
  return {
    specId: "spec-123",
    projectId: "project-1",
    sourceAdrIds: ["adr-1"],
    structuredPayload: "{}",
    narrativeS3Uri:
      "s3://citadel-governance-transcripts-dev-123456789012-us-east-1/projects/project-1/n.md",
    status: "APPROVED",
    version: 3,
    createdAt: "2026-08-01T00:00:00.000Z",
    createdBy: "architect-1",
    ...overrides,
  };
}

function completedEvalRun(overrides: Partial<EvalRun> = {}): EvalRun {
  return {
    evalRunId: "run-1",
    orgId: "org-1",
    suiteId: "suite-1",
    suiteVersion: 2,
    agentTargetId: "agent-1",
    agentTargetVersion: "v1",
    status: "COMPLETED",
    caseCount: 3,
    pendingCases: 0,
    startedAt: "2026-08-01T00:00:00.000Z",
    startedBy: "architect-1",
    idempotencyKey: "key-1",
    ...overrides,
  };
}

function frozenSuite(overrides: Partial<EvalSuite> = {}): EvalSuite {
  return {
    suiteId: "suite-1",
    orgId: "org-1",
    agentTargetId: "agent-1",
    name: "Suite One",
    description: "",
    semver: "1.0.0",
    status: "FROZEN",
    version: 2,
    references: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    createdBy: "architect-1",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function baseCutInput() {
  return {
    orgId: "org-1",
    agentTargetId: "agent-1",
    semver: "1.0.0",
    registryRecordId: "agent-1",
    execSpecId: "spec-123",
    evalRunId: "run-1",
    promptVersions: {
      supervisor: { sourceId: "p1", content: "you are...", digest: "d1" },
    },
    modelConfigSnapshots: [
      { slot: "supervisor", content: "claude-x", digest: "m1" },
    ],
    toolConfigs: [{ sourceId: "tool-a", content: "{}", digest: "t1" }],
    policySnapshot: {
      enforcementMode: "strict",
      ruleSetVersion: "v3",
      authorityUnitGrantIds: ["grant-1"],
    },
    gitSha: "abc123",
    region: "us-east-1",
    runId: "run-abc",
  };
}

/** Wires the three GetCommand-backed lookups (execSpec, evalRun, evalSuite)
 * plus registry getResource to the "everything is valid" fixtures, and the
 * two write paths (release PutCommand, suite UpdateCommand) to success.
 * Also wires the exec spec's Project (PROJECTS_TABLE) and its owner's
 * UserOrgMembership row to resolve to the caller's own org ("org-1"), so
 * existing happy-path tests exercise the exec-spec org check without
 * having to know about it. */
function mockHappyPath(): void {
  mockGetResource.mockResolvedValue(approvedRegistryRecord());
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName === process.env.EXECUTION_SPECS_TABLE) {
      return { Item: approvedExecSpec() };
    }
    if (input.TableName === process.env.EVAL_RUNS_TABLE) {
      return { Item: completedEvalRun() };
    }
    if (input.TableName === process.env.EVAL_SUITES_TABLE) {
      return { Item: frozenSuite() };
    }
    if (input.TableName === process.env.PROJECTS_TABLE) {
      return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
    }
    if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE) {
      return membershipGet(input);
    }
    return {};
  });
  ddbMock.on(PutCommand).resolves({});
  ddbMock
    .on(UpdateCommand)
    .resolves({ Attributes: frozenSuite({ references: ["run-1"] }) });
  // The Cognito attribute is populated with a CONFLICTING org on purpose:
  // the owner-org derivation must never read it (decision 00d40a31).
  cognitoMock.on(AdminGetUserCommand).resolves({
    UserAttributes: [{ Name: "custom:organization", Value: "org-evil-mirror" }],
  });
}

beforeEach(() => {
  ddbMock.reset();
  cognitoMock.reset();
  jest.clearAllMocks();
});

describe("cutAgentRelease — authorization", () => {
  test("throws UnauthorizedError without release:cut permission", async () => {
    mockHappyPath();
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("developer"), "org-1"),
    ).rejects.toThrow(/UnauthorizedError/);
  });

  test("allows architect", async () => {
    mockHappyPath();
    const release = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );
    expect(release.releaseId).toMatch(/^[0-9a-f]{64}$/);
  });

  test("permission check happens before any DDB lookup", async () => {
    // No mocks wired at all — if the permission check were skipped or
    // deferred, the very first unmocked call would throw a jest-mock
    // "not implemented" style rejection instead of UnauthorizedError.
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("developer"), "org-1"),
    ).rejects.toThrow(/UnauthorizedError/);
    expect(mockGetResource).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });
});

describe("cutAgentRelease — registry record validation", () => {
  test("rejects when the registry record does not exist", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(null);
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/ValidationError.*registry/i);
  });

  test("rejects when the registry record is not APPROVED", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({ status: "DRAFT" }),
    );
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/ValidationError.*APPROVED/);
  });

  test("rejects (security) when the registry record belongs to a different org", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({}, { orgId: "org-OTHER" }),
    );
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow("ValidationError: registry record not found");
  });

  test("rejects (fail-closed) when the registry record's descriptor lacks an orgId entirely", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({
        customDescriptorContent: JSON.stringify({
          manifest: { name: "intake-agent" },
        }),
      }),
    );
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow("ValidationError: registry record not found");
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("no DDB write occurs when registry validation fails", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({ status: "DRAFT" }),
    );
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow();
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });
});

describe("cutAgentRelease — exec spec validation", () => {
  test("rejects when the exec spec does not exist", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE) return {};
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/ValidationError.*exec/i);
  });

  test("rejects when the exec spec is not APPROVED", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE) {
        return { Item: approvedExecSpec({ status: "DRAFT" }) };
      }
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/ValidationError.*APPROVED/);
  });

  test("rejects (security) when the exec spec's project is owned by a different org (via Project.owner -> UserOrgMembership row)", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_OTHER } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow("ValidationError: exec spec not found");
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("allows when the exec spec's project owner resolves to the caller's own org", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    const release = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );
    expect(release.releaseId).toMatch(/^[0-9a-f]{64}$/);
  });

  test("rejects (fail-closed) when the exec spec's project cannot be found", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) return {};
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow("ValidationError: exec spec not found");
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("rejects (fail-closed) when the exec spec's project owner's org cannot be resolved (no UserOrgMembership row — the Cognito attribute is NOT a fallback)", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_UNKNOWN } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    // Even a Cognito attribute matching the caller's org must NOT rescue it.
    cognitoMock.on(AdminGetUserCommand).resolves({
      UserAttributes: [
        { Name: "sub", Value: OWNER_UNKNOWN },
        { Name: "custom:organization", Value: "org-1" },
      ],
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow("ValidationError: exec spec not found");
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(cognitoMock.commandCalls(AdminGetUserCommand)).toHaveLength(0);
  });
});

describe("cutAgentRelease — exec spec tenant comes from the project's stored organization (CIT-839)", () => {
  /** Happy path, but the project row is the given one. */
  function wireProject(project: Record<string, unknown>): void {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE)
        return { Item: { id: "project-1", ...project } };
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
  }

  test("a project of org-OTHER whose owner has since moved into org-1 does not pass for a caller in org-1", async () => {
    // The owner's membership today says org-1; the project stayed in org-OTHER.
    wireProject({ owner: OWNER_IN_ORG_1, organization: "org-OTHER" });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow("ValidationError: exec spec not found");
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("a project of org-1 whose owner was removed (no membership row) still releases for a caller in org-1", async () => {
    wireProject({ owner: OWNER_UNKNOWN, organization: "org-1" });
    const release = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );
    expect(release.releaseId).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a project of org-1 whose owner moved to org-OTHER still releases for a caller in org-1", async () => {
    wireProject({ owner: OWNER_IN_ORG_OTHER, organization: "org-1" });
    const release = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );
    expect(release.releaseId).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a project with a stored organization never reads the owner's membership", async () => {
    wireProject({ owner: OWNER_IN_ORG_1, organization: "org-1" });
    await cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1");
    const membershipReads = ddbMock
      .commandCalls(GetCommand)
      .filter(
        (c) =>
          c.args[0].input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE,
      );
    expect(membershipReads).toHaveLength(0);
  });

  test("a legacy project with no organization still uses the owner's membership (refused when it names another org)", async () => {
    wireProject({ owner: OWNER_IN_ORG_OTHER });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow("ValidationError: exec spec not found");
  });

  test("an empty-string organization is treated as absent (legacy path)", async () => {
    wireProject({ owner: OWNER_IN_ORG_1, organization: "" });
    const release = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );
    expect(release.releaseId).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("cutAgentRelease — opaque not-found / cross-org errors (CIT-634)", () => {
  type Kind = "registry" | "execspec" | "evalrun";
  const KINDS: Array<{ kind: Kind; message: string }> = [
    { kind: "registry", message: "ValidationError: registry record not found" },
    { kind: "execspec", message: "ValidationError: exec spec not found" },
    { kind: "evalrun", message: "ValidationError: eval run not found" },
  ];

  /** Wires the happy path, then makes exactly one input foreign / missing. */
  function wire(
    kind: Kind,
    variant: "foreign-approved" | "foreign-draft" | "missing" | "own-draft",
  ): void {
    mockHappyPath();
    const foreign =
      variant === "foreign-approved" || variant === "foreign-draft";
    const status =
      variant === "foreign-draft" || variant === "own-draft"
        ? "DRAFT"
        : "APPROVED";
    if (kind === "registry") {
      mockGetResource.mockResolvedValue(
        variant === "missing"
          ? null
          : approvedRegistryRecord(
              { status },
              { orgId: foreign ? "org-OTHER" : "org-1" },
            ),
      );
      return;
    }
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE) {
        return kind === "execspec" && variant === "missing"
          ? {}
          : {
              Item: approvedExecSpec(kind === "execspec" ? { status } : {}),
            };
      }
      if (input.TableName === process.env.EVAL_RUNS_TABLE) {
        if (kind === "evalrun" && variant === "missing") return {};
        return {
          Item:
            kind === "evalrun"
              ? completedEvalRun({
                  orgId: foreign ? "org-OTHER" : "org-1",
                  status: status === "APPROVED" ? "COMPLETED" : "RUNNING",
                })
              : completedEvalRun(),
        };
      }
      if (input.TableName === process.env.EVAL_SUITES_TABLE) {
        return { Item: frozenSuite() };
      }
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return {
          Item: {
            id: "project-1",
            owner:
              kind === "execspec" && foreign
                ? OWNER_IN_ORG_OTHER
                : OWNER_IN_ORG_1,
          },
        };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE) {
        return membershipGet(input);
      }
      return {};
    });
  }

  async function messageFor(): Promise<string> {
    try {
      await cutAgentRelease(
        baseCutInput(),
        authContextFor("architect"),
        "org-1",
      );
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error("expected cutAgentRelease to reject");
  }

  test.each(KINDS)(
    "$kind: a foreign APPROVED row, a foreign DRAFT row and a missing row give one identical message",
    async ({ kind, message }) => {
      wire(kind, "foreign-approved");
      const foreignApproved = await messageFor();
      wire(kind, "foreign-draft");
      const foreignDraft = await messageFor();
      wire(kind, "missing");
      const missing = await messageFor();

      expect(foreignApproved).toBe(message);
      expect(foreignDraft).toBe(message);
      expect(missing).toBe(message);
    },
  );

  test.each(KINDS)(
    "$kind: the opaque message carries no status and no id",
    async ({ kind }) => {
      wire(kind, "foreign-draft");
      const msg = await messageFor();
      expect(msg).not.toMatch(
        /DRAFT|APPROVED|RUNNING|status|org|spec-123|run-1|agent-1/i,
      );
    },
  );

  test.each(KINDS)(
    "$kind: the real cause is logged server-side",
    async ({ kind }) => {
      const spy = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        wire(kind, "foreign-approved");
        await messageFor();
        expect(spy).toHaveBeenCalledWith(
          expect.stringContaining("opaque"),
          expect.objectContaining({ cause: expect.any(String) }),
        );
      } finally {
        spy.mockRestore();
      }
    },
  );

  test.each([
    {
      kind: "registry" as Kind,
      pattern: /ValidationError.*APPROVED.*status: DRAFT/,
    },
    {
      kind: "execspec" as Kind,
      pattern: /ValidationError.*APPROVED.*status: DRAFT/,
    },
    {
      kind: "evalrun" as Kind,
      pattern: /ValidationError.*COMPLETED.*status: RUNNING/,
    },
  ])(
    "$kind: an own-org row in the wrong status keeps the status message",
    async ({ kind, pattern }) => {
      wire(kind, "own-draft");
      await expect(
        cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
      ).rejects.toThrow(pattern);
    },
  );

  test("the org check runs before the status check: a foreign row is never status-checked", async () => {
    wire("registry", "foreign-draft");
    const msg = await messageFor();
    expect(msg).not.toMatch(/status/);
  });
});

describe("cutAgentRelease — eval run validation", () => {
  test("rejects when the eval run does not exist", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE) return {};
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/ValidationError.*eval run/i);
  });

  test("rejects when the eval run is not COMPLETED", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE) {
        return { Item: completedEvalRun({ status: "RUNNING" }) };
      }
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/ValidationError.*COMPLETED/);
  });

  test("rejects (security) when the eval run belongs to a different org", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE) {
        return { Item: completedEvalRun({ orgId: "org-OTHER" }) };
      }
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow("ValidationError: eval run not found");
  });

  test("rejects when the pinned suite version does not match the eval run's suiteVersion", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE) {
        return { Item: completedEvalRun({ suiteVersion: 5 }) };
      }
      if (input.TableName === process.env.EVAL_SUITES_TABLE) {
        return { Item: frozenSuite({ version: 2 }) };
      }
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/ValidationError.*suiteVersion/i);
  });

  test("rejects (security) when the eval suite belongs to a different org than the caller", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE) {
        return { Item: frozenSuite({ orgId: "org-OTHER" }) };
      }
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/SecurityError.*suite/i);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("CIT-301: rejects when the eval run targets a different agent than the release's agentTargetId", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE) {
        // agentTargetId "agent-OTHER" != baseCutInput().agentTargetId "agent-1"
        return { Item: completedEvalRun({ agentTargetId: "agent-OTHER" }) };
      }
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE)
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/ValidationError.*different agent/i);
    // No writes
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("CIT-301: rejects (two-org) when eval run belongs to same org but targets a foreign agent", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE) {
        // Same org, but agentTargetId points to a different agent record
        return {
          Item: completedEvalRun({
            agentTargetId: "agent-foreign-same-org",
          }),
        };
      }
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE)
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/different agent/i);
  });

  test("CIT-301: error message is opaque — does not leak agent ids", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE) {
        return { Item: completedEvalRun({ agentTargetId: "agent-secret" }) };
      }
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE)
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    try {
      await cutAgentRelease(
        baseCutInput(),
        authContextFor("architect"),
        "org-1",
      );
      throw new Error("should have thrown");
    } catch (err: unknown) {
      const msg = (err as Error).message;
      expect(msg).not.toContain("agent-secret");
      expect(msg).not.toContain("agent-1");
    }
  });
});

describe("cutAgentRelease — CIT-639 registry record bound to the released agent", () => {
  const MISMATCH =
    "ValidationError: registry record belongs to a different agent than the release";

  /** The release targets agent-1 (eval run and suite agree); the input
   * points at agent-B's record. */
  function cutInputForB() {
    return { ...baseCutInput(), registryRecordId: "agent-B" };
  }

  test("refuses another approved same-org agent's record and writes nothing", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({ recordId: "agent-B", name: "other-agent" }),
    );
    await expect(
      cutAgentRelease(cutInputForB(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(MISMATCH);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("the refusal names neither agent id", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({ recordId: "agent-B" }),
    );
    const err = await cutAgentRelease(
      cutInputForB(),
      authContextFor("architect"),
      "org-1",
    ).then(
      () => new Error("should have thrown"),
      (e: unknown) => e as Error,
    );
    expect(err.message).toBe(MISMATCH);
    expect(err.message).not.toContain("agent-B");
    expect(err.message).not.toContain("agent-1");
  });

  test("closes the approval bypass: an APPROVED foreign record cannot stand in for the agent's own DRAFT record", async () => {
    mockHappyPath();
    mockGetResource.mockImplementation(async (_type: string, id: string) =>
      id === "agent-B"
        ? approvedRegistryRecord({ recordId: "agent-B", status: "APPROVED" })
        : approvedRegistryRecord({ recordId: "agent-1", status: "DRAFT" }),
    );
    await expect(
      cutAgentRelease(cutInputForB(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(MISMATCH);
    // With the agent's own DRAFT record the status refusal still applies.
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/ValidationError.*APPROVED/);
  });

  test("a cross-org record with a mismatched target still gets the opaque not-found error", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord(
        { recordId: "agent-B", status: "DEPRECATED" },
        { orgId: "org-OTHER" },
      ),
    );
    const err = await cutAgentRelease(
      cutInputForB(),
      authContextFor("architect"),
      "org-1",
    ).then(
      () => new Error("should have thrown"),
      (e: unknown) => e as Error,
    );
    expect(err.name).toBe("OpaqueReleaseCutNotFoundError");
    expect(err.message).toBe("ValidationError: registry record not found");
  });

  test("a record without an orgId and a mismatched target still gets the opaque not-found error", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({
        recordId: "agent-B",
        customDescriptorContent: JSON.stringify({ manifest: {} }),
      }),
    );
    await expect(
      cutAgentRelease(cutInputForB(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow("ValidationError: registry record not found");
  });

  test("an own-org DEPRECATED record with a mismatched target gets the binding error, not the status text", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({ recordId: "agent-B", status: "DEPRECATED" }),
    );
    await expect(
      cutAgentRelease(cutInputForB(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(MISMATCH);
  });

  test("a matching record still cuts, and agentConfig.sourceId is record.recordId", async () => {
    mockHappyPath();
    const record = approvedRegistryRecord({ recordId: "agent-1" });
    mockGetResource.mockResolvedValue(record);
    const release = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );
    expect(release.agentConfig.sourceId).toBe(record.recordId);
    expect(release.agentConfig.sourceId).toBe(baseCutInput().agentTargetId);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  test("sourceId comes from the loaded record, not the input string", async () => {
    mockHappyPath();
    // The lookup key differs from the loaded record's recordId. The record
    // is the released agent's own (recordId equals agentTargetId), so the
    // binding check accepts it, and sourceId must be the record's id, not
    // the lookup key from the input.
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({ recordId: "agent-1" }),
    );
    const release = await cutAgentRelease(
      { ...baseCutInput(), registryRecordId: "agent-1-lookup-key" },
      authContextFor("architect"),
      "org-1",
    );
    expect(mockGetResource).toHaveBeenCalledWith("agent", "agent-1-lookup-key");
    expect(release.agentConfig.sourceId).toBe("agent-1");
  });
});

describe("cutAgentRelease — CIT-662 execution spec bound to the released agent's project", () => {
  const MISMATCH =
    "ValidationError: exec spec belongs to a different project than the agent";
  const UNREADABLE = "ValidationError: registry record project is not readable";

  /** The agent's descriptor names `sourceProjectId` (or omits it); the
   * exec spec (project-1) is own-org and APPROVED either way. */
  function wireAgentProject(sourceProjectId?: unknown): void {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord(
        {},
        sourceProjectId === undefined ? {} : { sourceProjectId },
      ),
    );
  }

  async function errorFor(
    input = baseCutInput(),
    org = "org-1",
  ): Promise<Error> {
    return cutAgentRelease(input, authContextFor("architect"), org).then(
      () => new Error("should have thrown"),
      (e: unknown) => e as Error,
    );
  }

  test("refuses a spec from another project of the same org and writes nothing", async () => {
    wireAgentProject("project-2");
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(MISMATCH);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("the refusal names neither project nor the spec", async () => {
    wireAgentProject("project-2");
    const err = await errorFor();
    expect(err.message).toBe(MISMATCH);
    expect(err.message).not.toMatch(/project-1|project-2|spec-123/);
  });

  test("accepts a spec whose project is the agent's project", async () => {
    wireAgentProject("project-1");
    const release = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );
    expect(release.execSpecId).toBe("spec-123");
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  test.each([
    { label: "no sourceProjectId key", value: undefined },
    { label: "sourceProjectId null", value: null },
    { label: "sourceProjectId empty string", value: "" },
  ])(
    "no-project rule: an agent with $label has no project to bind and cuts against an own-org spec",
    async ({ value }) => {
      wireAgentProject(value);
      const release = await cutAgentRelease(
        baseCutInput(),
        authContextFor("architect"),
        "org-1",
      );
      expect(release.execSpecId).toBe("spec-123");
    },
  );

  test.each([
    { label: "a number", value: 42 },
    { label: "an object", value: {} },
  ])(
    "a sourceProjectId that is $label is refused, never read as no project",
    async ({ value }) => {
      wireAgentProject(value);
      const err = await errorFor();
      expect(err.message).toBe(UNREADABLE);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    },
  );

  test("a foreign-org spec in another project still gets the opaque not-found error, the same text as a missing spec", async () => {
    wireAgentProject("project-2");
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE) {
        return { Item: approvedExecSpec() };
      }
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_OTHER } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE) {
        return membershipGet(input);
      }
      return {};
    });
    const foreign = await errorFor();
    ddbMock
      .on(GetCommand)
      .callsFake((input) =>
        input.TableName === process.env.EXECUTION_SPECS_TABLE ? {} : {},
      );
    const missing = await errorFor();
    expect(foreign.name).toBe("OpaqueReleaseCutNotFoundError");
    expect(foreign.message).toBe("ValidationError: exec spec not found");
    expect(missing.message).toBe(foreign.message);
  });

  test("a spec whose project owner's org cannot be verified is opaque, not the project error", async () => {
    wireAgentProject("project-2");
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE) {
        return { Item: approvedExecSpec() };
      }
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_UNKNOWN } };
      }
      return {};
    });
    const err = await errorFor();
    expect(err.message).toBe("ValidationError: exec spec not found");
  });

  test("a foreign-org record that names another project is opaque, not the project error", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord(
        {},
        { orgId: "org-OTHER", sourceProjectId: "project-2" },
      ),
    );
    const err = await errorFor();
    expect(err.message).toBe("ValidationError: registry record not found");
  });

  test("the project check runs before the spec status check", async () => {
    wireAgentProject("project-2");
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE) {
        return { Item: approvedExecSpec({ status: "DRAFT" }) };
      }
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE) {
        return membershipGet(input);
      }
      return {};
    });
    const err = await errorFor();
    expect(err.message).toBe(MISMATCH);
  });
});

describe("cutAgentRelease — CIT-766 eval evidence must postdate the record's last change", () => {
  const STALE_RUN =
    /ValidationError: eval run did not start after the agent record's last change/;

  function expectNothingWritten(): void {
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  }

  test("refuses a run that started before the record was last updated; no release, no freeze", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({
        updatedAt: new Date("2026-12-05T00:00:00.000Z"),
      }),
    );
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(STALE_RUN);
    expectNothingWritten();
  });

  test("the refusal tells the caller to start a new run and names no id", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({
        updatedAt: new Date("2026-12-05T00:00:00.000Z"),
      }),
    );
    const err = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    ).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/new idempotencyKey/);
    expect((err as Error).message).not.toMatch(/run-1|agent-1/);
  });

  test("cuts when the run started exactly when the record was last updated", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({
        updatedAt: new Date("2026-08-01T00:00:00.000Z"),
      }),
    );
    const release = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );
    expect(release.evalEvidence.evalRunId).toBe("run-1");
  });

  test("refuses a record that carries no updatedAt", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({ updatedAt: undefined }),
    );
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(STALE_RUN);
    expectNothingWritten();
  });

  test("refuses a run that carries no usable startedAt", async () => {
    mockHappyPath();
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun({ startedAt: "not-a-date" }) };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE)
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(STALE_RUN);
    expectNothingWritten();
  });

  test("property: a cut is accepted exactly when startedAt >= updatedAt", async () => {
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        async (updatedOffsetSec, startedOffsetSec) => {
          ddbMock.reset();
          jest.clearAllMocks();
          mockHappyPath();
          mockGetResource.mockResolvedValue(
            approvedRegistryRecord({
              updatedAt: new Date(base + updatedOffsetSec * 1000),
            }),
          );
          const startedAt = new Date(
            base + startedOffsetSec * 1000,
          ).toISOString();
          ddbMock.on(GetCommand).callsFake((input) => {
            if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
              return { Item: approvedExecSpec() };
            if (input.TableName === process.env.EVAL_RUNS_TABLE)
              return { Item: completedEvalRun({ startedAt }) };
            if (input.TableName === process.env.EVAL_SUITES_TABLE)
              return { Item: frozenSuite() };
            if (input.TableName === process.env.PROJECTS_TABLE)
              return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
            if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
              return membershipGet(input);
            return {};
          });
          const outcome = await cutAgentRelease(
            baseCutInput(),
            authContextFor("architect"),
            "org-1",
          ).then(
            () => "cut",
            () => "refused",
          );
          return (
            outcome ===
            (startedOffsetSec >= updatedOffsetSec ? "cut" : "refused")
          );
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe("cutAgentRelease — release orgId is derived from callerOrgId, not trusted from input", () => {
  test("the stored release's orgId is the caller's org even when input.orgId claims a different org", async () => {
    mockHappyPath();
    const release = await cutAgentRelease(
      { ...baseCutInput(), orgId: "org-EVIL" },
      authContextFor("architect"),
      "org-1",
    );
    expect(release.orgId).toBe("org-1");
  });
});

describe("cutAgentRelease — validation happens before hashing/storing", () => {
  test("a validation failure never calls putRelease or markEvalSuiteReferenced", async () => {
    mockHappyPath();
    mockGetResource.mockResolvedValue(
      approvedRegistryRecord({ status: "REJECTED" }),
    );
    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow();
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });
});

describe("cutAgentRelease — successful cut", () => {
  test("stores the release and freezes the eval suite by marking it referenced", async () => {
    mockHappyPath();
    const release = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );

    expect(release.orgId).toBe("org-1");
    expect(release.evalEvidence).toEqual({
      evalRunId: "run-1",
      evalSuiteId: "suite-1",
      evalSuiteVersion: 2,
    });
    expect(release.execSpecId).toBe("spec-123");
    expect(release.execSpecVersion).toBe(3);

    const putCalls = ddbMock.commandCalls(PutCommand);
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].args[0].input.TableName).toBe(
      process.env.AGENT_RELEASES_TABLE,
    );

    const updateCalls = ddbMock.commandCalls(UpdateCommand);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].args[0].input.TableName).toBe(
      process.env.EVAL_SUITES_TABLE,
    );
  });

  test("the release store write (PutCommand) happens BEFORE the suite-freeze write (UpdateCommand)", async () => {
    mockHappyPath();
    const callOrder: string[] = [];
    ddbMock.on(PutCommand).callsFake(() => {
      callOrder.push("put-release");
      return {};
    });
    ddbMock.on(UpdateCommand).callsFake(() => {
      callOrder.push("mark-referenced");
      return { Attributes: frozenSuite({ references: ["run-1"] }) };
    });

    await cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1");

    expect(callOrder).toEqual(["put-release", "mark-referenced"]);
  });

  test("cutting identical content twice is idempotent: second call does not overwrite and returns the same releaseId", async () => {
    mockHappyPath();
    const first = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );

    // Second attempt: the conditional Put now collides on the identical
    // content hash, exactly like release-store.test.ts's duplicate-content
    // scenario.
    ddbMock.on(PutCommand).rejects(
      Object.assign(new Error("The conditional request failed"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.AGENT_RELEASES_TABLE) {
        return { Item: { ...first } };
      }
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });

    const second = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );

    expect(second.releaseId).toBe(first.releaseId);
  });

  test("real retry across wall-clock time is idempotent WITHOUT mocking ConditionalCheckFailedException: two cuts of identical constituents at different createdAt produce the SAME releaseId and a single stored row", async () => {
    mockHappyPath();
    jest.useFakeTimers({ now: new Date("2026-08-07T00:00:00.000Z") });

    // A genuine simulation of DynamoDB's attribute_not_exists(releaseId)
    // conditional Put — NOT a pre-canned ConditionalCheckFailedException.
    // The releaseId key space is backed by a real in-memory map keyed on
    // the Item's own releaseId, so the SAME releaseId on a second Put
    // naturally collides, and a DIFFERENT releaseId naturally does not.
    // This is what actually exercises whether computeReleaseHash excludes
    // createdAt — a canned rejection would mask the bug instead.
    const releasesTable = new Map<string, unknown>();
    ddbMock.on(PutCommand).callsFake((input) => {
      if (input.TableName !== process.env.AGENT_RELEASES_TABLE) return {};
      const item = input.Item as { releaseId: string };
      if (releasesTable.has(item.releaseId)) {
        throw Object.assign(new Error("The conditional request failed"), {
          name: "ConditionalCheckFailedException",
        });
      }
      releasesTable.set(item.releaseId, item);
      return {};
    });
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.AGENT_RELEASES_TABLE) {
        const releaseId = (input.Key as { releaseId: string }).releaseId;
        const item = releasesTable.get(releaseId);
        return item ? { Item: item } : {};
      }
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });

    try {
      const first = await cutAgentRelease(
        baseCutInput(),
        authContextFor("architect"),
        "org-1",
      );

      // Advance the clock so a fresh createdAt is minted on the retry —
      // the real conditional Put must collide on its own because the
      // hash must depend only on the constituents, not on createdAt.
      jest.setSystemTime(new Date("2026-08-07T00:00:00.123Z"));

      const second = await cutAgentRelease(
        baseCutInput(),
        authContextFor("architect"),
        "org-1",
      );

      expect(second.releaseId).toBe(first.releaseId);
      expect(releasesTable.size).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("cutAgentRelease — ordering / partial failure (store succeeds, freeze fails)", () => {
  /**
   * If putRelease succeeds but markEvalSuiteReferenced then throws, the
   * release row now durably exists while its evalEvidence's suite is still
   * mutable (not yet frozen-by-reference) — the exact guarantee the release
   * exists to make. We deliberately do NOT swallow this: the error must
   * propagate to the caller (observable, e.g. surfaced to an on-call
   * dashboard or a retry queue) rather than returning a release object that
   * looks successful. See the ordering comment in release-resolver.ts for
   * the full fail-safe-ordering rationale (store-then-freeze, never the
   * reverse, because an over-frozen suite is harmless but a release with
   * mutable evidence is not).
   */
  test("propagates the markEvalSuiteReferenced failure rather than swallowing it", async () => {
    mockHappyPath();
    ddbMock
      .on(UpdateCommand)
      .rejects(new Error("ProvisionedThroughputExceeded"));

    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/ProvisionedThroughputExceeded/);

    // The release WAS durably stored — this is the fail-safe half of the
    // ordering choice: an already-put release row is not itself harmful,
    // only its as-yet-unfrozen evidence is a residual risk (surfaced above
    // by not swallowing the error).
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  test("retrying the identical cut after a freeze failure is safe: the store half is idempotent and the freeze half is re-attempted", async () => {
    mockHappyPath();
    ddbMock.on(UpdateCommand).rejectsOnce(new Error("transient failure"));

    await expect(
      cutAgentRelease(baseCutInput(), authContextFor("architect"), "org-1"),
    ).rejects.toThrow(/transient failure/);

    // Retry: PutCommand will now hit the conditional-check-failed path
    // (content already stored) and UpdateCommand succeeds this time.
    ddbMock.on(PutCommand).rejects(
      Object.assign(new Error("The conditional request failed"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.AGENT_RELEASES_TABLE) {
        // releaseId is content-derived and deterministic across retries
        // with identical input — recomputed by the resolver itself, so we
        // just need SOME stored row to be returned; the resolver supplies
        // the actual releaseId it computed when it calls getRelease.
        return {};
      }
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });
    ddbMock
      .on(UpdateCommand)
      .resolves({ Attributes: frozenSuite({ references: ["run-1"] }) });

    // getRelease on the conditional-check-failed path needs the exact
    // stored item back; re-wire GetCommand for AGENT_RELEASES_TABLE once we
    // know what the first attempt would have stored (same input -> same
    // hash), by capturing the Put item from the first PutCommand call.
    const firstPutItem =
      ddbMock.commandCalls(PutCommand)[0]?.args[0].input.Item;
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === process.env.AGENT_RELEASES_TABLE) {
        return { Item: firstPutItem };
      }
      if (input.TableName === process.env.EXECUTION_SPECS_TABLE)
        return { Item: approvedExecSpec() };
      if (input.TableName === process.env.EVAL_RUNS_TABLE)
        return { Item: completedEvalRun() };
      if (input.TableName === process.env.EVAL_SUITES_TABLE)
        return { Item: frozenSuite() };
      if (input.TableName === process.env.PROJECTS_TABLE) {
        return { Item: { id: "project-1", owner: OWNER_IN_ORG_1 } };
      }
      if (input.TableName === process.env.USER_ORG_MEMBERSHIP_TABLE)
        return membershipGet(input);
      return {};
    });

    const retried = await cutAgentRelease(
      baseCutInput(),
      authContextFor("architect"),
      "org-1",
    );
    expect(retried.releaseId).toBe(
      (firstPutItem as { releaseId: string }).releaseId,
    );
  });
});

describe("validateReleaseGate — deferred seam", () => {
  test("exists as a no-op stub, not wired into cutAgentRelease", () => {
    expect(typeof validateReleaseGate).toBe("function");
    expect(validateReleaseGate()).toBeUndefined();
  });
});

describe("handler — AppSync dispatch", () => {
  test("cutAgentRelease field extracts orgId from the identity claim and delegates to cutAgentRelease", async () => {
    mockHappyPath();
    const result = await handler({
      info: { fieldName: "cutAgentRelease" },
      identity: {
        sub: "architect-1",
        "cognito:groups": ["architect"],
        claims: { "custom:organization": "org-1" },
      },
      arguments: { input: baseCutInput() } as never,
    } as never);
    expect((result as { releaseId: string }).releaseId).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  test("rejects when the caller's organization cannot be determined", async () => {
    mockHappyPath();
    // mockHappyPath wires Cognito AdminGetUser to resolve org-1 (for the
    // exec-spec org check's happy path) — override it here so the
    // identity-claim-less caller genuinely cannot resolve an org via
    // either extractOrgFromEvent's claim or Cognito-fallback path.
    cognitoMock.on(AdminGetUserCommand).resolves({ UserAttributes: [] });
    await expect(
      handler({
        info: { fieldName: "cutAgentRelease" },
        identity: { sub: "architect-1", "cognito:groups": ["architect"] },
        arguments: { input: baseCutInput() } as never,
      } as never),
    ).rejects.toThrow(/ValidationError.*organization/i);
  });

  test("throws for an unsupported field name", async () => {
    await expect(
      handler({
        info: { fieldName: "deleteAgentRelease" },
        identity: {},
        arguments: {} as never,
      } as never),
    ).rejects.toThrow(/Unsupported field/);
  });
});
