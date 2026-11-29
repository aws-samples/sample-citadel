/**
 * Tenancy tests for the app↔workflow binding service.
 *
 * bind() must only join a workflow to an app inside ONE organisation:
 *  - the workflow must exist (no stub-row upsert by the TransactWrite),
 *  - workflow.orgId must equal the app's #META orgId,
 *  - the TransactWrite condition re-asserts both (attribute_exists + org
 *    equality) so a race or a skipped pre-check cannot bypass the guard.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import {
  bind,
  type BindingServiceDeps,
} from "../../services/app-workflow-binding";
import { CrossOrgAccessError } from "../../utils/auth-event";

const ddbMock = mockClient(DynamoDBDocumentClient);

function makeDeps(): BindingServiceDeps {
  return {
    docClient: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    workflowsTable: "test-workflows",
    appsTable: "test-apps",
  };
}

function seed(opts: {
  workflow?: Record<string, unknown> | null;
  app?: Record<string, unknown> | null;
}): void {
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName === "test-workflows") {
      return { Item: opts.workflow ?? undefined };
    }
    if (input.TableName === "test-apps") {
      return { Item: opts.app ?? undefined };
    }
    return { Item: undefined };
  });
  ddbMock.on(TransactWriteCommand).resolves({});
}

const APP = { appId: "app-1", orgId: "org-1", workflowIds: [] as string[] };

beforeEach(() => {
  ddbMock.reset();
});

describe("bind — tenancy", () => {
  it("allows binding a workflow from the SAME organisation as the app", async () => {
    seed({ workflow: { workflowId: "wf-1", orgId: "org-1" }, app: APP });

    await bind(makeDeps(), "app-1", "wf-1", { userId: "u-1" });

    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  it("denies binding a workflow that belongs to ANOTHER organisation and writes nothing", async () => {
    seed({ workflow: { workflowId: "wf-1", orgId: "org-2" }, app: APP });

    await expect(
      bind(makeDeps(), "app-1", "wf-1", { userId: "u-1" }),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("denies binding a workflow row that carries no orgId", async () => {
    seed({ workflow: { workflowId: "wf-1" }, app: APP });

    await expect(
      bind(makeDeps(), "app-1", "wf-1", { userId: "u-1" }),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("denies binding when the app #META row carries no orgId", async () => {
    seed({
      workflow: { workflowId: "wf-1", orgId: "org-1" },
      app: { appId: "app-1", workflowIds: [] },
    });

    await expect(
      bind(makeDeps(), "app-1", "wf-1", { userId: "u-1" }),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("denies binding a workflow that does not exist (same error as cross-org, no existence oracle)", async () => {
    seed({ workflow: null, app: APP });

    await expect(
      bind(makeDeps(), "app-1", "wf-missing", { userId: "u-1" }),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("conditions the workflow update on the row existing and on org equality (no stub-row upsert)", async () => {
    seed({ workflow: { workflowId: "wf-1", orgId: "org-1" }, app: APP });

    await bind(makeDeps(), "app-1", "wf-1", { userId: "u-1" });

    const input = ddbMock.commandCalls(TransactWriteCommand)[0].args[0].input;
    const wfUpdate = input.TransactItems![0].Update!;
    expect(wfUpdate.TableName).toBe("test-workflows");
    expect(wfUpdate.ConditionExpression).toContain("attribute_exists(#wfId)");
    expect(wfUpdate.ConditionExpression).toContain("#orgId = :appOrg");
    expect(wfUpdate.ExpressionAttributeNames).toMatchObject({
      "#wfId": "workflowId",
      "#orgId": "orgId",
    });
    expect(wfUpdate.ExpressionAttributeValues).toMatchObject({
      ":appOrg": "org-1",
    });
  });

  it("keeps the org + existence condition when the pre-check is skipped (import path)", async () => {
    seed({ workflow: null, app: APP });

    await bind(
      makeDeps(),
      "app-1",
      "wf-1",
      { userId: "u-1" },
      { skipWorkflowPreCheck: true },
    );

    const wfUpdate =
      ddbMock.commandCalls(TransactWriteCommand)[0].args[0].input
        .TransactItems![0].Update!;
    expect(wfUpdate.ConditionExpression).toContain("attribute_exists(#wfId)");
    expect(wfUpdate.ConditionExpression).toContain("#orgId = :appOrg");
    expect(wfUpdate.ExpressionAttributeValues).toMatchObject({
      ":appOrg": "org-1",
    });
  });
});
