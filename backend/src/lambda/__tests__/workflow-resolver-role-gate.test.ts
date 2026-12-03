/**
 * Role-gate wiring for workflow-resolver write fields. The gate itself is
 * covered in utils/__tests__/write-gate.test.ts; here we pin which fields
 * call it, with what row, and that a denial stops the write.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);
// updateWorkflow emits workflow.updated; without this mock the real client
// needs an AWS region, which CI runners do not have ("Region is missing").
const ebMock = mockClient(EventBridgeClient);

const gateMock = jest.fn();
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: (...args: unknown[]) => gateMock(...args),
}));

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

import { handler } from "../workflow-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invoke = handler as (event: HandlerEvent) => Promise<unknown>;

const makeEvent = (fieldName: string, args: Record<string, unknown>) =>
  ({
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "user-123",
      "custom:organization": "org-1",
      claims: { sub: "user-123", "custom:organization": "org-1" },
    },
  }) as unknown as HandlerEvent;

const row = (extra: Record<string, unknown> = {}) => ({
  Item: {
    workflowId: "wf-1",
    orgId: "org-1",
    version: 1,
    status: "DRAFT",
    ...extra,
  },
});

describe("workflow-resolver role gate", () => {
  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({ FailedEntryCount: 0, Entries: [] });
    gateMock.mockReset().mockResolvedValue(undefined);
    process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  test("updateWorkflow: a denial stops the write and the gate sees the workflow's app", async () => {
    ddbMock.on(GetCommand).resolves(row({ appId: "app-9" }));
    gateMock.mockRejectedValue(
      new Error("Access denied: requires editor role for app app-9"),
    );
    await expect(
      invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", name: "n", version: 1 },
        }),
      ),
    ).rejects.toThrow("requires editor role for app app-9");
    expect(gateMock).toHaveBeenCalledWith("workflow", expect.anything(), {
      action: "update",
      appId: "app-9",
    });
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("updateWorkflow: an allowed write proceeds", async () => {
    ddbMock.on(GetCommand).resolves(row());
    ddbMock.on(UpdateCommand).resolves({
      Attributes: { workflowId: "wf-1", name: "n", version: 2 },
    });
    await expect(
      invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", name: "n", version: 1 },
        }),
      ),
    ).resolves.toMatchObject({ version: 2 });
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
    expect(gateMock).toHaveBeenCalledWith("workflow", expect.anything(), {
      action: "update",
      appId: null,
    });
  });

  test.each([
    ["deleteWorkflow", { workflowId: "wf-1" }, "delete"],
    ["publishWorkflow", { workflowId: "wf-1" }, "publish"],
    ["unpublishWorkflow", { workflowId: "wf-1" }, "publish"],
    [
      "updateWorkflowConfiguration",
      { workflowId: "wf-1", configuration: "{}", version: 1 },
      "update",
    ],
  ])("%s is gated with the stored appId", async (field, args, action) => {
    ddbMock.on(GetCommand).resolves(row({ appId: "app-2" }));
    gateMock.mockRejectedValue(new Error("denied"));
    await expect(invoke(makeEvent(field, args))).rejects.toThrow("denied");
    expect(gateMock).toHaveBeenCalledWith("workflow", expect.anything(), {
      action,
      appId: "app-2",
    });
  });

  test("createWorkflow and importWorkflow are gated as org-level writes", async () => {
    gateMock.mockRejectedValue(new Error("denied"));
    await expect(
      invoke(makeEvent("createWorkflow", { input: { name: "n" } })),
    ).rejects.toThrow("denied");
    expect(gateMock).toHaveBeenLastCalledWith("workflow", expect.anything(), {
      action: "create",
      appId: null,
    });
    await expect(
      invoke(makeEvent("importWorkflow", { input: { workflowJson: "{}" } })),
    ).rejects.toThrow("denied");
    expect(gateMock).toHaveBeenLastCalledWith("workflow", expect.anything(), {
      action: "import",
      appId: null,
    });
  });

  test("importBlueprint is gated against the destination app", async () => {
    gateMock.mockRejectedValue(new Error("denied"));
    await expect(
      invoke(
        makeEvent("importBlueprint", { blueprintId: "bp-1", appId: "app-7" }),
      ),
    ).rejects.toThrow("denied");
    expect(gateMock).toHaveBeenCalledWith("workflow", expect.anything(), {
      action: "import",
      appId: "app-7",
    });
  });

  test("read fields are not gated", async () => {
    ddbMock.on(GetCommand).resolves(row());
    await invoke(makeEvent("getWorkflow", { workflowId: "wf-1" }));
    expect(gateMock).not.toHaveBeenCalled();
  });
});
