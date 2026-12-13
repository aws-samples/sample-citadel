/**
 * workflow-resolver-publish-atomic-audit.test.ts (CIT-698)
 *
 * publishWorkflow commits the PUBLISHED status and its 'workflow-publish-
 * approval' ledger row in ONE TransactWriteItems call. The real ledger writer
 * runs here (only DynamoDB, EventBridge and Cognito are mocked), so a failed
 * ledger write is observed as a cancelled transaction: no status write, no
 * event, and a LedgerWriteError metric.
 */
// CIT-801: the tenancy primitives read the live membership row; these events
// carry no session, so the check is not the subject here.
jest.mock("../../utils/live-authz-event", () => ({
  assertLiveAuthorityOnce: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => Promise.resolve("shadow"),
}));

import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import {
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { mockClient } from "aws-sdk-client-mock";
// The resolver reads its table names when the module loads.
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-bus-test";
process.env.USER_POOL_ID = "us-east-1_test";
import { handler } from "../workflow-resolver";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);

type HandlerEvent = Parameters<typeof handler>[0];
const invoke = handler as (event: HandlerEvent) => Promise<unknown>;

const LEDGER = "citadel-governance-ledger-test";
const definition = JSON.stringify({
  nodes: [
    { id: "n1", agentId: "agent-1", type: "agent" },
    { id: "n2", agentId: "agent-2", type: "agent" },
  ],
  edges: [{ id: "e1", source: "n1", target: "n2" }],
});

function publishEvent(): HandlerEvent {
  return {
    info: { fieldName: "publishWorkflow" },
    arguments: { workflowId: "wf-1" },
    identity: {
      sub: "user-123",
      "custom:organization": "org-1",
      claims: { sub: "user-123", "custom:organization": "org-1" },
    },
  } as unknown as HandlerEvent;
}

function cancelled(codes: string[]): Error {
  return Object.assign(new Error("Transaction cancelled"), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code })),
  });
}

function emfNames(spy: jest.SpyInstance): string[] {
  return spy.mock.calls
    .map((c) => {
      try {
        return JSON.parse(String(c[0]));
      } catch {
        return null;
      }
    })
    .filter((l) => l && l._aws)
    .map((l) => l._aws.CloudWatchMetrics[0].Metrics[0].Name);
}

let logSpy: jest.SpyInstance;

beforeAll(() => {
  process.env.GOVERNANCE_LEDGER_TABLE = LEDGER;
});

afterAll(() => {
  for (const k of [
    "WORKFLOWS_TABLE",
    "APPS_TABLE",
    "AGENT_CONFIG_TABLE",
    "EVENT_BUS_NAME",
    "USER_POOL_ID",
    "GOVERNANCE_LEDGER_TABLE",
  ]) {
    delete process.env[k];
  }
});

beforeEach(() => {
  ddbMock.reset();
  ebMock.reset();
  cognitoMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  cognitoMock.on(AdminGetUserCommand).resolves({
    UserAttributes: [
      { Name: "sub", Value: "user-123" },
      { Name: "custom:organization", Value: "org-1" },
    ],
  });
  ddbMock.on(GetCommand).resolves({
    Item: {
      workflowId: "wf-1",
      orgId: "org-1",
      status: "DRAFT",
      definition,
      version: 3,
      name: "Flow",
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
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "info").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("publishWorkflow commits the status and the ledger row together (CIT-698)", () => {
  test("one transaction: the version-conditioned status update, then the ledger put", async () => {
    ddbMock.on(TransactWriteCommand).resolves({});

    const result = (await invoke(publishEvent())) as Record<string, unknown>;

    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    const calls = ddbMock.commandCalls(TransactWriteCommand);
    expect(calls).toHaveLength(1);
    const [update, put] = calls[0].args[0].input.TransactItems!;
    expect(update.Update!.TableName).toBe("citadel-workflows-test");
    expect(update.Update!.Key).toEqual({ workflowId: "wf-1" });
    expect(update.Update!.ConditionExpression).toBe(
      "#version = :validatedVersion",
    );
    expect(update.Update!.ExpressionAttributeValues).toMatchObject({
      ":status": "PUBLISHED",
      ":validatedVersion": 3,
      ":nextVersion": 4,
    });
    expect(put.Put!.TableName).toBe(LEDGER);
    expect(put.Put!.Item).toMatchObject({
      scope_evaluated: "workflow-publish-approval",
      decision: "permit",
      target_agent: "wf-1",
      orgId: "org-1",
      decided_by: "user-123",
    });
    expect(result).toMatchObject({
      workflowId: "wf-1",
      status: "PUBLISHED",
      version: 4,
    });
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
  });

  test("a failed ledger write commits no status change and emits no event", async () => {
    ddbMock
      .on(TransactWriteCommand)
      .rejects(cancelled(["None", "ProvisionedThroughputExceeded"]));

    await expect(invoke(publishEvent())).rejects.toThrow(
      /Ledger audit row and decision not committed/,
    );

    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    expect(emfNames(logSpy)).toEqual(["LedgerWriteError"]);
  });

  test("a missing ledger table refuses the publish before any write", async () => {
    delete process.env.GOVERNANCE_LEDGER_TABLE;
    try {
      await expect(invoke(publishEvent())).rejects.toThrow(
        /GOVERNANCE_LEDGER_TABLE is not configured/,
      );
    } finally {
      process.env.GOVERNANCE_LEDGER_TABLE = LEDGER;
    }
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("a concurrent edit is still a Conflict, with no event and no metric", async () => {
    ddbMock
      .on(TransactWriteCommand)
      .rejects(cancelled(["ConditionalCheckFailed", "None"]));

    await expect(invoke(publishEvent())).rejects.toThrow(
      /Conflict: workflow was modified concurrently/,
    );
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    expect(emfNames(logSpy)).toEqual([]);
  });
});
