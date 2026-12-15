/**
 * CIT-756 (Continuum 01a25ce23485): updateWorkflow decides from the row it
 * read (PUBLISHED or not, bound app PUBLISHED or not), so its write must be
 * conditioned on the version and status of that same row, not on the version
 * the client sent. Otherwise an update that races publishWorkflow with
 * `version = v + 1` lands a definition that publish never validated on a
 * workflow that stays PUBLISHED. The publish side is fenced by CIT-633.
 *
 * DynamoDB is replaced by a small stateful fake that evaluates the
 * ConditionExpression the resolver sends. "Publish commits right after the
 * read" is modelled by advancing the stored row inside the fake GetCommand.
 */
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-bus-test";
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

jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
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
const invoke = handler as (event: HandlerEvent) => Promise<Row>;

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

const GOOD = JSON.stringify({
  nodes: [{ id: "n1", agentId: "agent-1", type: "agent" }],
  edges: [],
});
// A cycle: publishWorkflow's validateDefinition rejects it, the structure
// check updateWorkflow runs does not.
const CYCLE = JSON.stringify({
  nodes: [
    { id: "n1", agentId: "agent-1", type: "agent" },
    { id: "n2", agentId: "agent-1", type: "agent" },
  ],
  edges: [
    { id: "e1", source: "n1", target: "n2" },
    { id: "e2", source: "n2", target: "n1" },
  ],
});

type Row = Record<string, unknown>;

const baseRow = (over: Row = {}): Row => ({
  workflowId: "wf-1",
  orgId: "org-1",
  name: "w",
  status: "DRAFT",
  version: 1,
  definition: GOOD,
  configuration: "{}",
  createdBy: "user-123",
  ...over,
});

/** Evaluates `#a = :x AND #b = :y` (equality clauses only) against a row. */
function conditionHolds(
  row: Row,
  condition: string | undefined,
  names: Record<string, string> | undefined,
  values: Record<string, unknown> | undefined,
): boolean {
  if (!condition) return true;
  return condition.split(/\s+AND\s+/).every((clause) => {
    const m = /^\s*(#?\w+)\s*=\s*(:\w+)\s*$/.exec(clause);
    if (!m) throw new Error(`fake cannot evaluate clause: ${clause}`);
    const attr = m[1].startsWith("#") ? names?.[m[1]] : m[1];
    return attr !== undefined && row[attr] === values?.[m[2]];
  });
}

interface Harness {
  store: () => Row;
  updates: () => UpdateCommandInput[];
}

/**
 * The write gate reads the workflow row first (storedWorkflowAppId); the
 * resolver's own read is the second read of the workflows table.
 * `afterResolverRead` runs once, right after that second read, and returns the
 * row as it is in the table from then on.
 */
function seed(initial: Row, afterResolverRead?: (row: Row) => Row): Harness {
  ddbMock.reset();
  ebMock.reset();
  ebMock.onAnyCommand().resolves({});
  let store: Row = { ...initial };
  let reads = 0;
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName !== "citadel-workflows-test") return {};
    reads += 1;
    const snapshot = { ...store };
    if (reads === 2 && afterResolverRead) store = afterResolverRead(store);
    return { Item: snapshot };
  });
  ddbMock.on(BatchGetCommand).resolves({
    Responses: {
      "citadel-agents-test": [{ agentId: "agent-1", orgId: "org-1" }],
    },
  });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(TransactWriteCommand).resolves({});
  ddbMock.on(UpdateCommand).callsFake((input) => {
    if (
      !conditionHolds(
        store,
        input.ConditionExpression,
        input.ExpressionAttributeNames,
        input.ExpressionAttributeValues,
      )
    ) {
      const e = new Error("The conditional request failed");
      e.name = "ConditionalCheckFailedException";
      throw e;
    }
    const v = input.ExpressionAttributeValues;
    store = {
      ...store,
      ...(v[":name"] !== undefined ? { name: v[":name"] } : {}),
      ...(v[":definition"] !== undefined
        ? { definition: v[":definition"] }
        : {}),
      ...(v[":configuration"] !== undefined
        ? { configuration: v[":configuration"] }
        : {}),
      ...(v[":draftStatus"] !== undefined ? { status: v[":draftStatus"] } : {}),
      version: v[":nextVersion"],
    };
    return { Attributes: store };
  });
  return {
    store: () => store,
    updates: () =>
      ddbMock.commandCalls(UpdateCommand).map((c) => c.args[0].input),
  };
}

const CONFLICT = "Conflict: workflow was modified concurrently";

describe("updateWorkflow conditions its write on the row it read (CIT-756)", () => {
  it("refuses an update that guessed the version publish just wrote and stores nothing", async () => {
    // Read sees DRAFT v1; publishWorkflow commits PUBLISHED v2 right after.
    const h = seed(baseRow(), (row) => ({
      ...row,
      status: "PUBLISHED",
      version: 2,
    }));

    await expect(
      invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", version: 2, definition: CYCLE },
        }),
      ),
    ).rejects.toThrow(CONFLICT);

    expect(h.store().definition).toBe(GOOD);
    expect(h.store().status).toBe("PUBLISHED");
    expect(h.store().version).toBe(2);
  });

  it("refuses a client version that differs from the read version before any write", async () => {
    const h = seed(baseRow({ version: 3 }));

    await expect(
      invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", version: 1, name: "renamed" },
        }),
      ),
    ).rejects.toThrow(CONFLICT);

    expect(h.updates()).toHaveLength(0);
    expect(h.store().name).toBe("w");
  });

  it("refuses when the status changed between the read and the write at an equal version", async () => {
    // Same version, status flipped: only the status half of the condition can catch it.
    const h = seed(baseRow({ status: "PUBLISHED" }), (row) => ({
      ...row,
      status: "DRAFT",
    }));

    await expect(
      invoke(
        makeEvent("updateWorkflow", {
          input: { workflowId: "wf-1", version: 1, definition: CYCLE },
        }),
      ),
    ).rejects.toThrow(CONFLICT);

    expect(h.store().definition).toBe(GOOD);
    expect(h.store().status).toBe("DRAFT");
  });

  it("sends a condition on the read version and the read status", async () => {
    const h = seed(baseRow({ version: 4, status: "DRAFT" }));

    await invoke(
      makeEvent("updateWorkflow", {
        input: { workflowId: "wf-1", version: 4, name: "renamed" },
      }),
    );

    const [update] = h.updates();
    expect(update.ConditionExpression).toContain("#version = :existingVersion");
    expect(update.ConditionExpression).toContain("#status = :existingStatus");
    expect(update.ExpressionAttributeValues?.[":existingVersion"]).toBe(4);
    expect(update.ExpressionAttributeValues?.[":existingStatus"]).toBe("DRAFT");
    expect(update.ExpressionAttributeValues?.[":nextVersion"]).toBe(5);
  });

  it("still applies a normal update with the right version", async () => {
    const h = seed(baseRow({ version: 2 }));

    const result = await invoke(
      makeEvent("updateWorkflow", {
        input: { workflowId: "wf-1", version: 2, name: "renamed" },
      }),
    );

    expect(result.version).toBe(3);
    expect(h.store().name).toBe("renamed");
    expect(h.store().version).toBe(3);
  });

  it("still resets a PUBLISHED workflow to DRAFT when its definition changes (CIT-588)", async () => {
    const h = seed(baseRow({ status: "PUBLISHED", version: 2 }));

    const result = await invoke(
      makeEvent("updateWorkflow", {
        input: { workflowId: "wf-1", version: 2, definition: CYCLE },
      }),
    );

    expect(result.status).toBe("DRAFT");
    expect(h.store().status).toBe("DRAFT");
    expect(h.store().version).toBe(3);
    const [update] = h.updates();
    expect(update.ExpressionAttributeValues?.[":existingStatus"]).toBe(
      "PUBLISHED",
    );
  });
});

describe("updateWorkflowConfiguration checks the version it read (CIT-756)", () => {
  it("refuses a client version that differs from the read version before any write", async () => {
    const h = seed(baseRow({ version: 3 }));

    await expect(
      invoke(
        makeEvent("updateWorkflowConfiguration", {
          workflowId: "wf-1",
          configuration: JSON.stringify({ a: 1 }),
          version: 4,
        }),
      ),
    ).rejects.toThrow(CONFLICT);

    expect(h.updates()).toHaveLength(0);
  });

  it("still applies a configuration update with the right version", async () => {
    const h = seed(baseRow({ version: 3 }));

    const result = await invoke(
      makeEvent("updateWorkflowConfiguration", {
        workflowId: "wf-1",
        configuration: JSON.stringify({ a: 1 }),
        version: 3,
      }),
    );

    expect(result.version).toBe(4);
    expect(JSON.parse(String(h.store().configuration))).toEqual({ a: 1 });
  });
});
