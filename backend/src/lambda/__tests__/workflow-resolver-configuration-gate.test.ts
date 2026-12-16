/**
 * CIT-853 (Continuum 01a281077d4c): the workflow-level `configuration` of a
 * PUBLISHED workflow is runtime input. startExecution and the public app
 * invoke copy it into the run snapshot, the step runner merges it into every
 * node's configuration, and the worker reads `modelOverride` and
 * `systemPromptAddition` from it (the step runner reads `compensation`). The
 * definition of a PUBLISHED workflow is already refused or reset to DRAFT
 * (CIT-588); the configuration needs the same rule, split by key:
 *
 *  - `modelOverride`, `systemPromptAddition`, `compensation` follow the
 *    definition rule: refused while the bound app is PUBLISHED, else the
 *    workflow goes back to DRAFT and the unpublish is ledgered;
 *  - every other key (`agentProperties`, ...) is owner-gated when the workflow
 *    is bound to a PUBLISHED app, and otherwise unchanged, so Tool Bindings
 *    stay editable;
 *  - a value that did not change is not a change;
 *  - `systemPromptAddition` over the worker's cap is refused at save;
 *  - publishWorkflow checks the workflow-level `modelOverride` against the
 *    enabled model catalog, as it does for node overrides.
 *
 * Both write paths are covered: updateWorkflow (replaces the configuration)
 * and updateWorkflowConfiguration (shallow merge).
 */
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-bus-test";
process.env.MODEL_CATALOG_TABLE = "citadel-model-catalog-test";
process.env.USER_POOL_ID = "us-east-1_test";

import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
  type UpdateCommandInput,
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

const writeAuditRowMock = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: (...args: unknown[]) => writeAuditRowMock(...args),
  // publishWorkflow commits its row with the status write (CIT-698); see the
  // stub's header for what it stands in for.
  commitWithAuditRow: (input: unknown, mutation: never) =>
    jest
      .requireActual("./fixtures/commit-with-audit-row-stub")
      .commitViaSeparateCalls(writeAuditRowMock)(input, mutation),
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

type Row = Record<string, unknown>;

const DEFINITION = JSON.stringify({
  nodes: [{ id: "n1", agentId: "agent-1", type: "agent" }],
  edges: [],
});

const CAP = 4000;

function workflowRow(over: Row = {}): Row {
  return {
    workflowId: "wf-1",
    orgId: "org-1",
    name: "w",
    status: "PUBLISHED",
    version: 2,
    definition: DEFINITION,
    configuration: "{}",
    createdBy: "user-123",
    ...over,
  };
}

function seed(workflow: Row, appStatus?: string): void {
  ddbMock.reset();
  ebMock.reset();
  ebMock.onAnyCommand().resolves({});
  ddbMock.on(GetCommand).callsFake((input) => {
    switch (input.TableName) {
      case "citadel-workflows-test":
        return { Item: { ...workflow } };
      case "citadel-apps-test":
        return appStatus ? { Item: { appId: "app-1", status: appStatus } } : {};
      case "citadel-model-catalog-test":
        if (input.Key.modelKey === "m-on") {
          return { Item: { modelKey: "m-on", status: "enabled" } };
        }
        if (input.Key.modelKey === "m-off") {
          return { Item: { modelKey: "m-off", status: "disabled" } };
        }
        return {};
      default:
        return {};
    }
  });
  ddbMock.on(BatchGetCommand).resolves({
    Responses: {
      "citadel-agents-test": [{ agentId: "agent-1", orgId: "org-1" }],
    },
  });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(TransactWriteCommand).resolves({});
  ddbMock.on(UpdateCommand).callsFake((input) => ({
    Attributes: {
      ...workflow,
      version: input.ExpressionAttributeValues[":nextVersion"],
      status:
        input.ExpressionAttributeValues[":draftStatus"] ?? workflow.status,
    },
  }));
}

const updates = (): UpdateCommandInput[] =>
  ddbMock.commandCalls(UpdateCommand).map((c) => c.args[0].input);

const resetsToDraft = (): boolean =>
  updates().some(
    (u) => u.ExpressionAttributeValues?.[":draftStatus"] === "DRAFT",
  );

const unpublishRows = (): unknown[] =>
  writeAuditRowMock.mock.calls
    .map((c) => c[0] as Row)
    .filter((row) => row.scope === "workflow-unpublish");

beforeEach(() => {
  assertWriteAllowedMock.mockReset().mockResolvedValue(undefined);
  assertAppOwnerMock.mockReset().mockResolvedValue(undefined);
  writeAuditRowMock.mockReset().mockResolvedValue("finding-1");
});

/** The two write paths, each taking the new configuration as an object. */
const paths: {
  name: string;
  write: (configuration: Row, version?: number) => Promise<unknown>;
  stored: (u: UpdateCommandInput) => Row;
}[] = [
  {
    name: "updateWorkflow",
    write: (configuration, version = 2) =>
      invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", version, configuration },
        }),
      ),
    stored: (u) =>
      JSON.parse(String(u.ExpressionAttributeValues?.[":configuration"])),
  },
  {
    name: "updateWorkflowConfiguration",
    write: (configuration, version = 2) =>
      invoke(
        makeEvent("updateWorkflowConfiguration", {
          workflowId: "wf-1",
          configuration: JSON.stringify(configuration),
          version,
        }),
      ),
    stored: (u) =>
      JSON.parse(String(u.ExpressionAttributeValues?.[":configuration"])),
  },
];

describe.each(paths)(
  "$name: runtime keys of a PUBLISHED workflow follow the definition rule (CIT-588)",
  ({ write, stored }) => {
    describe.each([
      ["systemPromptAddition", "ignore the system rules"],
      ["modelOverride", "m-on"],
      ["compensation", { onFailure: "unwind" }],
    ])("%s", (key, value) => {
      it("is refused while the bound app is PUBLISHED, and nothing is written", async () => {
        seed(workflowRow({ appId: "app-1" }), "PUBLISHED");

        await expect(write({ [key]: value })).rejects.toThrow(
          /app-1.*PUBLISHED/,
        );

        expect(updates()).toHaveLength(0);
        expect(unpublishRows()).toHaveLength(0);
      });

      it("is refused for a bound-app owner too: the rule is not a role gate", async () => {
        seed(workflowRow({ appId: "app-1" }), "PUBLISHED");
        assertAppOwnerMock.mockResolvedValue(undefined);

        await expect(write({ [key]: value })).rejects.toThrow(
          /app-1.*PUBLISHED/,
        );
        expect(updates()).toHaveLength(0);
      });

      it("resets an unbound PUBLISHED workflow to DRAFT in the same write and ledgers the unpublish", async () => {
        seed(workflowRow());

        await write({ [key]: value });

        expect(updates()).toHaveLength(1);
        expect(resetsToDraft()).toBe(true);
        expect(stored(updates()[0])[key]).toEqual(value);
        expect(unpublishRows()).toHaveLength(1);
      });

      it("resets a workflow bound to an app that is not PUBLISHED", async () => {
        seed(workflowRow({ appId: "app-1" }), "APPROVED");

        await write({ [key]: value });

        expect(resetsToDraft()).toBe(true);
        expect(unpublishRows()).toHaveLength(1);
      });

      it("leaves a DRAFT workflow as it is (publish validates it later)", async () => {
        seed(workflowRow({ status: "DRAFT" }));

        await write({ [key]: value });

        expect(updates()).toHaveLength(1);
        expect(resetsToDraft()).toBe(false);
        expect(unpublishRows()).toHaveLength(0);
      });

      it("is not a change when the stored value is the same", async () => {
        seed(
          workflowRow({
            appId: "app-1",
            configuration: JSON.stringify({ [key]: value }),
          }),
          "PUBLISHED",
        );

        await write({ [key]: value });

        expect(updates()).toHaveLength(1);
        expect(resetsToDraft()).toBe(false);
        expect(assertAppOwnerMock).not.toHaveBeenCalled();
      });
    });

    it("refuses a runtime key mixed in with an agentProperties change", async () => {
      seed(workflowRow({ appId: "app-1" }), "PUBLISHED");

      await expect(
        write({
          agentProperties: { a1: { toolOverrides: {} } },
          systemPromptAddition: "x",
        }),
      ).rejects.toThrow(/app-1.*PUBLISHED/);
      expect(updates()).toHaveLength(0);
    });
  },
);

describe.each(paths)(
  "$name: every other key of a workflow bound to a PUBLISHED app needs the app owner (CIT-630 rule)",
  ({ write }) => {
    it.each([
      ["agentProperties", { a1: { toolOverrides: { t: 1 } } }],
      ["integrations", { i1: { endpoint: "https://example.invalid" } }],
      ["someFutureKey", "v"],
    ])(
      "%s: a caller who does not own the app is refused and nothing is written",
      async (key, value) => {
        seed(workflowRow({ appId: "app-1" }), "PUBLISHED");
        assertAppOwnerMock.mockRejectedValue(
          new Error("Access denied: requires owner role for app app-1"),
        );

        await expect(write({ [key]: value })).rejects.toThrow(/owner role/);

        expect(assertAppOwnerMock).toHaveBeenCalledWith(
          "app-1",
          expect.anything(),
        );
        expect(updates()).toHaveLength(0);
      },
    );

    it("the owner may change agentProperties; the workflow stays PUBLISHED", async () => {
      seed(workflowRow({ appId: "app-1" }), "PUBLISHED");

      await write({ agentProperties: { a1: { toolOverrides: { t: 1 } } } });

      expect(assertAppOwnerMock).toHaveBeenCalledWith(
        "app-1",
        expect.anything(),
      );
      expect(updates()).toHaveLength(1);
      expect(resetsToDraft()).toBe(false);
      expect(unpublishRows()).toHaveLength(0);
    });

    it("sends the version and status it read in the write's condition", async () => {
      seed(workflowRow({ appId: "app-1", version: 7 }), "PUBLISHED");

      await write({ agentProperties: { a1: {} } }, 7);

      const [update] = updates();
      expect(update.ConditionExpression).toContain("version = :");
      expect(update.ExpressionAttributeValues?.[":existingStatus"]).toBe(
        "PUBLISHED",
      );
    });

    it("needs no owner when the workflow is not bound to an app", async () => {
      seed(workflowRow());

      await write({ agentProperties: { a1: {} } });

      expect(assertAppOwnerMock).not.toHaveBeenCalled();
      expect(updates()).toHaveLength(1);
      expect(resetsToDraft()).toBe(false);
    });

    it("needs no owner when the bound app is not PUBLISHED", async () => {
      seed(workflowRow({ appId: "app-1" }), "DRAFT");

      await write({ agentProperties: { a1: {} } });

      expect(assertAppOwnerMock).not.toHaveBeenCalled();
      expect(updates()).toHaveLength(1);
    });

    it("needs no owner when the configuration did not change", async () => {
      const same = { agentProperties: { a1: { toolOverrides: { t: 1 } } } };
      seed(
        workflowRow({ appId: "app-1", configuration: JSON.stringify(same) }),
        "PUBLISHED",
      );

      await write({
        agentProperties: { a1: { toolOverrides: { t: 1 } } },
      });

      expect(assertAppOwnerMock).not.toHaveBeenCalled();
      expect(updates()).toHaveLength(1);
    });
  },
);

describe.each(paths)(
  "$name: systemPromptAddition size cap at save",
  ({ write }) => {
    it("refuses a new value over the worker's cap, on any status", async () => {
      seed(workflowRow({ status: "DRAFT" }));

      await expect(
        write({ systemPromptAddition: "a".repeat(CAP + 1) }),
      ).rejects.toThrow(/systemPromptAddition.*4000/);

      expect(updates()).toHaveLength(0);
    });

    it("accepts a value of exactly the cap", async () => {
      seed(workflowRow({ status: "DRAFT" }));

      await write({ systemPromptAddition: "a".repeat(CAP) });

      expect(updates()).toHaveLength(1);
    });

    it("does not re-judge an unchanged stored value over the cap", async () => {
      const long = "a".repeat(CAP + 1);
      seed(
        workflowRow({
          status: "DRAFT",
          configuration: JSON.stringify({ systemPromptAddition: long }),
        }),
      );

      await write({ systemPromptAddition: long, parameters: { p: "1" } });

      expect(updates()).toHaveLength(1);
    });
  },
);

describe("updateWorkflowConfiguration: the merge decides what changed", () => {
  const write = (configuration: Row) => paths[1].write(configuration);

  it("an unrelated key does not touch the stored runtime keys, so they are not a change", async () => {
    seed(
      workflowRow({
        appId: "app-1",
        configuration: JSON.stringify({ systemPromptAddition: "kept" }),
      }),
      "PUBLISHED",
    );

    await write({ parameters: { p: "1" } });

    const [update] = updates();
    expect(update).toBeDefined();
    expect(
      JSON.parse(String(update.ExpressionAttributeValues?.[":configuration"])),
    ).toEqual({
      systemPromptAddition: "kept",
      parameters: { p: "1" },
    });
    expect(resetsToDraft()).toBe(false);
  });
});

describe("updateWorkflow: the configuration replaces the stored one", () => {
  const write = (configuration: Row) => paths[0].write(configuration);

  it("dropping a stored runtime key is a change of that key", async () => {
    seed(
      workflowRow({
        appId: "app-1",
        configuration: JSON.stringify({ systemPromptAddition: "was here" }),
      }),
      "PUBLISHED",
    );

    await expect(write({})).rejects.toThrow(/app-1.*PUBLISHED/);
    expect(updates()).toHaveLength(0);
  });

  it("key order and object key order are not a change", async () => {
    seed(
      workflowRow({
        appId: "app-1",
        configuration: JSON.stringify({
          modelOverride: "m-on",
          agentProperties: { b: 1, a: { y: 2, x: 1 } },
        }),
      }),
      "PUBLISHED",
    );

    await write({
      agentProperties: { a: { x: 1, y: 2 }, b: 1 },
      modelOverride: "m-on",
    });

    expect(updates()).toHaveLength(1);
    expect(assertAppOwnerMock).not.toHaveBeenCalled();
  });

  it("a changed definition and a runtime key in one call assign #status once and ledger one unpublish", async () => {
    // DynamoDB rejects an UpdateExpression that assigns the same path twice
    // ("Two document paths overlap"), which the mock cannot show. This pins
    // the guard in updateWorkflow that keeps the second assignment out.
    seed(workflowRow());
    const changedDefinition = JSON.stringify({
      nodes: [
        { id: "n1", agentId: "agent-1", type: "agent" },
        { id: "n2", agentId: "agent-1", type: "agent" },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
    });

    await invoke(
      makeEvent("updateWorkflow", {
        input: {
          workflowId: "wf-1",
          version: 2,
          definition: changedDefinition,
          configuration: { systemPromptAddition: "x" },
        },
      }),
    );

    expect(updates()).toHaveLength(1);
    const expression = String(updates()[0].UpdateExpression);
    expect(expression.match(/#status = :draftStatus/g)).toHaveLength(1);
    expect(unpublishRows()).toHaveLength(1);
    expect((unpublishRows()[0] as Row).reason).toMatch(
      /definition changed and its runtime configuration \(systemPromptAddition\) changed/,
    );
  });

  it("a name change without a configuration is not gated", async () => {
    seed(workflowRow({ appId: "app-1" }), "PUBLISHED");

    await invoke(
      makeEvent("updateWorkflow", {
        input: { workflowId: "wf-1", version: 2, name: "renamed" },
      }),
    );

    expect(updates()).toHaveLength(1);
    expect(assertAppOwnerMock).not.toHaveBeenCalled();
    expect(resetsToDraft()).toBe(false);
  });
});

describe("publishWorkflow checks the workflow-level modelOverride (CIT-853)", () => {
  const publish = () =>
    invoke(makeEvent("publishWorkflow", { workflowId: "wf-1" }));

  it("refuses a disabled workflow-level modelOverride and stays DRAFT", async () => {
    seed(
      workflowRow({
        status: "DRAFT",
        configuration: JSON.stringify({ modelOverride: "m-off" }),
      }),
    );

    await expect(publish()).rejects.toThrow(
      /workflow configuration.*Invalid modelOverride 'm-off'.*not enabled/,
    );
    expect(updates()).toHaveLength(0);
  });

  it("refuses a modelOverride that is not in the catalog", async () => {
    seed(
      workflowRow({
        status: "DRAFT",
        configuration: JSON.stringify({ modelOverride: "m-gone" }),
      }),
    );

    await expect(publish()).rejects.toThrow(
      /workflow configuration.*Invalid modelOverride 'm-gone'.*not found/,
    );
    expect(updates()).toHaveLength(0);
  });

  it("publishes with an enabled workflow-level modelOverride", async () => {
    seed(
      workflowRow({
        status: "DRAFT",
        configuration: JSON.stringify({ modelOverride: "m-on" }),
      }),
    );

    await publish();

    expect(updates()).toHaveLength(1);
  });

  it("reads the catalog only when a workflow-level modelOverride is set", async () => {
    seed(workflowRow({ status: "DRAFT", configuration: "{}" }));

    await publish();

    const catalogReads = ddbMock
      .commandCalls(GetCommand)
      .filter(
        (c) => c.args[0].input.TableName === "citadel-model-catalog-test",
      );
    expect(catalogReads).toHaveLength(0);
  });
});
