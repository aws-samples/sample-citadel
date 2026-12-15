/**
 * CIT-657 (PR 6 of 6): updateAgentStatus confines a platform admin's write to
 * the admin's own organisation, staged under the role-gate mode (decision
 * 67cfcecc, P7 B). The refusal comes before the status PutItem and the event.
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
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const eventBridgeMock = mockClient(EventBridgeClient);
const ssmMock = mockClient(SSMClient);

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../agent-resolver";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";

type HandlerEvent = Parameters<typeof handler>[0];
const invoke = handler as (event: HandlerEvent) => Promise<unknown>;

function adminEvent(org?: string): HandlerEvent {
  return {
    info: { fieldName: "updateAgentStatus" },
    arguments: {
      projectId: "proj-b",
      agentId: "agent-1",
      status: { status: "COMPLETED", progress: 100 },
    },
    identity: {
      sub: "admin-user",
      claims: {
        sub: "admin-user",
        "cognito:groups": ["admin"],
        ...(org ? { "custom:organization": org } : {}),
      },
    },
  } as unknown as HandlerEvent;
}

function setMode(mode: string): void {
  ssmMock.reset();
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: mode } });
}

let logSpy: jest.SpyInstance;
function emitted(metric: string): Record<string, unknown>[] {
  return logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.startsWith("{") && l.includes(`"${metric}"`))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

beforeEach(() => {
  process.env.ROLE_GATE_PARAMETER = "/citadel/authz/role-gate/test";
  __resetRoleGateModeForTest();
  dynamoMock.reset();
  eventBridgeMock.reset();
  eventBridgeMock.on(PutEventsCommand).resolves({});
  dynamoMock.on(PutCommand).resolves({});
  dynamoMock.on(GetCommand).resolves({
    Item: { id: "proj-b", organization: "org-b" },
  });
  setMode("strict");
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.ROLE_GATE_PARAMETER;
});

describe("updateAgentStatus: platform-admin write confinement", () => {
  test("strict: refuses an admin of org-a on a project of org-b before any write", async () => {
    await expect(invoke(adminEvent("org-a"))).rejects.toThrow("Access denied");
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("strict: refuses an admin with no organisation claim", async () => {
    await expect(invoke(adminEvent())).rejects.toThrow("Access denied");
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("strict: an admin of org-b writes its own project", async () => {
    await expect(invoke(adminEvent("org-b"))).resolves.toMatchObject({
      status: "COMPLETED",
    });
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
    expect(emitted("PlatformAdminCrossOrgAccess")).toHaveLength(0);
  });

  test("an unreadable mode reads strict and refuses", async () => {
    ssmMock.reset();
    ssmMock.on(GetParameterCommand).rejects(new Error("ssm down"));
    await expect(invoke(adminEvent("org-a"))).rejects.toThrow("Access denied");
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("shadow: writes and records one would-block metric for the site", async () => {
    setMode("shadow");
    await expect(invoke(adminEvent("org-a"))).resolves.toMatchObject({
      status: "COMPLETED",
    });
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
    const wouldBlock = emitted("PlatformAdminWriteWouldBlock");
    expect(wouldBlock).toHaveLength(1);
    expect(wouldBlock[0].Site).toBe("agent-resolver#updateAgentStatus");
  });

  test("a non-admin of another organisation is refused as before", async () => {
    const ev = adminEvent("org-a") as unknown as {
      identity: { claims: Record<string, unknown> };
    };
    ev.identity.claims["cognito:groups"] = ["developer"];
    await expect(invoke(ev as unknown as HandlerEvent)).rejects.toThrow(
      "Access denied",
    );
  });
});
