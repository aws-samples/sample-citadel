/**
 * CIT-738 (Continuum 01a257e49180, decision 98fed078, option B) — the tool
 * twin of agent-config-resolver-by-id-visibility.test.ts. getToolConfigRegistry
 * checked the caller's organisation on a by-id read but not the record
 * visibility rule that list and search apply.
 *
 * Rule: after the organisation check, DRAFT and PENDING_APPROVAL are visible to
 * the creator, to an architect of the organisation for PENDING_APPROVAL, and to
 * admins; everyone else gets null. REJECTED, DEPRECATED, APPROVED and records
 * without a status stay readable inside the organisation. Both the registry
 * branch and the legacy DynamoDB fallback are covered.
 */
import * as fc from "fast-check";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

const mockGetResource = jest.fn();

// Mirrors the real RegistryService.mapToToolConfig fields that matter here:
// registryStatus is `record.status ?? null`, createdBy comes from the metadata.
const mockMapToToolConfig = jest.fn((record: Record<string, unknown>) => {
  const meta = record.customDescriptorContent
    ? (JSON.parse(record.customDescriptorContent as string) as {
        orgId?: string;
        createdBy?: string;
      })
    : {};
  return {
    toolId: record.recordId,
    orgId: meta.orgId ?? "",
    config: (record.description as string) || "",
    state: "active",
    categories: [],
    registryStatus: (record.status as string | undefined) ?? null,
    ...(meta.createdBy ? { createdBy: meta.createdBy } : {}),
  };
});

jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    mapToToolConfig: mockMapToToolConfig,
  })),
  decideRecord: jest.requireActual("../../services/registry-service")
    .decideRecord,
  DECISION_STATUSES: jest.requireActual("../../services/registry-service")
    .DECISION_STATUSES,
}));

import {
  getToolConfigRegistry,
  _resetRegistryService,
} from "../tool-config-resolver";

const ORG = "org-a";
const OWNER = "user-owner";
const OTHER = "user-other";

type Persona = "developer" | "architect" | "admin";

const eventFor = (persona: Persona, userId: string, orgId = ORG) => ({
  identity: {
    sub: userId,
    claims: {
      "custom:organization": orgId,
      "cognito:groups": [persona],
    },
  },
});

const registryRecord = (
  status: string | undefined,
  opts: { orgId?: string; createdBy?: string } = {},
) => ({
  recordId: "tool-1",
  name: "TestTool",
  description: '{"name":"TestTool"}',
  ...(status !== undefined ? { status } : {}),
  customDescriptorContent: JSON.stringify({
    citadelKind: "tool",
    orgId: opts.orgId ?? ORG,
    ...(opts.createdBy !== undefined ? { createdBy: opts.createdBy } : {}),
  }),
});

describe("getToolConfigRegistry — by-id visibility (CIT-738)", () => {
  beforeEach(() => {
    process.env.TOOLS_CONFIG_TABLE = "test-tools-config";
    process.env.REGISTRY_ENABLED = "true";
    process.env.REGISTRY_ID = "test-registry";
    _resetRegistryService();
    jest.clearAllMocks();
    dynamoMock.reset();
    // No decision side-record unless a test sets one.
    dynamoMock.on(GetCommand).resolves({});
  });

  describe("registry branch", () => {
    test("a developer cannot read another user's DRAFT", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("DRAFT", { createdBy: OWNER }),
      );
      expect(
        await getToolConfigRegistry("tool-1", eventFor("developer", OTHER)),
      ).toBeNull();
    });

    test("a developer cannot read a PENDING_APPROVAL tool", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("PENDING_APPROVAL", { createdBy: OWNER }),
      );
      expect(
        await getToolConfigRegistry("tool-1", eventFor("developer", OTHER)),
      ).toBeNull();
    });

    test("the creator reads their own DRAFT as a developer", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("DRAFT", { createdBy: OWNER }),
      );
      const result = await getToolConfigRegistry(
        "tool-1",
        eventFor("developer", OWNER),
      );
      expect(result).not.toBeNull();
      expect(result!.toolId).toBe("tool-1");
    });

    test("an architect of the organisation reads a PENDING_APPROVAL tool", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("PENDING_APPROVAL", { createdBy: OWNER }),
      );
      expect(
        await getToolConfigRegistry("tool-1", eventFor("architect", OTHER)),
      ).not.toBeNull();
    });

    test("an architect cannot read another user's DRAFT", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("DRAFT", { createdBy: OWNER }),
      );
      expect(
        await getToolConfigRegistry("tool-1", eventFor("architect", OTHER)),
      ).toBeNull();
    });

    test("an admin reads DRAFT and PENDING_APPROVAL", async () => {
      for (const status of ["DRAFT", "PENDING_APPROVAL"]) {
        mockGetResource.mockResolvedValue(
          registryRecord(status, { createdBy: OWNER }),
        );
        expect(
          await getToolConfigRegistry("tool-1", eventFor("admin", OTHER)),
        ).not.toBeNull();
      }
    });

    test.each(["REJECTED", "DEPRECATED", "APPROVED"])(
      "a developer reads a %s tool of their organisation",
      async (status) => {
        mockGetResource.mockResolvedValue(
          registryRecord(status, { createdBy: OWNER }),
        );
        expect(
          await getToolConfigRegistry("tool-1", eventFor("developer", OTHER)),
        ).not.toBeNull();
      },
    );

    test("a record without a status is readable (legacy rule)", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord(undefined, { createdBy: OWNER }),
      );
      expect(
        await getToolConfigRegistry("tool-1", eventFor("developer", OTHER)),
      ).not.toBeNull();
    });

    test("a creator id of 'anonymous' does not match an anonymous caller", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("DRAFT", { createdBy: "anonymous" }),
      );
      expect(
        await getToolConfigRegistry("tool-1", {
          identity: {
            claims: {
              "custom:organization": ORG,
              "cognito:groups": ["developer"],
            },
          },
        }),
      ).toBeNull();
    });

    test("a foreign-organisation record stays hidden whatever its status", async () => {
      mockGetResource.mockResolvedValue(
        registryRecord("APPROVED", { orgId: "org-b", createdBy: OWNER }),
      );
      expect(
        await getToolConfigRegistry("tool-1", eventFor("developer", OTHER)),
      ).toBeNull();
    });
  });

  describe("legacy DynamoDB fallback (registry has no record)", () => {
    beforeEach(() => {
      mockGetResource.mockResolvedValue(null);
    });

    const legacyRow = (extra: Record<string, unknown>) => ({
      Item: {
        toolId: "tool-1",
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
      expect(
        await getToolConfigRegistry("tool-1", eventFor("developer", OTHER)),
      ).toBeNull();
    });

    test("a developer cannot read a PENDING_APPROVAL row", async () => {
      dynamoMock.on(GetCommand).resolves(
        legacyRow({
          registryStatus: "PENDING_APPROVAL",
          createdBy: OWNER,
        }),
      );
      expect(
        await getToolConfigRegistry("tool-1", eventFor("developer", OTHER)),
      ).toBeNull();
    });

    test("the creator reads their own DRAFT row", async () => {
      dynamoMock
        .on(GetCommand)
        .resolves(legacyRow({ registryStatus: "DRAFT", createdBy: OWNER }));
      expect(
        await getToolConfigRegistry("tool-1", eventFor("developer", OWNER)),
      ).not.toBeNull();
    });

    test("an architect reads a PENDING_APPROVAL row; an admin reads a DRAFT row", async () => {
      dynamoMock.on(GetCommand).resolves(
        legacyRow({
          registryStatus: "PENDING_APPROVAL",
          createdBy: OWNER,
        }),
      );
      expect(
        await getToolConfigRegistry("tool-1", eventFor("architect", OTHER)),
      ).not.toBeNull();
      dynamoMock
        .on(GetCommand)
        .resolves(legacyRow({ registryStatus: "DRAFT", createdBy: OWNER }));
      expect(
        await getToolConfigRegistry("tool-1", eventFor("admin", OTHER)),
      ).not.toBeNull();
    });

    test.each(["REJECTED", "DEPRECATED"])(
      "a developer reads a %s row of their organisation",
      async (status) => {
        dynamoMock
          .on(GetCommand)
          .resolves(legacyRow({ registryStatus: status, createdBy: OWNER }));
        expect(
          await getToolConfigRegistry("tool-1", eventFor("developer", OTHER)),
        ).not.toBeNull();
      },
    );

    test("a row without registryStatus is readable (legacy rule)", async () => {
      dynamoMock.on(GetCommand).resolves(legacyRow({}));
      expect(
        await getToolConfigRegistry("tool-1", eventFor("developer", OTHER)),
      ).not.toBeNull();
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
            const result = await getToolConfigRegistry(
              "tool-1",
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
