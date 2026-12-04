/**
 * agent-referrers.test.ts — finds the apps and workflows that still reference
 * an agent, so deleteAgentConfigRegistry can refuse with the referrer list.
 *
 * Fail-closed: any read that cannot be completed throws
 * AgentReferrerLookupError, and the caller must then refuse the delete.
 */
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  AgentReferrerLookupError,
  MAX_LOOKUP_PAGES,
  describeReferrers,
  findAgentReferrers,
} from "../agent-referrers";
import { ALL_ORGS } from "../org-constants";

const ddbMock = mockClient(DynamoDBDocumentClient);
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const APPS = "apps-table";
const WORKFLOWS = "workflows-table";

function appRecord(bindings: unknown, status = "APPROVED") {
  return {
    recordId: "app",
    name: "n",
    status,
    customDescriptorContent: JSON.stringify({
      citadelKind: "app",
      manifest: { agentBindings: bindings },
    }),
  };
}

function lookup(
  overrides: Partial<Parameters<typeof findAgentReferrers>[0]> = {},
) {
  return findAgentReferrers({
    agentId: "agent-1",
    agentName: "Triage",
    orgId: "org-a",
    docClient: doc,
    getAppRecord: jest.fn().mockResolvedValue(appRecord([])),
    ...overrides,
  });
}

beforeEach(() => {
  ddbMock.reset();
  process.env.APPS_TABLE = APPS;
  process.env.WORKFLOWS_TABLE = WORKFLOWS;
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(ScanCommand).resolves({ Items: [] });
});

afterAll(() => {
  delete process.env.APPS_TABLE;
  delete process.env.WORKFLOWS_TABLE;
});

describe("findAgentReferrers", () => {
  test("returns no referrers when nothing references the agent", async () => {
    await expect(lookup()).resolves.toEqual([]);
  });

  test("names an app whose agentBindings contains the agent id", async () => {
    ddbMock
      .on(QueryCommand, { TableName: APPS })
      .resolves({ Items: [{ appId: "app-1", name: "Claims" }] });
    const getAppRecord = jest
      .fn()
      .mockResolvedValue(appRecord([{ agentId: "agent-1" }]));
    const out = await lookup({ getAppRecord });
    expect(out).toEqual([{ kind: "app", id: "app-1", name: "Claims" }]);
    expect(getAppRecord).toHaveBeenCalledWith("app-1");
  });

  test("matches a binding that carries the agent name instead of its id", async () => {
    ddbMock
      .on(QueryCommand, { TableName: APPS })
      .resolves({ Items: [{ appId: "app-1", name: "Claims" }] });
    const out = await lookup({
      getAppRecord: jest
        .fn()
        .mockResolvedValue(appRecord([{ agentId: "Triage" }])),
    });
    expect(out.map((r) => r.id)).toEqual(["app-1"]);
  });

  test("does not match an app that binds a different agent", async () => {
    ddbMock
      .on(QueryCommand, { TableName: APPS })
      .resolves({ Items: [{ appId: "app-1", name: "Claims" }] });
    const out = await lookup({
      getAppRecord: jest
        .fn()
        .mockResolvedValue(appRecord([{ agentId: "agent-2" }])),
    });
    expect(out).toEqual([]);
  });

  test("still counts an app in DEPRECATED status (no silent exemption)", async () => {
    ddbMock
      .on(QueryCommand, { TableName: APPS })
      .resolves({ Items: [{ appId: "app-1", name: "Claims" }] });
    const out = await lookup({
      getAppRecord: jest
        .fn()
        .mockResolvedValue(appRecord([{ agentId: "agent-1" }], "DEPRECATED")),
    });
    expect(out).toHaveLength(1);
  });

  test("skips an app metadata row whose registry record no longer exists", async () => {
    ddbMock
      .on(QueryCommand, { TableName: APPS })
      .resolves({ Items: [{ appId: "gone", name: "Gone" }] });
    const out = await lookup({
      getAppRecord: jest.fn().mockResolvedValue(null),
    });
    expect(out).toEqual([]);
  });

  test("names a workflow whose definition has a node with the agent id", async () => {
    ddbMock.on(QueryCommand, { TableName: WORKFLOWS }).resolves({
      Items: [
        {
          workflowId: "wf-1",
          name: "Intake",
          status: "DRAFT",
          definition: JSON.stringify({
            nodes: [{ id: "n1", agentId: "agent-1" }],
          }),
        },
      ],
    });
    const out = await lookup();
    expect(out).toEqual([{ kind: "workflow", id: "wf-1", name: "Intake" }]);
  });

  test("reads a workflow definition stored as an object", async () => {
    ddbMock.on(QueryCommand, { TableName: WORKFLOWS }).resolves({
      Items: [
        {
          workflowId: "wf-1",
          name: "Intake",
          definition: { nodes: [{ id: "n1", agentId: "agent-1" }] },
        },
      ],
    });
    expect((await lookup()).map((r) => r.id)).toEqual(["wf-1"]);
  });

  test("does not match a workflow whose nodes use other agents", async () => {
    ddbMock.on(QueryCommand, { TableName: WORKFLOWS }).resolves({
      Items: [
        {
          workflowId: "wf-1",
          name: "Intake",
          definition: JSON.stringify({ nodes: [{ id: "n", agentId: "x" }] }),
        },
      ],
    });
    await expect(lookup()).resolves.toEqual([]);
  });

  test("queries the organisation index with the agent's org, not a scan", async () => {
    await lookup();
    const queries = ddbMock.commandCalls(QueryCommand);
    expect(queries.map((c) => c.args[0].input.IndexName).sort()).toEqual([
      "OrgIndex",
      "OrgStatusIndex",
    ]);
    for (const c of queries) {
      expect(c.args[0].input.ExpressionAttributeValues).toMatchObject({
        ":org": "org-a",
      });
    }
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0);
  });

  test("scans both tables for a shared (All Organizations) agent", async () => {
    await lookup({ orgId: ALL_ORGS });
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(2);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  test("scans for an agent with a blank org (fail closed, never a query on blank)", async () => {
    await lookup({ orgId: "" });
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(2);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  test("follows pagination across pages", async () => {
    ddbMock
      .on(QueryCommand, { TableName: WORKFLOWS })
      .resolvesOnce({
        Items: [],
        LastEvaluatedKey: { workflowId: "wf-0" },
      })
      .resolvesOnce({
        Items: [
          {
            workflowId: "wf-2",
            name: "Late",
            definition: JSON.stringify({
              nodes: [{ id: "n", agentId: "agent-1" }],
            }),
          },
        ],
      });
    expect((await lookup()).map((r) => r.id)).toEqual(["wf-2"]);
  });

  test("throws when a table read fails (fail closed)", async () => {
    ddbMock.on(QueryCommand, { TableName: WORKFLOWS }).rejects(new Error("x"));
    await expect(lookup()).rejects.toBeInstanceOf(AgentReferrerLookupError);
  });

  test("throws when an app registry read fails (fail closed)", async () => {
    ddbMock
      .on(QueryCommand, { TableName: APPS })
      .resolves({ Items: [{ appId: "app-1", name: "Claims" }] });
    await expect(
      lookup({ getAppRecord: jest.fn().mockRejectedValue(new Error("429")) }),
    ).rejects.toBeInstanceOf(AgentReferrerLookupError);
  });

  test("throws when pagination exceeds the page cap instead of returning a partial answer", async () => {
    ddbMock.on(QueryCommand, { TableName: WORKFLOWS }).resolves({
      Items: [],
      LastEvaluatedKey: { workflowId: "more" },
    });
    await expect(lookup()).rejects.toThrow(/page/i);
    expect(
      ddbMock
        .commandCalls(QueryCommand)
        .filter((c) => c.args[0].input.TableName === WORKFLOWS),
    ).toHaveLength(MAX_LOOKUP_PAGES);
  });

  test("throws when a table name is not configured", async () => {
    delete process.env.WORKFLOWS_TABLE;
    await expect(lookup()).rejects.toThrow(/WORKFLOWS_TABLE/);
  });

  test("throws when the apps table name is not configured", async () => {
    delete process.env.APPS_TABLE;
    await expect(lookup()).rejects.toThrow(/APPS_TABLE/);
  });
});

describe("describeReferrers", () => {
  test("lists apps and workflows with name and id", () => {
    const text = describeReferrers([
      { kind: "app", id: "app-1", name: "Claims" },
      { kind: "workflow", id: "wf-1", name: "Intake" },
    ]);
    expect(text).toContain('app "Claims" (app-1)');
    expect(text).toContain('workflow "Intake" (wf-1)');
  });

  test("falls back to the id when a referrer has no name", () => {
    expect(describeReferrers([{ kind: "app", id: "app-1" }])).toBe("app app-1");
  });

  test("caps a long list and states how many were left out", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      kind: "workflow" as const,
      id: `wf-${i}`,
    }));
    const text = describeReferrers(many);
    expect(text).toContain("wf-0");
    expect(text).not.toContain("wf-24");
    expect(text).toMatch(/and 5 more/);
  });
});
