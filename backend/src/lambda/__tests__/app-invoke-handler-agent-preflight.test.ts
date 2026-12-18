/**
 * CIT-863 (decision D34, option A): the app invoke path refuses a workflow
 * whose agents cannot run before it emits execution.start.requested. The
 * caller of the per-app API gets no text on this asynchronous path, so the
 * refusal is recorded as a FAILED execution row whose `error` names the
 * agents and the fix; the console shows it like any failed run.
 */
jest.mock("../../utils/idempotency", () => ({
  IdempotencyGuard: jest.fn().mockImplementation(() => ({
    withIdempotency: jest.fn(
      async (_key: string, fn: () => Promise<unknown>) => {
        const result = await fn();
        return { executed: true, result };
      },
    ),
  })),
}));

const mockMode = jest.fn();
const mockEffectiveAt = jest.fn();
jest.mock("../../utils/governance-flag", () => ({
  ...jest.requireActual("../../utils/governance-flag"),
  resolveEnforcementModeForOrgName: (...a: unknown[]) => mockMode(...a),
  resolveEffectiveAtForOrgName: (...a: unknown[]) => mockEffectiveAt(...a),
}));

import {
  BatchGetCommand,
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
import { EventBridgeEvent } from "aws-lambda";

import { handler, AppInvokeEventDetail } from "../app-invoke-handler";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);

const AGENTS = "citadel-agents-test";
const APP_ID = "app-42";
const ORG_ID = "org-1";
const WORKFLOW_ID = "wf-1";
const BOUND = { codeKey: "agents/a/x.py", codeSha256: "abc" };

const workflow = {
  workflowId: WORKFLOW_ID,
  orgId: ORG_ID,
  status: "PUBLISHED",
  definition: JSON.stringify({
    nodes: [
      { id: "n1", agentId: "agent-1" },
      { id: "n2", agentId: "agent-2" },
    ],
  }),
  version: 1,
};

function makeEvent(): EventBridgeEvent<
  "app.invoke.requested",
  AppInvokeEventDetail
> {
  return {
    id: "evt-1",
    version: "0",
    account: "123456789012",
    time: "2024-01-01T00:00:00Z",
    region: "us-east-1",
    source: "citadel.app.invoke",
    "detail-type": "app.invoke.requested",
    resources: [APP_ID],
    detail: { workflowId: WORKFLOW_ID, input: {} },
  };
}

function agentRows(items: Array<Record<string, unknown>>): void {
  ddbMock.on(BatchGetCommand).resolves({ Responses: { [AGENTS]: items } });
}

describe("app-invoke-handler: agent pre-flight (CIT-863)", () => {
  beforeAll(() => {
    process.env.AGENT_CONFIG_TABLE = AGENTS;
  });
  afterAll(() => {
    delete process.env.AGENT_CONFIG_TABLE;
  });

  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    mockMode.mockReset().mockResolvedValue("strict");
    mockEffectiveAt.mockReset().mockResolvedValue(null);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          appId: APP_ID,
          status: "PUBLISHED",
          workflowIds: [WORKFLOW_ID],
          orgId: ORG_ID,
        },
      ],
    });
    ddbMock.on(GetCommand).resolves({ Item: workflow });
    ddbMock.on(PutCommand).resolves({});
    ebMock.on(PutEventsCommand).resolves({ FailedEntryCount: 0 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("records a failed execution that names the agents and the fix, and emits no start event", async () => {
    agentRows([
      {
        agentId: "agent-1",
        name: "turnaround-monitor-agent",
        registryStatus: "APPROVED",
      },
      {
        agentId: "agent-2",
        name: "a-two",
        registryStatus: "APPROVED",
        ...BOUND,
      },
    ]);

    await handler(makeEvent());

    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    const puts = ddbMock.commandCalls(PutCommand);
    expect(puts).toHaveLength(1);
    const row = puts[0].args[0].input.Item as Record<string, unknown>;
    expect(row.status).toBe("failed");
    expect(row.failedAt).toEqual(expect.any(String));
    expect(row.error).toMatch(/1 agent of this workflow cannot run/);
    expect(row.error).toMatch(/turnaround-monitor-agent \(needs code\)/);
    expect(row.error).toMatch(/Code tab/);
    expect(row.error).not.toMatch(/a-two/);
    expect(row.triggeredBy).toBe(`app-invoke:${APP_ID}`);
    expect(row.appId).toBe(APP_ID);
    expect(row.orgId).toBe(ORG_ID);
    expect(row.runId).toEqual(expect.any(String));
    expect(row.nodeResults).toMatchObject({
      n1: { status: "pending" },
      n2: { status: "pending" },
    });
  });

  test("a DRAFT agent is refused under strict, using the app's organisation", async () => {
    agentRows([
      { agentId: "agent-1", name: "a-one", registryStatus: "DRAFT", ...BOUND },
      {
        agentId: "agent-2",
        name: "a-two",
        registryStatus: "APPROVED",
        ...BOUND,
      },
    ]);

    await handler(makeEvent());

    expect(mockMode).toHaveBeenCalledWith(ORG_ID);
    const row = ddbMock.commandCalls(PutCommand)[0].args[0].input
      .Item as Record<string, unknown>;
    expect(row.status).toBe("failed");
    expect(row.error).toMatch(/a-one \(needs approval\)/);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("starts the run when every agent is bound and APPROVED", async () => {
    agentRows([
      {
        agentId: "agent-1",
        name: "a-one",
        registryStatus: "APPROVED",
        ...BOUND,
      },
      {
        agentId: "agent-2",
        name: "a-two",
        registryStatus: "APPROVED",
        ...BOUND,
      },
    ]);

    await handler(makeEvent());

    const row = ddbMock.commandCalls(PutCommand)[0].args[0].input
      .Item as Record<string, unknown>;
    expect(row.status).toBe("pending");
    expect(row.error).toBeNull();
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
  });

  test("starts the run with a DRAFT agent under shadow governance", async () => {
    mockMode.mockResolvedValue("shadow");
    agentRows([
      { agentId: "agent-1", name: "a-one", registryStatus: "DRAFT", ...BOUND },
      {
        agentId: "agent-2",
        name: "a-two",
        registryStatus: "APPROVED",
        ...BOUND,
      },
    ]);

    await handler(makeEvent());

    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
  });

  test("starts the run when the agents table cannot be read (the worker stays the authority)", async () => {
    ddbMock.on(BatchGetCommand).rejects(new Error("AccessDenied"));

    await handler(makeEvent());

    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
  });

  test("reads no agent when the app is not published", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          appId: APP_ID,
          status: "DRAFT",
          workflowIds: [WORKFLOW_ID],
          orgId: ORG_ID,
        },
      ],
    });

    await handler(makeEvent());

    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });
});
