/**
 * Role gate on agent-resolver's updateAgentStatus (CIT-584, remainder of
 * CIT-427). The gate itself is covered in utils/__tests__/write-gate.test.ts;
 * here we pin which field calls it, with what row, that a denial stops the
 * write before any read or event, and that the read path stays ungated.
 * A second block runs the real gate against a mocked SSM mode parameter.
 */
process.env.AGENT_STATUS_TABLE = "test-agent-status";
process.env.PROJECTS_TABLE = "test-projects";
process.env.EVENT_BUS_NAME = "test-event-bus";

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
const ssmMock = mockClient(SSMClient);

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-1"),
}));

// The live role is covered by utils/__tests__/write-gate-live-role.test.ts.
jest.mock("../../utils/live-membership-mode", () => ({
  getLiveMembershipMode: jest.fn().mockResolvedValue("permissive"),
}));

jest.mock("../../utils/emf", () => ({ emitMetrics: jest.fn() }));

import { handler } from "../agent-resolver";
import * as writeGate from "../../utils/write-gate";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";

type HandlerEvent = Parameters<typeof handler>[0];
const invoke = handler as (event: HandlerEvent) => Promise<unknown>;

const makeEvent = (
  fieldName: string,
  groups: string[] = ["developer"],
): HandlerEvent =>
  ({
    info: { fieldName },
    arguments: {
      projectId: "proj-1",
      agentId: "agent-1",
      status: { status: "WORKING" },
    },
    identity: {
      sub: "user-1",
      username: "user-1",
      claims: { "cognito:groups": groups, "custom:organization": "acme" },
    },
  }) as unknown as HandlerEvent;

function mockProject(): void {
  ddbMock.on(GetCommand).resolves({});
  ddbMock
    .on(GetCommand, { TableName: "test-projects" })
    .resolves({ Item: { id: "proj-1", organization: "acme" } });
}

describe("agent-resolver role gate wiring", () => {
  let gateSpy: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    gateSpy = jest
      .spyOn(writeGate, "assertWriteAllowed")
      .mockResolvedValue(undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  test("updateAgentStatus: the gate runs with the conversation kind and the write action", async () => {
    mockProject();
    await invoke(makeEvent("updateAgentStatus"));
    expect(gateSpy).toHaveBeenCalledTimes(1);
    expect(gateSpy).toHaveBeenCalledWith("conversation", expect.anything(), {
      action: "write",
    });
  });

  test("updateAgentStatus: a denial stops the write, the event and the project read", async () => {
    mockProject();
    gateSpy.mockRejectedValue(new Error("UnauthorizedError: denied"));
    await expect(invoke(makeEvent("updateAgentStatus"))).rejects.toThrow(
      "UnauthorizedError: denied",
    );
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("getAgentStatus is a read and is not gated", async () => {
    mockProject();
    await invoke(makeEvent("getAgentStatus"));
    expect(gateSpy).not.toHaveBeenCalled();
  });
});

describe("agent-resolver role gate, real gate", () => {
  const PARAM = "/citadel/authz/role-gate/test";

  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    ssmMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    process.env.ROLE_GATE_PARAMETER = PARAM;
    __resetRoleGateModeForTest();
    writeGate.__resetWriteGateForTest();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockProject();
  });

  afterEach(() => {
    delete process.env.ROLE_GATE_PARAMETER;
    jest.restoreAllMocks();
  });

  const setMode = (value: string) =>
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: value } });

  test("strict: a caller with no platform role cannot write an agent status", async () => {
    setMode("strict");
    await expect(
      invoke(makeEvent("updateAgentStatus", ["guest"])),
    ).rejects.toThrow(/platform role is required/);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("strict: a developer may write an agent status", async () => {
    setMode("strict");
    await expect(
      invoke(makeEvent("updateAgentStatus", ["developer"])),
    ).resolves.toMatchObject({ agentId: "agent-1", status: "WORKING" });
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  test("shadow: the no-role caller is logged and the write proceeds", async () => {
    setMode("shadow");
    await expect(
      invoke(makeEvent("updateAgentStatus", ["guest"])),
    ).resolves.toMatchObject({ agentId: "agent-1" });
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("role_gate_denied"),
    );
  });
});
