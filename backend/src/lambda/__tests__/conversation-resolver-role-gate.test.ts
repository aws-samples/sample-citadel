/**
 * Role gate on conversation-resolver's sendMessage (and sendMessageToAgent,
 * which delegates to it). These run the real write gate (utils/write-gate.ts)
 * against a mocked SSM mode parameter, so they pin the behaviour a caller sees:
 *
 *   - strict : a caller with no platform role is refused before anything is
 *              stored or dispatched;
 *   - shadow : the same caller is logged (`role_gate_denied`) and counted, and
 *              the message goes through;
 *   - roles  : sendMessage uses the "conversation" write kind, which every
 *              platform role holds (admin, project_manager, architect,
 *              developer). Only callers with none of them (unknown groups, no
 *              groups) are refused.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const eventBridgeMock = mockClient(EventBridgeClient);
const ssmMock = mockClient(SSMClient);

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("msg-uuid-123") }));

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

// Tenant access is covered by project-access tests; the role gate re-runs it
// for the "project" category, so it is mocked once for both callers.
const assertProjectAccessMock = jest.fn();
jest.mock("../../utils/project-access", () => ({
  assertProjectAccess: (...args: unknown[]) => assertProjectAccessMock(...args),
  ProjectAccessDeniedError: class ProjectAccessDeniedError extends Error {},
}));

import { handler } from "../conversation-resolver";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";
import { __resetWriteGateForTest } from "../../utils/write-gate";

type HandlerEvent = Parameters<typeof handler>[0];

const PARAM = "/citadel/authz/role-gate/test";

function makeEvent(
  groups: string[],
  fieldName: "sendMessage" | "sendMessageToAgent" | "getConversationHistory",
): HandlerEvent {
  const args =
    fieldName === "sendMessage"
      ? {
          projectId: "proj-1",
          message: { agentId: "agent-1", message: "hello" },
        }
      : fieldName === "sendMessageToAgent"
        ? { projectId: "proj-1", agentId: "agent-1", message: "hello" }
        : { projectId: "proj-1" };
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "user-1",
      username: "user-1",
      claims: { "cognito:groups": groups, "custom:organization": "acme" },
    },
  } as unknown as HandlerEvent;
}

function setMode(value: string) {
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: value } });
}

function deniedLogs(warn: jest.SpyInstance): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map((c) => c[0])
    .filter((s) => typeof s === "string" && s.includes("role_gate_denied"))
    .map((s) => JSON.parse(s as string));
}

describe("conversation-resolver role gate", () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    dynamoMock.reset();
    eventBridgeMock.reset();
    ssmMock.reset();
    emitMetricsMock.mockReset();
    assertProjectAccessMock.mockReset().mockResolvedValue(undefined);
    __resetRoleGateModeForTest();
    __resetWriteGateForTest();
    process.env.ROLE_GATE_PARAMETER = PARAM;
    process.env.CONVERSATIONS_TABLE = "test-conversations";
    process.env.EVENT_BUS_NAME = "test-event-bus";
    process.env.PROJECTS_TABLE = "test-projects";
    dynamoMock
      .on(GetCommand)
      .resolves({ Item: { id: "proj-1", organization: "acme" } });
    dynamoMock.on(PutCommand).resolves({});
    eventBridgeMock.on(PutEventsCommand).resolves({});
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.ROLE_GATE_PARAMETER;
    delete process.env.CONVERSATIONS_TABLE;
    delete process.env.EVENT_BUS_NAME;
    delete process.env.PROJECTS_TABLE;
    jest.restoreAllMocks();
  });

  describe("strict", () => {
    beforeEach(() => setMode("strict"));

    test.each([
      ["a group the matrix does not know (viewer)", ["viewer"]],
      ["no groups", []],
    ])(
      "sendMessage by %s is refused before anything is stored or dispatched",
      async (_label, groups) => {
        await expect(handler(makeEvent(groups, "sendMessage"))).rejects.toThrow(
          "UnauthorizedError: a platform role is required",
        );
        expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
        expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(0);
      },
    );

    test("sendMessageToAgent inherits the gate through sendMessage", async () => {
      await expect(
        handler(makeEvent(["viewer"], "sendMessageToAgent")),
      ).rejects.toThrow("UnauthorizedError");
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("sendMessageToAgent by a developer is stored and dispatched", async () => {
      await expect(
        handler(makeEvent(["developer"], "sendMessageToAgent")),
      ).resolves.toMatchObject({ id: "msg-uuid-123" });
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    test.each([["project_manager"], ["architect"], ["admin"], ["developer"]])(
      "sendMessage by %s is stored and dispatched",
      async (group) => {
        const result = (await handler(makeEvent([group], "sendMessage"))) as {
          id: string;
        };
        expect(result.id).toBe("msg-uuid-123");
        expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
        expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(1);
        expect(deniedLogs(warn)).toEqual([]);
      },
    );

    test("an unreadable mode parameter fails closed to strict", async () => {
      ssmMock.reset();
      ssmMock.on(GetParameterCommand).rejects(new Error("AccessDenied"));
      await expect(
        handler(makeEvent(["viewer"], "sendMessage")),
      ).rejects.toThrow("UnauthorizedError");
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("getConversationHistory is a read and is not role-gated", async () => {
      dynamoMock.reset();
      dynamoMock.on(GetCommand).resolves({ Item: undefined });
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      await expect(
        handler(makeEvent(["developer"], "getConversationHistory")),
      ).resolves.toEqual({ items: [], nextToken: null });
      expect(ssmMock.calls()).toHaveLength(0);
    });
  });

  describe("shadow", () => {
    beforeEach(() => setMode("shadow"));

    test("a caller with no platform role is logged and counted, then proceeds", async () => {
      const result = (await handler(makeEvent(["viewer"], "sendMessage"))) as {
        id: string;
      };
      expect(result.id).toBe("msg-uuid-123");
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
      expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(1);

      expect(deniedLogs(warn)).toEqual([
        expect.objectContaining({
          kind: "conversation",
          field: "sendMessage",
          userId: "user-1",
          reason: "missing_platform_role",
          mode: "shadow",
        }),
      ]);
      expect(emitMetricsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          dimensions: { Kind: "conversation", Field: "sendMessage" },
        }),
      );
    });

    test("a developer's sendMessage logs nothing", async () => {
      await handler(makeEvent(["developer"], "sendMessage"));
      expect(deniedLogs(warn)).toEqual([]);
      expect(emitMetricsMock).not.toHaveBeenCalled();
    });

    test("an architect's sendMessage logs nothing", async () => {
      await handler(makeEvent(["architect"], "sendMessage"));
      expect(deniedLogs(warn)).toEqual([]);
      expect(emitMetricsMock).not.toHaveBeenCalled();
    });
  });
});
