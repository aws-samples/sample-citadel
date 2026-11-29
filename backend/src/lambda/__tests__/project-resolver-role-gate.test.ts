/**
 * Role-gate wiring for project-resolver write fields. The gate itself is
 * covered in utils/__tests__/write-gate.test.ts; here we pin which fields
 * call it, with what arguments, and that a denial stops the write.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
// uploadDocument emits an event; without this mock the real client needs an
// AWS region, which CI runners do not have ("Region is missing").
const ebMock = mockClient(EventBridgeClient);

const gateMock = jest.fn();
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: (...args: unknown[]) => gateMock(...args),
}));

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

import { handler } from "../project-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invoke = handler as (event: HandlerEvent) => Promise<unknown>;

const makeEvent = (fieldName: string, args: Record<string, unknown>) =>
  ({
    info: { fieldName },
    arguments: args,
    identity: { sub: "user-123", "custom:organization": "org-1" },
  }) as unknown as HandlerEvent;

describe("project-resolver role gate", () => {
  beforeEach(() => {
    dynamoMock.reset();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({ FailedEntryCount: 0, Entries: [] });
    gateMock.mockReset().mockResolvedValue(undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  test("updateProject: a gate denial stops the call before any DynamoDB access", async () => {
    gateMock.mockRejectedValue(
      new Error("UnauthorizedError: project:update permission required"),
    );
    await expect(
      invoke(makeEvent("updateProject", { id: "p1", input: { name: "x" } })),
    ).rejects.toThrow("project:update permission required");
    expect(dynamoMock.calls()).toHaveLength(0);
    expect(gateMock).toHaveBeenCalledWith(
      "project",
      expect.objectContaining({ info: { fieldName: "updateProject" } }),
      { action: "update", projectId: "p1" },
    );
  });

  test("createProject: a gate denial is raised with the create action", async () => {
    gateMock.mockRejectedValue(new Error("UnauthorizedError: project:create"));
    await expect(
      invoke(makeEvent("createProject", { input: { name: "x" } })),
    ).rejects.toThrow("project:create");
    expect(gateMock).toHaveBeenCalledWith("project", expect.anything(), {
      action: "create",
    });
    expect(dynamoMock.calls()).toHaveLength(0);
  });

  test("uploadDocument: an allowed write proceeds past the gate", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: { id: "p1", owner: "user-123", organization: "org-1" },
    });
    await expect(
      invoke(
        makeEvent("uploadDocument", {
          projectId: "p1",
          file: { bucket: "b", key: "k" },
        }),
      ),
    ).resolves.toBeDefined();
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
    expect(gateMock).toHaveBeenCalledWith("project", expect.anything(), {
      action: "upload",
      projectId: "p1",
    });
  });

  test("read fields are not gated", async () => {
    dynamoMock.on(GetCommand).resolves({ Item: undefined });
    await invoke(makeEvent("getProject", { id: "p1" }));
    expect(gateMock).not.toHaveBeenCalled();
  });
});
