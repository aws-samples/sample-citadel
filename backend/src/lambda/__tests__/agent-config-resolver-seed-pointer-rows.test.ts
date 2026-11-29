/**
 * Seed pointer rows must not surface as agent cards.
 *
 * The seeder writes a canonical agent row keyed by the registry recordId plus
 * a thin pointer row keyed by the slug (`_canonicalRecordId` + `registryRecordId`,
 * no config/name). Every agent list path hides the pointer, and getAgentConfig
 * resolves a pointer to its canonical row. No data is deleted or rewritten.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  DeleteCommand,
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
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    listResources: mockListResources,
    mapToAgentConfig: jest.fn(),
  })),
  RegistryRecordStatusValues: {
    DRAFT: "DRAFT",
    PENDING_APPROVAL: "PENDING_APPROVAL",
    APPROVED: "APPROVED",
    REJECTED: "REJECTED",
    DEPRECATED: "DEPRECATED",
  },
}));

import {
  handler,
  isSeedPointerRow,
  listAgentConfigsRegistry,
  _resetRegistryService,
} from "../agent-config-resolver";

const RECORD_ID = "abc123def456";
const SLUG = "research-agent";

const CANONICAL_ROW = {
  agentId: RECORD_ID,
  orgId: "org-a",
  config: JSON.stringify({ name: SLUG, role: "research" }),
  state: "active",
  categories: ["worker"],
  createdBy: "seedConfig",
  projectionVersion: 1,
  citadelKind: "agent",
  registryRecordId: RECORD_ID,
};

const POINTER_ROW = {
  agentId: SLUG,
  _canonicalRecordId: RECORD_ID,
  registryRecordId: RECORD_ID,
};

const LEGACY_ROW = {
  agentId: "legacy-slug",
  orgId: "org-a",
  config: JSON.stringify({ name: "legacy-slug" }),
  state: "active",
  categories: [],
};

const adminEvent = (fieldName: string, args: Record<string, unknown> = {}) => ({
  info: { fieldName },
  arguments: args,
  identity: { claims: { "custom:role": "admin", "cognito:groups": ["admin"] } },
});

describe("isSeedPointerRow", () => {
  test("true when the row carries _canonicalRecordId", () => {
    expect(isSeedPointerRow({ agentId: SLUG, _canonicalRecordId: "r1" })).toBe(
      true,
    );
  });

  test("true when registryRecordId is set and config is absent", () => {
    expect(isSeedPointerRow({ agentId: SLUG, registryRecordId: "r1" })).toBe(
      true,
    );
  });

  test("false for a legacy row with config and no pointer fields", () => {
    expect(isSeedPointerRow(LEGACY_ROW)).toBe(false);
  });

  test("false for a row with config and a registryRecordId back-pointer", () => {
    expect(isSeedPointerRow(CANONICAL_ROW)).toBe(false);
  });

  test("false for a row with neither config nor registryRecordId", () => {
    expect(isSeedPointerRow({ agentId: "bare" })).toBe(false);
  });

  test("false for null and undefined", () => {
    expect(isSeedPointerRow(null)).toBe(false);
    expect(isSeedPointerRow(undefined)).toBe(false);
  });
});

describe("agent list/get paths and seed pointer rows", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    dynamoMock.reset();
    process.env = { ...originalEnv, AGENT_CONFIG_TABLE: "test-agents" };
    delete process.env.REGISTRY_ENABLED;
    delete process.env.LIST_FROM_PROJECTION;
    _resetRegistryService();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe("plain listAgentConfigs", () => {
    test("a pointer row and its canonical row list as one card (the canonical)", async () => {
      dynamoMock
        .on(ScanCommand)
        .resolves({ Items: [POINTER_ROW, CANONICAL_ROW] });

      const result = await handler(adminEvent("listAgentConfigs"));

      expect(result.map((c: { agentId: string }) => c.agentId)).toEqual([
        RECORD_ID,
      ]);
    });

    test("a legacy slug row with full config and no pointer still lists", async () => {
      dynamoMock.on(ScanCommand).resolves({ Items: [LEGACY_ROW] });

      const result = await handler(adminEvent("listAgentConfigs"));

      expect(result.map((c: { agentId: string }) => c.agentId)).toEqual([
        "legacy-slug",
      ]);
    });

    test("does not write or delete anything while listing", async () => {
      dynamoMock
        .on(ScanCommand)
        .resolves({ Items: [POINTER_ROW, CANONICAL_ROW] });

      await handler(adminEvent("listAgentConfigs"));

      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });
  });

  describe("listAgentConfigsRegistry", () => {
    beforeEach(() => {
      process.env.REGISTRY_ENABLED = "true";
      process.env.REGISTRY_ID = "test-registry";
      mockListResources.mockResolvedValue([]);
    });

    test("registry path: pointer + canonical in the cache table list as one card", async () => {
      dynamoMock
        .on(ScanCommand)
        .resolves({ Items: [POINTER_ROW, CANONICAL_ROW] });

      const result = await handler(adminEvent("listAgentConfigs"));

      // The canonical row carries registryRecordId so the registry merge
      // already treats it as a mirror; the pointer must not surface either.
      expect(result.map((c: { agentId: string }) => c.agentId)).not.toContain(
        SLUG,
      );
    });

    test("registry path: a legacy slug row with full config still lists", async () => {
      dynamoMock.on(ScanCommand).resolves({ Items: [POINTER_ROW, LEGACY_ROW] });

      const result = await handler(adminEvent("listAgentConfigs"));

      expect(result.map((c: { agentId: string }) => c.agentId)).toEqual([
        "legacy-slug",
      ]);
    });

    test("projection path: a pointer row in the projection scan is skipped", async () => {
      process.env.LIST_FROM_PROJECTION = "true";
      dynamoMock
        .on(ScanCommand)
        .resolvesOnce({
          Items: [
            POINTER_ROW,
            { ...CANONICAL_ROW, registryStatus: "APPROVED" },
          ],
        })
        .resolves({ Items: [POINTER_ROW, LEGACY_ROW] });

      const result = await listAgentConfigsRegistry({
        identity: {
          claims: { "custom:role": "admin", "cognito:groups": ["admin"] },
        },
      });

      expect(result.map((c) => c.agentId).sort()).toEqual([
        RECORD_ID,
        "legacy-slug",
      ]);
    });
  });

  describe("getAgentConfig", () => {
    test("getAgentConfig(slug pointer) returns the canonical row", async () => {
      dynamoMock
        .on(GetCommand, { Key: { agentId: SLUG } })
        .resolves({ Item: POINTER_ROW })
        .on(GetCommand, { Key: { agentId: RECORD_ID } })
        .resolves({ Item: CANONICAL_ROW });

      const result = await handler(
        adminEvent("getAgentConfig", { agentId: SLUG }),
      );

      expect(result.agentId).toBe(RECORD_ID);
      expect(JSON.parse(result.config)).toEqual({
        name: SLUG,
        role: "research",
      });
    });

    test("getAgentConfig(slug pointer) is null when the canonical row is missing", async () => {
      dynamoMock
        .on(GetCommand, { Key: { agentId: SLUG } })
        .resolves({ Item: POINTER_ROW })
        .on(GetCommand, { Key: { agentId: RECORD_ID } })
        .resolves({});

      const result = await handler(
        adminEvent("getAgentConfig", { agentId: SLUG }),
      );

      expect(result).toBeNull();
    });

    test("getAgentConfig(legacy slug row) is returned as-is", async () => {
      dynamoMock
        .on(GetCommand, { Key: { agentId: "legacy-slug" } })
        .resolves({ Item: LEGACY_ROW });

      const result = await handler(
        adminEvent("getAgentConfig", { agentId: "legacy-slug" }),
      );

      expect(result.agentId).toBe("legacy-slug");
      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(1);
    });
  });
});
