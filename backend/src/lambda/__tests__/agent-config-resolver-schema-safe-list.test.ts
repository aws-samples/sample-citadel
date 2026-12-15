/**
 * CIT-802: an agent read never returns an element the GraphQL schema nulls.
 *
 * `AgentConfig.state` is the enum `AgentState!`, and `agentId`, `orgId` and
 * `config` are non-null too. AppSync nulls a whole list element when one of
 * them is missing or outside the enum. The resolver therefore maps every
 * stored state to a value of the enum (the stored value `pending` that
 * registry-sync writes for PENDING_APPROVAL, and any value it does not know)
 * before it answers.
 *
 * The stored values come from the code, not from a hand-written list: they
 * are the outputs of registry-sync's and registry-service's own status
 * mappers over every registry status, plus values no mapper writes. Every
 * value goes through the real handler (list from the projection, list from
 * the table, get, search) and every returned element is checked against the
 * enum and the non-null fields parsed from schema.graphql.
 */
import * as fs from "fs";
import * as path from "path";
import {
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

jest.mock("@aws-sdk/client-cloudwatch", () => ({
  CloudWatchClient: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({}),
  })),
  PutMetricDataCommand: jest.fn(),
}));

const mockListResources = jest.fn();
const mockGetResource = jest.fn();
const mockSearchResources = jest.fn();
/** Mirrors the real mapper: the state of the record's descriptor is passed on. */
const mockMapToAgentConfig = jest.fn((record: Record<string, unknown>) => {
  const meta = JSON.parse((record.customDescriptorContent as string) ?? "{}");
  return {
    agentId: record.recordId,
    name: record.name,
    orgId: typeof meta.orgId === "string" ? meta.orgId : "org-a",
    config: record.description,
    state: meta.state,
    categories: [] as string[],
    registryStatus: record.status,
  };
});

jest.mock("../../services/registry-service", () => {
  const actual = jest.requireActual("../../services/registry-service");
  return {
    ...actual,
    RegistryService: jest.fn().mockImplementation(() => ({
      getRegistryId: () => "test-registry",
      listResources: mockListResources,
      getResource: mockGetResource,
      searchResources: mockSearchResources,
      mapToAgentConfig: mockMapToAgentConfig,
    })),
  };
});

import { handler, _resetRegistryService } from "../agent-config-resolver";
import {
  toInternalState as syncToInternalState,
  toInternalStateFromGaStatus,
  deriveProjectedState,
  REGISTRY_STATE_NAMES,
} from "../registry-sync";

const { RegistryService: ActualRegistryService, RegistryRecordStatusValues } =
  jest.requireActual("../../services/registry-service");

// ---------------------------------------------------------------------------
// The schema: the enum and the non-null fields of AgentConfig
// ---------------------------------------------------------------------------

const SCHEMA = fs.readFileSync(
  path.join(__dirname, "../../schema/schema.graphql"),
  "utf8",
);

function blockOf(kind: "enum" | "type", name: string): string {
  const m = new RegExp(`^${kind} ${name} \\{([^}]*)\\}`, "m").exec(SCHEMA);
  if (!m) throw new Error(`${kind} ${name} not found in schema.graphql`);
  return m[1];
}

const AGENT_STATE_ENUM = blockOf("enum", "AgentState")
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith("#"));

const REQUIRED_FIELDS = blockOf("type", "AgentConfig")
  .split("\n")
  .map((l) => /^\s+(\w+)(\([^)]*\))?: [^\s#]+!\s*(#.*)?$/.exec(l))
  .filter((m): m is RegExpExecArray => m !== null)
  .map((m) => m[1]);

// ---------------------------------------------------------------------------
// Every stored state the code can write, plus values it never writes
// ---------------------------------------------------------------------------

const REGISTRY_STATUSES: string[] = [
  ...(Object.values(RegistryRecordStatusValues) as string[]),
  ...REGISTRY_STATE_NAMES.map((n) => n.toUpperCase().replace(/ /g, "_")),
  "active",
  "inactive",
  "maintenance",
  "pending",
];

const STORED_BY_CODE = new Set<string>();
const registryService = new ActualRegistryService({} as never);
jest.spyOn(console, "warn").mockImplementation(() => undefined);
for (const status of REGISTRY_STATUSES) {
  STORED_BY_CODE.add(syncToInternalState(status));
  const ga = toInternalStateFromGaStatus(status);
  if (ga !== undefined) STORED_BY_CODE.add(ga);
  STORED_BY_CODE.add(deriveProjectedState("unknown-descriptor-state", status));
  STORED_BY_CODE.add(registryService.toInternalState(status));
}

const NEVER_WRITTEN = [
  "UNKNOWN_FUTURE_STATE",
  "ACTIVE",
  "Active",
  "deleting",
  " ",
  "[object Object]",
];

const STORED_VALUES: unknown[] = [
  ...Array.from(STORED_BY_CODE),
  ...NEVER_WRITTEN,
  "",
  null,
  undefined,
  42,
  { nested: true },
];

const label = (v: unknown) =>
  `stored state ${JSON.stringify(v) ?? "undefined"}`;

// ---------------------------------------------------------------------------
// Fixtures and the check every element has to pass
// ---------------------------------------------------------------------------

const adminEvent = (fieldName: string, args: Record<string, unknown> = {}) => ({
  info: { fieldName },
  arguments: args,
  identity: {
    sub: "admin-1",
    claims: { "custom:role": "admin", "cognito:groups": ["admin"] },
  },
});

function expectSchemaSafe(element: unknown): void {
  expect(element).not.toBeNull();
  expect(element).toBeDefined();
  const el = element as Record<string, unknown>;
  for (const field of REQUIRED_FIELDS) {
    expect(el[field]).not.toBeNull();
    expect(el[field]).toBeDefined();
  }
  expect(AGENT_STATE_ENUM).toContain(el.state);
}

const projectionRow = (
  agentId: string,
  state: unknown,
  registryStatus: string,
  extra: Record<string, unknown> = {},
) => ({
  agentId,
  name: agentId,
  orgId: "org-a",
  config: JSON.stringify({ name: agentId }),
  state,
  categories: [],
  registryStatus,
  registryRecordId: agentId,
  citadelKind: "agent",
  projectionVersion: 1,
  ...extra,
});

const registryRecord = (recordId: string, state: unknown, status: string) => ({
  recordId,
  name: recordId,
  description: JSON.stringify({ name: recordId }),
  status,
  customDescriptorContent: JSON.stringify({
    orgId: "org-a",
    citadelKind: "agent",
    state,
  }),
});

describe("agent reads never return an element the schema nulls (CIT-802)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    dynamoMock.reset();
    _resetRegistryService();
    process.env = {
      ...originalEnv,
      AGENT_CONFIG_TABLE: "test-agents",
      REGISTRY_ID: "test-registry",
      REGISTRY_ENABLED: "true",
      LIST_FROM_PROJECTION: "true",
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test("the schema parse finds the enum and the required fields", () => {
    expect(AGENT_STATE_ENUM).toEqual(["active", "inactive", "maintenance"]);
    expect(REQUIRED_FIELDS).toEqual(
      expect.arrayContaining(["agentId", "orgId", "config", "state"]),
    );
  });

  test("the enumeration covers the stored value that broke the dev list", () => {
    expect(Array.from(STORED_BY_CODE)).toContain("pending");
    expect(STORED_BY_CODE.size).toBeGreaterThanOrEqual(4);
  });

  test.each(STORED_VALUES.map((v) => [label(v), v] as const))(
    "list from the projection, %s: every element is schema-safe",
    async (_name, state) => {
      const rows = REGISTRY_STATUSES.map((status, i) =>
        projectionRow(`p-${i}`, state, status),
      );
      dynamoMock.on(ScanCommand).callsFake((input) => ({
        Items: input.FilterExpression ? rows : [],
      }));

      const result = await handler(adminEvent("listAgentConfigs") as never);

      expect(result).toHaveLength(rows.length);
      result.forEach(expectSchemaSafe);
    },
  );

  test("a PENDING_APPROVAL projection row with state pending is served as active", async () => {
    dynamoMock.on(ScanCommand).callsFake((input) => ({
      Items: input.FilterExpression
        ? [projectionRow("p-1", "pending", "PENDING_APPROVAL")]
        : [],
    }));

    const result = await handler(adminEvent("listAgentConfigs") as never);

    expect(result).toHaveLength(1);
    expect(result[0].state).toBe("active");
    expect(result[0].registryStatus).toBe("PENDING_APPROVAL");
  });

  test("a state no mapper knows is served as inactive, not runnable", async () => {
    dynamoMock.on(ScanCommand).callsFake((input) => ({
      Items: input.FilterExpression
        ? [projectionRow("p-1", "UNKNOWN_FUTURE_STATE", "APPROVED")]
        : [],
    }));

    const result = await handler(adminEvent("listAgentConfigs") as never);

    expect(result[0].state).toBe("inactive");
  });

  test("an unknown state is logged and counted", async () => {
    const warn = jest.spyOn(console, "warn");
    const log = jest.spyOn(console, "log");
    dynamoMock.on(ScanCommand).callsFake((input) => ({
      Items: input.FilterExpression
        ? [projectionRow("p-1", "UNKNOWN_FUTURE_STATE", "APPROVED")]
        : [],
    }));

    await handler(adminEvent("listAgentConfigs") as never);

    const warned = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(warned).toContain("agent_state_unmapped");
    const emf = log.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes("_aws"));
    expect(emf.join("\n")).toContain("AgentStateUnmapped");
  });

  test("a known state is neither logged nor counted", async () => {
    const warn = jest.spyOn(console, "warn");
    dynamoMock.on(ScanCommand).callsFake((input) => ({
      Items: input.FilterExpression
        ? [projectionRow("p-1", "maintenance", "DRAFT")]
        : [],
    }));

    await handler(adminEvent("listAgentConfigs") as never);

    const warned = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(warned).not.toContain("agent_state_unmapped");
  });

  test("a row without orgId is served with an empty orgId, not as a null element", async () => {
    dynamoMock.on(ScanCommand).callsFake((input) => ({
      Items: input.FilterExpression
        ? [projectionRow("p-1", "active", "APPROVED", { orgId: undefined })]
        : [],
    }));

    const result = await handler(adminEvent("listAgentConfigs") as never);

    expect(result).toHaveLength(1);
    expectSchemaSafe(result[0]);
    expect(result[0].orgId).toBe("");
  });

  test.each(STORED_VALUES.map((v) => [label(v), v] as const))(
    "list from the registry, %s: every element is schema-safe",
    async (_name, state) => {
      process.env.LIST_FROM_PROJECTION = "false";
      mockListResources.mockResolvedValue(
        REGISTRY_STATUSES.map((s, i) => registryRecord(`r-${i}`, state, s)),
      );
      dynamoMock.on(ScanCommand).resolves({ Items: [] });

      const result = await handler(adminEvent("listAgentConfigs") as never);

      expect(result).toHaveLength(REGISTRY_STATUSES.length);
      result.forEach(expectSchemaSafe);
    },
  );

  test.each(STORED_VALUES.map((v) => [label(v), v] as const))(
    "list from the table, %s: every element is schema-safe",
    async (_name, state) => {
      process.env.REGISTRY_ENABLED = "false";
      dynamoMock.on(ScanCommand).resolves({
        Items: [
          { agentId: "t-1", config: { name: "T1" }, orgId: "org-a", state },
        ],
      });

      const result = await handler(adminEvent("listAgentConfigs") as never);

      expect(result).toHaveLength(1);
      expectSchemaSafe(result[0]);
    },
  );

  test.each(STORED_VALUES.map((v) => [label(v), v] as const))(
    "get from the table, %s: the element is schema-safe",
    async (_name, state) => {
      process.env.REGISTRY_ENABLED = "false";
      dynamoMock.on(GetCommand).resolves({
        Item: { agentId: "t-1", config: { name: "T1" }, orgId: "org-a", state },
      });

      const result = await handler(
        adminEvent("getAgentConfig", { agentId: "t-1" }) as never,
      );

      expectSchemaSafe(result);
    },
  );

  test.each(STORED_VALUES.map((v) => [label(v), v] as const))(
    "get from the registry, %s: the element is schema-safe",
    async (_name, state) => {
      mockGetResource.mockResolvedValue(
        registryRecord("r-1", state, "PENDING_APPROVAL"),
      );

      const result = await handler(
        adminEvent("getAgentConfig", { agentId: "r-1" }) as never,
      );

      expectSchemaSafe(result);
    },
  );

  test.each(STORED_VALUES.map((v) => [label(v), v] as const))(
    "search, %s: every element is schema-safe",
    async (_name, state) => {
      mockSearchResources.mockResolvedValue(
        REGISTRY_STATUSES.map((s, i) => registryRecord(`s-${i}`, state, s)),
      );

      const result = await handler(
        adminEvent("searchAgentConfigs", { query: "x" }) as never,
      );

      expect(result).toHaveLength(REGISTRY_STATUSES.length);
      result.forEach(expectSchemaSafe);
    },
  );

  test("an enum value is kept as it is", async () => {
    dynamoMock.on(ScanCommand).callsFake((input) => ({
      Items: input.FilterExpression
        ? AGENT_STATE_ENUM.map((s, i) => projectionRow(`p-${i}`, s, "APPROVED"))
        : [],
    }));

    const result = await handler(adminEvent("listAgentConfigs") as never);

    expect(result.map((r: { state: string }) => r.state).sort()).toEqual(
      [...AGENT_STATE_ENUM].sort(),
    );
  });
});
