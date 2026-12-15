/**
 * Unit tests for workflow-resolver Lambda — CRUD operations
 * Uses aws-sdk-client-mock for DynamoDB, EventBridge, Cognito
 */
// The role gate has its own suites (utils/__tests__/write-gate.test.ts and the
// *-role-gate*.test.ts files). With no ROLE_GATE_PARAMETER the gate now fails
// closed to strict, so this suite stubs it and tests only resolver behaviour.
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
  DeleteCommand,
  BatchGetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { mockClient } from "aws-sdk-client-mock";
import { OrgUnresolvedError } from "../../utils/auth-event";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

// assertRowOrg stages the platform-admin write confinement by the role-gate
// mode (CIT-657 PR 4); the mode is stubbed so each test names it.
const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));

import { LedgerWriteError } from "../../utils/governance-ledger-writer";

// Governance-ledger audit row (scope 'workflow-publish-approval'): mocked so
// the publishWorkflow call-site contract is asserted without a DynamoDB
// round trip and the pre-existing publish tests stay focused on publishing.
const mockWriteAuditRow = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: (...args: unknown[]) => mockWriteAuditRow(...args),
  // publishWorkflow commits its row with the status write (CIT-698); see the
  // stub's header for what it stands in for.
  commitWithAuditRow: (input: unknown, mutation: never) =>
    jest
      .requireActual("./fixtures/commit-with-audit-row-stub")
      .commitViaSeparateCalls(mockWriteAuditRow)(input, mutation),
}));

import { handler } from "../workflow-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  sub = "user-123",
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub,
      ...(callerOrg ? { "custom:organization": callerOrg } : {}),
      claims: {
        sub,
        ...(callerOrg ? { "custom:organization": callerOrg } : {}),
      },
    },
  } as unknown as HandlerEvent;
}

// aws-lambda's Handler type declares legacy required context and callback
// parameters, but the implementation is a one-parameter async (event)
// function that never uses them — invoke through the real signature
// (single cast here) so calls don't pass superfluous arguments.
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

/** Invokes the handler and casts the result. */
async function invoke<T = Record<string, unknown>>(
  event: HandlerEvent,
): Promise<T> {
  return (await invokeHandler(event)) as T;
}

/** Helper: configure Cognito mock to return orgId for user */
/**
 * decision 00d40a31 (option A): the caller's organisation is read from the
 * server-minted `custom:organization` JWT claim ONLY — extractOrgFromEvent
 * no longer falls back to the Cognito user attribute. `makeEvent` stamps
 * `callerOrg` onto the identity (the real ID-token shape). The AdminGetUser
 * stub is kept so any residual attribute read would be observable.
 */
let callerOrg: string | undefined;

function mockCognitoOrg(orgId: string) {
  callerOrg = orgId;
  cognitoMock.on(AdminGetUserCommand).resolves({
    UserAttributes: [
      { Name: "sub", Value: "user-123" },
      { Name: "custom:organization", Value: orgId },
    ],
  });
}

/**
 * Caller with NO resolvable org: no claim on the identity. Cognito is
 * stubbed to RESOLVE an org so that a regression reintroducing the
 * attribute fallback would grant access and break the fail-closed tests.
 */
function mockCallerOrgUnresolvable() {
  callerOrg = undefined;
  cognitoMock.on(AdminGetUserCommand).resolves({
    UserAttributes: [
      { Name: "sub", Value: "user-123" },
      {
        Name: "custom:organization",
        Value: "org-from-attribute-must-not-be-used",
      },
    ],
  });
}

describe("workflow-resolver", () => {
  beforeAll(() => {
    process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
    process.env.APPS_TABLE = "citadel-apps-test";
    process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
    process.env.EVENT_BUS_NAME = "citadel-agents-test";
    process.env.USER_POOL_ID = "us-east-1_test";
  });

  beforeEach(() => {
    mockRoleGateMode.mockResolvedValue("shadow");
    ddbMock.reset();
    ebMock.reset();
    cognitoMock.reset();
    callerOrg = undefined;
    mockCognitoOrg("org-1");
    mockWriteAuditRow.mockReset();
    mockWriteAuditRow.mockResolvedValue("finding-1");
    ebMock.on(PutEventsCommand).resolves({});
    ddbMock.on(TransactWriteCommand).resolves({});
    // CIT-286: binding service does additional GetCommand reads. Set a
    // fallback default that returns basic items when resolvesOnce exhausted.
    ddbMock.on(GetCommand).resolves({
      Item: {
        workflowId: "fallback",
        orgId: "org-1",
        name: "Fallback",
        status: "DRAFT",
        workflowIds: [],
        version: 1,
      },
    });
  });

  afterAll(() => {
    delete process.env.WORKFLOWS_TABLE;
    delete process.env.APPS_TABLE;
    delete process.env.AGENT_CONFIG_TABLE;
    delete process.env.EVENT_BUS_NAME;
    delete process.env.USER_POOL_ID;
  });

  // ─── getWorkflow ───────────────────────────────────────────────

  describe("getWorkflow", () => {
    test("returns item when caller orgId matches workflow orgId", async () => {
      const workflow = {
        workflowId: "wf-1",
        orgId: "org-1",
        name: "Test Workflow",
        status: "DRAFT",
        version: 1,
      };
      ddbMock.on(GetCommand).resolves({ Item: workflow });

      const result = await invoke(
        makeEvent("getWorkflow", { workflowId: "wf-1" }),
      );

      expect(result).toEqual(workflow);
    });

    test("throws Access denied when caller orgId does not match workflow orgId", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-other",
          name: "Other Org Workflow",
        },
      });

      await expect(
        invoke(makeEvent("getWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow("Access denied");
    });

    test("claim-first path: reads custom:organization from identity and skips Cognito", async () => {
      const workflow = {
        workflowId: "wf-claim",
        orgId: "org-claim",
        name: "Claim Workflow",
        status: "DRAFT",
        version: 1,
      };
      ddbMock.on(GetCommand).resolves({ Item: workflow });

      // identity carries the claim directly — Cognito must not be called
      const claimEvent = {
        info: { fieldName: "getWorkflow" },
        arguments: { workflowId: "wf-claim" },
        identity: { sub: "user-123", "custom:organization": "org-claim" },
      } as unknown as HandlerEvent;

      const result = await invoke(claimEvent);

      expect(result).toEqual(workflow);
      expect(cognitoMock.commandCalls(AdminGetUserCommand).length).toBe(0);
    });

    // Admin cross-org read bypass (finding 4d69104a): an admin caller may
    // read a workflow belonging to a different org.
    test("an admin caller may read a workflow belonging to a different org", async () => {
      const workflow = {
        workflowId: "wf-other",
        orgId: "org-other",
        name: "Other Org Workflow",
        status: "DRAFT",
        version: 1,
      };
      ddbMock.on(GetCommand).resolves({ Item: workflow });

      const adminEvent = {
        info: { fieldName: "getWorkflow" },
        arguments: { workflowId: "wf-other" },
        identity: {
          sub: "admin-1",
          claims: { sub: "admin-1", "cognito:groups": ["admin"] },
        },
      } as unknown as HandlerEvent;

      const result = await invoke(adminEvent);
      expect(result).toEqual(workflow);
    });

    // The comparison stays strict/case-sensitive (finding 4d69104a says the
    // data was fixed — do not loosen). A non-admin caller with a
    // differently-cased org claim is still denied.
    test("non-admin cross-org read is still denied (strict, case-sensitive compare)", async () => {
      mockCognitoOrg("ORG-1");
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-case",
          orgId: "org-1",
          name: "Case Workflow",
        },
      });

      await expect(
        invoke(makeEvent("getWorkflow", { workflowId: "wf-case" })),
      ).rejects.toThrow("Access denied");
    });

    // Fail-closed for an org-less non-admin caller (finding 4d69104a):
    // previously `userOrg && ...` let an unresolvable caller org through
    // unchecked. assertRowOrg denies instead.
    test("denies a non-admin caller whose org cannot be resolved", async () => {
      cognitoMock.reset();
      callerOrg = undefined;
      mockCallerOrgUnresolvable();
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          name: "Test Workflow",
        },
      });

      await expect(
        invoke(makeEvent("getWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow("Access denied");
    });
  });

  // ─── listWorkflows ─────────────────────────────────────────────

  describe("listWorkflows", () => {
    test("queries OrgStatusIndex and filters isBlueprint=false", async () => {
      const items = [
        {
          workflowId: "wf-1",
          orgId: "org-1",
          isBlueprint: "false",
          status: "DRAFT",
        },
        {
          workflowId: "wf-2",
          orgId: "org-1",
          isBlueprint: "false",
          status: "PUBLISHED",
        },
      ];
      ddbMock.on(QueryCommand).resolves({ Items: items });

      const result = await invoke(
        makeEvent("listWorkflows", { orgId: "org-1" }),
      );

      expect(result).toEqual({ items, nextToken: undefined });

      const queryCall = ddbMock.commandCalls(QueryCommand)[0];
      expect(queryCall.args[0].input.IndexName).toBe("OrgStatusIndex");
    });

    // Fail-closed org scoping (finding f0ce2b00, high — same one-line
    // inversion shape found in datastore-resolver.ts/integration-resolver.ts:
    // `const queryOrgId = userOrg || orgId;` coerced an unresolvable caller
    // org into the CLIENT-SUPPLIED orgId argument instead of denying).
    test("DENIES a non-admin caller with no resolvable org claim, regardless of the orgId argument supplied — no rows leak", async () => {
      cognitoMock.reset();
      callerOrg = undefined;
      mockCallerOrgUnresolvable();
      ddbMock.on(QueryCommand).resolves({
        Items: [
          { workflowId: "wf-1", orgId: "org-real", isBlueprint: "false" },
        ],
      });

      await expect(
        invoke(makeEvent("listWorkflows", { orgId: "org-real" })),
      ).rejects.toThrow();
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    // Pins the fail-closed error TYPE (not just "rejects"), mirroring the
    // listProjects CIT-252 C15 guard in project-resolver.test.ts: an
    // org-less caller must get OrgUnresolvedError, never a different
    // error class (e.g. CrossOrgAccessError/PermissionError), even when a
    // client-supplied orgId is present — the unresolved-caller-org check
    // must run and fail closed before any orgId comparison happens.
    test("listWorkflows throws OrgUnresolvedError (not a generic/PermissionError) when caller org is unresolvable, even with a client orgId supplied", async () => {
      cognitoMock.reset();
      callerOrg = undefined;
      mockCallerOrgUnresolvable();
      ddbMock.on(QueryCommand).resolves({
        Items: [
          { workflowId: "wf-1", orgId: "org-real", isBlueprint: "false" },
        ],
      });

      await expect(
        invoke(makeEvent("listWorkflows", { orgId: "org-real" })),
      ).rejects.toBeInstanceOf(OrgUnresolvedError);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    test("DENIES a non-admin caller passing another tenant's orgId rather than returning that tenant's records", async () => {
      // beforeEach already resolves the caller's own org to "org-1".
      ddbMock.on(QueryCommand).resolves({
        Items: [
          { workflowId: "wf-real", orgId: "org-real", isBlueprint: "false" },
        ],
      });

      await expect(
        invoke(makeEvent("listWorkflows", { orgId: "org-real" })),
      ).rejects.toThrow("Access denied");

      // The query must never execute — the mismatch is caught BEFORE DB access.
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    test("a normal non-admin caller still sees their own org's workflows", async () => {
      const items = [
        { workflowId: "wf-1", orgId: "org-1", isBlueprint: "false" },
      ];
      ddbMock.on(QueryCommand).resolves({ Items: items });

      const result = await invoke(
        makeEvent("listWorkflows", { orgId: "org-1" }),
      );
      expect(result).toEqual({ items, nextToken: undefined });
    });

    test("derives the caller's org when orgId argument is omitted", async () => {
      const items = [
        { workflowId: "wf-1", orgId: "org-1", isBlueprint: "false" },
      ];
      ddbMock.on(QueryCommand).resolves({ Items: items });

      const result = await invoke(makeEvent("listWorkflows", {}));
      expect(result).toEqual({ items, nextToken: undefined });
      const queryCall = ddbMock.commandCalls(QueryCommand)[0];
      expect(queryCall.args[0].input.ExpressionAttributeValues[":orgId"]).toBe(
        "org-1",
      );
    });

    test("an admin caller may still query a specified org explicitly", async () => {
      cognitoMock.reset();
      callerOrg = undefined;
      mockCallerOrgUnresolvable();
      const items = [
        { workflowId: "wf-real", orgId: "org-real", isBlueprint: "false" },
      ];
      ddbMock.on(QueryCommand).resolves({ Items: items });

      const adminEvent = {
        info: { fieldName: "listWorkflows" },
        arguments: { orgId: "org-real" },
        identity: {
          sub: "admin-1",
          claims: { sub: "admin-1", "cognito:groups": ["admin"] },
        },
      } as unknown as HandlerEvent;

      const result = await invoke(adminEvent);
      expect(result).toEqual({ items, nextToken: undefined });
      const queryCall = ddbMock.commandCalls(QueryCommand)[0];
      expect(queryCall.args[0].input.ExpressionAttributeValues[":orgId"]).toBe(
        "org-real",
      );
    });

    test("admin caller without an explicit orgId uses their own org", async () => {
      cognitoMock.reset();
      callerOrg = "org-admin";
      cognitoMock.on(AdminGetUserCommand).resolves({
        UserAttributes: [
          { Name: "sub", Value: "admin-1" },
          { Name: "custom:organization", Value: "org-admin" },
        ],
      });
      const items = [
        { workflowId: "wf-admin", orgId: "org-admin", isBlueprint: "false" },
      ];
      ddbMock.on(QueryCommand).resolves({ Items: items });

      const adminEvent = {
        info: { fieldName: "listWorkflows" },
        arguments: {},
        identity: {
          sub: "admin-1",
          "custom:organization": "org-admin",
          claims: {
            sub: "admin-1",
            "custom:organization": "org-admin",
            "cognito:groups": ["admin"],
          },
        },
      } as unknown as HandlerEvent;

      const result = await invoke(adminEvent);
      expect(result).toEqual({ items, nextToken: undefined });
      const queryCall = ddbMock.commandCalls(QueryCommand)[0];
      expect(queryCall.args[0].input.ExpressionAttributeValues[":orgId"]).toBe(
        "org-admin",
      );
    });
  });

  // ─── listBlueprints ────────────────────────────────────────────

  describe("listBlueprints", () => {
    test("queries BlueprintIndex for isBlueprint=true and filters by category", async () => {
      const blueprints = [
        {
          workflowId: "bp-1",
          isBlueprint: "true",
          orgId: "system",
          metadata: JSON.stringify({ category: "data-processing" }),
        },
      ];
      ddbMock.on(QueryCommand).resolves({ Items: blueprints });

      const result = await invoke(
        makeEvent("listBlueprints", { category: "data-processing" }),
      );

      expect(result).toEqual({ items: blueprints, nextToken: undefined });

      const queryCall = ddbMock.commandCalls(QueryCommand)[0];
      expect(queryCall.args[0].input.IndexName).toBe("BlueprintIndex");
    });
  });

  // ─── createWorkflow ────────────────────────────────────────────

  describe("createWorkflow", () => {
    test('sets version=1, status=DRAFT, generates UUID, isBlueprint defaults to "false"', async () => {
      ddbMock.on(PutCommand).resolves({});

      const result = await invoke(
        makeEvent("createWorkflow", {
          input: {
            name: "New Workflow",
            description: "A test workflow",
            orgId: "org-1",
            definition: JSON.stringify({ nodes: [], edges: [] }),
          },
        }),
      );

      expect(result).toMatchObject({
        name: "New Workflow",
        orgId: "org-1",
        status: "DRAFT",
        version: 1,
        isBlueprint: "false",
      });
      expect(result.workflowId).toBeDefined();
      expect(result.createdAt).toBeDefined();
      expect(result.updatedAt).toBeDefined();
      expect(result.createdBy).toBe("user-123");

      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    // Org derivation (finding 2c262386 lower set): createWorkflow must
    // derive orgId from the authenticated identity and REJECT a mismatched
    // client-supplied input.orgId rather than stamping it verbatim — same
    // convention as decision b5d463f2 (createDataStore mutation path).
    test("rejects a mismatched input.orgId and does not persist (plant-into-foreign-org attempt)", async () => {
      // Caller's identity resolves to org-1 (mockCognitoOrg('org-1') in
      // beforeEach); attempt to plant a workflow into org-victim.
      await expect(
        invoke(
          makeEvent("createWorkflow", {
            input: {
              name: "Malicious Plant",
              orgId: "org-victim",
              definition: JSON.stringify({ nodes: [], edges: [] }),
            },
          }),
        ),
      ).rejects.toThrow(/Access denied|orgId/i);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("derives orgId from identity when input.orgId is absent", async () => {
      ddbMock.on(PutCommand).resolves({});

      const result = await invoke(
        makeEvent("createWorkflow", {
          input: {
            name: "No OrgId Supplied",
            definition: JSON.stringify({ nodes: [], edges: [] }),
          },
        }),
      );

      expect(result.orgId).toBe("org-1");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    test("fails closed when caller org is unresolvable (no claim, Cognito lookup fails)", async () => {
      mockCallerOrgUnresolvable();

      await expect(
        invoke(
          makeEvent("createWorkflow", {
            input: {
              name: "Unresolvable Org",
              orgId: "org-1",
              definition: JSON.stringify({ nodes: [], edges: [] }),
            },
          }),
        ),
      ).rejects.toThrow(/Access denied|orgId|organization/i);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });
  });

  // ─── updateWorkflow ────────────────────────────────────────────

  describe("updateWorkflow", () => {
    test("succeeds with correct version (optimistic lock)", async () => {
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          name: "Updated Name",
          version: 2,
          status: "DRAFT",
        },
      });
      // Mock getWorkflow for org check
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 1,
          status: "DRAFT",
        },
      });

      const result = await invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", name: "Updated Name", version: 1 },
        }),
      );

      expect(result.name).toBe("Updated Name");
      expect(result.version).toBe(2);
    });

    // Chatter-producer stamping fix (remaining-producers sweep): the
    // publisher refuses to forward any EventBridge detail lacking orgId.
    // workflow.updated previously carried only workflowId/userId/changes.
    test("workflow.updated carries detail.orgId from the caller's custom:organization claim", async () => {
      callerOrg = "org-1";
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 1,
          status: "DRAFT",
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          name: "Updated Name",
          version: 2,
          status: "DRAFT",
        },
      });

      await invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", name: "Updated Name", version: 1 },
        }),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(1);
      const entry = ebCalls[0].args[0].input.Entries![0];
      const detail = JSON.parse(entry.Detail!);
      expect(detail.orgId).toBe("org-1");
    });

    test("throws conflict error when version is stale", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 3,
          status: "DRAFT",
        },
      });
      const condErr = new Error("ConditionalCheckFailedException");
      condErr.name = "ConditionalCheckFailedException";
      ddbMock.on(UpdateCommand).rejects(condErr);

      await expect(
        invoke(
          makeEvent("updateWorkflow", {
            input: { workflowId: "wf-1", name: "Stale", version: 1 },
          }),
        ),
      ).rejects.toThrow(/Conflict/);
    });
  });

  // ─── node id ledger-key delimiter rejection (f9ceb38e TS-side residual) ──
  // Python message-build path (arbiter/common/workflow_contract.py) already
  // rejects '#' in execution_id/node_id/workflow_id/agent_id at BUILD time.
  // This closes the equivalent gap at the workflow-DEFINITION write
  // boundary: createWorkflow, updateWorkflow, importWorkflow all route
  // through validateDefinitionStructure, which now rejects '#' in any
  // nodes[].id before the definition reaches DynamoDB.

  describe("node id ledger-key delimiter rejection", () => {
    test('createWorkflow rejects a node id containing "#", naming the field/character, and does not persist', async () => {
      await expect(
        invoke(
          makeEvent("createWorkflow", {
            input: {
              name: "Bad Node Id",
              orgId: "org-1",
              definition: JSON.stringify({
                nodes: [{ id: "n1#comp", agentId: "agent-1", type: "agent" }],
                edges: [],
              }),
            },
          }),
        ),
      ).rejects.toThrow(
        /Invalid workflow definition.*n1#comp.*reserved delimiter.*'#'/s,
      );
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test('updateWorkflow rejects a node id containing "#" on the changed definition and does not persist', async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 1,
          status: "DRAFT",
          definition: '{"nodes":[],"edges":[]}',
          updatedAt: "2024-01-01T00:00:00Z",
          createdBy: "user-123",
        },
      });

      await expect(
        invoke(
          makeEvent("updateWorkflow", {
            input: {
              workflowId: "wf-1",
              version: 1,
              definition: JSON.stringify({
                nodes: [{ id: "n1#comp", agentId: "agent-1", type: "agent" }],
                edges: [],
              }),
            },
          }),
        ),
      ).rejects.toThrow(
        /Invalid workflow definition.*n1#comp.*reserved delimiter.*'#'/s,
      );
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test('importWorkflow rejects a node id containing "#" and does not persist', async () => {
      const workflowJson = JSON.stringify({
        name: "Bad Import",
        definition: JSON.stringify({
          nodes: [{ id: "n1#comp", agentId: "a1", type: "agent" }],
          edges: [],
        }),
      });

      await expect(
        invoke(
          makeEvent("importWorkflow", {
            input: { orgId: "org-1", workflowJson },
          }),
        ),
      ).rejects.toThrow(
        /Invalid workflow definition.*n1#comp.*reserved delimiter.*'#'/s,
      );
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("createWorkflow still accepts a node id with other punctuation (hyphen, underscore, dot)", async () => {
      ddbMock.on(PutCommand).resolves({});

      const result = await invoke(
        makeEvent("createWorkflow", {
          input: {
            name: "Legit Punctuation",
            orgId: "org-1",
            definition: JSON.stringify({
              nodes: [{ id: "n1-a_b.c", agentId: "agent-1", type: "agent" }],
              edges: [],
            }),
          },
        }),
      );

      expect(result.status).toBe("DRAFT");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    test('backward compatibility: an existing stored definition with a legacy "#" node id can still be read', async () => {
      // Scope decision: rejection applies only to NEW/CHANGED definitions at
      // the write boundary (create/update/import). Reads of an
      // already-stored definition are untouched — getWorkflow/exportWorkflow
      // never call validateDefinitionStructure, so a pre-existing legacy
      // definition is not bricked.
      const legacyDefinition = JSON.stringify({
        nodes: [{ id: "legacy#node", agentId: "agent-1", type: "agent" }],
        edges: [],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-legacy",
          orgId: "org-1",
          name: "Legacy Workflow",
          definition: legacyDefinition,
          status: "DRAFT",
          version: 1,
        },
      });

      const result = await invoke(
        makeEvent("getWorkflow", { workflowId: "wf-legacy" }),
      );

      expect(result.definition).toBe(legacyDefinition);
    });

    test('backward compatibility: updateWorkflow on an existing "#"-bearing definition succeeds when the definition field itself is not being changed', async () => {
      // Editing OTHER fields (e.g. name) of a legacy workflow must not be
      // blocked merely because its stored definition happens to contain
      // '#' — validateDefinitionStructure only runs when input.definition
      // is present in the update.
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-legacy",
          orgId: "org-1",
          version: 1,
          status: "DRAFT",
          definition: JSON.stringify({
            nodes: [{ id: "legacy#node", agentId: "agent-1", type: "agent" }],
            edges: [],
          }),
          updatedAt: "2024-01-01T00:00:00Z",
          createdBy: "user-123",
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-legacy",
          orgId: "org-1",
          name: "Renamed",
          version: 2,
          status: "DRAFT",
        },
      });

      const result = await invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-legacy", name: "Renamed", version: 1 },
        }),
      );

      expect(result.name).toBe("Renamed");
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
    });
  });

  // ─── AWSJSON object normalization ──────────────────────────────
  // AppSync delivers AWSJSON arguments as parsed OBJECTS, not strings.
  // The resolver must accept both and always persist JSON STRINGS.

  describe("AWSJSON object normalization (AppSync delivers parsed objects)", () => {
    const defObject = {
      version: "1.0.0",
      nodes: [{ id: "n1", agentId: "agent-1", type: "agent" }],
      edges: [],
    };

    describe("createWorkflow with object arguments", () => {
      test("accepts definition as OBJECT (live-bug regression) and persists a JSON string", async () => {
        ddbMock.on(PutCommand).resolves({});

        const result = await invoke(
          makeEvent("createWorkflow", {
            input: {
              name: "Object Definition Workflow",
              orgId: "org-1",
              definition: defObject, // object, exactly as AppSync delivers AWSJSON
              isBlueprint: true,
            },
          }),
        );

        expect(result.status).toBe("DRAFT");
        expect(result.isBlueprint).toBe("true"); // isBlueprint flag honored

        const putItem = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!;
        expect(typeof putItem.definition).toBe("string");
        expect(JSON.parse(putItem.definition)).toEqual(defObject); // round-trips
      });

      test("accepts definition as STRING and persists the identical string (no double-encoding)", async () => {
        ddbMock.on(PutCommand).resolves({});
        const defString = JSON.stringify(defObject);

        await invoke(
          makeEvent("createWorkflow", {
            input: {
              name: "String Definition Workflow",
              orgId: "org-1",
              definition: defString,
            },
          }),
        );

        const putItem = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!;
        expect(putItem.definition).toBe(defString); // not wrapped in extra quotes
      });

      test("still rejects a non-JSON definition string", async () => {
        await expect(
          invoke(
            makeEvent("createWorkflow", {
              input: { name: "Bad", orgId: "org-1", definition: "not-json" },
            }),
          ),
        ).rejects.toThrow(/Invalid workflow definition/);
        expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      });

      test("rejects an OBJECT definition missing nodes/edges arrays", async () => {
        await expect(
          invoke(
            makeEvent("createWorkflow", {
              input: {
                name: "Bad",
                orgId: "org-1",
                definition: { version: "1.0.0" },
              },
            }),
          ),
        ).rejects.toThrow(/Invalid workflow definition/);
        expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      });

      test("persists configuration and metadata OBJECTS as JSON strings", async () => {
        ddbMock.on(PutCommand).resolves({});
        const configuration = {
          integrations: { int1: { endpoint: "https://example.com" } },
        };
        const metadata = { category: "data-processing" };

        await invoke(
          makeEvent("createWorkflow", {
            input: {
              name: "Config Meta Workflow",
              orgId: "org-1",
              definition: defObject,
              configuration,
              metadata,
            },
          }),
        );

        const putItem = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!;
        expect(typeof putItem.configuration).toBe("string");
        expect(JSON.parse(putItem.configuration)).toEqual(configuration);
        expect(typeof putItem.metadata).toBe("string");
        expect(JSON.parse(putItem.metadata)).toEqual(metadata);
      });
    });

    describe("updateWorkflow with object arguments", () => {
      beforeEach(() => {
        ddbMock.on(GetCommand).resolves({
          Item: {
            workflowId: "wf-1",
            orgId: "org-1",
            version: 1,
            status: "DRAFT",
            definition: '{"nodes":[],"edges":[]}',
            updatedAt: "2024-01-01T00:00:00Z",
            createdBy: "user-123",
          },
        });
        ddbMock.on(UpdateCommand).resolves({
          Attributes: {
            workflowId: "wf-1",
            orgId: "org-1",
            version: 2,
            status: "DRAFT",
          },
        });
      });

      test("accepts definition as OBJECT (live-bug regression) and persists a JSON string", async () => {
        await invoke(
          makeEvent("updateWorkflow", {
            input: { workflowId: "wf-1", definition: defObject, version: 1 },
          }),
        );

        const exprValues =
          ddbMock.commandCalls(UpdateCommand)[0].args[0].input
            .ExpressionAttributeValues!;
        expect(typeof exprValues[":definition"]).toBe("string");
        expect(JSON.parse(exprValues[":definition"])).toEqual(defObject);
      });

      test("accepts definition as STRING and persists the identical string (no double-encoding)", async () => {
        const defString = JSON.stringify(defObject);

        await invoke(
          makeEvent("updateWorkflow", {
            input: { workflowId: "wf-1", definition: defString, version: 1 },
          }),
        );

        const exprValues =
          ddbMock.commandCalls(UpdateCommand)[0].args[0].input
            .ExpressionAttributeValues!;
        expect(exprValues[":definition"]).toBe(defString);
      });

      test("still rejects an OBJECT definition missing nodes/edges arrays", async () => {
        await expect(
          invoke(
            makeEvent("updateWorkflow", {
              input: {
                workflowId: "wf-1",
                definition: { foo: "bar" },
                version: 1,
              },
            }),
          ),
        ).rejects.toThrow(/Invalid workflow definition/);
        expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      });

      test("persists configuration and metadata OBJECTS as JSON strings", async () => {
        const configuration = { parameters: { key1: "value1" } };
        const metadata = { category: "ops" };

        await invoke(
          makeEvent("updateWorkflow", {
            input: { workflowId: "wf-1", configuration, metadata, version: 1 },
          }),
        );

        const exprValues =
          ddbMock.commandCalls(UpdateCommand)[0].args[0].input
            .ExpressionAttributeValues!;
        expect(typeof exprValues[":configuration"]).toBe("string");
        expect(JSON.parse(exprValues[":configuration"])).toEqual(configuration);
        expect(typeof exprValues[":metadata"]).toBe("string");
        expect(JSON.parse(exprValues[":metadata"])).toEqual(metadata);
      });
    });
  });

  // ─── deleteWorkflow ────────────────────────────────────────────

  describe("deleteWorkflow", () => {
    test("succeeds when workflow is DRAFT", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { workflowId: "wf-1", orgId: "org-1", status: "DRAFT" },
      });
      ddbMock.on(DeleteCommand).resolves({});

      const result = await invoke(
        makeEvent("deleteWorkflow", { workflowId: "wf-1" }),
      );

      expect(result).toEqual({ success: true, message: expect.any(String) });
      expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(1);
    });

    test("throws error when workflow is PUBLISHED", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { workflowId: "wf-1", orgId: "org-1", status: "PUBLISHED" },
      });

      await expect(
        invoke(makeEvent("deleteWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/published/i);
    });
  });

  // ─── publishWorkflow ledger audit row ──────────────────────────

  describe("publishWorkflow ledger audit row (workflow-publish-approval)", () => {
    const definition = JSON.stringify({
      nodes: [
        { id: "n1", agentId: "agent-1", type: "agent" },
        { id: "n2", agentId: "agent-2", type: "agent" },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
    });

    function seedPublishable() {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition,
          version: 1,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-test": [
            { agentId: "agent-1", orgId: "org-1" },
            { agentId: "agent-2", orgId: "org-1" },
          ],
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "PUBLISHED",
          version: 2,
        },
      });
    }

    test("a successful publish writes a permit row for the workflow's org, decided by the caller", async () => {
      seedPublishable();

      await invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" }));

      expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
      expect(mockWriteAuditRow).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: "workflow-publish-approval",
          decision: "permit",
          targetAgent: "wf-1",
          orgId: "org-1",
          decidedBy: "user-123",
          workflowId: "wf-1",
        }),
      );
    });

    test("the row is written after the PUBLISHED status update", async () => {
      seedPublishable();
      mockWriteAuditRow.mockImplementation(async () => {
        expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
        return "finding-1";
      });

      await invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" }));

      expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
    });

    test("fails the mutation, with the ledger error, when the ledger write fails (fail-closed)", async () => {
      seedPublishable();
      mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));

      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/ledger down/);
    });

    test("a publish refused by validation writes no row", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: JSON.stringify({
            nodes: [{ id: "n1", type: "agent" }],
            edges: [],
          }),
          version: 1,
        },
      });

      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/validation/i);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });
  });

  // ─── publishWorkflow ───────────────────────────────────────────

  describe("publishWorkflow", () => {
    const validDefinition = JSON.stringify({
      nodes: [
        { id: "n1", agentId: "agent-1", type: "agent" },
        { id: "n2", agentId: "agent-2", type: "agent" },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
    });

    test("validates definition and updates status to PUBLISHED", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: validDefinition,
          version: 1,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-test": [
            { agentId: "agent-1", orgId: "org-1" },
            { agentId: "agent-2", orgId: "org-1" },
          ],
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "PUBLISHED",
          definition: validDefinition,
          version: 2,
        },
      });

      const result = await invoke(
        makeEvent("publishWorkflow", { workflowId: "wf-1" }),
      );

      expect(result.status).toBe("PUBLISHED");
    });

    test("returns validation errors for invalid definition (node missing agentId)", async () => {
      const invalidDef = JSON.stringify({
        nodes: [
          { id: "n1", type: "agent" }, // missing agentId
        ],
        edges: [],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: invalidDef,
          version: 1,
        },
      });

      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/validation/i);
    });

    test("rejects when any node has a placeholder- agentId", async () => {
      const placeholderDef = JSON.stringify({
        nodes: [{ id: "n1", agentId: "placeholder-foo", type: "agent" }],
        edges: [],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: placeholderDef,
          version: 1,
        },
      });

      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/placeholder.*n1/i);
    });

    test("accepts when all nodes have real (12-char alphanumeric) agentIds", async () => {
      const realDef = JSON.stringify({
        nodes: [
          { id: "n1", agentId: "a1b2c3d4e5f6", type: "agent" },
          { id: "n2", agentId: "z9y8x7w6v5u4", type: "agent" },
        ],
        edges: [{ id: "e1", source: "n1", target: "n2" }],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: realDef,
          version: 1,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-test": [
            { agentId: "a1b2c3d4e5f6", orgId: "org-1" },
            { agentId: "z9y8x7w6v5u4", orgId: "org-1" },
          ],
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "PUBLISHED",
          definition: realDef,
          version: 2,
        },
      });

      const result = await invoke(
        makeEvent("publishWorkflow", { workflowId: "wf-1" }),
      );

      expect(result.status).toBe("PUBLISHED");
    });

    test("rejects when one node has placeholder- among many real ones (full validation, not first-match)", async () => {
      const mixedDef = JSON.stringify({
        nodes: [
          { id: "n1", agentId: "a1b2c3d4e5f6", type: "agent" },
          { id: "n2", agentId: "z9y8x7w6v5u4", type: "agent" },
          { id: "n3", agentId: "placeholder-bad", type: "agent" },
        ],
        edges: [
          { id: "e1", source: "n1", target: "n2" },
          { id: "e2", source: "n2", target: "n3" },
        ],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: mixedDef,
          version: 1,
        },
      });

      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/placeholder.*n3/i);
    });

    test("rejects publish when a node agentId does not exist in the agents table (stays DRAFT)", async () => {
      const def = JSON.stringify({
        nodes: [
          { id: "n1", agentId: "real-agent-1", type: "agent" },
          { id: "n2", agentId: "ghost-agent", type: "agent" },
        ],
        edges: [{ id: "e1", source: "n1", target: "n2" }],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: def,
          version: 1,
        },
      });
      // Only real-agent-1 exists; ghost-agent is absent from the agents table
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-test": [{ agentId: "real-agent-1", orgId: "org-1" }],
        },
      });

      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/ghost-agent/i);

      // Must remain DRAFT — no status transition
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test("publishes when every node agentId resolves to an existing agent (queries agents table)", async () => {
      const def = JSON.stringify({
        nodes: [
          { id: "n1", agentId: "real-agent-1", type: "agent" },
          { id: "n2", agentId: "real-agent-2", type: "agent" },
        ],
        edges: [{ id: "e1", source: "n1", target: "n2" }],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: def,
          version: 1,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-test": [
            { agentId: "real-agent-1", orgId: "org-1" },
            { agentId: "real-agent-2", orgId: "org-1" },
          ],
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "PUBLISHED",
          version: 2,
        },
      });

      const result = await invoke(
        makeEvent("publishWorkflow", { workflowId: "wf-1" }),
      );

      expect(result.status).toBe("PUBLISHED");

      // Existence check must have queried the agents table
      const batchCalls = ddbMock.commandCalls(BatchGetCommand);
      expect(batchCalls.length).toBeGreaterThanOrEqual(1);
      expect(
        batchCalls[0].args[0].input.RequestItems!["citadel-agents-test"],
      ).toBeDefined();
    });
  });

  // ─── EventBridge events ────────────────────────────────────────

  describe("EventBridge events", () => {
    test("emits workflow.created event on createWorkflow", async () => {
      ddbMock.on(PutCommand).resolves({});

      await invoke(
        makeEvent("createWorkflow", {
          input: {
            name: "EB Test",
            orgId: "org-1",
            definition: JSON.stringify({ nodes: [], edges: [] }),
          },
        }),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(1);
      const entry = ebCalls[0].args[0].input.Entries![0];
      expect(entry.Source).toBe("citadel.workflows");
      expect(entry.DetailType).toBe("workflow.created");
    });

    test("emits workflow.updated event on updateWorkflow", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 1,
          status: "DRAFT",
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          name: "Updated",
          version: 2,
        },
      });

      await invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", name: "Updated", version: 1 },
        }),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(1);
      const entry = ebCalls[0].args[0].input.Entries![0];
      expect(entry.Source).toBe("citadel.workflows");
      expect(entry.DetailType).toBe("workflow.updated");
    });

    test("emits workflow.deleted event on deleteWorkflow", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { workflowId: "wf-1", orgId: "org-1", status: "DRAFT" },
      });
      ddbMock.on(DeleteCommand).resolves({});

      await invoke(makeEvent("deleteWorkflow", { workflowId: "wf-1" }));

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(1);
      const entry = ebCalls[0].args[0].input.Entries![0];
      expect(entry.Source).toBe("citadel.workflows");
      expect(entry.DetailType).toBe("workflow.deleted");
    });

    test("emits workflow.published event on publishWorkflow", async () => {
      const validDef = JSON.stringify({
        nodes: [
          { id: "n1", agentId: "a1", type: "agent" },
          { id: "n2", agentId: "a2", type: "agent" },
        ],
        edges: [{ id: "e1", source: "n1", target: "n2" }],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: validDef,
          version: 1,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-test": [
            { agentId: "a1", orgId: "org-1" },
            { agentId: "a2", orgId: "org-1" },
          ],
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "PUBLISHED",
          version: 2,
        },
      });

      await invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" }));

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(1);
      const entry = ebCalls[0].args[0].input.Entries![0];
      expect(entry.Source).toBe("citadel.workflows");
      expect(entry.DetailType).toBe("workflow.published");
    });
  });

  // ─── publishWorkflow version condition (Continuum 4cb8) ────────

  describe("publishWorkflow version condition (CIT-633)", () => {
    const validDef = JSON.stringify({
      nodes: [
        { id: "n1", agentId: "a1", type: "agent" },
        { id: "n2", agentId: "a2", type: "agent" },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
    });

    function seed() {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: validDef,
          version: 7,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-test": [
            { agentId: "a1", orgId: "org-1" },
            { agentId: "a2", orgId: "org-1" },
          ],
        },
      });
    }

    test("the PUBLISHED write is conditional on the version that was validated", async () => {
      seed();
      ddbMock.on(UpdateCommand).resolves({
        Attributes: { workflowId: "wf-1", orgId: "org-1", version: 8 },
      });

      await invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" }));

      const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
      expect(input.ConditionExpression).toBe("#version = :validatedVersion");
      expect(input.ExpressionAttributeValues).toMatchObject({
        ":validatedVersion": 7,
        ":nextVersion": 8,
      });
    });

    test("a concurrent edit becomes a Conflict error with no event and no ledger row", async () => {
      seed();
      ddbMock.on(UpdateCommand).rejects(
        Object.assign(new Error("cond"), {
          name: "ConditionalCheckFailedException",
        }),
      );

      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/Conflict: workflow was modified concurrently/);
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    test("an unrelated write error is rethrown unchanged", async () => {
      seed();
      ddbMock.on(UpdateCommand).rejects(new Error("ddb unavailable"));

      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow("ddb unavailable");
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });
  });

  // ─── updateWorkflowConfiguration ──────────────────────────────

  describe("updateWorkflowConfiguration", () => {
    test("shallow merges config at top-level keys and uses optimistic lock via version", async () => {
      const existingConfig = JSON.stringify({
        integrations: { int1: { endpoint: "https://old.com" } },
        credentials: { cred1: "secret-ref-1" },
      });
      const newConfig = JSON.stringify({
        integrations: { int2: { endpoint: "https://new.com" } },
        parameters: { key1: "value1" },
      });
      // GetCommand returns existing workflow with config
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 3,
          status: "DRAFT",
          configuration: existingConfig,
        },
      });
      // UpdateCommand returns merged result
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 4,
          status: "DRAFT",
          configuration: JSON.stringify({
            integrations: { int2: { endpoint: "https://new.com" } },
            credentials: { cred1: "secret-ref-1" },
            parameters: { key1: "value1" },
          }),
        },
      });

      const result = await invoke(
        makeEvent("updateWorkflowConfiguration", {
          workflowId: "wf-1",
          configuration: newConfig,
          version: 3,
        }),
      );

      expect(result.version).toBe(4);
      // Verify UpdateCommand was called with version condition
      const updateCalls = ddbMock.commandCalls(UpdateCommand);
      expect(updateCalls).toHaveLength(1);
      const updateInput = updateCalls[0].args[0].input;
      expect(updateInput.ConditionExpression).toContain("version");
    });

    // Chatter-producer stamping fix (remaining-producers sweep): the
    // publisher refuses to forward any EventBridge detail lacking orgId.
    // This second workflow.updated call site (configuration-only updates)
    // previously carried only workflowId/userId/changes.
    test("workflow.updated carries detail.orgId from the caller's custom:organization claim", async () => {
      callerOrg = "org-1";
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 3,
          status: "DRAFT",
          configuration: "{}",
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 4,
          status: "DRAFT",
          configuration: "{}",
        },
      });

      await invoke(
        makeEvent("updateWorkflowConfiguration", {
          workflowId: "wf-1",
          configuration: "{}",
          version: 3,
        }),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(1);
      const entry = ebCalls[0].args[0].input.Entries![0];
      const detail = JSON.parse(entry.Detail!);
      expect(detail.orgId).toBe("org-1");
    });
  });

  // ─── importBlueprint ──────────────────────────────────────────

  describe("importBlueprint", () => {
    const blueprintDef = JSON.stringify({
      nodes: [
        { id: "n1", agentId: "agent-1", type: "agent" },
        { id: "n2", agentId: "agent-2", type: "agent" },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
    });

    test("deep-copies definition from PUBLISHED blueprint, sets DRAFT, isBlueprint=false, appends workflowId to app workflowIds, emits workflow.imported", async () => {
      ddbMock
        .on(GetCommand)
        .resolvesOnce({
          Item: {
            workflowId: "bp-1",
            orgId: "org-1",
            name: "My Blueprint",
            status: "PUBLISHED",
            isBlueprint: "true",
            definition: blueprintDef,
            metadata: JSON.stringify({ category: "data-processing" }),
            version: 2,
          },
        })
        .resolvesOnce({
          Item: {
            appId: "app-1",
            orgId: "org-1",
            name: "My App",
            workflowIds: ["wf-existing"],
            version: 1,
          },
        })
        // CIT-286: fallback for binding service's additional GetCommand reads
        .resolves({
          Item: { workflowIds: [], orgId: "org-1", status: "DRAFT" },
        });
      ddbMock.on(PutCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});

      const result = await invoke(
        makeEvent("importBlueprint", { blueprintId: "bp-1", appId: "app-1" }),
      );

      // New workflow created as DRAFT, not a blueprint
      expect(result.status).toBe("DRAFT");
      expect(result.isBlueprint).toBe("false");
      expect(result.workflowId).toBeDefined();
      expect(result.workflowId).not.toBe("bp-1"); // new UUID
      expect(result.name).toBe("My Blueprint (Copy)"); // default name
      expect(result.appId).toBe("app-1");

      // Definition is deep-copied
      expect(result.definition).toBe(blueprintDef);

      // PutCommand for new workflow + TransactWriteCommand for binding
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
      expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);

      // EventBridge: app.workflow.bound (from binding service) + workflow.imported
      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(2);
      const allEntries = ebCalls.flatMap((c) => c.args[0].input.Entries || []);
      const detailTypes = allEntries.map((e) => e?.DetailType);
      expect(detailTypes).toContain("workflow.imported");
      expect(detailTypes).toContain("app.workflow.bound");
    });

    test("rejects draft blueprints", async () => {
      ddbMock.on(GetCommand).resolvesOnce({
        Item: {
          workflowId: "bp-draft",
          orgId: "org-1",
          name: "Draft Blueprint",
          status: "DRAFT",
          isBlueprint: "true",
          definition: blueprintDef,
          version: 1,
        },
      });

      await expect(
        invoke(
          makeEvent("importBlueprint", {
            blueprintId: "bp-draft",
            appId: "app-1",
          }),
        ),
      ).rejects.toThrow(/Access denied/i);
    });

    test("rejects wrong orgId (throws Access denied)", async () => {
      ddbMock
        .on(GetCommand)
        .resolvesOnce({
          Item: {
            workflowId: "bp-1",
            orgId: "org-1",
            name: "Blueprint",
            status: "PUBLISHED",
            isBlueprint: "true",
            definition: blueprintDef,
            version: 2,
          },
        })
        .resolvesOnce({
          Item: {
            appId: "app-1",
            orgId: "org-other", // different org
            name: "Other App",
            workflowIds: [],
            version: 1,
          },
        });

      await expect(
        invoke(
          makeEvent("importBlueprint", { blueprintId: "bp-1", appId: "app-1" }),
        ),
      ).rejects.toThrow(/Access denied/i);
    });

    // Finding b7ef1a41: importBlueprint's inline org compare had no admin
    // bypass. Converted to the shared assertRowOrg gate.
    test("admin caller may import a blueprint into an app belonging to a different org while the role gate is shadow", async () => {
      ddbMock
        .on(GetCommand)
        .resolvesOnce({
          Item: {
            workflowId: "bp-1",
            orgId: "org-1",
            name: "Blueprint",
            status: "PUBLISHED",
            isBlueprint: "true",
            definition: blueprintDef,
            version: 2,
          },
        })
        .resolvesOnce({
          Item: {
            appId: "app-1",
            orgId: "org-other",
            name: "Other App",
            workflowIds: [],
            version: 1,
          },
        })
        // CIT-286: fallback for binding service's additional GetCommand reads
        .resolves({
          Item: { workflowIds: [], orgId: "org-1", status: "DRAFT" },
        });
      ddbMock.on(PutCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});

      const adminEvent = {
        info: { fieldName: "importBlueprint" },
        arguments: { blueprintId: "bp-1", appId: "app-1" },
        identity: {
          sub: "admin-1",
          claims: { sub: "admin-1", "cognito:groups": ["admin"] },
        },
      } as unknown as HandlerEvent;

      const result = await invoke(adminEvent);
      expect(result.appId).toBe("app-1");
      expect(result.orgId).toBe("org-other");
    });

    test("strict refuses an admin importing a blueprint into another org's app: no write (CIT-657 PR 4)", async () => {
      mockRoleGateMode.mockResolvedValue("strict");
      ddbMock
        .on(GetCommand)
        .resolvesOnce({
          Item: {
            workflowId: "bp-1",
            orgId: "org-1",
            name: "Blueprint",
            status: "PUBLISHED",
            isBlueprint: "true",
            definition: blueprintDef,
            version: 2,
          },
        })
        .resolvesOnce({
          Item: {
            appId: "app-1",
            orgId: "org-other",
            name: "Other App",
            workflowIds: [],
            version: 1,
          },
        })
        .resolves({
          Item: { workflowIds: [], orgId: "org-1", status: "DRAFT" },
        });
      ddbMock.on(PutCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});

      const adminEvent = {
        info: { fieldName: "importBlueprint" },
        arguments: { blueprintId: "bp-1", appId: "app-1" },
        identity: {
          sub: "admin-1",
          "custom:organization": "org-admin",
          claims: {
            sub: "admin-1",
            "custom:organization": "org-admin",
            "cognito:groups": ["admin"],
          },
        },
      } as unknown as HandlerEvent;

      await expect(invoke(adminEvent)).rejects.toThrow("Access denied");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    });

    test("org-less (unresolvable) caller is denied", async () => {
      mockCallerOrgUnresolvable();
      ddbMock
        .on(GetCommand)
        .resolvesOnce({
          Item: {
            workflowId: "bp-1",
            orgId: "org-1",
            name: "Blueprint",
            status: "PUBLISHED",
            isBlueprint: "true",
            definition: blueprintDef,
            version: 2,
          },
        })
        .resolvesOnce({
          Item: {
            appId: "app-1",
            orgId: "org-1",
            name: "App",
            workflowIds: [],
            version: 1,
          },
        });

      await expect(
        invoke(
          makeEvent("importBlueprint", { blueprintId: "bp-1", appId: "app-1" }),
        ),
      ).rejects.toThrow(/Access denied/i);
    });

    test("non-admin same-org caller may import the blueprint", async () => {
      ddbMock
        .on(GetCommand)
        .resolvesOnce({
          Item: {
            workflowId: "bp-1",
            orgId: "org-1",
            name: "Blueprint",
            status: "PUBLISHED",
            isBlueprint: "true",
            definition: blueprintDef,
            version: 2,
          },
        })
        .resolvesOnce({
          Item: {
            appId: "app-1",
            orgId: "org-1",
            name: "App",
            workflowIds: [],
            version: 1,
          },
        })
        // CIT-286: fallback for binding service reads
        .resolves({
          Item: { workflowIds: [], orgId: "org-1", status: "DRAFT" },
        });
      ddbMock.on(PutCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});

      const result = await invoke(
        makeEvent("importBlueprint", { blueprintId: "bp-1", appId: "app-1" }),
      );
      expect(result.orgId).toBe("org-1");
    });

    test("applies agentMapping to rewrite placeholder node agentIds to real agentIds", async () => {
      const placeholderDef = JSON.stringify({
        nodes: [
          { id: "n1", agentId: "placeholder-writer", type: "agent" },
          { id: "n2", agentId: "placeholder-reviewer", type: "agent" },
        ],
        edges: [{ id: "e1", source: "n1", target: "n2" }],
      });
      ddbMock
        .on(GetCommand)
        .resolvesOnce({
          Item: {
            workflowId: "bp-1",
            orgId: "org-1",
            name: "BP",
            status: "PUBLISHED",
            isBlueprint: "true",
            definition: placeholderDef,
            version: 2,
          },
        })
        .resolvesOnce({
          Item: {
            appId: "app-1",
            orgId: "org-1",
            name: "App",
            workflowIds: [],
            version: 1,
          },
        })
        // CIT-286: fallback for binding service reads
        .resolves({
          Item: { workflowIds: [], orgId: "org-1", status: "DRAFT" },
        });
      ddbMock.on(PutCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});

      const result = await invoke(
        makeEvent("importBlueprint", {
          blueprintId: "bp-1",
          appId: "app-1",
          agentMapping: JSON.stringify({
            "placeholder-writer": "real-agent-1",
            "placeholder-reviewer": "real-agent-2",
          }),
        }),
      );

      const parsed = JSON.parse(result.definition as string);
      expect(parsed.nodes[0].agentId).toBe("real-agent-1");
      expect(parsed.nodes[1].agentId).toBe("real-agent-2");
      // Persisted definition must also be remapped
      const putItem = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item;
      expect(JSON.parse(putItem!.definition).nodes[0].agentId).toBe(
        "real-agent-1",
      );
    });

    test("leaves unmapped node agentIds unchanged when applying agentMapping", async () => {
      const mixedDef = JSON.stringify({
        nodes: [
          { id: "n1", agentId: "placeholder-writer", type: "agent" },
          { id: "n2", agentId: "already-real", type: "agent" },
        ],
        edges: [{ id: "e1", source: "n1", target: "n2" }],
      });
      ddbMock
        .on(GetCommand)
        .resolvesOnce({
          Item: {
            workflowId: "bp-1",
            orgId: "org-1",
            name: "BP",
            status: "PUBLISHED",
            isBlueprint: "true",
            definition: mixedDef,
            version: 2,
          },
        })
        .resolvesOnce({
          Item: {
            appId: "app-1",
            orgId: "org-1",
            name: "App",
            workflowIds: [],
            version: 1,
          },
        })
        // CIT-286: fallback for binding service reads
        .resolves({
          Item: { workflowIds: [], orgId: "org-1", status: "DRAFT" },
        });
      ddbMock.on(PutCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});

      const result = await invoke(
        makeEvent("importBlueprint", {
          blueprintId: "bp-1",
          appId: "app-1",
          agentMapping: JSON.stringify({
            "placeholder-writer": "real-agent-1",
          }),
        }),
      );

      const parsed = JSON.parse(result.definition as string);
      expect(parsed.nodes[0].agentId).toBe("real-agent-1");
      expect(parsed.nodes[1].agentId).toBe("already-real");
    });
  });

  // ─── importWorkflow ────────────────────────────────────────────

  describe("importWorkflow", () => {
    test("validates JSON structure, generates new UUID, sets version=1, status=DRAFT", async () => {
      const workflowJson = JSON.stringify({
        name: "Imported Workflow",
        description: "From export",
        definition: JSON.stringify({
          nodes: [{ id: "n1", agentId: "a1", type: "agent" }],
          edges: [],
        }),
        configuration: null,
        metadata: null,
      });
      ddbMock.on(PutCommand).resolves({});

      const result = await invoke(
        makeEvent("importWorkflow", {
          input: { orgId: "org-1", workflowJson, name: "Custom Name" },
        }),
      );

      expect(result.workflowId).toBeDefined();
      expect(result.version).toBe(1);
      expect(result.status).toBe("DRAFT");
      expect(result.name).toBe("Custom Name");
      expect(result.orgId).toBe("org-1");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    // Org derivation (finding 2c262386 lower set, primary case): importWorkflow
    // let a caller plant a DRAFT workflow into ANOTHER tenant's workspace by
    // setting input.orgId=victim. Must derive orgId from identity and REJECT
    // a mismatched client value — zero writes.
    test("rejects a mismatched input.orgId and does not persist (plant-into-foreign-org attempt)", async () => {
      const workflowJson = JSON.stringify({
        name: "Planted Workflow",
        definition: JSON.stringify({
          nodes: [{ id: "n1", agentId: "a1", type: "agent" }],
          edges: [],
        }),
      });

      await expect(
        invoke(
          makeEvent("importWorkflow", {
            input: { orgId: "org-victim", workflowJson },
          }),
        ),
      ).rejects.toThrow(/Access denied|orgId/i);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("derives orgId from identity when input.orgId is absent", async () => {
      const workflowJson = JSON.stringify({
        name: "No OrgId Import",
        definition: JSON.stringify({
          nodes: [{ id: "n1", agentId: "a1", type: "agent" }],
          edges: [],
        }),
      });
      ddbMock.on(PutCommand).resolves({});

      const result = await invoke(
        makeEvent("importWorkflow", { input: { workflowJson } }),
      );

      expect(result.orgId).toBe("org-1");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    test("fails closed when caller org is unresolvable", async () => {
      mockCallerOrgUnresolvable();
      const workflowJson = JSON.stringify({
        name: "Unresolvable",
        definition: JSON.stringify({ nodes: [], edges: [] }),
      });

      await expect(
        invoke(
          makeEvent("importWorkflow", {
            input: { orgId: "org-1", workflowJson },
          }),
        ),
      ).rejects.toThrow(/Access denied|orgId|organization/i);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });
  });

  // ─── exportWorkflow ────────────────────────────────────────────

  describe("exportWorkflow", () => {
    test("returns workflow as JSON and verifies org access", async () => {
      const definition = JSON.stringify({ nodes: [], edges: [] });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          name: "Export Me",
          definition,
          configuration: null,
          metadata: null,
          status: "DRAFT",
          version: 1,
        },
      });

      const result = await invoke(
        makeEvent("exportWorkflow", { workflowId: "wf-1" }),
      );

      // Should return the workflow data as JSON
      expect(result).toBeDefined();
      const parsed = typeof result === "string" ? JSON.parse(result) : result;
      expect(parsed.name).toBe("Export Me");
      expect(parsed.definition).toBe(definition);
    });
  });

  // ─── getWorkflowVersion ────────────────────────────────────────

  describe("getWorkflowVersion", () => {
    test("extracts correct version from versionHistory array", async () => {
      const v1Def = JSON.stringify({
        nodes: [{ id: "n1", agentId: "a1", type: "agent" }],
        edges: [],
      });
      const v2Def = JSON.stringify({
        nodes: [
          { id: "n1", agentId: "a1", type: "agent" },
          { id: "n2", agentId: "a2", type: "agent" },
        ],
        edges: [],
      });
      const currentDef = JSON.stringify({ nodes: [], edges: [] });

      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          name: "Versioned Workflow",
          definition: currentDef,
          version: 3,
          versionHistory: [
            {
              version: 1,
              definition: v1Def,
              updatedAt: "2024-01-01T00:00:00Z",
              updatedBy: "user-1",
            },
            {
              version: 2,
              definition: v2Def,
              updatedAt: "2024-01-02T00:00:00Z",
              updatedBy: "user-1",
            },
          ],
        },
      });

      const result = await invoke(
        makeEvent("getWorkflowVersion", { workflowId: "wf-1", version: 1 }),
      );

      expect(result.definition).toBe(v1Def);
      expect(result.workflowId).toBe("wf-1");
    });
  });

  // ─── versioning ─────────────────────────────────────────────────

  describe("versioning", () => {
    const oldDef = JSON.stringify({
      nodes: [{ id: "n1", agentId: "a1", type: "agent" }],
      edges: [],
    });
    const newDef = JSON.stringify({
      nodes: [
        { id: "n1", agentId: "a1", type: "agent" },
        { id: "n2", agentId: "a2", type: "agent" },
      ],
      edges: [],
    });

    test("updateWorkflow appends previous state to versionHistory before updating", async () => {
      // Existing workflow at version 2 with one history entry
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 2,
          status: "DRAFT",
          definition: oldDef,
          updatedAt: "2024-01-02T00:00:00Z",
          createdBy: "user-123",
          versionHistory: [
            {
              version: 1,
              definition: '{"nodes":[],"edges":[]}',
              updatedAt: "2024-01-01T00:00:00Z",
              updatedBy: "user-123",
            },
          ],
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          name: "Updated",
          version: 3,
          status: "DRAFT",
          definition: newDef,
        },
      });

      await invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", definition: newDef, version: 2 },
        }),
      );

      // Verify the UpdateCommand includes versionHistory append
      const updateCalls = ddbMock.commandCalls(UpdateCommand);
      expect(updateCalls).toHaveLength(1);
      const updateInput = updateCalls[0].args[0].input;
      const updateExpr = updateInput.UpdateExpression as string;
      expect(updateExpr).toContain("versionHistory");
    });

    test("versionHistory entry contains correct version, definition, updatedAt, updatedBy fields", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 2,
          status: "DRAFT",
          definition: oldDef,
          updatedAt: "2024-06-15T10:30:00Z",
          createdBy: "user-123",
          versionHistory: [],
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 3,
          definition: newDef,
        },
      });

      await invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", definition: newDef, version: 2 },
        }),
      );

      const updateCalls = ddbMock.commandCalls(UpdateCommand);
      const exprValues =
        updateCalls[0].args[0].input.ExpressionAttributeValues!;
      const historyEntry = exprValues[":historyEntry"];
      expect(historyEntry).toBeDefined();
      expect(historyEntry).toEqual([
        {
          version: 2,
          definition: oldDef,
          updatedAt: "2024-06-15T10:30:00Z",
          updatedBy: "user-123",
        },
      ]);
    });

    test("getWorkflowVersion returns correct historical definition from versionHistory", async () => {
      const v1Def = JSON.stringify({ nodes: [], edges: [] });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          version: 3,
          definition: newDef,
          versionHistory: [
            {
              version: 1,
              definition: v1Def,
              updatedAt: "2024-01-01T00:00:00Z",
              updatedBy: "user-1",
            },
            {
              version: 2,
              definition: oldDef,
              updatedAt: "2024-01-02T00:00:00Z",
              updatedBy: "user-1",
            },
          ],
        },
      });

      const result = await invoke(
        makeEvent("getWorkflowVersion", { workflowId: "wf-1", version: 2 }),
      );

      expect(result.version).toBe(2);
      expect(result.definition).toBe(oldDef);
      expect(result.workflowId).toBe("wf-1");
    });
  });

  // ─── C19: listBlueprints org-scoping ─────────────────────────────
  // Finding C19: non-admin callers must see only their own org + 'system'
  // blueprints. Admin callers see all.

  describe("listBlueprints org-scoping (C19)", () => {
    const systemBp = {
      workflowId: "bp-system",
      isBlueprint: "true",
      orgId: "system",
      name: "System Blueprint",
    };
    const ownOrgBp = {
      workflowId: "bp-own",
      isBlueprint: "true",
      orgId: "org-1",
      name: "Own Org Blueprint",
    };
    const foreignOrgBp = {
      workflowId: "bp-foreign",
      isBlueprint: "true",
      orgId: "org-foreign",
      name: "Foreign Org Blueprint",
    };

    test("non-admin sees own org + system blueprints, NOT foreign org blueprints", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [systemBp, ownOrgBp, foreignOrgBp],
      });

      const result = await invoke(makeEvent("listBlueprints", {}));

      expect(result.items).toHaveLength(2);
      const ids = result.items.map(
        (i: Record<string, unknown>) => i.workflowId,
      );
      expect(ids).toContain("bp-system");
      expect(ids).toContain("bp-own");
      expect(ids).not.toContain("bp-foreign");
    });

    test("admin sees all blueprints regardless of orgId", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [systemBp, ownOrgBp, foreignOrgBp],
      });

      const adminEvent = {
        info: { fieldName: "listBlueprints" },
        arguments: {},
        identity: {
          sub: "admin-1",
          claims: { sub: "admin-1", "cognito:groups": ["admin"] },
        },
      } as unknown as HandlerEvent;

      const result = await invoke(adminEvent);
      expect(result.items).toHaveLength(3);
    });

    test("non-admin caller with no resolvable org is denied", async () => {
      mockCallerOrgUnresolvable();
      ddbMock.on(QueryCommand).resolves({ Items: [systemBp] });

      await expect(invoke(makeEvent("listBlueprints", {}))).rejects.toThrow(
        /organisation|org/i,
      );
    });
  });

  // ─── C17: importBlueprint source-blueprint org-scoping ─────────
  // Finding C17: the source blueprint must be PUBLISHED AND belong to the
  // caller's org or be orgId='system'. Missing and foreign blueprints
  // return the same CrossOrgAccessError (no existence oracle).

  describe("importBlueprint source-blueprint org-scoping (C17)", () => {
    const blueprintDef = JSON.stringify({
      nodes: [{ id: "n1", agentId: "agent-1", type: "agent" }],
      edges: [],
    });

    test("non-admin can import a system blueprint into own-org app", async () => {
      ddbMock
        .on(GetCommand)
        .resolvesOnce({
          Item: {
            workflowId: "bp-sys",
            orgId: "system",
            name: "System BP",
            status: "PUBLISHED",
            isBlueprint: "true",
            definition: blueprintDef,
            version: 2,
          },
        })
        .resolvesOnce({
          Item: {
            appId: "app-1",
            orgId: "org-1",
            name: "My App",
            workflowIds: [],
            version: 1,
          },
        })
        // CIT-286: fallback for binding service reads
        .resolves({
          Item: { workflowIds: [], orgId: "org-1", status: "DRAFT" },
        });
      ddbMock.on(PutCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});

      const result = await invoke(
        makeEvent("importBlueprint", { blueprintId: "bp-sys", appId: "app-1" }),
      );

      expect(result.status).toBe("DRAFT");
      expect(result.orgId).toBe("org-1");
    });

    test("non-admin CANNOT import a foreign-org blueprint (throws Access denied, identical to missing)", async () => {
      ddbMock.on(GetCommand).resolvesOnce({
        Item: {
          workflowId: "bp-foreign",
          orgId: "org-other",
          name: "Foreign BP",
          status: "PUBLISHED",
          isBlueprint: "true",
          definition: blueprintDef,
          version: 2,
        },
      });

      await expect(
        invoke(
          makeEvent("importBlueprint", {
            blueprintId: "bp-foreign",
            appId: "app-1",
          }),
        ),
      ).rejects.toThrow(/Access denied/i);
      // No writes should have occurred
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("missing blueprint throws same Access denied as foreign (no existence oracle)", async () => {
      ddbMock.on(GetCommand).resolvesOnce({ Item: undefined });

      await expect(
        invoke(
          makeEvent("importBlueprint", {
            blueprintId: "bp-nonexistent",
            appId: "app-1",
          }),
        ),
      ).rejects.toThrow(/Access denied/i);
    });

    test("non-admin can import own-org PUBLISHED blueprint", async () => {
      ddbMock
        .on(GetCommand)
        .resolvesOnce({
          Item: {
            workflowId: "bp-own",
            orgId: "org-1",
            name: "Own BP",
            status: "PUBLISHED",
            isBlueprint: "true",
            definition: blueprintDef,
            version: 2,
          },
        })
        .resolvesOnce({
          Item: {
            appId: "app-1",
            orgId: "org-1",
            name: "My App",
            workflowIds: [],
            version: 1,
          },
        })
        // CIT-286: fallback for binding service reads
        .resolves({
          Item: { workflowIds: [], orgId: "org-1", status: "DRAFT" },
        });
      ddbMock.on(PutCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});

      const result = await invoke(
        makeEvent("importBlueprint", { blueprintId: "bp-own", appId: "app-1" }),
      );

      expect(result.status).toBe("DRAFT");
    });

    test("admin can import a foreign-org blueprint into a foreign-org app while the role gate is shadow", async () => {
      ddbMock
        .on(GetCommand)
        .resolvesOnce({
          Item: {
            workflowId: "bp-foreign",
            orgId: "org-other",
            name: "Foreign BP",
            status: "PUBLISHED",
            isBlueprint: "true",
            definition: blueprintDef,
            version: 2,
          },
        })
        .resolvesOnce({
          Item: {
            appId: "app-1",
            orgId: "org-other",
            name: "Other App",
            workflowIds: [],
            version: 1,
          },
        })
        // CIT-286: fallback for binding service reads
        .resolves({
          Item: { workflowIds: [], orgId: "org-1", status: "DRAFT" },
        });
      ddbMock.on(PutCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});

      const adminEvent = {
        info: { fieldName: "importBlueprint" },
        arguments: { blueprintId: "bp-foreign", appId: "app-1" },
        identity: {
          sub: "admin-1",
          claims: { sub: "admin-1", "cognito:groups": ["admin"] },
        },
      } as unknown as HandlerEvent;

      const result = await invoke(adminEvent);
      expect(result.orgId).toBe("org-other");
    });
  });

  // ─── H21: verifyAgentsExist org-scoping ────────────────────────
  // Finding H21: agents whose orgId differs from the workflow's orgId
  // (and is not 'All Organizations') are treated as missing.

  describe("verifyAgentsExist org-scoping (H21)", () => {
    test("agent with 'All Organizations' orgId passes for any workflow org", async () => {
      const def = JSON.stringify({
        nodes: [{ id: "n1", agentId: "shared-agent", type: "agent" }],
        edges: [],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: def,
          version: 1,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-test": [
            { agentId: "shared-agent", orgId: "All Organizations" },
          ],
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "PUBLISHED",
          version: 2,
        },
      });

      const result = await invoke(
        makeEvent("publishWorkflow", { workflowId: "wf-1" }),
      );
      expect(result.status).toBe("PUBLISHED");
    });

    test("agent from a foreign org is treated as missing (not foreign — no existence oracle)", async () => {
      const def = JSON.stringify({
        nodes: [
          { id: "n1", agentId: "own-agent", type: "agent" },
          { id: "n2", agentId: "foreign-agent", type: "agent" },
        ],
        edges: [{ id: "e1", source: "n1", target: "n2" }],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: def,
          version: 1,
        },
      });
      // foreign-agent exists but belongs to org-other
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-test": [
            { agentId: "own-agent", orgId: "org-1" },
            { agentId: "foreign-agent", orgId: "org-other" },
          ],
        },
      });

      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/foreign-agent/i);
      // Must remain DRAFT
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test("mix of own-org, All Organizations, and foreign-org agents: only foreign fails", async () => {
      const def = JSON.stringify({
        nodes: [
          { id: "n1", agentId: "own-agent", type: "agent" },
          { id: "n2", agentId: "shared-agent", type: "agent" },
          { id: "n3", agentId: "foreign-agent", type: "agent" },
        ],
        edges: [
          { id: "e1", source: "n1", target: "n2" },
          { id: "e2", source: "n2", target: "n3" },
        ],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: def,
          version: 1,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-test": [
            { agentId: "own-agent", orgId: "org-1" },
            { agentId: "shared-agent", orgId: "All Organizations" },
            { agentId: "foreign-agent", orgId: "org-other" },
          ],
        },
      });

      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/foreign-agent/i);
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test("agent record with no orgId is treated as missing", async () => {
      const def = JSON.stringify({
        nodes: [{ id: "n1", agentId: "no-org-agent", type: "agent" }],
        edges: [],
      });
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          definition: def,
          version: 1,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-test": [
            { agentId: "no-org-agent" }, // no orgId field
          ],
        },
      });

      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/no-org-agent/i);
    });
  });

  // ─── listAppWorkflows ──────────────────────────────────────────

  describe("listAppWorkflows", () => {
    test("fetches app by appId, then BatchGetItem for workflows by workflowIds", async () => {
      // GetCommand returns the app
      ddbMock.on(GetCommand).resolves({
        Item: {
          appId: "app-1",
          orgId: "org-1",
          name: "My App",
          workflowIds: ["wf-1", "wf-2"],
          version: 1,
        },
      });
      // BatchGetCommand returns the workflows
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-workflows-test": [
            {
              workflowId: "wf-1",
              orgId: "org-1",
              name: "Workflow 1",
              status: "DRAFT",
            },
            {
              workflowId: "wf-2",
              orgId: "org-1",
              name: "Workflow 2",
              status: "PUBLISHED",
            },
          ],
        },
      });

      const result = await invoke<Record<string, unknown>[]>(
        makeEvent("listAppWorkflows", { appId: "app-1" }),
      );

      expect(result).toHaveLength(2);
      expect(result[0].workflowId).toBe("wf-1");
      expect(result[1].workflowId).toBe("wf-2");

      // Verify BatchGetCommand was called
      expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(1);
    });

    // Finding b7ef1a41: listAppWorkflows's inline org compare had no admin
    // bypass. Converted to the shared assertRowOrg gate.
    test("admin caller may list workflows for an app belonging to a different org", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          appId: "app-1",
          orgId: "org-other",
          name: "Other App",
          workflowIds: ["wf-1"],
          version: 1,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-workflows-test": [
            {
              workflowId: "wf-1",
              orgId: "org-other",
              name: "Workflow 1",
              status: "DRAFT",
            },
          ],
        },
      });

      const adminEvent = {
        info: { fieldName: "listAppWorkflows" },
        arguments: { appId: "app-1" },
        identity: {
          sub: "admin-1",
          claims: { sub: "admin-1", "cognito:groups": ["admin"] },
        },
      } as unknown as HandlerEvent;

      const result = await invoke<Record<string, unknown>[]>(adminEvent);
      expect(result).toHaveLength(1);
    });

    test("non-admin cross-org caller is denied and issues zero BatchGetCommands", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          appId: "app-1",
          orgId: "org-other",
          name: "Other App",
          workflowIds: ["wf-1"],
          version: 1,
        },
      });

      await expect(
        invoke(makeEvent("listAppWorkflows", { appId: "app-1" })),
      ).rejects.toThrow(/Access denied/i);
      expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
    });

    test("org-less (unresolvable) caller is denied", async () => {
      mockCallerOrgUnresolvable();
      ddbMock.on(GetCommand).resolves({
        Item: {
          appId: "app-1",
          orgId: "org-1",
          name: "My App",
          workflowIds: ["wf-1"],
          version: 1,
        },
      });

      await expect(
        invoke(makeEvent("listAppWorkflows", { appId: "app-1" })),
      ).rejects.toThrow(/Access denied/i);
      expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
    });

    test("non-admin caller never receives a workflow row from another org or without an orgId", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          appId: "app-1",
          orgId: "org-1",
          name: "My App",
          workflowIds: ["wf-own", "wf-foreign", "wf-unstamped"],
          version: 1,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-workflows-test": [
            { workflowId: "wf-own", orgId: "org-1", name: "Own" },
            { workflowId: "wf-foreign", orgId: "org-2", name: "Foreign" },
            { workflowId: "wf-unstamped", name: "Unstamped" },
          ],
        },
      });

      const result = await invoke<Record<string, unknown>[]>(
        makeEvent("listAppWorkflows", { appId: "app-1" }),
      );

      expect(result.map((w) => w.workflowId)).toEqual(["wf-own"]);
    });

    test("admin caller still receives every listed workflow row", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          appId: "app-1",
          orgId: "org-1",
          name: "My App",
          workflowIds: ["wf-own", "wf-foreign"],
          version: 1,
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-workflows-test": [
            { workflowId: "wf-own", orgId: "org-1", name: "Own" },
            { workflowId: "wf-foreign", orgId: "org-2", name: "Foreign" },
          ],
        },
      });
      const adminEvent = {
        info: { fieldName: "listAppWorkflows" },
        arguments: { appId: "app-1" },
        identity: {
          sub: "admin-1",
          claims: { sub: "admin-1", "cognito:groups": ["admin"] },
        },
      } as unknown as HandlerEvent;

      const result = await invoke<Record<string, unknown>[]>(adminEvent);

      expect(result).toHaveLength(2);
    });
  });
  // ─── unpublishWorkflow ─────────────────────────────────────────

  describe("unpublishWorkflow", () => {
    // The table names are read from the environment when the module loads,
    // before this suite sets them, so the reads are told apart by key shape.
    let workflowRow: Record<string, unknown> | undefined;
    let appRow: Record<string, unknown> | undefined;
    let appReadError: Error | undefined;

    function seedWorkflow(extra: Record<string, unknown> = {}) {
      workflowRow = {
        workflowId: "wf-1",
        orgId: "org-1",
        status: "PUBLISHED",
        version: 4,
        ...extra,
      };
      installReads();
    }

    function seedApp(item: Record<string, unknown> | undefined) {
      appRow = item ? { appId: "app-1", orgId: "org-1", ...item } : undefined;
      installReads();
    }

    function installReads() {
      ddbMock.on(GetCommand).callsFake((input) => {
        if ("workflowId" in input.Key) {
          return workflowRow ? { Item: workflowRow } : {};
        }
        if (appReadError) throw appReadError;
        return appRow ? { Item: appRow } : {};
      });
    }

    function appReads() {
      return ddbMock
        .commandCalls(GetCommand)
        .filter((c) => "appId" in c.args[0].input.Key);
    }

    beforeEach(() => {
      workflowRow = undefined;
      appRow = undefined;
      appReadError = undefined;
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          version: 5,
        },
      });
    });

    test("moves a PUBLISHED workflow back to DRAFT and bumps the version", async () => {
      seedWorkflow();

      const result = await invoke(
        makeEvent("unpublishWorkflow", { workflowId: "wf-1" }),
      );

      expect(result).toMatchObject({ workflowId: "wf-1", status: "DRAFT" });
      const updates = ddbMock.commandCalls(UpdateCommand);
      expect(updates).toHaveLength(1);
      const input = updates[0].args[0].input;
      expect(input.Key).toEqual({ workflowId: "wf-1" });
      expect(input.ExpressionAttributeValues).toMatchObject({
        ":status": "DRAFT",
        ":nextVersion": 5,
      });
    });

    test("the status write is conditional on the workflow still being PUBLISHED", async () => {
      seedWorkflow();

      await invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" }));

      const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
      expect(input.ConditionExpression).toContain("#status = :published");
      expect(input.ExpressionAttributeValues).toMatchObject({
        ":published": "PUBLISHED",
      });
    });

    test("the status write is also conditional on the version that was read", async () => {
      seedWorkflow();

      await invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" }));

      const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
      expect(input.ConditionExpression).toContain(
        "#version = :validatedVersion",
      );
      expect(input.ExpressionAttributeValues).toMatchObject({
        ":validatedVersion": 4,
      });
    });

    test("turns a concurrent status change into a conflict error", async () => {
      seedWorkflow();
      const err = new Error("conditional check failed");
      err.name = "ConditionalCheckFailedException";
      ddbMock.on(UpdateCommand).rejects(err);

      await expect(
        invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/modified concurrently/i);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    test("throws when the workflow does not exist", async () => {
      workflowRow = undefined;
      installReads();

      await expect(
        invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow("Workflow not found");
    });

    test("refuses a workflow in another organisation without writing", async () => {
      seedWorkflow({ orgId: "org-2" });

      await expect(
        invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/access denied/i);
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    test("is a no-op for a workflow that is already DRAFT: no write, no event, no ledger row", async () => {
      seedWorkflow({ status: "DRAFT" });

      const result = await invoke(
        makeEvent("unpublishWorkflow", { workflowId: "wf-1" }),
      );

      expect(result).toMatchObject({ workflowId: "wf-1", status: "DRAFT" });
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    test("refuses while the workflow is bound to a PUBLISHED app, and names the app", async () => {
      seedWorkflow({ appId: "app-1" });
      seedApp({ status: "PUBLISHED", workflowIds: ["wf-1"] });

      await expect(
        invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/bound to app app-1.*PUBLISHED/s);
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    test("the refusal tells the caller how to proceed", async () => {
      seedWorkflow({ appId: "app-1" });
      seedApp({ status: "PUBLISHED", workflowIds: ["wf-1"] });

      await expect(
        invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/unpublish the app first/i);
    });

    test("reads the app row with a consistent read", async () => {
      seedWorkflow({ appId: "app-1" });
      seedApp({ status: "DRAFT", workflowIds: ["wf-1"] });

      await invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" }));

      const reads = appReads();
      expect(reads).toHaveLength(1);
      expect(reads[0].args[0].input.Key).toEqual({ appId: "app-1" });
      expect(reads[0].args[0].input.ConsistentRead).toBe(true);
    });

    test.each(["DRAFT", "PENDING_APPROVAL", "APPROVED"])(
      "allows unpublishing when the bound app is %s",
      async (appStatus) => {
        seedWorkflow({ appId: "app-1" });
        seedApp({ status: appStatus, workflowIds: ["wf-1"] });

        await expect(
          invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" })),
        ).resolves.toMatchObject({ status: "DRAFT" });
        expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
      },
    );

    test("allows unpublishing when the app row is gone (dangling appId)", async () => {
      seedWorkflow({ appId: "app-1" });
      seedApp(undefined);

      await expect(
        invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" })),
      ).resolves.toMatchObject({ status: "DRAFT" });
    });

    test("does not read the apps table for an org-level workflow", async () => {
      seedWorkflow();

      await invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" }));

      const reads = appReads();
      expect(reads).toHaveLength(0);
    });

    test("fails closed when the app read fails", async () => {
      seedWorkflow({ appId: "app-1" });
      appReadError = new Error("ddb unavailable");

      await expect(
        invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow("ddb unavailable");
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test("emits workflow.unpublished on the workflow event source", async () => {
      seedWorkflow();

      await invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" }));

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(1);
      const entry = ebCalls[0].args[0].input.Entries![0];
      expect(entry.Source).toBe("citadel.workflows");
      expect(entry.DetailType).toBe("workflow.unpublished");
      expect(JSON.parse(entry.Detail as string)).toMatchObject({
        workflowId: "wf-1",
        orgId: "org-1",
        userId: "user-123",
      });
    });

    describe("ledger audit row (workflow-unpublish)", () => {
      test("a successful unpublish writes a permit row for the workflow's org, decided by the caller", async () => {
        seedWorkflow();

        await invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" }));

        expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
        expect(mockWriteAuditRow).toHaveBeenCalledWith(
          expect.objectContaining({
            scope: "workflow-unpublish",
            decision: "permit",
            targetAgent: "wf-1",
            orgId: "org-1",
            decidedBy: "user-123",
            workflowId: "wf-1",
          }),
        );
      });

      test("the row is written after the DRAFT status update", async () => {
        seedWorkflow();
        mockWriteAuditRow.mockImplementation(async () => {
          expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
          return "finding-1";
        });

        await invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" }));

        expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
      });

      test("fails the mutation, with the ledger error, when the ledger write fails (fail-closed)", async () => {
        seedWorkflow();
        mockWriteAuditRow.mockRejectedValue(
          new LedgerWriteError("ledger down"),
        );

        await expect(
          invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" })),
        ).rejects.toThrow(/ledger down/);
      });
    });
  });

  // ─── updateWorkflow on a PUBLISHED workflow (CIT-588) ─────────────

  describe("updateWorkflow on a PUBLISHED workflow", () => {
    const publishedDef = JSON.stringify({
      version: "1.0.0",
      nodes: [{ id: "n1", agentId: "agent-1", type: "agent" }],
      edges: [],
    });
    const editedDef = {
      version: "1.0.0",
      nodes: [
        { id: "n1", agentId: "agent-1", type: "agent" },
        { id: "n2", agentId: "agent-2", type: "agent" },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
    };

    let workflowRow: Record<string, unknown>;
    let appRow: Record<string, unknown> | undefined;
    let appReadError: Error | undefined;

    function seed(
      extra: Record<string, unknown> = {},
      app?: Record<string, unknown>,
    ) {
      workflowRow = {
        workflowId: "wf-1",
        orgId: "org-1",
        status: "PUBLISHED",
        version: 4,
        definition: publishedDef,
        updatedAt: "2024-01-01T00:00:00Z",
        createdBy: "user-123",
        ...extra,
      };
      appRow = app ? { appId: "app-1", orgId: "org-1", ...app } : undefined;
    }

    function update(input: Record<string, unknown>) {
      return invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", version: 4, ...input },
        }),
      );
    }

    function updateInput() {
      return ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    }

    beforeEach(() => {
      appReadError = undefined;
      ddbMock.on(GetCommand).callsFake((input) => {
        if ("workflowId" in input.Key) return { Item: workflowRow };
        if (appReadError) throw appReadError;
        return appRow ? { Item: appRow } : {};
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          version: 5,
        },
      });
    });

    test("a definition change resets the workflow to DRAFT in the same conditional write", async () => {
      seed();

      await expect(update({ definition: editedDef })).resolves.toMatchObject({
        status: "DRAFT",
      });

      const input = updateInput();
      expect(input.UpdateExpression).toContain("#status = :draftStatus");
      expect(input.ExpressionAttributeNames).toMatchObject({
        "#status": "status",
      });
      expect(input.ExpressionAttributeValues).toMatchObject({
        ":draftStatus": "DRAFT",
        ":existingVersion": 4,
        ":existingStatus": "PUBLISHED",
        ":nextVersion": 5,
      });
      expect(input.ConditionExpression).toBe(
        "#version = :existingVersion AND #status = :existingStatus",
      );
    });

    test("the reset emits workflow.unpublished next to workflow.updated", async () => {
      seed();

      await update({ definition: editedDef });

      const types = ebMock
        .commandCalls(PutEventsCommand)
        .map((c) => c.args[0].input.Entries![0].DetailType);
      expect(types).toEqual(["workflow.updated", "workflow.unpublished"]);
    });

    test("the reset writes a workflow-unpublish ledger row after the status write", async () => {
      seed();
      mockWriteAuditRow.mockImplementation(async () => {
        expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
        return "finding-1";
      });

      await update({ definition: editedDef });

      expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
      expect(mockWriteAuditRow).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: "workflow-unpublish",
          decision: "permit",
          targetAgent: "wf-1",
          orgId: "org-1",
          decidedBy: "user-123",
          workflowId: "wf-1",
          reason: expect.stringMatching(/reset to DRAFT.*definition changed/i),
        }),
      );
    });

    test("fails the mutation, with the ledger error, when the ledger write fails (fail-closed)", async () => {
      seed();
      mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));

      await expect(update({ definition: editedDef })).rejects.toThrow(
        /ledger down/,
      );
    });

    test("an invalid definition is still refused before any write", async () => {
      seed();

      await expect(
        update({ definition: { version: "1.0.0", nodes: "nope" } }),
      ).rejects.toThrow(/Invalid workflow definition/);
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    test("refuses a definition change while the workflow is bound to a PUBLISHED app, and names the app", async () => {
      seed({ appId: "app-1" }, { status: "PUBLISHED" });

      await expect(update({ definition: editedDef })).rejects.toThrow(
        /bound to app app-1.*PUBLISHED/s,
      );
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    test("the refusal tells the caller how to proceed", async () => {
      seed({ appId: "app-1" }, { status: "PUBLISHED" });

      await expect(update({ definition: editedDef })).rejects.toThrow(
        /unpublish the app first/i,
      );
    });

    test("reads the app row with a consistent read", async () => {
      seed({ appId: "app-1" }, { status: "DRAFT" });

      await update({ definition: editedDef });

      const reads = ddbMock
        .commandCalls(GetCommand)
        .filter((c) => "appId" in c.args[0].input.Key);
      expect(reads).toHaveLength(1);
      expect(reads[0].args[0].input.Key).toEqual({ appId: "app-1" });
      expect(reads[0].args[0].input.ConsistentRead).toBe(true);
    });

    test.each(["DRAFT", "PENDING_APPROVAL", "APPROVED"])(
      "resets to DRAFT when the bound app is %s",
      async (appStatus) => {
        seed({ appId: "app-1" }, { status: appStatus });

        await expect(update({ definition: editedDef })).resolves.toMatchObject({
          status: "DRAFT",
        });
        expect(updateInput().ExpressionAttributeValues).toMatchObject({
          ":draftStatus": "DRAFT",
        });
      },
    );

    test("fails closed when the app read fails", async () => {
      seed({ appId: "app-1" });
      appReadError = new Error("ddb unavailable");

      await expect(update({ definition: editedDef })).rejects.toThrow(
        "ddb unavailable",
      );
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test("an identical definition does not reset a PUBLISHED workflow", async () => {
      seed();

      await update({ definition: JSON.parse(publishedDef), name: "Renamed" });

      expect(updateInput().UpdateExpression).not.toContain("#status");
      expect(updateInput().ExpressionAttributeValues).not.toHaveProperty(
        ":draftStatus",
      );
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    test("a name-only change leaves a PUBLISHED workflow PUBLISHED", async () => {
      seed();

      await update({ name: "Renamed" });

      expect(updateInput().UpdateExpression).not.toContain("#status");
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
      const types = ebMock
        .commandCalls(PutEventsCommand)
        .map((c) => c.args[0].input.Entries![0].DetailType);
      expect(types).toEqual(["workflow.updated"]);
    });

    test("a definition change on a DRAFT workflow writes no status and no ledger row", async () => {
      seed({ status: "DRAFT" });

      await update({ definition: editedDef });

      expect(updateInput().UpdateExpression).not.toContain("#status");
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });
  });
});
