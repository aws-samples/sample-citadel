/**
 * Role-gate wiring for execution-resolver write fields. The gate itself is
 * covered in utils/__tests__/write-gate.test.ts and the staged behaviour in
 * execution-resolver-role-gate.test.ts; here we pin which row each field
 * hands the gate (an app-bound row selects the app editor rule, an org-level
 * row selects registry:update) and that a denial stops every side effect.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
const cwMock = mockClient(CloudWatchClient);

const gateMock = jest.fn();
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: (...args: unknown[]) => gateMock(...args),
}));

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

import { handler, __resetColdStartForTest } from "../execution-resolver";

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

const START = { workflowId: "wf-1", input: "{}" };
const BY_ID = { executionId: "exec-1" };

function seed(opts: {
  workflow?: Record<string, unknown>;
  execution?: Record<string, unknown>;
}) {
  ddbMock.on(GetCommand).callsFake((input) =>
    "workflowId" in (input.Key ?? {})
      ? {
          Item: {
            workflowId: "wf-1",
            orgId: "org-1",
            status: "PUBLISHED",
            version: 1,
            definition: JSON.stringify({ nodes: [] }),
            ...opts.workflow,
          },
        }
      : {
          Item: {
            executionId: "exec-1",
            workflowId: "wf-1",
            orgId: "org-1",
            status: "running",
            ...opts.execution,
          },
        },
  );
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).resolves({
    Attributes: { executionId: "exec-1", status: "cancelled", orgId: "org-1" },
  });
}

function sideEffects() {
  return (
    ddbMock.commandCalls(PutCommand).length +
    ddbMock.commandCalls(UpdateCommand).length +
    ebMock.commandCalls(PutEventsCommand).length
  );
}

describe("execution-resolver role gate wiring", () => {
  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    cwMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    cwMock.on(PutMetricDataCommand).resolves({});
    gateMock.mockReset().mockResolvedValue(undefined);
    __resetColdStartForTest();
    process.env.EXECUTIONS_TABLE = "citadel-executions-test";
    process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
    process.env.EVENT_BUS_NAME = "citadel-agents-test";
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  test("startExecution gates against the workflow's app", async () => {
    seed({ workflow: { appId: "app-9" } });
    await invoke(makeEvent("startExecution", START));
    expect(gateMock).toHaveBeenCalledWith("workflow", expect.anything(), {
      action: "run",
      appId: "app-9",
    });
  });

  test.each([
    ["cancelExecution", "cancel"],
    ["resumeExecution", "resume"],
  ])(
    "%s gates against the execution's app with action %s",
    async (field, action) => {
      seed({ execution: { appId: "app-4" } });
      await invoke(makeEvent(field, BY_ID));
      expect(gateMock).toHaveBeenCalledWith("workflow", expect.anything(), {
        action,
        appId: "app-4",
      });
    },
  );

  test.each([null, undefined, "", "undefined"])(
    "an app-less row (%p) is gated as org-level (appId null)",
    async (appId) => {
      seed({ execution: { appId } });
      await invoke(makeEvent("cancelExecution", BY_ID));
      expect(gateMock).toHaveBeenCalledWith("workflow", expect.anything(), {
        action: "cancel",
        appId: null,
      });
    },
  );

  test.each([
    ["startExecution", START],
    ["cancelExecution", BY_ID],
    ["resumeExecution", BY_ID],
  ])("%s: a gate denial stops every side effect", async (field, args) => {
    seed({});
    gateMock.mockRejectedValue(new Error("denied"));
    await expect(invoke(makeEvent(field, args))).rejects.toThrow("denied");
    expect(sideEffects()).toBe(0);
  });

  test("a cross-org caller is refused by the tenant check before the gate runs", async () => {
    seed({ execution: { orgId: "org-other" } });
    await expect(invoke(makeEvent("cancelExecution", BY_ID))).rejects.toThrow(
      /Access denied/,
    );
    expect(gateMock).not.toHaveBeenCalled();
  });

  test.each(["getExecution", "listExecutions"])(
    "%s is not gated",
    async (field) => {
      seed({});
      ddbMock.on(PutCommand).resolves({});
      await invoke(
        makeEvent(field, { executionId: "exec-1", workflowId: "wf-1" }),
      ).catch(() => undefined);
      expect(gateMock).not.toHaveBeenCalled();
    },
  );
});
