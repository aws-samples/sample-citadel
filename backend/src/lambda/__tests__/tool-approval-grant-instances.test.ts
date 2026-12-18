/**
 * CIT-869 — every tool approval stores its own grant.
 *
 * The grant row used to be keyed by the (org, workflowDefinition, node, tool)
 * tuple alone and written with attribute_not_exists(findingId). After the
 * first grant expired a second approval hit the condition, stored nothing and
 * still returned a fresh-looking expiry to the approver. Now each approval
 * writes a row of its own (`<tuple id>:<instance>`), and the expiry it returns
 * is the expiry it stored.
 *
 * The ledger fake below evaluates the condition the code sends: a put whose
 * ConditionExpression is attribute_not_exists(findingId) fails when the row
 * exists, and every other shape fails the test.
 */
import { createHash } from "crypto";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import {
  grantFindingId,
  grantPartitionId,
  writeToolApprovalGrant,
  type ToolApprovalGrantInput,
} from "../utils/tool-approval-grant-writer";

const ddbMock = mockClient(DynamoDBDocumentClient);

const INPUT: ToolApprovalGrantInput = {
  orgId: "orgA",
  workflowDefinitionId: "wf-def-1",
  nodeId: "node-1",
  toolName: "gated_tool",
  decidedBy: "user-alice",
};

// Pinned for INPUT. arbiter/workerWrapper/__tests__/test_tool_approval_grant_instances_moto.py
// pins the same strings for the Python reader.
const DIGEST =
  "d88ffc60fff2b9e08827c0bd60b1a653c62a0d12b5aecd5dc97fbfedfc44da96";
const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Row = Record<string, unknown>;
let rows: Map<string, Row>;
let puts: Row[];
let nowMs: number;

beforeEach(() => {
  ddbMock.reset();
  process.env.GOVERNANCE_LEDGER_TABLE = "gov-ledger-test";
  rows = new Map();
  puts = [];
  nowMs = 1_800_000_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => nowMs);
  ddbMock.on(PutCommand).callsFake((cmd) => {
    const item = cmd.Item as Row;
    const id = item.findingId as string;
    if (cmd.ConditionExpression !== "attribute_not_exists(findingId)") {
      throw new Error(`unexpected condition: ${cmd.ConditionExpression}`);
    }
    if (rows.has(id)) {
      throw Object.assign(new Error("exists"), {
        name: "ConditionalCheckFailedException",
      });
    }
    rows.set(id, item);
    puts.push(item);
    return {};
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("ids", () => {
  test("the tuple id is unchanged and the grant id extends it with an instance", async () => {
    expect(grantFindingId(INPUT)).toBe(`tool-approval:${DIGEST}`);
    expect(grantPartitionId(INPUT)).toBe(`TOOL_APPROVAL#${DIGEST}`);

    const { findingId } = await writeToolApprovalGrant(INPUT);
    expect(findingId.startsWith(`tool-approval:${DIGEST}:`)).toBe(true);
    expect(findingId.slice(`tool-approval:${DIGEST}:`.length)).toMatch(UUID_V4);
  });

  test("the partition id differs for every part of the tuple", () => {
    const base = grantPartitionId(INPUT);
    for (const change of [
      { orgId: "orgB" },
      { workflowDefinitionId: "wf-def-2" },
      { nodeId: "node-2" },
      { toolName: "other_tool" },
    ]) {
      expect(grantPartitionId({ ...INPUT, ...change })).not.toBe(base);
    }
    // the digest is over the whole tuple, so a separator in a part cannot move a boundary
    expect(
      grantPartitionId({ ...INPUT, orgId: "a", workflowDefinitionId: "b#c" }),
    ).not.toBe(
      grantPartitionId({ ...INPUT, orgId: "a#b", workflowDefinitionId: "c" }),
    );
    expect(base).toBe(
      "TOOL_APPROVAL#" +
        createHash("sha256")
          .update(JSON.stringify(["orgA", "wf-def-1", "node-1", "gated_tool"]))
          .digest("hex"),
    );
  });
});

describe("a second approval of one tuple", () => {
  test("after the first expired is stored as a new row and returns its own expiry", async () => {
    const first = await writeToolApprovalGrant({
      ...INPUT,
      validitySeconds: 600,
    });
    nowMs += 700 * 1000; // the first grant has expired
    const second = await writeToolApprovalGrant({
      ...INPUT,
      validitySeconds: 600,
    });

    expect(rows.size).toBe(2);
    expect(second.findingId).not.toBe(first.findingId);
    expect(second.expiresAt).toBeGreaterThan(first.expiresAt);
    // what the approver is told is what was stored
    expect(rows.get(second.findingId)?.expiresAt).toBe(second.expiresAt);
    expect(rows.get(first.findingId)?.expiresAt).toBe(first.expiresAt);
  });

  test("while the first is still live is stored as a new row too", async () => {
    const first = await writeToolApprovalGrant(INPUT);
    const second = await writeToolApprovalGrant(INPUT);
    expect(rows.size).toBe(2);
    expect(second.findingId).not.toBe(first.findingId);
  });

  test("never overwrites an existing row: the put keeps attribute_not_exists", async () => {
    await writeToolApprovalGrant(INPUT);
    const calls = ddbMock.commandCalls(PutCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.ConditionExpression).toBe(
      "attribute_not_exists(findingId)",
    );
  });

  test("every row of one tuple shares the partition the worker queries", async () => {
    await writeToolApprovalGrant(INPUT);
    nowMs += 1000;
    await writeToolApprovalGrant(INPUT);
    await writeToolApprovalGrant({ ...INPUT, toolName: "other_tool" });
    const [a, b, other] = puts;
    expect(a.workflowId).toBe(`TOOL_APPROVAL#${DIGEST}`);
    expect(a.workflow_id).toBe(a.workflowId);
    expect(b.workflowId).toBe(a.workflowId);
    expect(other.workflowId).not.toBe(a.workflowId);
    // the GSI range key is the grant time, an integer
    expect(Number.isInteger(a.timestamp)).toBe(true);
    expect(b.timestamp as number).toBeGreaterThan(a.timestamp as number);
  });
});

describe("what the row says", () => {
  test("it carries the tuple, the instance, the integer validity and retention", async () => {
    const { findingId, expiresAt } = await writeToolApprovalGrant({
      ...INPUT,
      validitySeconds: 600,
    });
    const row = rows.get(findingId) as Row;
    expect(row).toMatchObject({
      findingId,
      finding_id: findingId,
      category: "tool-approval",
      orgId: "orgA",
      workflowDefinitionId: "wf-def-1",
      nodeId: "node-1",
      toolName: "gated_tool",
      decided_by: "user-alice",
      expiresAt,
    });
    expect(Number.isInteger(row.expiresAt)).toBe(true);
    expect(Number.isInteger(row.ttl)).toBe(true);
    expect(row.ttl as number).toBeGreaterThan(expiresAt);
    expect(row.expiresAt).toBe(Math.floor(nowMs / 1000) + 600);
  });

  test("a validity above 24 h is capped, because the reader only looks 24 h back", async () => {
    const { expiresAt } = await writeToolApprovalGrant({
      ...INPUT,
      validitySeconds: 90 * 86400,
    });
    expect(expiresAt).toBe(Math.floor(nowMs / 1000) + 86400);
  });
});

describe("errors", () => {
  test("a conditional-check failure is not reported as a stored grant", async () => {
    ddbMock.on(PutCommand).rejects(
      Object.assign(new Error("exists"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    await expect(writeToolApprovalGrant(INPUT)).rejects.toThrow(/exists/);
  });

  test("any other write error is rethrown", async () => {
    ddbMock.on(PutCommand).rejects(new Error("throttled"));
    await expect(writeToolApprovalGrant(INPUT)).rejects.toThrow(/throttled/);
  });
});
