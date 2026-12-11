/**
 * The creator-only DRAFT rule on the by-id agent mutators of
 * agent-config-resolver (CIT-774, the sibling half of the updateAgentCode fix;
 * Continuum 01a267329516, option B).
 *
 * publishAgentManifestRegistry, deleteAgentConfigRegistry and the legacy
 * deleteAgentConfig checked the organisation, the kind and the architect role.
 * An architect of the organisation who knew a DRAFT's record id rewrote the
 * manifest of, or deleted, another user's unpublished agent, while
 * getAgentConfig and updateAgentConfig (CIT-767) hide that record.
 *
 * Rule under test: after the organisation check and the kind guard, a DRAFT
 * may be changed only by a caller who may read it by id (its creator or an
 * admin). Anyone else gets the text of a missing record and nothing is written.
 * A record that is not DRAFT keeps the architect rule.
 */
import {
  DynamoDBDocumentClient,
  DeleteCommand,
  GetCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  deleteAgentConfigRegistry,
  publishAgentManifestRegistry,
  handler,
  _resetRegistryService,
} from "../agent-config-resolver";

const dynamoMock = mockClient(DynamoDBDocumentClient);

const mockGetResource = jest.fn();
const mockDeleteResource = jest.fn();
const mockUpdateResource = jest.fn();

// Mirrors the real mapper: it carries the registry status, the owner and the
// organisation of the record.
const mockMapToAgentConfig = jest.fn(
  (record: {
    recordId: string;
    status?: string;
    customDescriptorContent?: string;
  }) => {
    const meta = record.customDescriptorContent
      ? JSON.parse(record.customDescriptorContent)
      : {};
    return {
      agentId: record.recordId,
      orgId: typeof meta.orgId === "string" ? meta.orgId : undefined,
      ...(typeof meta.orgId === "string" ? {} : { orgUnknown: true }),
      registryStatus: record.status ?? null,
      ...(meta.createdBy ? { createdBy: meta.createdBy } : {}),
      config: "",
      state: "active",
    };
  },
);

jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    deleteResource: mockDeleteResource,
    updateResource: mockUpdateResource,
    mapToAgentConfig: mockMapToAgentConfig,
    serializeCustomMetadata: (meta: unknown) => JSON.stringify(meta),
    deserializeCustomMetadata: (
      json: string | null,
      defaults: Record<string, unknown>,
    ) => (json ? { ...defaults, ...JSON.parse(json) } : defaults),
  })),
  RegistryRecordStatusValues: {
    DRAFT: "DRAFT",
    APPROVED: "APPROVED",
    DEPRECATED: "DEPRECATED",
  },
  RegistryThrottledError: class RegistryThrottledError extends Error {},
}));

const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));

const mockRecordDeleteAudit = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  recordDeleteAudit: (...a: unknown[]) => mockRecordDeleteAudit(...a),
}));

const mockFindAgentReferrers = jest.fn();
jest.mock("../../utils/agent-referrers", () => ({
  ...jest.requireActual("../../utils/agent-referrers"),
  findAgentReferrers: (...a: unknown[]) => mockFindAgentReferrers(...a),
}));

const ORG = "org-a";
const CREATOR = "user-creator";
const OTHER = "user-other";

const eventFor = (groups: string[], sub: string) => ({
  identity: {
    sub,
    claims: { "custom:organization": ORG, "cognito:groups": groups },
  },
});

const creatorEvent = eventFor(["architect"], CREATOR);
const otherArchitectEvent = eventFor(["architect"], OTHER);
const adminEvent = eventFor(["admin"], "user-admin");

function agentRecord(status: string, extra: Record<string, unknown> = {}) {
  return {
    recordId: "agent-1",
    name: "Triage",
    description: "{}",
    status,
    customDescriptorContent: JSON.stringify({
      citadelKind: "agent",
      orgId: ORG,
      createdBy: CREATOR,
      ...extra,
    }),
  };
}

const notFound = "Agent config not found: agent-1";
const manifest = JSON.stringify({
  name: "Triage",
  description: "Routes tickets",
  version: "1.0.0",
});

describe("by-id agent mutators - DRAFT write visibility (CIT-774)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REGISTRY_ENABLED: "true",
      REGISTRY_ID: "test-registry",
      AGENT_CONFIG_TABLE: "agents-table",
    };
    _resetRegistryService();
    jest.clearAllMocks();
    mockRoleGateMode.mockResolvedValue("strict");
    dynamoMock.reset();
    dynamoMock.on(DeleteCommand).resolves({});
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    mockDeleteResource.mockResolvedValue(undefined);
    mockUpdateResource.mockImplementation(async () => agentRecord("DRAFT"));
    mockRecordDeleteAudit.mockResolvedValue("finding-1");
    mockFindAgentReferrers.mockResolvedValue([]);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe("publishAgentManifestRegistry", () => {
    test("an architect who did not create the DRAFT gets the not-found text and nothing is written", async () => {
      mockGetResource.mockResolvedValue(agentRecord("DRAFT"));

      await expect(
        publishAgentManifestRegistry("agent-1", manifest, otherArchitectEvent),
      ).rejects.toThrow(notFound);

      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("the creator publishes the manifest of their own DRAFT", async () => {
      mockGetResource.mockResolvedValue(agentRecord("DRAFT"));

      await publishAgentManifestRegistry("agent-1", manifest, creatorEvent);

      expect(mockUpdateResource).toHaveBeenCalledTimes(1);
    });

    test("an admin publishes the manifest of another user's DRAFT", async () => {
      mockGetResource.mockResolvedValue(agentRecord("DRAFT"));

      await publishAgentManifestRegistry("agent-1", manifest, adminEvent);

      expect(mockUpdateResource).toHaveBeenCalledTimes(1);
    });

    test("an architect still publishes the manifest of an APPROVED agent they did not create", async () => {
      mockGetResource.mockResolvedValue(agentRecord("APPROVED"));

      await publishAgentManifestRegistry(
        "agent-1",
        manifest,
        otherArchitectEvent,
      );

      expect(mockUpdateResource).toHaveBeenCalledTimes(1);
    });
  });

  describe("deleteAgentConfigRegistry", () => {
    test("an architect who did not create the DRAFT cannot delete it: not found, no audit row, no delete", async () => {
      mockGetResource.mockResolvedValue(agentRecord("DRAFT"));

      const result = await deleteAgentConfigRegistry(
        "agent-1",
        otherArchitectEvent,
      );

      expect(result.success).toBe(false);
      expect(result.message).toContain(notFound);
      expect(mockRecordDeleteAudit).not.toHaveBeenCalled();
      expect(mockDeleteResource).not.toHaveBeenCalled();
    });

    test("the creator deletes their own DRAFT", async () => {
      mockGetResource.mockResolvedValue(agentRecord("DRAFT"));

      const result = await deleteAgentConfigRegistry("agent-1", creatorEvent);

      expect(result.success).toBe(true);
      expect(mockDeleteResource).toHaveBeenCalledTimes(1);
    });

    test("an admin deletes another user's DRAFT", async () => {
      mockGetResource.mockResolvedValue(agentRecord("DRAFT"));

      const result = await deleteAgentConfigRegistry("agent-1", adminEvent);

      expect(result.success).toBe(true);
    });

    test("an architect still deletes an APPROVED agent they did not create", async () => {
      mockGetResource.mockResolvedValue(agentRecord("APPROVED"));

      const result = await deleteAgentConfigRegistry(
        "agent-1",
        otherArchitectEvent,
      );

      expect(result.success).toBe(true);
    });
  });

  describe("legacy deleteAgentConfig (REGISTRY_ENABLED off)", () => {
    const makeEvent = (who: ReturnType<typeof eventFor>) => ({
      info: { fieldName: "deleteAgentConfig" },
      arguments: { agentId: "legacy-1" },
      identity: who.identity,
    });

    const legacyRow = (registryStatus?: string) => ({
      agentId: "legacy-1",
      orgId: ORG,
      createdBy: CREATOR,
      config: { name: "L" },
      ...(registryStatus ? { registryStatus } : {}),
    });

    beforeEach(() => {
      process.env.REGISTRY_ENABLED = "false";
      _resetRegistryService();
    });

    test("an architect who did not create the DRAFT row cannot delete it", async () => {
      dynamoMock.on(GetCommand).resolves({ Item: legacyRow("DRAFT") });

      const result = await handler(makeEvent(otherArchitectEvent));

      expect(result.success).toBe(false);
      expect(result.message).toContain("Agent config not found: legacy-1");
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });

    test("the creator deletes their own DRAFT row", async () => {
      dynamoMock.on(GetCommand).resolves({ Item: legacyRow("DRAFT") });

      const result = await handler(makeEvent(creatorEvent));

      expect(result.success).toBe(true);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(1);
    });

    test("an architect still deletes a row with no governance status", async () => {
      dynamoMock.on(GetCommand).resolves({ Item: legacyRow() });

      const result = await handler(makeEvent(otherArchitectEvent));

      expect(result.success).toBe(true);
    });
  });
});
