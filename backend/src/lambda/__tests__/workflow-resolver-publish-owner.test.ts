/**
 * CIT-630 (Continuum 01a2484c4c9d): publishWorkflow on a workflow bound to a
 * PUBLISHED app additionally requires the caller to own that app. A workflow
 * with no app, or bound to an app in any other status, keeps the existing
 * publish gate only.
 *
 * The owner rule itself is covered in utils/__tests__/write-gate.test.ts; here
 * the wiring is pinned.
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
const assertAppOwnerMock = jest.fn();
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: (...args: unknown[]) => assertWriteAllowedMock(...args),
  assertAppOwner: (...args: unknown[]) => assertAppOwnerMock(...args),
}));

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
  // publishWorkflow commits its row with the status write (CIT-698); see the
  // stub's header for what it stands in for.
  commitWithAuditRow: (input: unknown, mutation: never) =>
    jest
      .requireActual("./fixtures/commit-with-audit-row-stub")
      .commitViaSeparateCalls(() => Promise.resolve("finding-1"))(
      input,
      mutation,
    ),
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
}): void {
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName === "citadel-workflows-test") {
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

beforeEach(() => {
  ddbMock.reset();
  ebMock.reset();
  ebMock.onAnyCommand().resolves({});
  assertWriteAllowedMock.mockReset().mockResolvedValue(undefined);
  assertAppOwnerMock.mockReset().mockResolvedValue(undefined);
});

describe("publishWorkflow on a workflow bound to a PUBLISHED app (CIT-630)", () => {
  const workflow = {
    workflowId: "wf-1",
    orgId: "org-1",
    status: "DRAFT",
    appId: "app-1",
    definition: DEFINITION,
    version: 1,
  };

  test("refuses a caller who does not own the app, before any write", async () => {
    seedTables({
      workflow,
      app: { appId: "app-1", orgId: "org-1", status: "PUBLISHED" },
    });
    assertAppOwnerMock.mockRejectedValue(
      new Error("Access denied: requires owner role for app app-1"),
    );

    await expect(
      invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
    ).rejects.toThrow(/requires owner role for app app-1/);

    expect(assertAppOwnerMock).toHaveBeenCalledWith(
      "app-1",
      expect.objectContaining({ info: { fieldName: "publishWorkflow" } }),
    );
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("allows the app owner", async () => {
    seedTables({
      workflow,
      app: { appId: "app-1", orgId: "org-1", status: "PUBLISHED" },
    });

    const result = (await invoke(
      makeEvent("publishWorkflow", { workflowId: "wf-1" }),
    )) as { status: string };

    expect(assertAppOwnerMock).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("PUBLISHED");
  });

  test("still runs the existing publish gate first", async () => {
    seedTables({
      workflow,
      app: { appId: "app-1", orgId: "org-1", status: "PUBLISHED" },
    });
    assertWriteAllowedMock.mockRejectedValue(new Error("role gate denied"));

    await expect(
      invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" })),
    ).rejects.toThrow(/role gate denied/);

    expect(assertAppOwnerMock).not.toHaveBeenCalled();
  });

  test.each(["DRAFT", "APPROVED", "PENDING_APPROVAL"])(
    "does not ask for the owner when the bound app is %s",
    async (status) => {
      seedTables({ workflow, app: { appId: "app-1", orgId: "org-1", status } });

      await invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" }));

      expect(assertAppOwnerMock).not.toHaveBeenCalled();
    },
  );

  test("does not ask for the owner when the workflow is not bound to an app", async () => {
    seedTables({
      workflow: { ...workflow, appId: undefined },
      app: { appId: "app-1", orgId: "org-1", status: "PUBLISHED" },
    });

    await invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" }));

    expect(assertAppOwnerMock).not.toHaveBeenCalled();
  });

  test("does not gate unpublishWorkflow on the owner (the app check already refuses it)", async () => {
    seedTables({
      workflow: { ...workflow, status: "PUBLISHED" },
      app: { appId: "app-1", orgId: "org-1", status: "PUBLISHED" },
    });

    await expect(
      invoke(makeEvent("unpublishWorkflow", { workflowId: "wf-1" })),
    ).rejects.toThrow(/which is PUBLISHED/);

    expect(assertAppOwnerMock).not.toHaveBeenCalled();
  });
});
