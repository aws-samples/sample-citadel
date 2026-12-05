/**
 * CIT-630 (Continuum 01a2484c4c9d), workflow-resolver side:
 *
 *  - importBlueprint into an app whose #META.status is PUBLISHED is refused
 *    before anything is written (no orphan workflow row, no binding);
 *  - deleteWorkflow does not leave a dangling id in a PUBLISHED app's live
 *    workflow set when the binding service refuses the unbind.
 *
 * The owner check on publishWorkflow is in
 * workflow-resolver-publish-owner.test.ts.
 */
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-bus-test";
process.env.USER_POOL_ID = "us-east-1_test";

import {
  BatchGetCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);

const assertWriteAllowedMock = jest.fn();
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: (...args: unknown[]) => assertWriteAllowedMock(...args),
}));

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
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

const DEFINITION = JSON.stringify({
  nodes: [{ id: "n1", agentId: "agent-1", type: "agent" }],
  edges: [],
});

function seedTables(opts: {
  workflow?: Record<string, unknown>;
  app?: Record<string, unknown>;
  blueprint?: Record<string, unknown>;
}): void {
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName === "citadel-workflows-test") {
      if (input.Key.workflowId === "bp-1" && opts.blueprint) {
        return { Item: opts.blueprint };
      }
      return opts.workflow ? { Item: opts.workflow } : {};
    }
    if (input.TableName === "citadel-apps-test") {
      return opts.app ? { Item: opts.app } : {};
    }
    return {};
  });
  ddbMock.on(BatchGetCommand).resolves({
    Responses: {
      "citadel-agents-test": [{ agentId: "agent-1", orgId: "org-1" }],
    },
  });
  ddbMock.on(UpdateCommand).resolves({
    Attributes: { workflowId: "wf-1", orgId: "org-1", status: "PUBLISHED" },
  });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(DeleteCommand).resolves({});
  ddbMock.on(TransactWriteCommand).resolves({});
}

const BLUEPRINT = {
  workflowId: "bp-1",
  orgId: "org-1",
  name: "Blueprint",
  status: "PUBLISHED",
  isBlueprint: "true",
  definition: DEFINITION,
  version: 2,
};

beforeEach(() => {
  ddbMock.reset();
  ebMock.reset();
  ebMock.onAnyCommand().resolves({});
  assertWriteAllowedMock.mockReset().mockResolvedValue(undefined);
});

describe("importBlueprint into a PUBLISHED app (CIT-630)", () => {
  test("is refused with the unpublish-first message and writes no workflow row", async () => {
    seedTables({
      blueprint: BLUEPRINT,
      app: {
        appId: "app-1",
        orgId: "org-1",
        status: "PUBLISHED",
        workflowIds: ["wf-live"],
      },
    });

    await expect(
      invoke(
        makeEvent("importBlueprint", { blueprintId: "bp-1", appId: "app-1" }),
      ),
    ).rejects.toThrow(/unpublish the app before changing its workflows/i);

    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  test.each(["DRAFT", "APPROVED"])(
    "still imports into a %s app",
    async (status) => {
      seedTables({
        blueprint: BLUEPRINT,
        app: { appId: "app-1", orgId: "org-1", status, workflowIds: [] },
        workflow: { workflowId: "wf-new", orgId: "org-1" },
      });

      const result = (await invoke(
        makeEvent("importBlueprint", { blueprintId: "bp-1", appId: "app-1" }),
      )) as { status: string };

      expect(result.status).toBe("DRAFT");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
      expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
    },
  );
});

describe("deleteWorkflow of a workflow bound to a PUBLISHED app (CIT-630)", () => {
  test("is refused instead of deleting the row and leaving its id in the live set", async () => {
    seedTables({
      workflow: {
        workflowId: "wf-1",
        orgId: "org-1",
        status: "DRAFT",
        appId: "app-1",
        definition: DEFINITION,
        version: 1,
      },
      app: {
        appId: "app-1",
        orgId: "org-1",
        status: "PUBLISHED",
        workflowIds: ["wf-1"],
      },
    });

    await expect(
      invoke(makeEvent("deleteWorkflow", { workflowId: "wf-1" })),
    ).rejects.toThrow(/unpublish the app before changing its workflows/i);

    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });
});
