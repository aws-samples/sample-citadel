/**
 * CIT-544 / CIT-517: registry-sync projects only agent records into the agent
 * catalogue table.
 *
 * The registry lists apps and agents under one `agent` resource type, and
 * buildAgentProjectionRow used to stamp `citadelKind: "agent"` on every record
 * it was given, so app records got an agents-table row (12 in the dev table).
 * The writers now resolve the record kind (explicit citadelKind, else shape
 * inference) and skip a non-agent record with one WARN.
 *
 * A record without a manifest or stamp is still treated as an agent: it was
 * fetched as an agent-type resource, and only a positive app signal (an app
 * marker in the shape, or an explicit stamp) skips it.
 */

process.env.AGENT_CONFIG_TABLE = "test-agents-table";
process.env.TOOLS_CONFIG_TABLE = "test-tools-table";
process.env.REGISTRY_ID = "test-registry-id";
process.env.DLQ_URL = "https://sqs.us-east-1.amazonaws.com/123456789/test-dlq";

import { mockClient } from "aws-sdk-client-mock";
import {
  DynamoDBDocumentClient,
  UpdateCommand,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import type { RegistryRecord } from "../../services/registry-service";

const mockGetResource = jest.fn();
jest.mock("../../services/registry-service", () => {
  const actual = jest.requireActual("../../services/registry-service");
  return {
    ...actual,
    RegistryService: jest.fn().mockImplementation(() => ({
      getResource: mockGetResource,
    })),
  };
});

import {
  handler,
  handleGaUpsert,
  writeProjectionRow,
  type RegistryEvent,
} from "../registry-sync";

const ddbMock = mockClient(DynamoDBDocumentClient);
const sqsMock = mockClient(SQSClient);
const cwMock = mockClient(CloudWatchClient);

let warnSpy: jest.SpyInstance;

beforeEach(() => {
  ddbMock.reset();
  sqsMock.reset();
  cwMock.reset();
  mockGetResource.mockReset();
  sqsMock.on(SendMessageCommand).resolves({});
  cwMock.on(PutMetricDataCommand).resolves({});
  ddbMock.on(GetCommand).resolves({ Item: undefined });
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(PutCommand).resolves({});
  jest.spyOn(console, "log").mockImplementation();
  jest.spyOn(console, "error").mockImplementation();
  warnSpy = jest.spyOn(console, "warn").mockImplementation();
});

afterEach(() => {
  jest.restoreAllMocks();
});

const COMPLETE_CONFIG = {
  name: "an-agent",
  description: "A complete agent config",
  schema: { type: "object", properties: {} },
};

function makeRecord(
  recordId: string,
  descriptor: Record<string, unknown>,
): RegistryRecord {
  return {
    recordId,
    name: `name-${recordId}`,
    description: "d",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      categories: ["worker"],
      icon: "",
      state: "APPROVED",
      orgId: "org-1",
      createdBy: "u1",
      config: COMPLETE_CONFIG,
      ...descriptor,
    }),
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:01.000Z"),
  };
}

function makeGaEvent(recordId: string): RegistryEvent {
  return {
    version: "0",
    id: `evt-${recordId}`,
    "detail-type": "Registry Record State changed to Approved",
    source: "aws.agent-registry",
    account: "123456789012",
    time: "2026-01-01T00:00:05Z",
    region: "us-west-2",
    resources: [],
    detail: { registryRecordId: recordId, registryId: "RegTest000001" },
  } as unknown as RegistryEvent;
}

function kindWarnings(): unknown[][] {
  return warnSpy.mock.calls.filter((c) => String(c[0]).includes("citadelKind"));
}

const APP_SHAPED = {
  appId: "app-1",
  manifest: {
    name: "an-app",
    workflowIds: [],
    agentBindings: [],
    access: { u1: { role: "owner" } },
  },
};
const AGENT_SHAPED = {
  manifest: { name: "an-agent", description: "d", tools: ["t1"], version: "1" },
};
// mRrYn4PhKWoQ: tools [] plus agentBindings. App by inference, agent when stamped.
const HYBRID = {
  manifest: {
    name: "TestPostGovAgent",
    tools: [],
    agentBindings: [{ agentId: "fabricator" }, { agentId: "reporter" }],
  },
};

describe("registry-sync skips non-agent records (GA event path)", () => {
  test("an explicit citadelKind=app record writes nothing to the agents table and warns once", async () => {
    mockGetResource.mockResolvedValueOnce(
      makeRecord("RecApp0000001", { citadelKind: "app", ...AGENT_SHAPED }),
    );

    await handler(makeGaEvent("RecApp0000001"));

    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(kindWarnings()).toHaveLength(1);
    expect(String(kindWarnings()[0][0])).toContain("RecApp0000001");
  });

  test("an unstamped app-shaped record is skipped by inference", async () => {
    mockGetResource.mockResolvedValueOnce(
      makeRecord("RecApp0000002", APP_SHAPED),
    );

    await handler(makeGaEvent("RecApp0000002"));

    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(kindWarnings()).toHaveLength(1);
  });

  test("the hybrid mRrYn4PhKWoQ shape is skipped while unstamped", async () => {
    mockGetResource.mockResolvedValueOnce(makeRecord("RecHybrid0001", HYBRID));

    await handler(makeGaEvent("RecHybrid0001"));

    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(kindWarnings()).toHaveLength(1);
  });

  test("an explicit citadelKind=tool record is skipped", async () => {
    mockGetResource.mockResolvedValueOnce(
      makeRecord("RecTool000001", { citadelKind: "tool", ...AGENT_SHAPED }),
    );

    await handler(makeGaEvent("RecTool000001"));

    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(kindWarnings()).toHaveLength(1);
  });
});

describe("registry-sync still projects agent records", () => {
  test("a tools-only unstamped manifest is projected with citadelKind agent and no kind WARN", async () => {
    mockGetResource.mockResolvedValueOnce(
      makeRecord("RecAgent00001", AGENT_SHAPED),
    );

    await handler(makeGaEvent("RecAgent00001"));

    const updates = ddbMock.commandCalls(UpdateCommand);
    expect(updates.length).toBeGreaterThanOrEqual(2); // merge upsert + projection row
    const projection = updates.find(
      (c) => c.args[0].input.ExpressionAttributeValues?.[":p_citadelKind"],
    );
    expect(projection).toBeDefined();
    expect(projection!.args[0].input.ExpressionAttributeValues).toMatchObject({
      ":p_citadelKind": "agent",
    });
    expect(kindWarnings()).toHaveLength(0);
  });

  test("the hybrid shape stamped citadelKind=agent is projected (explicit wins over inference)", async () => {
    mockGetResource.mockResolvedValueOnce(
      makeRecord("RecHybrid0002", { citadelKind: "agent", ...HYBRID }),
    );

    await handler(makeGaEvent("RecHybrid0002"));

    const projection = ddbMock
      .commandCalls(UpdateCommand)
      .find(
        (c) => c.args[0].input.ExpressionAttributeValues?.[":p_citadelKind"],
      );
    expect(projection).toBeDefined();
    expect(kindWarnings()).toHaveLength(0);
  });

  test("a record with no manifest and no stamp (fetched as an agent resource) is still projected", async () => {
    mockGetResource.mockResolvedValueOnce(makeRecord("RecLegacy0001", {}));

    await handler(makeGaEvent("RecLegacy0001"));

    expect(ddbMock.commandCalls(UpdateCommand).length).toBeGreaterThanOrEqual(
      1,
    );
    expect(kindWarnings()).toHaveLength(0);
  });
});

describe("the exported writers refuse non-agent records too", () => {
  test("handleGaUpsert skips an app record with one WARN and no DynamoDB call", async () => {
    await handleGaUpsert(
      "test-agents-table",
      "agent",
      "RecApp0000003",
      makeRecord("RecApp0000003", APP_SHAPED),
    );

    expect(ddbMock.calls()).toHaveLength(0);
    expect(kindWarnings()).toHaveLength(1);
  });

  test("writeProjectionRow (offline resync and backfill callers) skips an app record with one WARN", async () => {
    await writeProjectionRow(
      ddbMock as unknown as DynamoDBDocumentClient,
      "test-agents-table",
      "agent",
      "RecApp0000004",
      makeRecord("RecApp0000004", { citadelKind: "app" }),
    );

    expect(ddbMock.calls()).toHaveLength(0);
    expect(kindWarnings()).toHaveLength(1);
  });
});
