/**
 * Role gate on recordIntakeConsent. These run the real write gate
 * (utils/write-gate.ts) against a mocked SSM mode parameter:
 *
 *   - strict : a caller with no platform role is refused before the consent
 *              record is written (a consent record lets the intake agent run a
 *              privileged post-fabrication mutation);
 *   - shadow : the same caller is logged (`role_gate_denied`) and counted, and
 *              the record is written;
 *   - roles  : "conversation" write kind, which every platform role holds
 *              (admin, project_manager, architect, developer); unknown groups
 *              and callers with no groups do not.
 *
 * The consent `projectId` argument can be an intake session id that is linked
 * to a project, so the gate must be given the RESOLVED project id.
 */
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const ssmMock = mockClient(SSMClient);

const mockSend = jest.fn<Promise<unknown>, unknown[]>();
jest.mock("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));
jest.mock("@aws-sdk/lib-dynamodb", () => ({
  DynamoDBDocumentClient: { from: () => ({ send: mockSend }) },
  GetCommand: jest.fn((args: unknown) => ({
    _tag: "Get",
    ...((args as Record<string, unknown>) ?? {}),
  })),
  PutCommand: jest.fn((args: unknown) => ({
    _tag: "Put",
    ...((args as Record<string, unknown>) ?? {}),
  })),
  ScanCommand: jest.fn((args: unknown) => ({
    _tag: "Scan",
    ...((args as Record<string, unknown>) ?? {}),
  })),
}));

// Real role/group readers (the gate needs them); only the org lookups are
// stubbed, as in write-gate.test.ts.
const mockRequireCallerOrg = jest.fn<Promise<string>, unknown[]>();
jest.mock("../../utils/auth-event", () => {
  const actual = jest.requireActual("../../utils/auth-event");
  return {
    ...actual,
    requireCallerOrg: (...args: unknown[]) => mockRequireCallerOrg(...args),
    extractOrgFromEvent: jest.fn().mockResolvedValue("org-1"),
  };
});
jest.mock("../../utils/org-membership", () => ({
  lookupOwnerOrganization: jest.fn().mockResolvedValue(null),
}));

// These tests cover the claim-role gate wiring of the resolver. The live role
// (CIT-551) is covered by utils/__tests__/write-gate-live-role.test.ts, so the
// live-membership mode is permissive here and the membership row is not read.
jest.mock("../../utils/live-membership-mode", () => ({
  getLiveMembershipMode: jest.fn().mockResolvedValue("permissive"),
}));

const emitMetricsMock = jest.fn();
jest.mock("../../utils/emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

const assertProjectAccessMock = jest.fn();
jest.mock("../../utils/project-access", () => ({
  assertProjectAccess: (...args: unknown[]) => assertProjectAccessMock(...args),
}));

process.env.SESSION_MEMORY_TABLE = "test-session-memory";
process.env.PROJECTS_TABLE = "test-projects";
process.env.CONVERSATIONS_TABLE = "test-conversations";

import { handler } from "../intake-consent-resolver";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";
import { __resetWriteGateForTest } from "../../utils/write-gate";
import type { AppSyncResolverEvent } from "aws-lambda";

const PARAM = "/citadel/authz/role-gate/test";

function makeEvent(
  groups: string[],
  projectId = "proj-1",
): AppSyncResolverEvent<Record<string, unknown>> {
  return {
    arguments: { projectId, action: "activate_agents" },
    identity: {
      sub: "user-1",
      claims: { "cognito:groups": groups, "custom:organization": "org-1" },
    },
    info: { fieldName: "recordIntakeConsent" },
  } as unknown as AppSyncResolverEvent<Record<string, unknown>>;
}

function setMode(value: string) {
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: value } });
}

function putCalls(): unknown[] {
  return mockSend.mock.calls.filter(
    (c) => (c[0] as Record<string, unknown>)?._tag === "Put",
  );
}

function deniedLogs(warn: jest.SpyInstance): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map((c) => c[0])
    .filter((s) => typeof s === "string" && s.includes("role_gate_denied"))
    .map((s) => JSON.parse(s as string));
}

describe("intake-consent-resolver role gate", () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    mockSend.mockReset();
    ssmMock.reset();
    emitMetricsMock.mockReset();
    assertProjectAccessMock.mockReset().mockResolvedValue(undefined);
    mockRequireCallerOrg.mockReset().mockResolvedValue("org-1");
    __resetRoleGateModeForTest();
    __resetWriteGateForTest();
    process.env.ROLE_GATE_PARAMETER = PARAM;
    mockSend.mockImplementation(async (cmd: unknown) => {
      const tag = (cmd as Record<string, unknown>)?._tag;
      if (tag === "Scan") return { Items: [] };
      if (tag === "Get")
        return {
          Item: { id: "proj-1", organization: "org-1", owner: "user-1" },
        };
      return {};
    });
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.ROLE_GATE_PARAMETER;
    jest.restoreAllMocks();
  });

  describe("strict", () => {
    beforeEach(() => setMode("strict"));

    test.each([
      ["a group the matrix does not know (viewer)", ["viewer"]],
      ["no groups", []],
    ])(
      "%s is refused and no consent record is written",
      async (_label, groups) => {
        await expect(handler(makeEvent(groups))).rejects.toThrow(
          "UnauthorizedError: a platform role is required",
        );
        expect(putCalls()).toHaveLength(0);
      },
    );

    test.each([["project_manager"], ["architect"], ["admin"], ["developer"]])(
      "%s may record consent",
      async (group) => {
        await expect(handler(makeEvent([group]))).resolves.toMatchObject({
          ok: true,
          action: "activate_agents",
        });
        expect(putCalls()).toHaveLength(1);
        expect(deniedLogs(warn)).toEqual([]);
      },
    );

    test("a cross-org caller is still refused with the org message, not the role message", async () => {
      mockRequireCallerOrg.mockResolvedValue("org-2");
      await expect(handler(makeEvent(["architect"]))).rejects.toThrow(
        "Access denied: session belongs to a different organization",
      );
      expect(putCalls()).toHaveLength(0);
    });

    test("an unreadable mode parameter fails closed to strict", async () => {
      ssmMock.reset();
      ssmMock.on(GetParameterCommand).rejects(new Error("AccessDenied"));
      await expect(handler(makeEvent(["viewer"]))).rejects.toThrow(
        "UnauthorizedError",
      );
      expect(putCalls()).toHaveLength(0);
    });

    test("the gate gets the project the session is linked to, not the raw argument", async () => {
      mockSend.mockImplementation(async (cmd: unknown) => {
        const tag = (cmd as Record<string, unknown>)?._tag;
        if (tag === "Scan") return { Items: [{ projectId: "proj-linked" }] };
        if (tag === "Get")
          return { Item: { id: "proj-linked", organization: "org-1" } };
        return {};
      });
      await handler(makeEvent(["architect"], "session-7"));
      expect(assertProjectAccessMock).toHaveBeenCalledWith(
        "proj-linked",
        "user-1",
        expect.anything(),
      );
      expect(putCalls()).toHaveLength(1);
    });
  });

  describe("shadow", () => {
    beforeEach(() => setMode("shadow"));

    test("a caller with no platform role is logged and counted, then recorded", async () => {
      await expect(handler(makeEvent(["viewer"]))).resolves.toMatchObject({
        ok: true,
      });
      expect(putCalls()).toHaveLength(1);
      expect(deniedLogs(warn)).toEqual([
        expect.objectContaining({
          kind: "conversation",
          field: "recordIntakeConsent",
          userId: "user-1",
          reason: "missing_platform_role",
          mode: "shadow",
        }),
      ]);
      expect(emitMetricsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          dimensions: { Kind: "conversation", Field: "recordIntakeConsent" },
        }),
      );
    });

    test("a developer's consent logs nothing", async () => {
      await handler(makeEvent(["developer"]));
      expect(deniedLogs(warn)).toEqual([]);
      expect(emitMetricsMock).not.toHaveBeenCalled();
    });

    test("an architect's consent logs nothing", async () => {
      await handler(makeEvent(["architect"]));
      expect(deniedLogs(warn)).toEqual([]);
      expect(emitMetricsMock).not.toHaveBeenCalled();
    });
  });
});
