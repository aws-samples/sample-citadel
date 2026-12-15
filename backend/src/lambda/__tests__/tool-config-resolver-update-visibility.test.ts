/**
 * By-id visibility on updateToolConfigRegistry (CIT-767, Continuum
 * 01a2620c7a87, option A). The same rule as updateAgentConfigRegistry: after
 * the organisation check, a DRAFT tool may be changed only by a caller who may
 * read it by id (its creator or an admin). Anyone else gets the text of a
 * missing record and nothing is written. A record that is not DRAFT is
 * unchanged.
 */
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));
const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));

import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

import {
  updateToolConfigRegistry,
  _resetRegistryService,
} from "../tool-config-resolver";

const mockGetResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockUpdateResourceStatus = jest.fn();
const mockSubmitForApproval = jest.fn();

jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getRegistryId: () => "test-registry",
    getResource: mockGetResource,
    updateResource: mockUpdateResource,
    updateResourceStatus: mockUpdateResourceStatus,
    submitForApproval: mockSubmitForApproval,
    listResources: jest.fn().mockResolvedValue({ records: [] }),
    serializeCustomMetadata: (meta: unknown) => JSON.stringify(meta),
    deserializeCustomMetadata: (
      json: string | null,
      defaults: Record<string, unknown>,
    ) => {
      if (!json) return defaults;
      try {
        return { ...defaults, ...JSON.parse(json) };
      } catch {
        return defaults;
      }
    },
    toRegistryStatus: () => "APPROVED",
    toInternalState: () => "active",
    mapToToolConfig: (record: { recordId: string }) => ({
      toolId: record.recordId,
      config: "{}",
      state: "active",
      categories: [],
    }),
  })),
  decideRecord: jest.requireActual("../../services/registry-service")
    .decideRecord,
  DECISION_STATUSES: jest.requireActual("../../services/registry-service")
    .DECISION_STATUSES,
  RegistryRecordStatusValues: {
    DRAFT: "DRAFT",
    PENDING_APPROVAL: "PENDING_APPROVAL",
    APPROVED: "APPROVED",
    REJECTED: "REJECTED",
    DEPRECATED: "DEPRECATED",
  },
}));

const ORG = "org-a";
const CREATOR = "user-creator";
const OTHER = "user-other";

const eventFor = (groups: string[] | undefined, sub: string, org = ORG) => ({
  identity: {
    sub,
    claims: {
      "custom:organization": org,
      ...(groups ? { "cognito:groups": groups } : {}),
    },
  },
});

const record = (status: string, extra: Record<string, unknown> = {}) => ({
  recordId: "tool-1",
  name: "TestTool",
  description: "{}",
  status,
  customDescriptorContent: JSON.stringify({
    citadelKind: "tool",
    categories: [],
    icon: "",
    state: "active",
    orgId: ORG,
    ...extra,
  }),
});

const notFound = "Tool config not found: tool-1";

describe("updateToolConfigRegistry — by-id visibility (CIT-767)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      TOOLS_CONFIG_TABLE: "test-tools-config",
      REGISTRY_ENABLED: "true",
      REGISTRY_ID: "test-registry",
    };
    dynamoMock.reset();
    dynamoMock.on(GetCommand).resolves({});
    jest.clearAllMocks();
    mockRoleGateMode.mockResolvedValue("strict");
    mockUpdateResource.mockImplementation(async () => record("DRAFT"));
    mockUpdateResourceStatus.mockResolvedValue(undefined);
    mockSubmitForApproval.mockResolvedValue(undefined);
    _resetRegistryService();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const expectNoWrite = (): void => {
    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    expect(mockSubmitForApproval).not.toHaveBeenCalled();
  };

  const nonCreators: Array<[string, ReturnType<typeof eventFor>]> = [
    ["developer", eventFor(["developer"], OTHER)],
    ["member with no role", eventFor(undefined, OTHER)],
    ["project_manager", eventFor(["project_manager"], OTHER)],
    ["architect", eventFor(["architect"], OTHER)],
  ];

  describe.each(nonCreators)(
    "%s who did not create the DRAFT",
    (_label, event) => {
      test("a config rewrite gets the not-found text and writes nothing", async () => {
        mockGetResource.mockResolvedValue(
          record("DRAFT", { createdBy: CREATOR }),
        );

        await expect(
          updateToolConfigRegistry(
            { toolId: "tool-1", config: '{"name":"Hijacked"}' },
            OTHER,
            event,
          ),
        ).rejects.toThrow(notFound);

        expectNoWrite();
      });

      test("a submit for approval writes and submits nothing", async () => {
        mockGetResource.mockResolvedValue(
          record("DRAFT", { createdBy: CREATOR }),
        );

        await expect(
          updateToolConfigRegistry(
            { toolId: "tool-1", status: "PENDING_APPROVAL" },
            OTHER,
            event,
          ),
        ).rejects.toThrow(notFound);

        expectNoWrite();
      });

      test("the refusal is the text of a missing record", async () => {
        mockGetResource.mockResolvedValueOnce(
          record("DRAFT", { createdBy: CREATOR }),
        );
        const refused = await updateToolConfigRegistry(
          { toolId: "tool-1", config: "{}" },
          OTHER,
          event,
        ).catch((e: Error) => e.message);

        mockGetResource.mockResolvedValueOnce(null);
        const missing = await updateToolConfigRegistry(
          { toolId: "tool-1", config: "{}" },
          OTHER,
          event,
        ).catch((e: Error) => e.message);

        expect(refused).toBe(missing);
      });
    },
  );

  test("the creator may change the DRAFT", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT", { createdBy: CREATOR }));

    await updateToolConfigRegistry(
      { toolId: "tool-1", config: '{"name":"Mine"}' },
      CREATOR,
      eventFor(["developer"], CREATOR),
    );

    expect(mockUpdateResource).toHaveBeenCalledTimes(1);
  });

  test("an admin of the organisation may change the DRAFT of another user", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT", { createdBy: CREATOR }));

    await updateToolConfigRegistry(
      { toolId: "tool-1", config: '{"name":"Admin"}' },
      OTHER,
      eventFor(["admin"], OTHER),
    );

    expect(mockUpdateResource).toHaveBeenCalledTimes(1);
  });

  test("a developer is refused a DRAFT that has no createdBy", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT"));

    await expect(
      updateToolConfigRegistry(
        { toolId: "tool-1", config: "{}" },
        OTHER,
        eventFor(["developer"], OTHER),
      ),
    ).rejects.toThrow(notFound);

    expectNoWrite();
  });

  test("a caller of another organisation is still refused by the organisation gate", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT", { createdBy: CREATOR }));

    await expect(
      updateToolConfigRegistry(
        { toolId: "tool-1", config: "{}" },
        CREATOR,
        eventFor(["developer"], CREATOR, "other-org"),
      ),
    ).rejects.toThrow();

    expectNoWrite();
  });

  test("a record that is not DRAFT is not subject to the DRAFT rule", async () => {
    mockGetResource.mockResolvedValue(
      record("APPROVED", { createdBy: CREATOR }),
    );

    await updateToolConfigRegistry(
      { toolId: "tool-1", categories: ["x"] },
      OTHER,
      eventFor(["developer"], OTHER),
    );

    expect(mockUpdateResource).toHaveBeenCalledTimes(1);
  });
});
