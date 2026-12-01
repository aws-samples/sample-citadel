/**
 * Unit tests for intake-orchestration-resolver — the IAM-only AppSync router
 * behind the 4 intake post-fabrication mutations. The resolver is a thin
 * boundary: identity guard, input validation, server-side org/project
 * derivation, then delegation to the existing resolver cores (which are
 * mocked here — their own behavior is covered by their own suites).
 */
import {
  DynamoDBDocumentClient,
  DeleteCommand,
  GetCommand,
  QueryCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { mockClient } from "aws-sdk-client-mock";

jest.mock("../agent-config-resolver", () => ({
  activateProjectAgents: jest.fn(),
  findProjectAgentRecords: jest.fn(),
}));
jest.mock("../registry-agent-record-resolver", () => ({
  createApp: jest.fn(),
  ensureAppAgentBindings: jest.fn(),
  findAppBySourceProjectId: jest.fn(),
}));
jest.mock("../workflow-resolver", () => ({
  createWorkflow: jest.fn(),
  publishWorkflow: jest.fn(),
  importBlueprint: jest.fn(),
}));
// Governance-ledger audit row (scope 'intake-privileged-mutation'): mocked so
// the call-site contract is asserted without a DynamoDB round trip.
const mockWriteAuditRow = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: (...args: unknown[]) => mockWriteAuditRow(...args),
}));
jest.mock("../ensure-agent-config-rows", () => ({
  // Real extractor (pure) + mocked healer so wiring order is observable.
  extractAgentIdsFromDefinition: jest.requireActual(
    "../ensure-agent-config-rows",
  ).extractAgentIdsFromDefinition,
  ensureAgentConfigRows: jest.fn(),
}));

import {
  activateProjectAgents,
  findProjectAgentRecords,
} from "../agent-config-resolver";
import {
  createApp,
  ensureAppAgentBindings,
  findAppBySourceProjectId,
} from "../registry-agent-record-resolver";
import {
  createWorkflow,
  publishWorkflow,
  importBlueprint,
} from "../workflow-resolver";
import { ensureAgentConfigRows } from "../ensure-agent-config-rows";
import { LedgerWriteError } from "../../utils/governance-ledger-writer";
import { handler } from "../intake-orchestration-resolver";

const ddbMock = mockClient(DynamoDBDocumentClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);

const activateMock = activateProjectAgents as jest.MockedFunction<
  typeof activateProjectAgents
>;
const findProjectAgentRecordsMock =
  findProjectAgentRecords as jest.MockedFunction<
    typeof findProjectAgentRecords
  >;
const createAppMock = createApp as jest.MockedFunction<typeof createApp>;
const findAppBySourceProjectIdMock =
  findAppBySourceProjectId as jest.MockedFunction<
    typeof findAppBySourceProjectId
  >;
const ensureAppAgentBindingsMock =
  ensureAppAgentBindings as jest.MockedFunction<typeof ensureAppAgentBindings>;
const createWorkflowMock = createWorkflow as jest.MockedFunction<
  typeof createWorkflow
>;
const publishWorkflowMock = publishWorkflow as jest.MockedFunction<
  typeof publishWorkflow
>;
const importBlueprintMock = importBlueprint as jest.MockedFunction<
  typeof importBlueprint
>;
const ensureAgentConfigRowsMock = ensureAgentConfigRows as jest.MockedFunction<
  typeof ensureAgentConfigRows
>;

type HandlerEvent = Parameters<typeof handler>[0];

const IAM_IDENTITY = {
  accountId: "123456789012",
  userArn: "arn:aws:sts::123456789012:assumed-role/intake-runtime-role/session",
  username: "AROAEXAMPLE:session",
  sourceIp: ["10.0.0.1"],
};

const COGNITO_IDENTITY = {
  sub: "user-123",
  claims: { sub: "user-123", "custom:organization": "org-evil" },
};

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  identity: unknown = IAM_IDENTITY,
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity,
  } as unknown as HandlerEvent;
}

const invoke = handler as (event: HandlerEvent) => Promise<unknown>;

const SESSION_ID = "sess-1111";
const PROJECT_ID = "proj-2222";
const ORG_ID = "org-1";
// UUID-shaped: `Project.owner` is the creator's Cognito sub (getUserId →
// identity.sub), which is the UserOrgMembership partition key.
const OWNER_SUB = "3f2a1b7c-9d4e-4f61-8a2b-0c5d6e7f8a9b";
const MEMBERSHIP_TABLE = "citadel-user-org-membership-test";

/** Wire the owner's UserOrgMembership row (the authoritative user↔org link). */
function mockOwnerMembership(row: Record<string, unknown> | null): void {
  ddbMock
    .on(GetCommand, { TableName: MEMBERSHIP_TABLE, Key: { sub: OWNER_SUB } })
    .resolves({ Item: row ?? undefined });
}

/** Wire the conversations scan → projectId and projects get → org/name. */
function mockSessionLinkage(opts?: {
  conversationItems?: Record<string, unknown>[];
  project?: Record<string, unknown> | null;
}): void {
  ddbMock
    .on(ScanCommand, { TableName: "citadel-conversations-test" })
    .resolves({
      Items: opts?.conversationItems ?? [{ projectId: PROJECT_ID }],
    });
  const project =
    opts?.project === undefined
      ? {
          id: PROJECT_ID,
          name: "Alpha Project",
          organization: ORG_ID,
          owner: OWNER_SUB,
        }
      : opts.project;
  ddbMock
    .on(GetCommand, { TableName: "citadel-projects-test" })
    .resolves({ Item: project ?? undefined });
}

describe("intake-orchestration-resolver", () => {
  beforeAll(() => {
    process.env.PROJECTS_TABLE = "citadel-projects-test";
    process.env.CONVERSATIONS_TABLE = "citadel-conversations-test";
    process.env.APPS_TABLE = "citadel-apps-test";
    process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
    process.env.USER_POOL_ID = "us-west-2_testpool";
    process.env.USER_ORG_MEMBERSHIP_TABLE = MEMBERSHIP_TABLE;
  });

  afterAll(() => {
    delete process.env.USER_ORG_MEMBERSHIP_TABLE;
    delete process.env.PROJECTS_TABLE;
    delete process.env.CONVERSATIONS_TABLE;
    delete process.env.APPS_TABLE;
    delete process.env.WORKFLOWS_TABLE;
    delete process.env.USER_POOL_ID;
  });

  beforeEach(() => {
    ddbMock.reset();
    cognitoMock.reset();
    // No stray fallback lookups succeed unless a test wires them explicitly.
    cognitoMock.on(AdminGetUserCommand).resolves({ UserAttributes: [] });
    jest.clearAllMocks();
    mockWriteAuditRow.mockReset();
    mockWriteAuditRow.mockResolvedValue("finding-1");
    // Healing is a no-op unless a test asserts on it explicitly.
    ensureAgentConfigRowsMock.mockResolvedValue({
      ensured: [],
      existing: [],
      failed: [],
    });
    // Idempotency guard: no pre-existing session app unless a test wires one.
    findAppBySourceProjectIdMock.mockResolvedValue(null);
    // No session agents / no binding activity unless a test wires them.
    findProjectAgentRecordsMock.mockResolvedValue([]);
    ensureAppAgentBindingsMock.mockResolvedValue({
      bound: [],
      alreadyBound: [],
      failed: [],
      finalApp: null,
    });
  });

  // ─── identity guard (defence-in-depth on top of @aws_iam) ────────────

  describe("IAM identity guard", () => {
    const fields = [
      "intakeActivateProjectAgents",
      "intakeCreateApp",
      "intakeCreateBlueprint",
      "intakeImportBlueprintToApp",
    ];

    test.each(fields)(
      "rejects a Cognito-shaped identity on %s",
      async (field) => {
        await expect(
          invoke(makeEvent(field, { sessionId: SESSION_ID }, COGNITO_IDENTITY)),
        ).rejects.toThrow(/IAM-only/);
      },
    );

    test("rejects a null identity", async () => {
      await expect(
        invoke(
          makeEvent(
            "intakeActivateProjectAgents",
            { sessionId: SESSION_ID },
            null,
          ),
        ),
      ).rejects.toThrow(/IAM-only/);
    });
  });

  test("throws on unknown field", async () => {
    await expect(invoke(makeEvent("somethingElse", {}))).rejects.toThrow(
      /Unknown field/,
    );
  });

  // ─── intakeActivateProjectAgents (R1 matching) ───────────────────────

  describe("intakeActivateProjectAgents", () => {
    test("throws a validation error when sessionId is missing", async () => {
      await expect(
        invoke(makeEvent("intakeActivateProjectAgents", {})),
      ).rejects.toThrow(/sessionId/);
    });

    test("activates by sessionId (the fabricator sourceProjectId key) and tags matchedBy sessionId", async () => {
      mockSessionLinkage();
      activateMock.mockResolvedValueOnce({
        activated: ["agent-a"],
        failed: [],
        alreadyActive: ["agent-b"],
      });

      const result = await invoke(
        makeEvent("intakeActivateProjectAgents", { sessionId: SESSION_ID }),
      );

      expect(activateMock).toHaveBeenCalledTimes(1);
      expect(activateMock).toHaveBeenCalledWith(SESSION_ID, ORG_ID);
      expect(result).toEqual({
        activated: ["agent-a"],
        failed: [],
        alreadyActive: ["agent-b"],
        matchedBy: "sessionId",
      });
    });

    test("falls back to the conversations-linked projectId when sessionId matches zero agents", async () => {
      mockSessionLinkage();
      activateMock
        .mockResolvedValueOnce({ activated: [], failed: [], alreadyActive: [] })
        .mockResolvedValueOnce({
          activated: ["agent-a"],
          failed: [],
          alreadyActive: [],
        });

      const result = await invoke(
        makeEvent("intakeActivateProjectAgents", { sessionId: SESSION_ID }),
      );

      expect(activateMock).toHaveBeenNthCalledWith(1, SESSION_ID, ORG_ID);
      expect(activateMock).toHaveBeenNthCalledWith(2, PROJECT_ID, ORG_ID);
      expect(result).toEqual({
        activated: ["agent-a"],
        failed: [],
        alreadyActive: [],
        matchedBy: "projectId",
      });
    });

    test("surfaces zero-activated explicitly with matchedBy null when both keys match nothing", async () => {
      mockSessionLinkage();
      activateMock.mockResolvedValue({
        activated: [],
        failed: [],
        alreadyActive: [],
      });

      const result = await invoke(
        makeEvent("intakeActivateProjectAgents", { sessionId: SESSION_ID }),
      );

      expect(activateMock).toHaveBeenCalledTimes(2);
      expect(result).toEqual({
        activated: [],
        failed: [],
        alreadyActive: [],
        matchedBy: null,
      });
    });

    test("does not retry when no conversation row links a distinct projectId", async () => {
      // No conversation rows → linked projectId falls back to the sessionId
      // itself, so a second activation attempt would be identical: skip it.
      mockSessionLinkage({ conversationItems: [] });
      activateMock.mockResolvedValueOnce({
        activated: [],
        failed: [],
        alreadyActive: [],
      });

      const result = await invoke(
        makeEvent("intakeActivateProjectAgents", { sessionId: SESSION_ID }),
      );

      expect(activateMock).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ matchedBy: null });
    });

    test("finds the linked conversation row beyond the first Scan page", async () => {
      // Dev-observed latent bug: Scan's Limit caps items EVALUATED (pre-
      // filter), so with >Limit rows in the table the single-page lookup
      // usually returned zero matches. The lookup must follow
      // LastEvaluatedKey until the linked row is found.
      const lastKey = {
        projectId: "other-proj",
        timestamp: "2026-01-01T00:00:00Z",
      };
      ddbMock
        .on(ScanCommand, { TableName: "citadel-conversations-test" })
        .resolvesOnce({ Items: [], LastEvaluatedKey: lastKey })
        .resolvesOnce({ Items: [{ projectId: PROJECT_ID }] });
      ddbMock.on(GetCommand, { TableName: "citadel-projects-test" }).resolves({
        Item: { id: PROJECT_ID, name: "Alpha", organization: ORG_ID },
      });
      activateMock
        .mockResolvedValueOnce({ activated: [], failed: [], alreadyActive: [] })
        .mockResolvedValueOnce({
          activated: ["agent-a"],
          failed: [],
          alreadyActive: [],
        });

      const result = await invoke(
        makeEvent("intakeActivateProjectAgents", { sessionId: SESSION_ID }),
      );

      // Pagination proof: the second page request continues from the first
      // page's LastEvaluatedKey rather than restarting or stopping.
      const scanCalls = ddbMock.commandCalls(ScanCommand);
      expect(scanCalls).toHaveLength(2);
      expect(scanCalls[0].args[0].input.ExclusiveStartKey).toBeUndefined();
      expect(scanCalls[1].args[0].input.ExclusiveStartKey).toEqual(lastKey);
      // The row found on page 2 drives the projectId fallback activation.
      expect(activateMock).toHaveBeenNthCalledWith(2, PROJECT_ID, ORG_ID);
      expect(result).toMatchObject({ matchedBy: "projectId" });
    });

    // ── CIT-293 (H15): org-scoping on agent activation ────────────────

    test("passes the session-derived orgId to activateProjectAgents (happy path)", async () => {
      // CIT-293: the session org is now resolved server-side and threaded
      // to activateProjectAgents so only the caller's own agents are
      // activated.
      mockSessionLinkage();
      activateMock.mockResolvedValueOnce({
        activated: ["agent-a"],
        failed: [],
        alreadyActive: [],
      });

      const result = await invoke(
        makeEvent("intakeActivateProjectAgents", { sessionId: SESSION_ID }),
      );

      // The orgId is the SECOND argument to activateProjectAgents.
      expect(activateMock).toHaveBeenCalledWith(SESSION_ID, ORG_ID);
      expect(result).toMatchObject({ matchedBy: "sessionId" });
    });

    test("refuses activation when the session org is unknown (fail-closed, CIT-293)", async () => {
      // An org-less project with no owner membership must fail closed — no
      // cross-tenant agent activation can happen when the org is unknown.
      mockSessionLinkage({
        project: { id: PROJECT_ID, name: "Alpha" },
      });

      await expect(
        invoke(
          makeEvent("intakeActivateProjectAgents", { sessionId: SESSION_ID }),
        ),
      ).rejects.toThrow(/organisation could not be determined/i);

      // activateProjectAgents must never be called without an org.
      expect(activateMock).not.toHaveBeenCalled();
    });

    test("two-org negative: agents of org-B under a reused projectId are not activated (CIT-293)", async () => {
      // If org-B fabricated agents against the same sourceProjectId
      // (conceivable when projectIds are session-derived and collide),
      // org-A's activation must not see or activate org-B's agents.
      // The mock is wired so activateProjectAgents receives the org-scoping
      // arg, and the test asserts it. The actual filtering is in
      // findProjectAgentRecords — tested at the unit level separately.
      mockSessionLinkage({
        project: {
          id: PROJECT_ID,
          name: "Alpha",
          organization: "org-A",
          owner: OWNER_SUB,
        },
      });
      activateMock.mockResolvedValueOnce({
        activated: ["agent-orgA"],
        failed: [],
        alreadyActive: [],
      });

      const result = await invoke(
        makeEvent("intakeActivateProjectAgents", { sessionId: SESSION_ID }),
      );

      // org-A is the only org passed — the downstream filter excludes org-B agents.
      expect(activateMock).toHaveBeenCalledWith(SESSION_ID, "org-A");
      expect(result).toMatchObject({
        activated: ["agent-orgA"],
        matchedBy: "sessionId",
      });
    });
  });

  // ─── intakeCreateApp ─────────────────────────────────────────────────

  describe("intakeCreateApp", () => {
    test("derives orgId server-side and stamps sourceProjectId with the sessionId", async () => {
      mockSessionLinkage();
      createAppMock.mockResolvedValueOnce({
        appId: "rec123456789",
        name: "My App",
      });

      const result = await invoke(
        makeEvent("intakeCreateApp", {
          sessionId: SESSION_ID,
          name: "My App",
          description: "Desc",
          // A hostile caller cannot smuggle scoping fields:
          orgId: "org-evil",
          sourceProjectId: "proj-evil",
        }),
      );

      expect(createAppMock).toHaveBeenCalledWith(
        {
          orgId: ORG_ID,
          name: "My App",
          description: "Desc",
          sourceProjectId: SESSION_ID,
        },
        IAM_IDENTITY.userArn,
      );
      expect(result).toEqual({ appId: "rec123456789", name: "My App" });
    });

    test("falls back to the project owner's UserOrgMembership row when the project row is org-less (decision 00d40a31)", async () => {
      // Dev-observed root cause: project-resolver writes
      // `organization: userOrganization || undefined`, so users without the
      // custom:organization claim create org-less projects. Self-healing:
      // resolve the org the owner belongs to from the AUTHORITATIVE
      // membership table (GetItem by sub, ConsistentRead) — never from the
      // Cognito attribute, even when it is populated with something else.
      mockSessionLinkage({
        project: { id: PROJECT_ID, name: "Alpha", owner: OWNER_SUB },
      });
      mockOwnerMembership({ sub: OWNER_SUB, orgName: "org-owner" });
      cognitoMock.on(AdminGetUserCommand).resolves({
        UserAttributes: [
          { Name: "custom:organization", Value: "org-evil-mirror" },
        ],
      });
      createAppMock.mockResolvedValueOnce({ appId: "rec123456789" });

      await invoke(
        makeEvent("intakeCreateApp", { sessionId: SESSION_ID, name: "My App" }),
      );

      const membershipReads = ddbMock
        .commandCalls(GetCommand)
        .filter((c) => c.args[0].input.TableName === MEMBERSHIP_TABLE);
      expect(membershipReads).toHaveLength(1);
      expect(membershipReads[0].args[0].input).toEqual({
        TableName: MEMBERSHIP_TABLE,
        Key: { sub: OWNER_SUB },
        ConsistentRead: true,
      });
      expect(cognitoMock.commandCalls(AdminGetUserCommand)).toHaveLength(0);
      expect(createAppMock).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: "org-owner" }),
        expect.any(String),
      );
    });

    test("throws OrgUnresolvedError when the owner has no membership row (fail-closed, no 'default' sentinel)", async () => {
      mockSessionLinkage({
        project: { id: PROJECT_ID, name: "Alpha", owner: OWNER_SUB },
      });
      mockOwnerMembership(null);
      cognitoMock.on(AdminGetUserCommand).resolves({
        UserAttributes: [
          { Name: "custom:organization", Value: "org-evil-mirror" },
        ],
      });

      await expect(
        invoke(
          makeEvent("intakeCreateApp", {
            sessionId: SESSION_ID,
            name: "My App",
          }),
        ),
      ).rejects.toThrow(/organisation could not be determined/i);

      expect(cognitoMock.commandCalls(AdminGetUserCommand)).toHaveLength(0);
    });

    test("throws OrgUnresolvedError when the project row has no owner and no org", async () => {
      mockSessionLinkage({ project: { id: PROJECT_ID, name: "Alpha" } });

      await expect(
        invoke(
          makeEvent("intakeCreateApp", {
            sessionId: SESSION_ID,
            name: "My App",
          }),
        ),
      ).rejects.toThrow(/organisation could not be determined/i);

      expect(
        ddbMock
          .commandCalls(GetCommand)
          .filter((c) => c.args[0].input.TableName === MEMBERSHIP_TABLE),
      ).toHaveLength(0);
      expect(cognitoMock.commandCalls(AdminGetUserCommand)).toHaveLength(0);
    });

    test("makes no owner lookup when the project row already carries an organization", async () => {
      mockSessionLinkage();
      createAppMock.mockResolvedValueOnce({ appId: "rec123456789" });

      await invoke(
        makeEvent("intakeCreateApp", { sessionId: SESSION_ID, name: "My App" }),
      );

      expect(
        ddbMock
          .commandCalls(GetCommand)
          .filter((c) => c.args[0].input.TableName === MEMBERSHIP_TABLE),
      ).toHaveLength(0);
      expect(cognitoMock.commandCalls(AdminGetUserCommand)).toHaveLength(0);
      expect(createAppMock).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: ORG_ID }),
        expect.any(String),
      );
    });

    test("throws OrgUnresolvedError when the membership-table read itself fails", async () => {
      mockSessionLinkage({
        project: { id: PROJECT_ID, name: "Alpha", owner: OWNER_SUB },
      });
      ddbMock
        .on(GetCommand, {
          TableName: MEMBERSHIP_TABLE,
          Key: { sub: OWNER_SUB },
        })
        .rejects(new Error("ProvisionedThroughputExceededException"));

      await expect(
        invoke(
          makeEvent("intakeCreateApp", {
            sessionId: SESSION_ID,
            name: "My App",
          }),
        ),
      ).rejects.toThrow(/organisation could not be determined/i);
    });

    test("throws a validation error when name is missing", async () => {
      await expect(
        invoke(makeEvent("intakeCreateApp", { sessionId: SESSION_ID })),
      ).rejects.toThrow(/name/);
      expect(createAppMock).not.toHaveBeenCalled();
    });

    test("neutralises HTML markup in the client-supplied name", async () => {
      mockSessionLinkage();
      createAppMock.mockResolvedValueOnce({ appId: "rec123456789" });

      await invoke(
        makeEvent("intakeCreateApp", {
          sessionId: SESSION_ID,
          name: "  <b>App</b>  ",
        }),
      );

      expect(createAppMock).toHaveBeenCalledWith(
        expect.objectContaining({ name: "&lt;b&gt;App&lt;/b&gt;" }),
        expect.any(String),
      );
    });

    // ── idempotency guard (triplicate-create fix) ──────────────────────

    test("returns the existing session app without creating when one already exists", async () => {
      // Live incident: the client timed out at 30s while the Lambda kept
      // running; a user-consented retry then created a duplicate app (three
      // apps from one consent). The guard: look the session's app up by the
      // server-stamped sourceProjectId BEFORE creating.
      mockSessionLinkage();
      const existing = {
        appId: "rec-existing1",
        name: "My App",
        status: "DRAFT",
        agentBindings: [{ agentId: "agt000000001" }],
      };
      findAppBySourceProjectIdMock.mockResolvedValueOnce(existing);

      const result = await invoke(
        makeEvent("intakeCreateApp", { sessionId: SESSION_ID, name: "My App" }),
      );

      expect(findAppBySourceProjectIdMock).toHaveBeenCalledWith(
        SESSION_ID,
        ORG_ID,
      );
      expect(createAppMock).not.toHaveBeenCalled();
      expect(result).toBe(existing);
    });

    test("creates the app when no existing app matches the session (lookup runs first)", async () => {
      mockSessionLinkage();
      createAppMock.mockResolvedValueOnce({ appId: "rec123456789" });

      await invoke(
        makeEvent("intakeCreateApp", { sessionId: SESSION_ID, name: "My App" }),
      );

      expect(findAppBySourceProjectIdMock).toHaveBeenCalledWith(
        SESSION_ID,
        ORG_ID,
      );
      expect(createAppMock).toHaveBeenCalledTimes(1);
      // The guard must run BEFORE the create so a retry can never race past it.
      expect(
        findAppBySourceProjectIdMock.mock.invocationCallOrder[0],
      ).toBeLessThan(createAppMock.mock.invocationCallOrder[0]);
    });

    // ── no inline session-agent binding (latency fix) ──────────────────

    test("does not bind session agents inline — import-time binding is the binding point", async () => {
      // Live incident: the app persisted ~1.2s in, then the inline binding
      // pass burned the remaining ~28s of the Lambda's 30s budget. Binding
      // now happens exclusively at blueprint import (ensureBindingsForDefinition),
      // so createApp must return the create-time projection in seconds with
      // ZERO registry list-scans.
      mockSessionLinkage();
      const created = {
        appId: "rec123456789",
        name: "My App",
        agentBindings: [],
      };
      createAppMock.mockResolvedValueOnce(created);

      const result = await invoke(
        makeEvent("intakeCreateApp", { sessionId: SESSION_ID, name: "My App" }),
      );

      expect(findProjectAgentRecordsMock).not.toHaveBeenCalled();
      expect(ensureAppAgentBindingsMock).not.toHaveBeenCalled();
      expect(result).toBe(created);
    });
  });

  // ─── intakeCreateBlueprint (AWSJSON §7 normalization) ────────────────

  describe("intakeCreateBlueprint", () => {
    const DEFINITION_OBJ = {
      version: "1.0.0",
      nodes: [
        {
          id: "rec1",
          agentId: "rec1",
          position: { x: 100, y: 200 },
          configuration: {},
        },
      ],
      edges: [],
    };

    function mockHappyCreate(): void {
      createWorkflowMock.mockResolvedValueOnce({
        workflowId: "wf-1",
        status: "DRAFT",
      });
      publishWorkflowMock.mockResolvedValueOnce({
        workflowId: "wf-1",
        status: "PUBLISHED",
      });
      // Draft-reuse query returns no existing draft (happy path: fresh create)
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({ Items: [] });
    }

    test("normalizes an object-shaped definition to a JSON string exactly once", async () => {
      mockSessionLinkage();
      mockHappyCreate();

      await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: DEFINITION_OBJ,
        }),
      );

      const input = createWorkflowMock.mock.calls[0][0];
      expect(typeof input.definition).toBe("string");
      expect(JSON.parse(input.definition as string)).toEqual(DEFINITION_OBJ);
      expect(input.isBlueprint).toBe(true);
      expect(input.orgId).toBe(ORG_ID);
    });

    test("passes a string-shaped definition through unchanged (no double-encoding)", async () => {
      mockSessionLinkage();
      mockHappyCreate();
      const asString = JSON.stringify(DEFINITION_OBJ);

      await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: asString,
        }),
      );

      const input = createWorkflowMock.mock.calls[0][0];
      expect(input.definition).toBe(asString);
    });

    test("returns PUBLISHED with blueprintId and nodeCount on success", async () => {
      mockSessionLinkage();
      mockHappyCreate();

      const result = await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: DEFINITION_OBJ,
        }),
      );

      expect(publishWorkflowMock).toHaveBeenCalledWith(
        "wf-1",
        IAM_IDENTITY.userArn,
        expect.anything(),
      );
      expect(result).toEqual({
        ok: true,
        blueprintId: "wf-1",
        status: "PUBLISHED",
        nodeCount: 1,
        missing: [],
        errors: [],
      });
    });

    test("maps a missing-agent publish failure to VALIDATION_FAILED after rolling back the draft row", async () => {
      mockSessionLinkage();
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({ Items: [] });
      createWorkflowMock.mockResolvedValueOnce({
        workflowId: "wf-1",
        status: "DRAFT",
      });
      publishWorkflowMock.mockRejectedValueOnce(
        new Error(
          "Validation failed: workflow references agents that do not exist: node 'n1' -> agentId 'rec1'; node 'n2' -> agentId 'rec2'. " +
            "Map each node to an existing agent before publishing; the workflow remains DRAFT.",
        ),
      );
      ddbMock.on(DeleteCommand).resolves({});

      const result = await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: DEFINITION_OBJ,
        }),
      );

      // CIT-281: row is rolled back, blueprintId is null, status is VALIDATION_FAILED
      expect(result).toMatchObject({
        ok: false,
        blueprintId: null,
        status: "VALIDATION_FAILED",
        missing: ["rec1", "rec2"],
      });
      // The draft row was deleted
      expect(ddbMock.commandCalls(DeleteCommand).length).toBeGreaterThanOrEqual(
        1,
      );
    });

    test("maps a definition validation failure to VALIDATION_FAILED with errors", async () => {
      mockSessionLinkage();
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({ Items: [] });
      createWorkflowMock.mockRejectedValueOnce(
        new Error(
          "Invalid workflow definition: definition.nodes must be an array",
        ),
      );

      const result = await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: { nodes: "nope" },
        }),
      );

      expect(publishWorkflowMock).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        ok: false,
        blueprintId: null,
        status: "VALIDATION_FAILED",
        errors: [
          "Invalid workflow definition: definition.nodes must be an array",
        ],
      });
    });

    test("throws a validation error when definition is absent", async () => {
      await expect(
        invoke(
          makeEvent("intakeCreateBlueprint", {
            sessionId: SESSION_ID,
            name: "BP",
          }),
        ),
      ).rejects.toThrow(/definition/);
      expect(createWorkflowMock).not.toHaveBeenCalled();
    });

    test("materializes agent-config rows for the definition agents BEFORE publishing", async () => {
      // Bug B (dual-store gap): fabricated agents exist only in the registry,
      // so publishWorkflow's verifyAgentsExist gate fails without healing.
      mockSessionLinkage();
      mockHappyCreate();
      // Reset the query mock since mockHappyCreate already set it
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({ Items: [] });

      await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: DEFINITION_OBJ,
        }),
      );

      expect(ensureAgentConfigRowsMock).toHaveBeenCalledWith(["rec1"]);
      // Healing must happen strictly before the publish gate reads the table.
      expect(
        ensureAgentConfigRowsMock.mock.invocationCallOrder[0],
      ).toBeLessThan(publishWorkflowMock.mock.invocationCallOrder[0]);
    });

    test("publishes even when healing reports failures (gate stays the authority)", async () => {
      mockSessionLinkage();
      mockHappyCreate();
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({ Items: [] });
      ensureAgentConfigRowsMock.mockResolvedValueOnce({
        ensured: [],
        existing: [],
        failed: ["rec1"],
      });

      const result = await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: DEFINITION_OBJ,
        }),
      );

      expect(publishWorkflowMock).toHaveBeenCalled();
      expect(result).toMatchObject({ ok: true, status: "PUBLISHED" });
    });

    // ── org reconciliation (IAM caller → session-derived org) ──────────

    test("throws OrgUnresolvedError when session org is unresolvable (fail-closed, no 'default' sentinel)", async () => {
      // IAM callers have no Cognito org claim; resolveOrgId now throws
      // OrgUnresolvedError when the project row is org-less and the owner
      // has no membership row (fail-closed instead of stamping 'default').
      mockSessionLinkage({ project: { id: PROJECT_ID, name: "Alpha" } });
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({ Items: [] });

      await expect(
        invoke(
          makeEvent("intakeCreateBlueprint", {
            sessionId: SESSION_ID,
            name: "BP",
            definition: DEFINITION_OBJ,
          }),
        ),
      ).rejects.toThrow(/organisation could not be determined/i);
    });

    test("throws CrossOrgAccessError when the created row orgId mismatches the session org", async () => {
      mockSessionLinkage();
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({ Items: [] });
      // createWorkflow returns a row whose orgId doesn't match the session's
      // resolved org (ORG_ID) — should never happen in practice, but the
      // guard catches it defensively.
      createWorkflowMock.mockResolvedValueOnce({
        workflowId: "wf-1",
        orgId: "org-rogue",
        status: "DRAFT",
      });

      await expect(
        invoke(
          makeEvent("intakeCreateBlueprint", {
            sessionId: SESSION_ID,
            name: "BP",
            definition: DEFINITION_OBJ,
          }),
        ),
      ).rejects.toThrow(/Access denied/);
      expect(publishWorkflowMock).not.toHaveBeenCalled();
    });

    test("passes the server-derived org claim in the event to publishWorkflow", async () => {
      mockSessionLinkage();
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({ Items: [] });
      createWorkflowMock.mockResolvedValueOnce({
        workflowId: "wf-1",
        orgId: ORG_ID,
        status: "DRAFT",
      });
      publishWorkflowMock.mockResolvedValueOnce({
        workflowId: "wf-1",
        status: "PUBLISHED",
      });

      await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: DEFINITION_OBJ,
        }),
      );

      // The raw IAM event carries no custom:organization claim; the patched
      // event must carry the session-resolved org so assertRowOrg succeeds.
      const patchedEvent = publishWorkflowMock.mock.calls[0][2] as Record<
        string,
        unknown
      >;
      const patchedIdentity = patchedEvent.identity as Record<string, unknown>;
      expect(patchedIdentity["custom:organization"]).toBe(ORG_ID);
      // The original IAM identity fields are preserved.
      expect(patchedIdentity.accountId).toBe(IAM_IDENTITY.accountId);
    });

    // ── CIT-281: compensating delete on publish failure ────────────────

    test("rollback delete failure is logged as ERROR (never silent)", async () => {
      mockSessionLinkage();
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({ Items: [] });
      createWorkflowMock.mockResolvedValueOnce({
        workflowId: "wf-1",
        status: "DRAFT",
      });
      publishWorkflowMock.mockRejectedValueOnce(
        new Error("Validation failed: some error"),
      );
      // Make the compensating delete fail with a non-conditional error
      ddbMock.on(DeleteCommand).rejects(new Error("DDB throttle"));

      const errorSpy = jest.spyOn(console, "error").mockImplementation();

      const result = await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: DEFINITION_OBJ,
        }),
      );

      // The result still comes back as VALIDATION_FAILED
      expect(result).toMatchObject({
        ok: false,
        blueprintId: null,
        status: "VALIDATION_FAILED",
      });
      // The delete failure was logged as ERROR
      const errorCalls = errorSpy.mock.calls.map((c) => String(c[0]));
      expect(
        errorCalls.some(
          (msg) => msg.includes("rollback") && msg.includes("wf-1"),
        ),
      ).toBe(true);

      errorSpy.mockRestore();
    });

    // ── CIT-281: draft reuse (idempotency by session) ──────────────────

    test("reuses an existing DRAFT blueprint on retry instead of creating a duplicate", async () => {
      mockSessionLinkage();
      // The draft-reuse query finds an existing DRAFT blueprint
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({
          Items: [{ workflowId: "wf-existing-draft", status: "DRAFT" }],
        });
      publishWorkflowMock.mockResolvedValueOnce({
        workflowId: "wf-existing-draft",
        status: "PUBLISHED",
      });

      const result = await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: DEFINITION_OBJ,
        }),
      );

      // createWorkflow was NOT called — reused the existing draft
      expect(createWorkflowMock).not.toHaveBeenCalled();
      // publishWorkflow was called with the existing draft's id
      expect(publishWorkflowMock).toHaveBeenCalledWith(
        "wf-existing-draft",
        IAM_IDENTITY.userArn,
        expect.anything(),
      );
      expect(result).toMatchObject({
        ok: true,
        blueprintId: "wf-existing-draft",
        status: "PUBLISHED",
      });
    });
  });

  // ─── intakeImportBlueprintToApp ──────────────────────────────────────

  describe("intakeImportBlueprintToApp", () => {
    const APP_ID = "rec123456789";
    const BLUEPRINT_ID = "wf-bp-1";

    function mockOrgOwnedRows(opts?: {
      appOrg?: string;
      blueprintOrg?: string;
      app?: null;
    }): void {
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-apps-test",
          Key: { appId: APP_ID },
        })
        .resolves({
          Item:
            opts?.app === null
              ? undefined
              : { appId: APP_ID, orgId: opts?.appOrg ?? ORG_ID },
        });
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-workflows-test",
          Key: { workflowId: BLUEPRINT_ID },
        })
        .resolves({
          Item: {
            workflowId: BLUEPRINT_ID,
            orgId: opts?.blueprintOrg ?? ORG_ID,
          },
        });
    }

    test("rejects when the app belongs to a different organization", async () => {
      mockSessionLinkage();
      mockOrgOwnedRows({ appOrg: "org-other" });

      await expect(
        invoke(
          makeEvent("intakeImportBlueprintToApp", {
            sessionId: SESSION_ID,
            blueprintId: BLUEPRINT_ID,
            appId: APP_ID,
          }),
        ),
      ).rejects.toThrow(/Access denied/);
      expect(importBlueprintMock).not.toHaveBeenCalled();
    });

    test("rejects when the blueprint belongs to a different organization", async () => {
      mockSessionLinkage();
      mockOrgOwnedRows({ blueprintOrg: "org-other" });

      await expect(
        invoke(
          makeEvent("intakeImportBlueprintToApp", {
            sessionId: SESSION_ID,
            blueprintId: BLUEPRINT_ID,
            appId: APP_ID,
          }),
        ),
      ).rejects.toThrow(/Access denied/);
      expect(importBlueprintMock).not.toHaveBeenCalled();
    });

    test("rejects when the app does not exist", async () => {
      mockSessionLinkage();
      mockOrgOwnedRows({ app: null });

      await expect(
        invoke(
          makeEvent("intakeImportBlueprintToApp", {
            sessionId: SESSION_ID,
            blueprintId: BLUEPRINT_ID,
            appId: APP_ID,
          }),
        ),
      ).rejects.toThrow(/App not found/);
    });

    test("delegates to importBlueprint with an identity agentMapping", async () => {
      mockSessionLinkage();
      mockOrgOwnedRows();
      const imported = { workflowId: "wf-new", status: "DRAFT", appId: APP_ID };
      importBlueprintMock.mockResolvedValueOnce(imported);

      const result = await invoke(
        makeEvent("intakeImportBlueprintToApp", {
          sessionId: SESSION_ID,
          blueprintId: BLUEPRINT_ID,
          appId: APP_ID,
          name: "Process Flow",
        }),
      );

      expect(importBlueprintMock).toHaveBeenCalledWith(
        BLUEPRINT_ID,
        APP_ID,
        "Process Flow",
        {},
        IAM_IDENTITY.userArn,
        expect.anything(),
      );
      expect(result).toBe(imported);
    });

    test("passes the server-derived org claim in the event to importBlueprint so assertRowOrg succeeds", async () => {
      mockSessionLinkage();
      mockOrgOwnedRows();
      importBlueprintMock.mockResolvedValueOnce({
        workflowId: "wf-new",
        status: "DRAFT",
      });

      await invoke(
        makeEvent("intakeImportBlueprintToApp", {
          sessionId: SESSION_ID,
          blueprintId: BLUEPRINT_ID,
          appId: APP_ID,
        }),
      );

      // The event passed to importBlueprint must carry the session-derived
      // org so the delegated core's assertRowOrg(app, event) succeeds.
      const patchedEvent = importBlueprintMock.mock.calls[0][5] as Record<
        string,
        unknown
      >;
      const patchedIdentity = patchedEvent.identity as Record<string, unknown>;
      expect(patchedIdentity["custom:organization"]).toBe(ORG_ID);
      expect(patchedIdentity.accountId).toBe(IAM_IDENTITY.accountId);
    });

    test("materializes agent-config rows for the blueprint agents BEFORE importing", async () => {
      // Sessions resuming at the import step must be healed too — the app's
      // later publish path BatchGets the same agents table.
      mockSessionLinkage();
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-apps-test",
          Key: { appId: APP_ID },
        })
        .resolves({ Item: { appId: APP_ID, orgId: ORG_ID } });
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-workflows-test",
          Key: { workflowId: BLUEPRINT_ID },
        })
        .resolves({
          Item: {
            workflowId: BLUEPRINT_ID,
            orgId: ORG_ID,
            definition: JSON.stringify({
              nodes: [
                { id: "rec-a", agentId: "rec-a" },
                { id: "rec-b", agentId: "rec-b" },
              ],
              edges: [],
            }),
          },
        });
      importBlueprintMock.mockResolvedValueOnce({
        workflowId: "wf-new",
        status: "DRAFT",
      });

      await invoke(
        makeEvent("intakeImportBlueprintToApp", {
          sessionId: SESSION_ID,
          blueprintId: BLUEPRINT_ID,
          appId: APP_ID,
        }),
      );

      expect(ensureAgentConfigRowsMock).toHaveBeenCalledWith([
        "rec-a",
        "rec-b",
      ]);
      expect(
        ensureAgentConfigRowsMock.mock.invocationCallOrder[0],
      ).toBeLessThan(importBlueprintMock.mock.invocationCallOrder[0]);
    });

    test("skips healing when the blueprint row carries no parseable definition", async () => {
      mockSessionLinkage();
      mockOrgOwnedRows(); // blueprint Item has no definition attribute
      importBlueprintMock.mockResolvedValueOnce({
        workflowId: "wf-new",
        status: "DRAFT",
      });

      await invoke(
        makeEvent("intakeImportBlueprintToApp", {
          sessionId: SESSION_ID,
          blueprintId: BLUEPRINT_ID,
          appId: APP_ID,
        }),
      );

      expect(ensureAgentConfigRowsMock).not.toHaveBeenCalled();
      expect(importBlueprintMock).toHaveBeenCalled();
    });

    // ── binding-ensure: fresh import + already-imported healing ─────────

    const BP_DEFINITION_ID = "4c2f5e94-0000-4000-8000-000000000001";

    function blueprintDefinition(agentIds: string[]): string {
      return JSON.stringify({
        version: "1.0.0",
        id: BP_DEFINITION_ID,
        name: "Proc",
        nodes: agentIds.map((id) => ({
          id,
          agentId: id,
          position: { x: 0, y: 0 },
          configuration: {},
        })),
        edges: [],
      });
    }

    function mockBlueprintRow(agentIds: string[]): void {
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-workflows-test",
          Key: { workflowId: BLUEPRINT_ID },
        })
        .resolves({
          Item: {
            workflowId: BLUEPRINT_ID,
            orgId: ORG_ID,
            definition: blueprintDefinition(agentIds),
          },
        });
    }

    test("ensures READY bindings for the imported workflow agents after a fresh import", async () => {
      mockSessionLinkage();
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-apps-test",
          Key: { appId: APP_ID },
        })
        .resolves({ Item: { appId: APP_ID, orgId: ORG_ID } }); // no workflowIds yet
      mockBlueprintRow(["agt000000001", "agt000000002"]);
      importBlueprintMock.mockResolvedValueOnce({
        workflowId: "wf-new",
        status: "DRAFT",
      });
      ensureAppAgentBindingsMock.mockResolvedValueOnce({
        bound: ["agt000000001", "agt000000002"],
        alreadyBound: [],
        failed: [],
        finalApp: { appId: APP_ID },
      });

      const result = await invoke(
        makeEvent("intakeImportBlueprintToApp", {
          sessionId: SESSION_ID,
          blueprintId: BLUEPRINT_ID,
          appId: APP_ID,
        }),
      );

      expect(ensureAppAgentBindingsMock).toHaveBeenCalledWith(
        APP_ID,
        ["agt000000001", "agt000000002"],
        IAM_IDENTITY.userArn,
      );
      // The import is the primary operation — bindings are ensured after it.
      expect(importBlueprintMock.mock.invocationCallOrder[0]).toBeLessThan(
        ensureAppAgentBindingsMock.mock.invocationCallOrder[0],
      );
      expect(result).toMatchObject({ workflowId: "wf-new" });
    });

    test("returns the existing workflow and skips importBlueprint when the blueprint was already imported (heals bindings)", async () => {
      // The conversational re-trigger path that heals a live app whose
      // workflow was imported before bindings existed: matched by the
      // blueprint definition id preserved through the import copy.
      mockSessionLinkage();
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-apps-test",
          Key: { appId: APP_ID },
        })
        .resolves({
          Item: { appId: APP_ID, orgId: ORG_ID, workflowIds: ["wf-existing"] },
        });
      mockBlueprintRow(["agt000000001"]);
      const existingWorkflow = {
        workflowId: "wf-existing",
        appId: APP_ID,
        orgId: ORG_ID,
        status: "DRAFT",
        definition: blueprintDefinition(["agt000000001"]),
      };
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-workflows-test",
          Key: { workflowId: "wf-existing" },
        })
        .resolves({ Item: existingWorkflow });
      ensureAppAgentBindingsMock.mockResolvedValueOnce({
        bound: ["agt000000001"],
        alreadyBound: [],
        failed: [],
        finalApp: { appId: APP_ID },
      });

      const result = await invoke(
        makeEvent("intakeImportBlueprintToApp", {
          sessionId: SESSION_ID,
          blueprintId: BLUEPRINT_ID,
          appId: APP_ID,
          name: "My App Process",
        }),
      );

      expect(importBlueprintMock).not.toHaveBeenCalled();
      expect(ensureAppAgentBindingsMock).toHaveBeenCalledWith(
        APP_ID,
        ["agt000000001"],
        IAM_IDENTITY.userArn,
      );
      expect(result).toMatchObject({ workflowId: "wf-existing" });
    });

    test("imports fresh when the app workflows do not match the blueprint definition id", async () => {
      mockSessionLinkage();
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-apps-test",
          Key: { appId: APP_ID },
        })
        .resolves({
          Item: { appId: APP_ID, orgId: ORG_ID, workflowIds: ["wf-other"] },
        });
      mockBlueprintRow(["agt000000001"]);
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-workflows-test",
          Key: { workflowId: "wf-other" },
        })
        .resolves({
          Item: {
            workflowId: "wf-other",
            definition: JSON.stringify({
              id: "a-different-definition-id",
              nodes: [],
              edges: [],
            }),
          },
        });
      importBlueprintMock.mockResolvedValueOnce({
        workflowId: "wf-new",
        status: "DRAFT",
      });

      const result = await invoke(
        makeEvent("intakeImportBlueprintToApp", {
          sessionId: SESSION_ID,
          blueprintId: BLUEPRINT_ID,
          appId: APP_ID,
        }),
      );

      expect(importBlueprintMock).toHaveBeenCalled();
      expect(result).toMatchObject({ workflowId: "wf-new" });
    });

    test("import still succeeds when binding-ensure fails (best-effort healing)", async () => {
      mockSessionLinkage();
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-apps-test",
          Key: { appId: APP_ID },
        })
        .resolves({ Item: { appId: APP_ID, orgId: ORG_ID } });
      mockBlueprintRow(["agt000000001"]);
      importBlueprintMock.mockResolvedValueOnce({
        workflowId: "wf-new",
        status: "DRAFT",
      });
      ensureAppAgentBindingsMock.mockRejectedValueOnce(
        new Error("registry unavailable"),
      );

      const result = await invoke(
        makeEvent("intakeImportBlueprintToApp", {
          sessionId: SESSION_ID,
          blueprintId: BLUEPRINT_ID,
          appId: APP_ID,
        }),
      );

      expect(result).toMatchObject({ workflowId: "wf-new" });
    });
  });
  // ─── governance-ledger audit rows (intake-privileged-mutation) ───────

  describe("ledger audit rows for the consent-gated mutations", () => {
    const APP_ID = "rec123456789";
    const BLUEPRINT_ID = "wf-bp-1";
    const DEFINITION = { version: "1.0.0", nodes: [], edges: [] };

    function expectRow(fieldName: string): Record<string, unknown> {
      expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
      const row = mockWriteAuditRow.mock.calls[0][0];
      expect(row).toMatchObject({
        scope: "intake-privileged-mutation",
        decision: "permit",
        requestingAgent: "intake",
        targetAgent: fieldName,
        workflowId: SESSION_ID,
        orgId: ORG_ID,
        decidedBy: IAM_IDENTITY.userArn,
      });
      return row;
    }

    function mockOrgOwnedRows(): void {
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-apps-test",
          Key: { appId: APP_ID },
        })
        .resolves({ Item: { appId: APP_ID, orgId: ORG_ID } });
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-workflows-test",
          Key: { workflowId: BLUEPRINT_ID },
        })
        .resolves({ Item: { workflowId: BLUEPRINT_ID, orgId: ORG_ID } });
    }

    function mockHappyBlueprint(): void {
      createWorkflowMock.mockResolvedValueOnce({
        workflowId: "wf-1",
        status: "DRAFT",
      });
      publishWorkflowMock.mockResolvedValueOnce({
        workflowId: "wf-1",
        status: "PUBLISHED",
      });
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({ Items: [] });
    }

    // intakeActivateProjectAgents -------------------------------------

    test("intakeActivateProjectAgents writes a row for the session org after activating agents", async () => {
      mockSessionLinkage();
      activateMock.mockResolvedValueOnce({
        activated: ["agent-a"],
        failed: [],
        alreadyActive: [],
      });

      await invoke(
        makeEvent("intakeActivateProjectAgents", { sessionId: SESSION_ID }),
      );

      expectRow("intakeActivateProjectAgents");
    });

    test("intakeActivateProjectAgents fails closed when the ledger write fails", async () => {
      mockSessionLinkage();
      activateMock.mockResolvedValueOnce({
        activated: ["agent-a"],
        failed: [],
        alreadyActive: [],
      });
      mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));

      await expect(
        invoke(
          makeEvent("intakeActivateProjectAgents", { sessionId: SESSION_ID }),
        ),
      ).rejects.toThrow(/ledger down/);
    });

    test("intakeActivateProjectAgents writes no row when nothing was activated (matchedBy null)", async () => {
      mockSessionLinkage();
      activateMock.mockResolvedValue({
        activated: [],
        failed: [],
        alreadyActive: [],
      });

      await invoke(
        makeEvent("intakeActivateProjectAgents", { sessionId: SESSION_ID }),
      );

      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    // intakeCreateApp -------------------------------------------------

    test("intakeCreateApp writes a row for the session org after creating the app", async () => {
      mockSessionLinkage();
      createAppMock.mockResolvedValueOnce({ appId: APP_ID, name: "My App" });

      await invoke(
        makeEvent("intakeCreateApp", { sessionId: SESSION_ID, name: "My App" }),
      );

      const row = expectRow("intakeCreateApp");
      expect(String(row.reason)).toContain(APP_ID);
    });

    test("intakeCreateApp fails closed when the ledger write fails", async () => {
      mockSessionLinkage();
      createAppMock.mockResolvedValueOnce({ appId: APP_ID, name: "My App" });
      mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));

      await expect(
        invoke(
          makeEvent("intakeCreateApp", {
            sessionId: SESSION_ID,
            name: "My App",
          }),
        ),
      ).rejects.toThrow(/ledger down/);
    });

    test("intakeCreateApp records the idempotent re-return of an existing app (a retry after a failed ledger write must not leave the app unaudited)", async () => {
      mockSessionLinkage();
      findAppBySourceProjectIdMock.mockResolvedValueOnce({
        appId: APP_ID,
        name: "My App",
      } as never);

      await invoke(
        makeEvent("intakeCreateApp", { sessionId: SESSION_ID, name: "My App" }),
      );

      expect(createAppMock).not.toHaveBeenCalled();
      expectRow("intakeCreateApp");
    });

    test("intakeCreateApp writes no row when the org cannot be resolved", async () => {
      mockSessionLinkage({ project: null });

      await expect(
        invoke(
          makeEvent("intakeCreateApp", {
            sessionId: SESSION_ID,
            name: "My App",
          }),
        ),
      ).rejects.toThrow();
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    // intakeCreateBlueprint -------------------------------------------

    test("intakeCreateBlueprint writes a row for the session org after the blueprint is published", async () => {
      mockSessionLinkage();
      mockHappyBlueprint();

      await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: DEFINITION,
        }),
      );

      const row = expectRow("intakeCreateBlueprint");
      expect(String(row.reason)).toContain("wf-1");
    });

    test("intakeCreateBlueprint fails closed when the ledger write fails", async () => {
      mockSessionLinkage();
      mockHappyBlueprint();
      mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));

      await expect(
        invoke(
          makeEvent("intakeCreateBlueprint", {
            sessionId: SESSION_ID,
            name: "BP",
            definition: DEFINITION,
          }),
        ),
      ).rejects.toThrow(/ledger down/);
    });

    test("intakeCreateBlueprint writes no row when publishing fails (VALIDATION_FAILED)", async () => {
      mockSessionLinkage();
      createWorkflowMock.mockResolvedValueOnce({
        workflowId: "wf-1",
        status: "DRAFT",
      });
      publishWorkflowMock.mockRejectedValueOnce(new Error("Validation failed"));
      ddbMock
        .on(QueryCommand, {
          TableName: "citadel-workflows-test",
          IndexName: "OrgStatusIndex",
        })
        .resolves({ Items: [] });
      ddbMock.on(DeleteCommand).resolves({});

      const result = await invoke(
        makeEvent("intakeCreateBlueprint", {
          sessionId: SESSION_ID,
          name: "BP",
          definition: DEFINITION,
        }),
      );

      expect(result).toMatchObject({ ok: false });
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    // intakeImportBlueprintToApp --------------------------------------

    test("intakeImportBlueprintToApp writes a row for the session org after the import", async () => {
      mockSessionLinkage();
      mockOrgOwnedRows();
      importBlueprintMock.mockResolvedValueOnce({
        workflowId: "wf-new",
        status: "DRAFT",
      });

      await invoke(
        makeEvent("intakeImportBlueprintToApp", {
          sessionId: SESSION_ID,
          blueprintId: BLUEPRINT_ID,
          appId: APP_ID,
        }),
      );

      const row = expectRow("intakeImportBlueprintToApp");
      expect(String(row.reason)).toContain(APP_ID);
      expect(String(row.reason)).toContain(BLUEPRINT_ID);
    });

    test("intakeImportBlueprintToApp fails closed when the ledger write fails", async () => {
      mockSessionLinkage();
      mockOrgOwnedRows();
      importBlueprintMock.mockResolvedValueOnce({
        workflowId: "wf-new",
        status: "DRAFT",
      });
      mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));

      await expect(
        invoke(
          makeEvent("intakeImportBlueprintToApp", {
            sessionId: SESSION_ID,
            blueprintId: BLUEPRINT_ID,
            appId: APP_ID,
          }),
        ),
      ).rejects.toThrow(/ledger down/);
    });

    test("intakeImportBlueprintToApp writes no row when the app belongs to another org", async () => {
      mockSessionLinkage();
      ddbMock
        .on(GetCommand, {
          TableName: "citadel-apps-test",
          Key: { appId: APP_ID },
        })
        .resolves({ Item: { appId: APP_ID, orgId: "org-other" } });

      await expect(
        invoke(
          makeEvent("intakeImportBlueprintToApp", {
            sessionId: SESSION_ID,
            blueprintId: BLUEPRINT_ID,
            appId: APP_ID,
          }),
        ),
      ).rejects.toThrow(/different organization/);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });
  });
});
