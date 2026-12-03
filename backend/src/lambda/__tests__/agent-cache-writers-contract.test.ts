/**
 * Row contract for every TypeScript writer of the agents cache table.
 *
 * GraphQL `AgentConfig` declares `config: AWSJSON!` and `state: AgentState!`,
 * and the UI needs a non-blank name. Whatever the registry descriptor holds,
 * each writer must therefore emit a row with a present config, a non-blank
 * name and state, and `configStatus: "incomplete"` when the config is
 * unusable. Writers covered: registry-sync legacy (buildAgentCacheRecord),
 * registry-sync projection (buildAgentProjectionRow), the registry-sync GA
 * merge (handleGaUpsert), ensure-agent-config-rows, and the list-projection
 * backfill script.
 */
process.env.AGENT_CONFIG_TABLE = "test-agents-table";
process.env.TOOLS_CONFIG_TABLE = "test-tools-table";
process.env.REGISTRY_ID = "test-registry-id";
process.env.DLQ_URL = "https://sqs.us-east-1.amazonaws.com/123456789/test-dlq";

import { mockClient } from "aws-sdk-client-mock";
import {
  DynamoDBDocumentClient,
  BatchGetCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";

jest.mock("../../services/registry-service", () => {
  const actual = jest.requireActual("../../services/registry-service");
  return {
    ...actual,
    RegistryService: jest.fn().mockImplementation(() => ({
      getResource: jest.fn(),
      mapToAgentConfig: (record: { __mapped?: Record<string, unknown> }) =>
        record.__mapped,
      deserializeCustomMetadata: () => ({}),
    })),
  };
});
jest.mock("../agent-config-resolver", () => ({
  getRegistryService: jest.fn(),
}));
jest.mock("../../../scripts/lib/registry-sequential-reader", () => ({
  readRegistrySequentially: jest.fn(),
}));
jest.mock("../../utils/citadel-kind", () => ({
  ...jest.requireActual("../../utils/citadel-kind"),
  resolveKind: jest.fn().mockReturnValue("agent"),
}));

import {
  buildAgentCacheRecord,
  buildAgentProjectionRow,
  handleGaUpsert,
} from "../registry-sync";
import { ensureAgentConfigRows } from "../ensure-agent-config-rows";
import { getRegistryService } from "../agent-config-resolver";
import { readRegistrySequentially } from "../../../scripts/lib/registry-sequential-reader";
import { runProjectionBackfill } from "../../../scripts/backfill-list-projection";
import type { RegistryRecord } from "../../services/registry-service";

const ddbMock = mockClient(DynamoDBDocumentClient);

type Row = Record<string, unknown>;
type Case = [label: string, config: unknown];

/** Configs a registry descriptor can carry that are NOT a usable object. */
const BAD_CONFIGS: Case[] = [
  ["missing", undefined],
  ["string", "this is prose, not JSON"],
  ["non-object", [1, 2, 3]],
];

const COMPLETE_CONFIG = {
  name: "agent-one",
  description: "Does things",
  schema: { type: "object", properties: { q: { type: "string" } } },
};

function descriptor(config: unknown): string {
  return JSON.stringify({
    citadelKind: "agent",
    categories: [],
    icon: "",
    state: "",
    manifest: { name: "agent-one", version: "1.0.0" },
    orgId: "org-1",
    ...(config === undefined ? {} : { config }),
  });
}

function registryRecord(config: unknown): RegistryRecord {
  return {
    recordId: "rec-1",
    name: "",
    description: "",
    status: "WEIRD_STATUS",
    customDescriptorContent: descriptor(config),
    createdAt: new Date("2026-07-20T00:00:00.000Z"),
    updatedAt: new Date("2026-07-20T01:00:00.000Z"),
  } as unknown as RegistryRecord;
}

/** Applies a captured SET-only UpdateExpression to an empty (new) row. */
function applyUpdateToNewRow(input: {
  UpdateExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
}): Row {
  const row: Row = {};
  const clauses = (input.UpdateExpression ?? "")
    .replace(/^SET /, "")
    .split(/, (?=#\w+ = )/);
  for (const clause of clauses) {
    const [lhs, rhs] = clause.split(" = ");
    const attr = input.ExpressionAttributeNames![lhs];
    const inex = /^if_not_exists\((#\w+), (:\w+)\)$/.exec(rhs);
    const valueKey = inex ? inex[2] : rhs;
    if (inex && attr in row) continue;
    row[attr] = input.ExpressionAttributeValues![valueKey];
  }
  return row;
}

function expectContract(row: Row): void {
  expect(row.config).toBeDefined();
  expect(row.config).not.toBeNull();
  expect(["string", "object"]).toContain(typeof row.config);
  if (typeof row.config === "string") {
    expect(row.config.trim()).not.toBe("");
  }
  expect(typeof row.name).toBe("string");
  expect((row.name as string).trim()).not.toBe("");
  expect(typeof row.state).toBe("string");
  expect((row.state as string).trim()).not.toBe("");
  expect(row.configStatus).toBe("incomplete");
}

const writers: Array<[string, (config: unknown) => Promise<Row>]> = [
  [
    "registry-sync legacy (buildAgentCacheRecord)",
    async (config) =>
      buildAgentCacheRecord("rec-1", {
        description: "",
        customDescriptorContent: descriptor(config),
      } as never) as unknown as Row,
  ],
  [
    "registry-sync projection (buildAgentProjectionRow)",
    async (config) =>
      buildAgentProjectionRow(registryRecord(config)) as unknown as Row,
  ],
  [
    "registry-sync GA merge (handleGaUpsert)",
    async (config) => {
      ddbMock.on(GetCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});
      ddbMock.on(PutCommand).resolves({});
      await handleGaUpsert(
        "test-agents-table",
        "agent",
        "rec-1",
        registryRecord(config),
      );
      const update = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
      return applyUpdateToNewRow(update);
    },
  ],
  [
    "ensure-agent-config-rows",
    async (config) => {
      const record = registryRecord(config);
      (getRegistryService as jest.Mock).mockReturnValue({
        getResource: jest.fn().mockResolvedValue(record),
      });
      // BatchGet: no existing rows, so the helper creates one.
      ddbMock.on(BatchGetCommand).resolves({ Responses: {} });
      ddbMock.on(PutCommand).resolves({});
      await ensureAgentConfigRows(["rec-1"]);
      const puts = ddbMock.commandCalls(PutCommand);
      return puts[0].args[0].input.Item as Row;
    },
  ],
  [
    "list-projection backfill (runProjectionBackfill)",
    async (config) => {
      const record = registryRecord(config) as RegistryRecord & {
        __mapped?: Row;
      };
      // What RegistryService.mapToAgentConfig yields for this descriptor:
      // config is a JSON string (or junk), name/state may be blank.
      record.__mapped = {
        name: "",
        description: "",
        orgId: "org-1",
        config:
          typeof config === "string" || config === undefined
            ? config
            : JSON.stringify(config),
        state: "",
        categories: [],
      };
      (readRegistrySequentially as jest.Mock).mockResolvedValue({
        agents: [record],
        tools: [],
        errors: 0,
      });
      ddbMock.on(ScanCommand).resolves({ Items: [] });
      ddbMock.on(GetCommand).resolves({});
      ddbMock.on(PutCommand).resolves({});
      await runProjectionBackfill(
        "reg-1",
        "agents-table",
        "tools-table",
        false,
        0,
        0,
        null,
        "eu-west-1",
      );
      const puts = ddbMock.commandCalls(PutCommand);
      return puts[0].args[0].input.Item as Row;
    },
  ],
];

beforeEach(() => {
  ddbMock.reset();
  jest.spyOn(console, "log").mockImplementation();
  jest.spyOn(console, "warn").mockImplementation();
  jest.spyOn(console, "error").mockImplementation();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe.each(writers)("%s", (_writerName, build) => {
  test.each(BAD_CONFIGS)(
    "%s config still yields config, name, state and configStatus incomplete",
    async (_label, config) => {
      const row = await build(config);
      expectContract(row);
    },
  );
});

describe("a complete config is not flagged", () => {
  test("legacy writer leaves configStatus unset for a usable config", () => {
    const row = buildAgentCacheRecord("rec-1", {
      description: "d",
      name: "Agent One",
      customDescriptorContent: descriptor(COMPLETE_CONFIG),
    } as never) as unknown as Row;
    expect(row.configStatus).toBeUndefined();
    expect(row.config).toEqual(COMPLETE_CONFIG);
    expect(row.name).toBe("Agent One");
  });
});
