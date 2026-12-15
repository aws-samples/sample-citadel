/**
 * workflow-resolver: node `configuration.modelOverride` must pass the same
 * enabled-model-catalog check that agent-binding modelOverrides get
 * (finding 01a22e8952fc7a). Validated on save (createWorkflow /
 * updateWorkflow, new or changed overrides only) and on publishWorkflow
 * (every node).
 */
// The role gate has its own suites (utils/__tests__/write-gate.test.ts and the
// *-role-gate*.test.ts files). With no ROLE_GATE_PARAMETER the gate now fails
// closed to strict, so this suite stubs it and tests only resolver behaviour.
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  BatchGetCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";

process.env.WORKFLOWS_TABLE = "citadel-workflows-mo";
process.env.APPS_TABLE = "citadel-apps-mo";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-mo";
process.env.EVENT_BUS_NAME = "citadel-agents-mo";
process.env.MODEL_CATALOG_TABLE = "citadel-model-catalog-mo";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

const mockWriteAuditRow = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: (...args: unknown[]) => mockWriteAuditRow(...args),
  // publishWorkflow commits its row with the status write (CIT-698); see the
  // stub's header for what it stands in for.
  commitWithAuditRow: (input: unknown, mutation: never) =>
    jest
      .requireActual("./fixtures/commit-with-audit-row-stub")
      .commitViaSeparateCalls(mockWriteAuditRow)(input, mutation),
}));

import { handler } from "../workflow-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "user-123",
      "custom:organization": "org-1",
      claims: { sub: "user-123", "custom:organization": "org-1" },
    },
  } as unknown as HandlerEvent;
}

const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;
async function invoke<T = Record<string, unknown>>(
  event: HandlerEvent,
): Promise<T> {
  return (await invokeHandler(event)) as T;
}

const CATALOG = "citadel-model-catalog-mo";
const WORKFLOWS = "citadel-workflows-mo";

function definitionWith(
  overrideN1: unknown,
  overrideN2?: unknown,
): Record<string, unknown> {
  return {
    nodes: [
      {
        id: "n1",
        agentId: "agent-1",
        ...(overrideN1 === undefined
          ? {}
          : { configuration: { modelOverride: overrideN1 } }),
      },
      {
        id: "n2",
        agentId: "agent-2",
        ...(overrideN2 === undefined
          ? {}
          : { configuration: { modelOverride: overrideN2 } }),
      },
    ],
    edges: [{ id: "e1", source: "n1", target: "n2" }],
  };
}

function seedCatalog(): void {
  ddbMock
    .on(GetCommand, { TableName: CATALOG, Key: { modelKey: "m-on" } })
    .resolves({ Item: { modelKey: "m-on", status: "enabled" } });
  ddbMock
    .on(GetCommand, { TableName: CATALOG, Key: { modelKey: "m-off" } })
    .resolves({ Item: { modelKey: "m-off", status: "disabled" } });
  ddbMock
    .on(GetCommand, { TableName: CATALOG, Key: { modelKey: "m-gone" } })
    .resolves({});
}

function catalogReads(): number {
  return ddbMock
    .commandCalls(GetCommand)
    .filter((c) => c.args[0].input.TableName === CATALOG).length;
}

describe("workflow-resolver node modelOverride catalog check", () => {
  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    mockWriteAuditRow.mockReset();
    mockWriteAuditRow.mockResolvedValue("finding-1");
    process.env.MODEL_CATALOG_TABLE = CATALOG;
    seedCatalog();
  });

  describe("createWorkflow", () => {
    const create = (definition: unknown) =>
      invoke(
        makeEvent("createWorkflow", {
          input: { name: "WF", orgId: "org-1", definition },
        }),
      );

    test("rejects a disabled node modelOverride, naming the node, and does not persist", async () => {
      await expect(create(definitionWith("m-off"))).rejects.toThrow(
        /node 'n1'.*Invalid modelOverride 'm-off': model is not enabled/,
      );
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("rejects an unknown node modelOverride, naming the node", async () => {
      await expect(create(definitionWith(undefined, "m-gone"))).rejects.toThrow(
        /node 'n2'.*Invalid modelOverride 'm-gone': not found in the model catalog/,
      );
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("accepts an enabled node modelOverride", async () => {
      ddbMock.on(PutCommand).resolves({});
      await create(definitionWith("m-on"));
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    test("does not read the catalog when no node sets a modelOverride (or sets an empty one)", async () => {
      ddbMock.on(PutCommand).resolves({});
      await create(definitionWith(undefined, ""));
      expect(catalogReads()).toBe(0);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    test("is a no-op when MODEL_CATALOG_TABLE is not configured", async () => {
      delete process.env.MODEL_CATALOG_TABLE;
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      ddbMock.on(PutCommand).resolves({});
      await create(definitionWith("m-off"));
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
      warn.mockRestore();
    });

    test("fails closed when the catalog read itself fails", async () => {
      ddbMock
        .on(GetCommand, { TableName: CATALOG, Key: { modelKey: "m-err" } })
        .rejects(new Error("catalog unavailable"));
      await expect(create(definitionWith("m-err"))).rejects.toThrow(
        /catalog unavailable/,
      );
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });
  });

  describe("updateWorkflow", () => {
    const update = (definition: unknown) =>
      invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", version: 1, definition },
        }),
      );

    function seedExisting(definition: unknown): void {
      ddbMock.on(GetCommand, { TableName: WORKFLOWS }).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          version: 1,
          definition: JSON.stringify(definition),
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: { workflowId: "wf-1", orgId: "org-1", version: 2 },
      });
    }

    test("rejects a NEW disabled node modelOverride, naming the node", async () => {
      seedExisting(definitionWith(undefined));
      await expect(update(definitionWith("m-off"))).rejects.toThrow(
        /node 'n1'.*model is not enabled/,
      );
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test("rejects a CHANGED node modelOverride that points at an unknown model", async () => {
      seedExisting(definitionWith("m-on"));
      await expect(update(definitionWith("m-gone"))).rejects.toThrow(
        /node 'n1'.*not found in the model catalog/,
      );
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test("grandfathers an UNCHANGED stored override (no catalog read, save succeeds)", async () => {
      seedExisting(definitionWith("m-off"));
      await update(definitionWith("m-off"));
      expect(catalogReads()).toBe(0);
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
    });

    test("accepts a changed override that is enabled", async () => {
      seedExisting(definitionWith("m-off"));
      await update(definitionWith("m-on"));
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
    });
  });

  describe("publishWorkflow", () => {
    function seedForPublish(definition: unknown): void {
      ddbMock.on(GetCommand, { TableName: WORKFLOWS }).resolves({
        Item: {
          workflowId: "wf-1",
          orgId: "org-1",
          status: "DRAFT",
          version: 1,
          definition: JSON.stringify(definition),
        },
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          "citadel-agents-mo": [
            { agentId: "agent-1", orgId: "org-1" },
            { agentId: "agent-2", orgId: "org-1" },
          ],
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: { workflowId: "wf-1", status: "PUBLISHED", version: 2 },
      });
    }

    test("refuses to publish when any node modelOverride is disabled, naming the node; stays DRAFT", async () => {
      seedForPublish(definitionWith("m-on", "m-off"));
      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/Validation failed:.*node 'n2'.*model is not enabled/);
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    test("refuses to publish when a node modelOverride is unknown", async () => {
      seedForPublish(definitionWith("m-gone"));
      await expect(
        invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
      ).rejects.toThrow(/node 'n1'.*not found in the model catalog/);
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test("publishes when every node modelOverride is enabled", async () => {
      seedForPublish(definitionWith("m-on", "m-on"));
      const result = await invoke(
        makeEvent("publishWorkflow", { workflowId: "wf-1" }),
      );
      expect(result.status).toBe("PUBLISHED");
    });

    test("publishes a workflow with no node modelOverride without reading the catalog", async () => {
      seedForPublish(definitionWith(undefined));
      await invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" }));
      expect(catalogReads()).toBe(0);
    });
  });
});
