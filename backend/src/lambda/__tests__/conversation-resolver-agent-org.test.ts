/**
 * sendMessage must not accept an agentId that belongs to another organization.
 *
 * agentId arrives from a client-chosen message. When the agent's Registry
 * record is an imported agent (it carries an `invocation` block), its
 * organization must equal the project's organization or be the system-shared
 * ALL_ORGS sentinel. The check runs BEFORE the message is stored or any event
 * is dispatched. The dispatch consumer (agent-message-handler) enforces the
 * same rule independently; this is the resolver-side half.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const eventBridgeMock = mockClient(EventBridgeClient);

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("msg-uuid-123") }));

jest.mock("../../utils/project-access", () => ({
  assertProjectAccess: jest.fn().mockResolvedValue(undefined),
  ProjectAccessDeniedError: class ProjectAccessDeniedError extends Error {},
}));

const mockGetResource = jest.fn();
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: (...args: unknown[]) => mockGetResource(...args),
    deserializeCustomMetadata: (json: string | null) =>
      json ? JSON.parse(json) : {},
  })),
}));

// The role gate has its own suite (conversation-resolver-role-gate.test.ts);
// these tests exercise the handler's own behaviour with the gate allowing.
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../conversation-resolver";
import { ALL_ORGS } from "../../utils/org-constants";

type HandlerEvent = Parameters<typeof handler>[0];

const makeEvent = (
  fieldName: string,
  args: Record<string, unknown>,
): HandlerEvent =>
  ({
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "user-123",
      username: "testuser",
      "custom:organization": "org-a",
    },
  }) as unknown as HandlerEvent;

const sendArgs = {
  projectId: "proj-1",
  message: {
    agentId: "agent-1",
    message: "Hello agent",
    messageType: "USER_INPUT",
  },
};

function agentRecord(meta: Record<string, unknown>) {
  return { name: "agent-1", customDescriptorContent: JSON.stringify(meta) };
}

const IMPORT_INVOCATION = {
  protocol: "HTTP_ENDPOINT",
  target: "https://agent.example.com/invoke",
  auth: { mode: "NONE" },
  mode: "sync",
};

describe("conversation-resolver — agentId organization check", () => {
  beforeEach(() => {
    dynamoMock.reset();
    eventBridgeMock.reset();
    mockGetResource.mockReset();
    dynamoMock.on(PutCommand).resolves({});
    eventBridgeMock.on(PutEventsCommand).resolves({});
    dynamoMock
      .on(GetCommand)
      .resolves({ Item: { id: "proj-1", organization: "org-a" } });
    process.env.CONVERSATIONS_TABLE = "test-conversations";
    process.env.EVENT_BUS_NAME = "test-event-bus";
    process.env.PROJECTS_TABLE = "test-projects";
    process.env.REGISTRY_ID = "test-registry";
    process.env.AWS_REGION = "us-east-1";
  });

  afterEach(() => {
    delete process.env.CONVERSATIONS_TABLE;
    delete process.env.EVENT_BUS_NAME;
    delete process.env.PROJECTS_TABLE;
    delete process.env.REGISTRY_ID;
  });

  test("an imported agent from another org is refused: no PutItem, no PutEvents", async () => {
    mockGetResource.mockResolvedValue(
      agentRecord({ orgId: "org-OTHER", invocation: IMPORT_INVOCATION }),
    );

    await expect(handler(makeEvent("sendMessage", sendArgs))).rejects.toThrow(
      /not available/i,
    );

    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("sendMessageToAgent applies the same refusal", async () => {
    mockGetResource.mockResolvedValue(
      agentRecord({ orgId: "org-OTHER", invocation: IMPORT_INVOCATION }),
    );

    await expect(
      handler(
        makeEvent("sendMessageToAgent", {
          projectId: "proj-1",
          agentId: "agent-1",
          message: "hi",
        }),
      ),
    ).rejects.toThrow(/not available/i);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("an imported agent with no org on its record is refused (fail closed)", async () => {
    mockGetResource.mockResolvedValue(
      agentRecord({ invocation: IMPORT_INVOCATION }),
    );

    await expect(handler(makeEvent("sendMessage", sendArgs))).rejects.toThrow(
      /not available/i,
    );
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("an imported agent in the project's org is accepted", async () => {
    mockGetResource.mockResolvedValue(
      agentRecord({ orgId: "org-a", invocation: IMPORT_INVOCATION }),
    );

    await handler(makeEvent("sendMessage", sendArgs));
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
    expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(1);
  });

  test("a system-shared imported agent (ALL_ORGS) is accepted", async () => {
    mockGetResource.mockResolvedValue(
      agentRecord({ orgId: ALL_ORGS, invocation: IMPORT_INVOCATION }),
    );

    await handler(makeEvent("sendMessage", sendArgs));
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  test("a legacy agent (no invocation block) is not blocked by this check", async () => {
    mockGetResource.mockResolvedValue(agentRecord({ orgId: "org-OTHER" }));

    await handler(makeEvent("sendMessage", sendArgs));
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  test("an agent with no registry record falls through to the legacy path", async () => {
    mockGetResource.mockResolvedValue(null);

    await handler(makeEvent("sendMessage", sendArgs));
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  describe("a registry read failure fails closed", () => {
    const failures: Array<[string, string]> = [
      ["throttling", "ThrottlingException"],
      ["access denied (e.g. a missing grant)", "AccessDeniedException"],
      ["a server error", "InternalServerException"],
      ["an untyped error", "Error"],
    ];

    test.each(failures)(
      "%s refuses the message: no PutItem, no PutEvents",
      async (_label, errorName) => {
        const err = new Error("registry unavailable");
        err.name = errorName;
        mockGetResource.mockRejectedValue(err);

        await expect(
          handler(makeEvent("sendMessage", sendArgs)),
        ).rejects.toThrow(/not available/i);

        expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
        expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(0);
      },
    );

    test("sendMessageToAgent applies the same refusal", async () => {
      mockGetResource.mockRejectedValue(new Error("registry throttled"));

      await expect(
        handler(
          makeEvent("sendMessageToAgent", {
            projectId: "proj-1",
            agentId: "agent-1",
            message: "hi",
          }),
        ),
      ).rejects.toThrow(/not available/i);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("the refusal does not leak the registry error text", async () => {
      mockGetResource.mockRejectedValue(
        new Error("not authorized on arn:aws:bedrock-agentcore:secret"),
      );

      const refusal = await handler(makeEvent("sendMessage", sendArgs)).catch(
        (e: Error) => e,
      );
      expect(refusal).toBeInstanceOf(Error);
      expect((refusal as Error).message).not.toMatch(/arn:aws/);
    });
  });

  describe("answers that show the id is not an imported registry agent still pass", () => {
    test.each(["TypeMismatchError", "ValidationException"])(
      "%s is not a read failure: the message is accepted",
      async (errorName) => {
        const err = new Error("not a registry agent");
        err.name = errorName;
        mockGetResource.mockRejectedValue(err);

        await handler(makeEvent("sendMessage", sendArgs));
        expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
      },
    );
  });

  test("an imported agent is refused when the project's org cannot be determined", async () => {
    dynamoMock.on(GetCommand).resolves({ Item: { id: "proj-1" } });
    mockGetResource.mockResolvedValue(
      agentRecord({ orgId: "org-a", invocation: IMPORT_INVOCATION }),
    );

    await expect(handler(makeEvent("sendMessage", sendArgs))).rejects.toThrow(
      /not available/i,
    );
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("with no REGISTRY_ID configured the registry is not consulted", async () => {
    delete process.env.REGISTRY_ID;

    await handler(makeEvent("sendMessage", sendArgs));
    expect(mockGetResource).not.toHaveBeenCalled();
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
  });
});
