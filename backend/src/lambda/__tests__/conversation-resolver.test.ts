/**
 * Tests for conversation-resolver Lambda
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
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const eventBridgeMock = mockClient(EventBridgeClient);

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("msg-uuid-123") }));

const assertProjectAccessMock = jest.fn();
jest.mock("../../utils/project-access", () => ({
  assertProjectAccess: (...args: unknown[]) => assertProjectAccessMock(...args),
  ProjectAccessDeniedError: class ProjectAccessDeniedError extends Error {},
}));

// The role gate has its own suite (conversation-resolver-role-gate.test.ts);
// these tests exercise the handler's own behaviour with the gate allowing.
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../conversation-resolver";
import { ProjectAccessDeniedError } from "../../utils/project-access";

type HandlerEvent = Parameters<typeof handler>[0];

/** Invoke the one-parameter handler and cast the result to the expected field shape. */
async function invoke<T>(event: HandlerEvent): Promise<T> {
  return (await handler(event)) as T;
}

/** Result shape of sendMessage / sendMessageToAgent. */
interface MessageResult {
  id: string;
  projectId: string;
  message: string;
}

describe("conversation-resolver", () => {
  beforeEach(() => {
    dynamoMock.reset();
    eventBridgeMock.reset();
    assertProjectAccessMock.mockReset();
    assertProjectAccessMock.mockResolvedValue(undefined);
    process.env.CONVERSATIONS_TABLE = "test-conversations";
    process.env.EVENT_BUS_NAME = "test-event-bus";
    process.env.PROJECTS_TABLE = "test-projects";
    // sendMessage stamps the PROJECT's organisation on the dispatched event,
    // read server-side from the projects table (CIT-485).
    dynamoMock
      .on(GetCommand)
      .resolves({ Item: { id: "proj-1", organization: "acme-corp" } });
  });

  afterEach(() => {
    delete process.env.CONVERSATIONS_TABLE;
    delete process.env.EVENT_BUS_NAME;
    delete process.env.PROJECTS_TABLE;
  });

  const makeEvent = (
    fieldName: string,
    args: Record<string, unknown>,
  ): HandlerEvent =>
    ({
      info: { fieldName },
      arguments: args,
      identity: { sub: "user-123", username: "testuser" },
    }) as unknown as HandlerEvent;

  describe("sendMessage", () => {
    test("stores message in DynamoDB and publishes USER_INPUT to EventBridge", async () => {
      dynamoMock.on(PutCommand).resolves({});
      eventBridgeMock.on(PutEventsCommand).resolves({});

      const result = await invoke<MessageResult>(
        makeEvent("sendMessage", {
          projectId: "proj-1",
          message: {
            agentId: "agent-1",
            message: "Hello agent",
            messageType: "USER_INPUT",
          },
        }),
      );

      expect(result.id).toBe("msg-uuid-123");
      expect(result.projectId).toBe("proj-1");
      expect(result.message).toBe("Hello agent");

      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
      expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(1);
    });

    test.each([
      "AGENT_RESPONSE",
      "SYSTEM_NOTIFICATION",
      "PROGRESS_UPDATE",
      "TURN_ACCEPTED",
    ])(
      "forces messageType USER_INPUT when the client sends %s",
      async (forged) => {
        dynamoMock.on(PutCommand).resolves({});
        eventBridgeMock.on(PutEventsCommand).resolves({});

        const result = await invoke<MessageResult & { messageType: string }>(
          makeEvent("sendMessage", {
            projectId: "proj-1",
            message: {
              agentId: "agent-1",
              message: "forged consent prompt",
              messageType: forged,
            },
          }),
        );

        const put = dynamoMock.commandCalls(PutCommand)[0].args[0].input;
        expect(put.Item?.messageType).toBe("USER_INPUT");
        expect(result.messageType).toBe("USER_INPUT");
        // A forged type is treated as the user's own input, so it is
        // dispatched like any other user message.
        expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(1);
      },
    );

    test("stores USER_INPUT when the client omits messageType", async () => {
      dynamoMock.on(PutCommand).resolves({});
      eventBridgeMock.on(PutEventsCommand).resolves({});

      await handler(
        makeEvent("sendMessage", {
          projectId: "proj-1",
          message: { agentId: "agent-1", message: "hi" },
        }),
      );

      const put = dynamoMock.commandCalls(PutCommand)[0].args[0].input;
      expect(put.Item?.messageType).toBe("USER_INPUT");
    });

    test("succeeds even if EventBridge publish fails", async () => {
      dynamoMock.on(PutCommand).resolves({});
      eventBridgeMock.on(PutEventsCommand).rejects(new Error("EB down"));

      const result = await invoke<MessageResult>(
        makeEvent("sendMessage", {
          projectId: "proj-1",
          message: {
            agentId: "agent-1",
            message: "Hello",
            messageType: "USER_INPUT",
          },
        }),
      );

      // Should still return the message (stored in DDB)
      expect(result.id).toBeDefined();
    });
  });

  describe("sendMessage stamps the project organisation onto the dispatched EventBridge detail (CIT-485)", () => {
    const sendEvent = (callerOrg?: string): HandlerEvent =>
      ({
        info: { fieldName: "sendMessage" },
        arguments: {
          projectId: "proj-1",
          message: {
            agentId: "agent-1",
            message: "Hello agent",
            messageType: "USER_INPUT",
          },
        },
        identity: {
          sub: "user-123",
          username: "testuser",
          ...(callerOrg ? { "custom:organization": callerOrg } : {}),
        },
      }) as unknown as HandlerEvent;

    function dispatchedDetail(): Record<string, unknown> {
      const calls = eventBridgeMock.commandCalls(PutEventsCommand);
      expect(calls).toHaveLength(1);
      const entry = calls[0].args[0].input.Entries?.[0];
      return JSON.parse(entry?.Detail ?? "{}");
    }

    test("message.sent_to_agent carries detail.orgId from the project's organisation", async () => {
      dynamoMock.on(PutCommand).resolves({});
      eventBridgeMock.on(PutEventsCommand).resolves({});

      await invoke<MessageResult>(sendEvent("acme-corp"));

      expect(dispatchedDetail().orgId).toBe("acme-corp");
    });

    test("a caller whose organisation differs from the project's (e.g. an admin) does not get their own org stamped", async () => {
      dynamoMock.on(PutCommand).resolves({});
      eventBridgeMock.on(PutEventsCommand).resolves({});

      await invoke<MessageResult>(sendEvent("admin-home-org"));

      expect(dispatchedDetail().orgId).toBe("acme-corp");
    });

    test("a caller with no organisation claim still gets the project's organisation stamped", async () => {
      dynamoMock.on(PutCommand).resolves({});
      eventBridgeMock.on(PutEventsCommand).resolves({});

      await invoke<MessageResult>(sendEvent());

      expect(dispatchedDetail().orgId).toBe("acme-corp");
    });

    test.each([
      ["the project row has no organisation", { Item: { id: "proj-1" } }],
      ["the project row is missing", { Item: undefined }],
    ])(
      "fails closed when %s: nothing is stored or dispatched",
      async (_label, getResult) => {
        dynamoMock.on(GetCommand).resolves(getResult);
        dynamoMock.on(PutCommand).resolves({});
        eventBridgeMock.on(PutEventsCommand).resolves({});

        await expect(
          invoke<MessageResult>(sendEvent("acme-corp")),
        ).rejects.toThrow(/organization/i);

        expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
        expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(0);
      },
    );

    test("fails closed when PROJECTS_TABLE is not configured", async () => {
      delete process.env.PROJECTS_TABLE;
      dynamoMock.on(PutCommand).resolves({});
      eventBridgeMock.on(PutEventsCommand).resolves({});

      await expect(
        invoke<MessageResult>(sendEvent("acme-corp")),
      ).rejects.toThrow(/organization/i);

      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    });
  });

  describe("getConversationHistory", () => {
    test("returns paginated messages sorted by timestamp", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            id: "m1",
            projectId: "proj-1",
            message: "First",
            timestamp: "2025-01-01T00:00:00Z",
          },
          {
            id: "m2",
            projectId: "proj-1",
            message: "Second",
            timestamp: "2025-01-01T00:01:00Z",
          },
        ],
        // No LastEvaluatedKey -> nextToken should be null.
      });

      const result = await invoke<{
        items: unknown[];
        nextToken: string | null;
      }>(
        makeEvent("getConversationHistory", {
          projectId: "proj-1",
        }),
      );

      // Resolver now returns {items, nextToken} for cursor pagination.
      expect(result.items).toHaveLength(2);
      expect(result.nextToken).toBeNull();
    });

    test("returns a nextToken when DynamoDB paginates", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            id: "m1",
            projectId: "proj-1",
            message: "First",
            timestamp: "2025-01-01T00:00:00Z",
          },
        ],
        LastEvaluatedKey: {
          projectId: "proj-1",
          timestamp: "2025-01-01T00:00:00Z",
        },
      });

      const result = await invoke<{ items: unknown[]; nextToken: string }>(
        makeEvent("getConversationHistory", {
          projectId: "proj-1",
        }),
      );

      expect(result.items).toHaveLength(1);
      expect(typeof result.nextToken).toBe("string");
      // nextToken is a base64-encoded JSON blob of the LastEvaluatedKey.
      expect(
        JSON.parse(Buffer.from(result.nextToken, "base64").toString()),
      ).toEqual({
        projectId: "proj-1",
        timestamp: "2025-01-01T00:00:00Z",
      });
    });

    test("returns empty items list when no messages", async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });

      const result = await invoke<{
        items: unknown[];
        nextToken: string | null;
      }>(
        makeEvent("getConversationHistory", {
          projectId: "proj-1",
        }),
      );

      expect(result.items).toEqual([]);
      expect(result.nextToken).toBeNull();
    });
  });

  describe("sendMessageToAgent", () => {
    test("converts to sendMessage format and stores", async () => {
      dynamoMock.on(PutCommand).resolves({});
      eventBridgeMock.on(PutEventsCommand).resolves({});

      const result = await invoke<MessageResult>(
        makeEvent("sendMessageToAgent", {
          projectId: "proj-1",
          agentId: "agent-1",
          message: "Direct message",
        }),
      );

      expect(result.id).toBeDefined();
      expect(result.message).toBe("Direct message");
    });
  });

  describe("publishConversationMessage", () => {
    test("returns the input as-is for subscription trigger", async () => {
      const input = {
        id: "msg-1",
        projectId: "proj-1",
        agentId: "agent-1",
        message: "Agent response",
        messageType: "AGENT_RESPONSE",
        timestamp: "2025-01-01T00:00:00Z",
      };

      const result = await handler(
        makeEvent("publishConversationMessage", {
          input,
        }),
      );

      expect(result).toEqual(input);
    });
  });

  test("throws on unknown field", async () => {
    await expect(handler(makeEvent("unknownField", {}))).rejects.toThrow(
      "Unknown field",
    );
  });

  describe("cross-tenant projectId is refused before any privileged operation", () => {
    beforeEach(() => {
      assertProjectAccessMock.mockRejectedValue(
        new ProjectAccessDeniedError("Access denied"),
      );
    });

    test("sendMessage: denies BEFORE storing to DynamoDB or dispatching to EventBridge (worst case — agent-dispatch injection)", async () => {
      await expect(
        handler(
          makeEvent("sendMessage", {
            projectId: "victim-proj",
            message: {
              agentId: "agent-1",
              message: "malicious payload",
              messageType: "USER_INPUT",
            },
          }),
        ),
      ).rejects.toThrow("Access denied");

      expect(assertProjectAccessMock).toHaveBeenCalledWith(
        "victim-proj",
        "user-123",
        expect.anything(),
        "write",
      );
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    });

    test("sendMessageToAgent: denies before storing or dispatching", async () => {
      await expect(
        handler(
          makeEvent("sendMessageToAgent", {
            projectId: "victim-proj",
            agentId: "agent-1",
            message: "malicious payload",
          }),
        ),
      ).rejects.toThrow("Access denied");

      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    });

    test("getConversationHistory: denies BEFORE any DynamoDB query read", async () => {
      await expect(
        handler(
          makeEvent("getConversationHistory", { projectId: "victim-proj" }),
        ),
      ).rejects.toThrow("Access denied");

      expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);
    });
  });

  describe("publishConversationMessage (IAM-only internal path)", () => {
    test("does not call the project-access gate — invoked by agent-message-handler under a field-scoped IAM policy, not end-user identity", async () => {
      const input = {
        id: "msg-1",
        projectId: "proj-1",
        agentId: "agent-1",
        message: "Agent response",
        messageType: "AGENT_RESPONSE",
        timestamp: "2025-01-01T00:00:00Z",
      };

      const result = await handler(
        makeEvent("publishConversationMessage", { input }),
      );

      expect(result).toEqual(input);
      expect(assertProjectAccessMock).not.toHaveBeenCalled();
    });
  });
});
