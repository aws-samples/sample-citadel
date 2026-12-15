/**
 * agent-store.test.ts — CIT-826 (D20 option C): the broker reads the record of
 * the signed agent by one key, projecting only `orgId` and `config`, and fails
 * closed on anything it cannot read as a declaration.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { loadAgentGrant } from "../agent-store";
import { AGENT_RECORD_READ_ATTRIBUTES } from "../constants";

const ddbMock = mockClient(DynamoDBDocumentClient);
const INT_A = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const INT_B = "7c2d9a44-1e5b-4f08-b6a3-52d8e0c4f711";

beforeEach(() => {
  ddbMock.reset();
  process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
});
afterAll(() => {
  delete process.env.AGENT_CONFIG_TABLE;
});

function record(item: Record<string, unknown> | undefined) {
  ddbMock.on(GetCommand).resolves({ Item: item });
}

describe("loadAgentGrant", () => {
  test("reads one key with a strongly consistent GetItem that projects orgId and config only", async () => {
    record({
      agentId: "a1",
      orgId: "org-a",
      config: { requiredPermissions: { integrations: [INT_A] } },
    });
    await loadAgentGrant("a1");
    const calls = ddbMock.commandCalls(GetCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0].args[0].input;
    expect(input.TableName).toBe("citadel-agents-test");
    expect(input.Key).toEqual({ agentId: "a1" });
    expect(input.ConsistentRead).toBe(true);
    expect(input.ProjectionExpression).toBe("orgId, config");
  });

  test("projects plain attribute names equal to the granted names, with no placeholder", async () => {
    record({ orgId: "org-a", config: {} });
    await loadAgentGrant("a1");
    const input = ddbMock.commandCalls(GetCommand)[0].args[0].input;
    // The IAM grant (dynamodb:Attributes) lists these names; AWS does not say
    // how it judges `#a0`-style placeholders, so the request carries none.
    expect(input.ExpressionAttributeNames).toBeUndefined();
    expect(input.ProjectionExpression).not.toContain("#");
    const projected = String(input.ProjectionExpression)
      .split(",")
      .map((n) => n.trim())
      .sort();
    expect(projected).toEqual([...AGENT_RECORD_READ_ATTRIBUTES].sort());
    expect(projected).toEqual(["config", "orgId"]);
  });

  test("returns the organisation and the declared integration ids of an object config", async () => {
    record({
      orgId: "org-a",
      config: { requiredPermissions: { integrations: [INT_A, INT_B] } },
    });
    expect(await loadAgentGrant("a1")).toEqual({
      ok: true,
      agent: { agentId: "a1", orgId: "org-a", integrations: [INT_A, INT_B] },
    });
  });

  test("parses a config stored as a JSON string (AWSJSON)", async () => {
    record({
      orgId: "org-a",
      config: JSON.stringify({
        requiredPermissions: { integrations: [INT_A] },
      }),
    });
    const r = await loadAgentGrant("a1");
    expect(r).toMatchObject({ ok: true, agent: { integrations: [INT_A] } });
  });

  test("an agent that declares no integration has an empty list", async () => {
    record({
      orgId: "org-a",
      config: { requiredPermissions: { models: ["m"] } },
    });
    expect(await loadAgentGrant("a1")).toMatchObject({
      ok: true,
      agent: { integrations: [] },
    });
  });

  test("ignores list entries that are not non-blank strings", async () => {
    record({
      orgId: "org-a",
      config: {
        requiredPermissions: {
          integrations: [INT_A, 7, "", " ", null, { a: 1 }],
        },
      },
    });
    expect(await loadAgentGrant("a1")).toMatchObject({
      ok: true,
      agent: { integrations: [INT_A] },
    });
  });

  test("refuses a missing record", async () => {
    record(undefined);
    expect(await loadAgentGrant("a1")).toEqual({
      ok: false,
      reason: "agent_not_found",
    });
  });

  test.each([
    ["missing", undefined],
    ["blank", "  "],
    ["not a string", 7],
  ])("refuses an organisation that is %s", async (_n, orgId) => {
    record({
      orgId,
      config: { requiredPermissions: { integrations: [INT_A] } },
    });
    expect(await loadAgentGrant("a1")).toEqual({
      ok: false,
      reason: "agent_org_invalid",
    });
  });

  test.each([
    ["no config", undefined],
    ["prose", "not json"],
    ["an array", "[]"],
  ])("a record with %s declares nothing", async (_n, config) => {
    record({ orgId: "org-a", config });
    expect(await loadAgentGrant("a1")).toMatchObject({
      ok: true,
      agent: { integrations: [] },
    });
  });

  test("throws when the table is not configured, so the broker answers 503", async () => {
    delete process.env.AGENT_CONFIG_TABLE;
    await expect(loadAgentGrant("a1")).rejects.toThrow(/AGENT_CONFIG_TABLE/);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  test("throws when the read fails", async () => {
    ddbMock.on(GetCommand).rejects(new Error("throttled"));
    await expect(loadAgentGrant("a1")).rejects.toThrow("throttled");
  });
});
