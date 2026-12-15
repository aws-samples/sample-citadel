/**
 * CIT-738 (Continuum 01a257e49180, decision 98fed078, option B) —
 * getAgentConfigRegistry applied the organisation check on a by-id read but not
 * the record-visibility rule that list and search apply, so a same-organisation
 * developer who knew a recordId read another user's DRAFT or PENDING_APPROVAL
 * agent (config, prompt and manifest included).
 *
 * Rule under test (by-id reads, after the organisation check):
 *   - DRAFT and PENDING_APPROVAL: visible to the creator, to an architect of the
 *     organisation for PENDING_APPROVAL (isRecordVisible), and to admins;
 *     everyone else gets null, so existence does not leak.
 *   - REJECTED and DEPRECATED stay readable inside the organisation (apps that
 *     still bind a retired agent keep rendering).
 *   - APPROVED and records without a status stay readable.
 * Both the registry branch and the legacy DynamoDB fallback are covered.
 */
import * as fc from "fast-check";
import { GetCommand, DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

const mockGetResource = jest.fn();

interface RegistryRecordFixture {
  recordId: string;
  name?: string;
  description?: string;
  status?: string;
  customDescriptorContent?: string;
}

// Mirrors the real RegistryService.mapToAgentConfig fields that matter here:
// registryStatus is `record.status ?? null`, createdBy comes from the metadata.
const mockMapToAgentConfig = jest.fn((record: RegistryRecordFixture) => {
  const meta = record.customDescriptorContent
    ? (JSON.parse(record.customDescriptorContent) as {
        orgId?: string;
        createdBy?: string;
      })
    : {};
  return {
    agentId: record.recordId,
    ...(typeof meta.orgId === "string"
      ? { orgId: meta.orgId }
      : { orgUnknown: true }),
    config: record.description ?? "",
    state: "active",
    categories: [] as string[],
    registryStatus: record.status ?? null,
    ...(meta.createdBy ? { createdBy: meta.createdBy } : {}),
  };
});

jest.mock("../../services/registry-service", () => {
  const MockRS = jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    mapToAgentConfig: mockMapToAgentConfig,
  }));
  MockRS.isThrottlingError = () => false;
  return {
    RegistryService: MockRS,
    RegistryRecordStatusValues: {
      DRAFT: "DRAFT",
      PENDING_APPROVAL: "PENDING_APPROVAL",
      APPROVED: "APPROVED",
      REJECTED: "REJECTED",
      DEPRECATED: "DEPRECATED",
      CREATING: "CREATING",
      UPDATING: "UPDATING",
      CREATE_FAILED: "CREATE_FAILED",
      UPDATE_FAILED: "UPDATE_FAILED",
    },
    RegistryThrottledError: class RegistryThrottledError extends Error {
      retryable = true;
    },
  };
});

import {
  getAgentConfigRegistry,
  _resetRegistryService,
} from "../agent-config-resolver";

const ORG = "org-a";
const OWNER = "user-owner";
const OTHER = "user-other";

type Persona = "developer" | "architect" | "admin";

const eventFor = (persona: Persona, userId: string, orgId = ORG) => ({
  identity: {
    sub: userId,
    claims: {
      "custom:organization": orgId,
      "cognito:groups": persona === "developer" ? ["developer"] : [persona],
    },
  },
});

const registryRecord = (
  status: string | undefined,
  opts: { orgId?: string; createdBy?: string } = {},
): RegistryRecordFixture => ({
  recordId: "agent-1",
  name: "TestAgent",
  description: '{"name":"TestAgent"}',
  ...(status !== undefined ? { status } : {}),
  customDescriptorContent: JSON.stringify({
    citadelKind: "agent",
    orgId: opts.orgId ?? ORG,
    ...(opts.createdBy !== undefined ? { createdBy: opts.createdBy } : {}),
  }),
});

describe("getAgentConfigRegistry — by-id visibility (CIT-738)", () => {
  beforeEach(() => {
    process.env.AGENT_CONFIG_TABLE = "test-agents";
    process.env.REGISTRY_ENABLED = "true";
    process.env.REGISTRY_ID = "test-registry";
    _resetRegistryService();
    jest.clearAllMocks();
    dynamoMock.reset();
  });

  describe("registry branch", () => {
    test("a developer cannot read another user's DRAFT", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("DRAFT", { createdBy: OWNER }),
      );
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("developer", OTHER),
      );
      expect(result).toBeNull();
    });

    test("a developer cannot read a PENDING_APPROVAL agent", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("PENDING_APPROVAL", { createdBy: OWNER }),
      );
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("developer", OTHER),
      );
      expect(result).toBeNull();
    });

    test("the creator reads their own DRAFT whatever their role", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("DRAFT", { createdBy: OWNER }),
      );
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("developer", OWNER),
      );
      expect(result).not.toBeNull();
      expect(result!.agentId).toBe("agent-1");
    });

    test("the creator reads their own PENDING_APPROVAL agent as a developer", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("PENDING_APPROVAL", { createdBy: OWNER }),
      );
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("developer", OWNER),
      );
      expect(result).not.toBeNull();
    });

    test("an architect of the organisation reads a PENDING_APPROVAL agent", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("PENDING_APPROVAL", { createdBy: OWNER }),
      );
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("architect", OTHER),
      );
      expect(result).not.toBeNull();
    });

    test("an architect cannot read another user's DRAFT", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("DRAFT", { createdBy: OWNER }),
      );
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("architect", OTHER),
      );
      expect(result).toBeNull();
    });

    test("an architect of another organisation cannot read a PENDING_APPROVAL agent", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("PENDING_APPROVAL", { createdBy: OWNER }),
      );
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("architect", OTHER, "org-b"),
      );
      expect(result).toBeNull();
    });

    test("an admin reads DRAFT and PENDING_APPROVAL", async () => {
      for (const status of ["DRAFT", "PENDING_APPROVAL"]) {
        mockGetResource.mockResolvedValue(
          registryRecord(status, { createdBy: OWNER }),
        );
        const result = await getAgentConfigRegistry(
          "agent-1",
          eventFor("admin", OTHER),
        );
        expect(result).not.toBeNull();
      }
    });

    test.each(["REJECTED", "DEPRECATED", "APPROVED"])(
      "a developer reads a %s agent of their organisation",
      async (status) => {
        mockGetResource.mockResolvedValue(
          registryRecord(status, { createdBy: OWNER }),
        );
        const result = await getAgentConfigRegistry(
          "agent-1",
          eventFor("developer", OTHER),
        );
        expect(result).not.toBeNull();
      },
    );

    test("a record without a status is readable (legacy rule)", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord(undefined, { createdBy: OWNER }),
      );
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("developer", OTHER),
      );
      expect(result).not.toBeNull();
    });

    test("an ALL_ORGS APPROVED agent is still returned across organisations", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("APPROVED", {
          orgId: "All Organizations",
          createdBy: OWNER,
        }),
      );
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("developer", OTHER, "org-b"),
      );
      expect(result).not.toBeNull();
    });

    test("an ALL_ORGS DRAFT is hidden from a developer of another organisation", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("DRAFT", {
          orgId: "All Organizations",
          createdBy: OWNER,
        }),
      );
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("developer", OTHER, "org-b"),
      );
      expect(result).toBeNull();
    });

    test("a creator id of 'anonymous' does not match an anonymous caller", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("DRAFT", { createdBy: "anonymous" }),
      );
      const result = await getAgentConfigRegistry("agent-1", {
        identity: {
          claims: {
            "custom:organization": ORG,
            "cognito:groups": ["developer"],
          },
        },
      });
      expect(result).toBeNull();
    });

    test("without an event there is no viewer to judge and a system-shared read is unchanged", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("DRAFT", {
          orgId: "All Organizations",
          createdBy: OWNER,
        }),
      );
      const result = await getAgentConfigRegistry("agent-1");
      expect(result).not.toBeNull();
    });
  });

  describe("legacy DynamoDB fallback (registry read fails)", () => {
    beforeEach(() => {
      mockGetResource.mockRejectedValue(new Error("Registry unavailable"));
    });

    const legacyRow = (extra: Record<string, unknown>) => ({
      Item: {
        agentId: "agent-1",
        orgId: ORG,
        config: "{}",
        state: "active",
        ...extra,
      },
    });

    test("a developer cannot read another user's DRAFT row", async () => {
      dynamoMock
        .on(GetCommand)
        .resolves(legacyRow({ registryStatus: "DRAFT", createdBy: OWNER }));
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("developer", OTHER),
      );
      expect(result).toBeNull();
    });

    test("a developer cannot read a PENDING_APPROVAL row", async () => {
      dynamoMock.on(GetCommand).resolves(
        legacyRow({
          registryStatus: "PENDING_APPROVAL",
          createdBy: OWNER,
        }),
      );
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("developer", OTHER),
      );
      expect(result).toBeNull();
    });

    test("the creator reads their own DRAFT row", async () => {
      dynamoMock
        .on(GetCommand)
        .resolves(legacyRow({ registryStatus: "DRAFT", createdBy: OWNER }));
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("developer", OWNER),
      );
      expect(result).not.toBeNull();
    });

    test("an architect reads a PENDING_APPROVAL row; an admin reads a DRAFT row", async () => {
      dynamoMock.on(GetCommand).resolves(
        legacyRow({
          registryStatus: "PENDING_APPROVAL",
          createdBy: OWNER,
        }),
      );
      expect(
        await getAgentConfigRegistry("agent-1", eventFor("architect", OTHER)),
      ).not.toBeNull();
      dynamoMock
        .on(GetCommand)
        .resolves(legacyRow({ registryStatus: "DRAFT", createdBy: OWNER }));
      expect(
        await getAgentConfigRegistry("agent-1", eventFor("admin", OTHER)),
      ).not.toBeNull();
    });

    test.each(["REJECTED", "DEPRECATED"])(
      "a developer reads a %s row of their organisation",
      async (status) => {
        dynamoMock
          .on(GetCommand)
          .resolves(legacyRow({ registryStatus: status, createdBy: OWNER }));
        const result = await getAgentConfigRegistry(
          "agent-1",
          eventFor("developer", OTHER),
        );
        expect(result).not.toBeNull();
      },
    );

    test("a row without registryStatus is readable (legacy rule)", async () => {
      dynamoMock.on(GetCommand).resolves(legacyRow({}));
      const result = await getAgentConfigRegistry(
        "agent-1",
        eventFor("developer", OTHER),
      );
      expect(result).not.toBeNull();
    });
  });

  describe("property: the by-id result follows the stated rule", () => {
    const personaArb = fc.constantFrom<Persona>(
      "developer",
      "architect",
      "admin",
    );
    const statusArb = fc.constantFrom(
      undefined,
      "DRAFT",
      "PENDING_APPROVAL",
      "APPROVED",
      "REJECTED",
      "DEPRECATED",
    );

    // Independent oracle for a same-organisation record with a known creator.
    const expected = (
      persona: Persona,
      status: string | undefined,
      isCreator: boolean,
    ): boolean => {
      if (persona === "admin") return true;
      if (status === undefined || status === "APPROVED") return true;
      if (status === "REJECTED" || status === "DEPRECATED") return true;
      if (isCreator) return true;
      return status === "PENDING_APPROVAL" && persona === "architect";
    };

    test("registry branch matches the oracle for every persona, status and creator", async () => {
      await fc.assert(
        fc.asyncProperty(
          personaArb,
          statusArb,
          fc.boolean(),
          async (persona, status, isCreator) => {
            mockGetResource.mockResolvedValue(
              registryRecord(status, { createdBy: OWNER }),
            );
            const result = await getAgentConfigRegistry(
              "agent-1",
              eventFor(persona, isCreator ? OWNER : OTHER),
            );
            expect(result !== null).toBe(expected(persona, status, isCreator));
          },
        ),
        { numRuns: 120 },
      );
    });
  });
});
