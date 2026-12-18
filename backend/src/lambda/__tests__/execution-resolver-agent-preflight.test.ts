/**
 * CIT-863 (decision D34, option A): startExecution refuses a workflow whose
 * agents cannot run, before the execution row is written and before any event
 * is emitted, and names the agents and the fix. The worker and the step
 * runner keep refusing at dispatch; this is the early, readable refusal.
 */
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

const mockMode = jest.fn();
const mockEffectiveAt = jest.fn();
jest.mock("../../utils/governance-flag", () => ({
  ...jest.requireActual("../../utils/governance-flag"),
  resolveEnforcementModeForOrgName: (...a: unknown[]) => mockMode(...a),
  resolveEffectiveAtForOrgName: (...a: unknown[]) => mockEffectiveAt(...a),
}));

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));

import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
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

import { handler, __resetColdStartForTest } from "../execution-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const AGENTS = "citadel-agents-test";
const BOUND = { codeKey: "agents/a/x.py", codeSha256: "abc" };

function makeEvent(args: Record<string, unknown>, org = "org-1"): HandlerEvent {
  return {
    info: { fieldName: "startExecution" },
    arguments: args,
    identity: {
      sub: "user-123",
      "custom:organization": org,
      claims: { sub: "user-123", "custom:organization": org },
    },
  } as unknown as HandlerEvent;
}

const workflow = {
  workflowId: "wf-1",
  orgId: "org-1",
  status: "PUBLISHED",
  version: 3,
  definition: JSON.stringify({
    nodes: [
      { id: "n1", agentId: "agent-1" },
      { id: "n2", agentId: "agent-2" },
    ],
    edges: [{ id: "e1", source: "n1", target: "n2" }],
  }),
};

function agentRows(items: Array<Record<string, unknown>>): void {
  ddbMock.on(BatchGetCommand).resolves({ Responses: { [AGENTS]: items } });
}

describe("execution-resolver startExecution: agent pre-flight (CIT-863)", () => {
  beforeAll(() => {
    process.env.EXECUTIONS_TABLE = "citadel-executions-test";
    process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
    process.env.EVENT_BUS_NAME = "citadel-agents-test";
    process.env.USER_POOL_ID = "us-east-1_test";
    process.env.AGENT_CONFIG_TABLE = AGENTS;
  });
  afterAll(() => {
    delete process.env.EXECUTIONS_TABLE;
    delete process.env.WORKFLOWS_TABLE;
    delete process.env.EVENT_BUS_NAME;
    delete process.env.USER_POOL_ID;
    delete process.env.AGENT_CONFIG_TABLE;
  });

  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    cwMock.reset();
    mockRoleGateMode.mockResolvedValue("shadow");
    mockMode.mockReset().mockResolvedValue("strict");
    mockEffectiveAt.mockReset().mockResolvedValue(null);
    ebMock.on(PutEventsCommand).resolves({});
    cwMock.on(PutMetricDataCommand).resolves({});
    ddbMock.on(GetCommand).resolves({ Item: workflow });
    ddbMock.on(PutCommand).resolves({});
    __resetColdStartForTest();
  });

  test("refuses a start whose agents have no code binding, naming them and the fix, and writes nothing", async () => {
    agentRows([
      {
        agentId: "agent-1",
        name: "turnaround-monitor-agent",
        registryStatus: "APPROVED",
      },
      { agentId: "agent-2", name: "arbiter-agent", registryStatus: "APPROVED" },
    ]);

    const run = invokeHandler(makeEvent({ workflowId: "wf-1" }));

    await expect(run).rejects.toThrow(/2 agents of this workflow cannot run/);
    await expect(run).rejects.toThrow(
      /turnaround-monitor-agent \(needs code\)/,
    );
    await expect(run).rejects.toThrow(/arbiter-agent \(needs code\)/);
    await expect(run).rejects.toThrow(/Code tab/);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("refuses a DRAFT agent under strict and names the approval it needs", async () => {
    agentRows([
      {
        agentId: "agent-1",
        name: "a-one",
        registryStatus: "APPROVED",
        ...BOUND,
      },
      {
        agentId: "agent-2",
        name: "claim_lodgement_normaliser_agent",
        registryStatus: "DRAFT",
        ...BOUND,
      },
    ]);

    await expect(
      invokeHandler(makeEvent({ workflowId: "wf-1" })),
    ).rejects.toThrow(/claim_lodgement_normaliser_agent \(needs approval\)/);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("reads the governance mode for the caller's organisation", async () => {
    agentRows([
      { agentId: "agent-1", name: "a-one", registryStatus: "DRAFT", ...BOUND },
      {
        agentId: "agent-2",
        name: "a-two",
        registryStatus: "APPROVED",
        ...BOUND,
      },
    ]);
    await expect(
      invokeHandler(makeEvent({ workflowId: "wf-1" })),
    ).rejects.toThrow(/needs approval/);
    expect(mockMode).toHaveBeenCalledWith("org-1");
  });

  test("starts a workflow whose agents are bound and APPROVED", async () => {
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

    const result = (await invokeHandler(
      makeEvent({ workflowId: "wf-1" }),
    )) as Record<string, unknown>;

    expect(result.status).toBe("pending");
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
  });

  test("starts a workflow of seeded agents named as the seeder writes them (pointer row plus canonical row)", async () => {
    // arbiter/seedConfig/index.py: the name-keyed row is a thin pointer with
    // no code binding; the binding sits on the canonical row it names. The
    // worker follows the pointer, so the pre-flight must too (review of
    // 0fabc51c: the seeded Echo Demo workflow was refused).
    const table = [
      {
        agentId: "agent-1",
        _canonicalRecordId: "rec-1",
        registryStatus: "APPROVED",
      },
      {
        agentId: "agent-2",
        _canonicalRecordId: "rec-2",
        registryStatus: "APPROVED",
      },
      { agentId: "rec-1", name: "agent-1", ...BOUND },
      { agentId: "rec-2", name: "agent-2", ...BOUND },
    ];
    ddbMock.on(BatchGetCommand).callsFake((input) => {
      const asked = (
        input.RequestItems[AGENTS].Keys as Array<{ agentId: string }>
      ).map((k) => k.agentId);
      return {
        Responses: { [AGENTS]: table.filter((r) => asked.includes(r.agentId)) },
      };
    });

    const result = (await invokeHandler(
      makeEvent({ workflowId: "wf-1" }),
    )) as Record<string, unknown>;

    expect(result.status).toBe("pending");
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
  });

  test("starts a workflow with a DRAFT agent under shadow governance (the dispatch gate only logs it)", async () => {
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

    await invokeHandler(makeEvent({ workflowId: "wf-1" }));

    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  test("still starts when the agents table cannot be read (the worker stays the authority)", async () => {
    const error = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    ddbMock.on(BatchGetCommand).rejects(new Error("AccessDenied"));

    await invokeHandler(makeEvent({ workflowId: "wf-1" }));

    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    error.mockRestore();
  });

  test("reads no agent for a DRAFT workflow", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...workflow, status: "DRAFT" } });

    await expect(
      invokeHandler(makeEvent({ workflowId: "wf-1" })),
    ).rejects.toThrow(/published/i);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
  });

  test("reads no agent for a workflow of another organisation (no existence oracle)", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...workflow, orgId: "org-2" } });

    await expect(
      invokeHandler(makeEvent({ workflowId: "wf-1" })),
    ).rejects.toThrow("Access denied");
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
  });
});
