/**
 * Role gate for the execution write fields (startExecution, cancelExecution,
 * resumeExecution) and the cancel status condition.
 *
 * Part 1 uses the REAL write-gate with the role-gate mode read from a mocked
 * SSM parameter: a read-only member (developer) is denied in strict on an
 * app-bound row and logged-then-allowed in shadow; a writer (architect)
 * succeeds. An ORG-LEVEL row takes the same rule: under strict a read-only
 * member is refused before any write or event, and architect and admin pass.
 * Part 2 pins that cancel never rewrites a terminal run and emits nothing.
 * Which row the gate receives is pinned in
 * execution-resolver-role-gate-wiring.test.ts.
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
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
const cwMock = mockClient(CloudWatchClient);
const ssmMock = mockClient(SSMClient);

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));
jest.mock("../../utils/emf", () => ({ emitMetrics: jest.fn() }));

const getResourceMock = jest.fn();
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: (...args: unknown[]) => getResourceMock(...args),
  })),
}));

import { handler, __resetColdStartForTest } from "../execution-resolver";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";
import { __resetWriteGateForTest } from "../../utils/write-gate";

type HandlerEvent = Parameters<typeof handler>[0];
const invoke = handler as (event: HandlerEvent) => Promise<unknown>;

const GATE_PARAM = "/citadel/authz/role-gate/test";
const READ_ONLY = ["developer"];
const WRITER = ["architect"];

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  groups: string[],
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "user-123",
      "custom:organization": "org-1",
      claims: {
        sub: "user-123",
        "custom:organization": "org-1",
        "cognito:groups": groups,
      },
    },
  } as unknown as HandlerEvent;
}

const FIELDS: Array<[string, Record<string, unknown>]> = [
  ["startExecution", { workflowId: "wf-1", input: "{}" }],
  ["cancelExecution", { executionId: "exec-1" }],
  ["resumeExecution", { executionId: "exec-1" }],
];

const workflowRow = (extra: Record<string, unknown> = {}) => ({
  workflowId: "wf-1",
  orgId: "org-1",
  status: "PUBLISHED",
  version: 1,
  definition: JSON.stringify({ nodes: [{ id: "n1", agentId: "a1" }] }),
  ...extra,
});

const executionRow = (extra: Record<string, unknown> = {}) => ({
  executionId: "exec-1",
  workflowId: "wf-1",
  orgId: "org-1",
  status: "running",
  ...extra,
});

function seedRows(opts: {
  workflow?: Record<string, unknown>;
  execution?: Record<string, unknown>;
}) {
  ddbMock
    .on(GetCommand)
    .callsFake((input) =>
      "workflowId" in (input.Key ?? {})
        ? { Item: workflowRow(opts.workflow) }
        : { Item: executionRow(opts.execution) },
    );
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).resolves({
    Attributes: executionRow({ status: "cancelled" }),
  });
}

function deniedLogs(warn: jest.SpyInstance): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map((c) => c[0])
    .filter((s) => typeof s === "string" && s.includes("role_gate_denied"))
    .map((s) => JSON.parse(s as string));
}

function setMode(mode: string) {
  ssmMock.on(GetParameterCommand).callsFake((input) => ({
    Parameter: { Value: input.Name === GATE_PARAM ? mode : "other" },
  }));
}

function sideEffects() {
  return (
    ddbMock.commandCalls(PutCommand).length +
    ddbMock.commandCalls(UpdateCommand).length +
    ebMock.commandCalls(PutEventsCommand).length
  );
}

describe("execution-resolver role gate", () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    cwMock.reset();
    ssmMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    cwMock.on(PutMetricDataCommand).resolves({});
    __resetColdStartForTest();
    __resetRoleGateModeForTest();
    __resetWriteGateForTest();
    process.env.EXECUTIONS_TABLE = "citadel-executions-test";
    process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
    process.env.EVENT_BUS_NAME = "citadel-agents-test";
    process.env.ROLE_GATE_PARAMETER = GATE_PARAM;
    process.env.REGISTRY_ID = "reg-1";
    getResourceMock.mockReset().mockResolvedValue({
      recordId: "app-1",
      customDescriptorContent: JSON.stringify({
        manifest: {
          orgId: "org-1",
          access: { "user-123": { role: "viewer" } },
        },
      }),
    });
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.ROLE_GATE_PARAMETER;
    delete process.env.REGISTRY_ID;
    jest.restoreAllMocks();
  });

  describe.each(FIELDS)("%s", (field, args) => {
    test("strict: an app-bound read-only member is denied before any write or event", async () => {
      setMode("strict");
      seedRows({ workflow: { appId: "app-1" }, execution: { appId: "app-1" } });
      await expect(invoke(makeEvent(field, args, READ_ONLY))).rejects.toThrow(
        /requires editor role for app app-1/,
      );
      expect(sideEffects()).toBe(0);
      expect(deniedLogs(warn)).toEqual([
        expect.objectContaining({
          kind: "workflow",
          field,
          reason: "app_role_insufficient",
          mode: "strict",
        }),
      ]);
    });

    test("strict: an org-level read-only member is refused before any write or event", async () => {
      setMode("strict");
      seedRows({});
      await expect(invoke(makeEvent(field, args, READ_ONLY))).rejects.toThrow(
        /registry:update permission required/,
      );
      expect(sideEffects()).toBe(0);
      const logs = deniedLogs(warn);
      expect(logs).toEqual([
        expect.objectContaining({
          kind: "workflow",
          field,
          reason: "missing_permission:registry:update",
          mode: "strict",
        }),
      ]);
      expect(logs[0]).not.toHaveProperty("carveOut");
      expect(logs[0]).not.toHaveProperty("enforced");
    });

    test("strict: an org-level admin succeeds and nothing is logged as denied", async () => {
      setMode("strict");
      seedRows({});
      await expect(
        invoke(makeEvent(field, args, ["admin"])),
      ).resolves.toBeTruthy();
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
      expect(deniedLogs(warn)).toHaveLength(0);
    });

    test("shadow: a read-only member is logged and the call proceeds", async () => {
      setMode("shadow");
      seedRows({});
      await expect(
        invoke(makeEvent(field, args, READ_ONLY)),
      ).resolves.toBeTruthy();
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
      expect(deniedLogs(warn)).toEqual([
        expect.objectContaining({
          kind: "workflow",
          field,
          mode: "shadow",
        }),
      ]);
    });

    test("strict: a writer succeeds and nothing is logged as denied", async () => {
      setMode("strict");
      seedRows({});
      await expect(
        invoke(makeEvent(field, args, WRITER)),
      ).resolves.toBeTruthy();
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
      expect(deniedLogs(warn)).toHaveLength(0);
    });
  });

  describe("cancelExecution status condition", () => {
    test.each(["completed", "failed", "cancelled"])(
      "refuses a %s run: no write, no event, clear error",
      async (terminal) => {
        setMode("strict");
        seedRows({ execution: { status: terminal } });
        await expect(
          invoke(
            makeEvent("cancelExecution", { executionId: "exec-1" }, WRITER),
          ),
        ).rejects.toThrow(
          `Cannot cancel execution in terminal state: ${terminal}`,
        );
        expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
        expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
      },
    );

    test("the write is conditioned on a non-terminal status", async () => {
      setMode("strict");
      seedRows({});
      await invoke(
        makeEvent("cancelExecution", { executionId: "exec-1" }, WRITER),
      );
      const update = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
      expect(update.ConditionExpression).toBeDefined();
      expect(update.ConditionExpression).toMatch(/NOT.*IN|<>/i);
      expect(Object.values(update.ExpressionAttributeValues ?? {})).toEqual(
        expect.arrayContaining(["completed", "failed", "cancelled"]),
      );
    });

    test("a run that went terminal after the read is refused by the condition and emits nothing", async () => {
      setMode("strict");
      seedRows({});
      const err = Object.assign(new Error("The conditional request failed"), {
        name: "ConditionalCheckFailedException",
      });
      ddbMock.on(UpdateCommand).rejects(err);
      await expect(
        invoke(makeEvent("cancelExecution", { executionId: "exec-1" }, WRITER)),
      ).rejects.toThrow(/Cannot cancel execution: it is no longer running/);
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    });

    test("other write errors propagate unchanged", async () => {
      setMode("strict");
      seedRows({});
      ddbMock.on(UpdateCommand).rejects(new Error("boom"));
      await expect(
        invoke(makeEvent("cancelExecution", { executionId: "exec-1" }, WRITER)),
      ).rejects.toThrow("boom");
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    });
  });
});
