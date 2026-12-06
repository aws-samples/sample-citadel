/**
 * CIT-630 (Continuum 01a2484c4c9d): bind() and unbind() refuse to change the
 * workflow set of an app whose #META.status is PUBLISHED, for every caller.
 * The public endpoint reads #META.workflowIds, so a change there goes live
 * without passing the owner-only, APPROVED-only publish gate. DRAFT, APPROVED
 * and the other statuses are unchanged.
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
  unbind,
  PublishedAppBindingError,
  type BindingServiceDeps,
} from "../../services/app-workflow-binding";

const ddbMock = mockClient(DynamoDBDocumentClient);

function makeDeps(
  emitEvent?: BindingServiceDeps["emitEvent"],
): BindingServiceDeps {
  return {
    docClient: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    workflowsTable: "test-workflows",
    appsTable: "test-apps",
    emitEvent,
  };
}

function seed(opts: {
  appStatus?: string;
  workflowIds?: string[];
  workflowAppId?: string;
}): void {
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName === "test-workflows") {
      return {
        Item: {
          workflowId: input.Key.workflowId,
          orgId: "org-1",
          ...(opts.workflowAppId !== undefined && {
            appId: opts.workflowAppId,
          }),
        },
      };
    }
    return {
      Item: {
        appId: "app-1",
        orgId: "org-1",
        workflowIds: opts.workflowIds ?? [],
        ...(opts.appStatus !== undefined && { status: opts.appStatus }),
      },
    };
  });
  ddbMock.on(TransactWriteCommand).resolves({});
}

beforeEach(() => {
  ddbMock.reset();
});

describe("bind - PUBLISHED app (CIT-630)", () => {
  it("refuses with an unpublish-first message and writes nothing", async () => {
    seed({ appStatus: "PUBLISHED" });
    const emitEvent = jest.fn();

    const attempt = bind(makeDeps(emitEvent), "app-1", "wf-1", {
      userId: "owner-1",
    });

    await expect(attempt).rejects.toBeInstanceOf(PublishedAppBindingError);
    await expect(attempt).rejects.toThrow(
      /unpublish the app before changing its workflows/i,
    );
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(emitEvent).not.toHaveBeenCalled();
  });

  it("refuses even when the workflow is already in the app's list", async () => {
    seed({ appStatus: "PUBLISHED", workflowIds: ["wf-1"] });

    await expect(
      bind(makeDeps(), "app-1", "wf-1", { userId: "owner-1" }),
    ).rejects.toBeInstanceOf(PublishedAppBindingError);
  });

  it("refuses when the workflow pre-check is skipped (importBlueprint path)", async () => {
    seed({ appStatus: "PUBLISHED" });

    await expect(
      bind(
        makeDeps(),
        "app-1",
        "wf-1",
        { userId: "owner-1" },
        { skipWorkflowPreCheck: true },
      ),
    ).rejects.toBeInstanceOf(PublishedAppBindingError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it.each(["DRAFT", "PENDING_APPROVAL", "APPROVED", "UNPUBLISHED"])(
    "still binds when the app status is %s",
    async (status) => {
      seed({ appStatus: status });

      await bind(makeDeps(), "app-1", "wf-1", { userId: "owner-1" });

      expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
    },
  );

  it("still binds when the app row has no status", async () => {
    seed({});

    await bind(makeDeps(), "app-1", "wf-1", { userId: "owner-1" });

    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });
});

describe("unbind - PUBLISHED app (CIT-630)", () => {
  it("refuses with an unpublish-first message and writes nothing", async () => {
    seed({
      appStatus: "PUBLISHED",
      workflowIds: ["wf-1"],
      workflowAppId: "app-1",
    });
    const emitEvent = jest.fn();

    const attempt = unbind(makeDeps(emitEvent), "app-1", "wf-1", {
      userId: "owner-1",
    });

    await expect(attempt).rejects.toBeInstanceOf(PublishedAppBindingError);
    await expect(attempt).rejects.toThrow(
      /unpublish the app before changing its workflows/i,
    );
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(emitEvent).not.toHaveBeenCalled();
  });

  it.each(["DRAFT", "APPROVED"])(
    "still unbinds when the app status is %s",
    async (status) => {
      seed({
        appStatus: status,
        workflowIds: ["wf-1"],
        workflowAppId: "app-1",
      });

      await unbind(makeDeps(), "app-1", "wf-1", { userId: "owner-1" });

      expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
    },
  );

  it("still treats a missing app as nothing to unbind", async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });

    await expect(
      unbind(makeDeps(), "app-1", "wf-1", { userId: "owner-1" }),
    ).resolves.toBeUndefined();
  });
});
