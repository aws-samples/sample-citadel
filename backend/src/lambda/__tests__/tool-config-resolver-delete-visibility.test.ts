/**
 * By-id visibility on deleteToolConfigRegistry (CIT-822, Continuum
 * 01a276a5c849). The same rule as updateToolConfigRegistry (CIT-767) and
 * deleteAgentConfigRegistry (CIT-774): after the organisation check, a DRAFT
 * tool may be deleted only by a caller who may read it by id (its creator or
 * an admin). Anyone else gets the text of a missing record and nothing is
 * deleted. A record that is not DRAFT is unchanged.
 */
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));
const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));

import {
  DynamoDBDocumentClient,
  DeleteCommand,
  GetCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

import {
  deleteToolConfigRegistry,
  _resetRegistryService,
} from "../tool-config-resolver";

const mockGetResource = jest.fn();
const mockDeleteResource = jest.fn();

jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getRegistryId: () => "test-registry",
    getResource: mockGetResource,
    deleteResource: mockDeleteResource,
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

describe("deleteToolConfigRegistry — by-id visibility (CIT-822)", () => {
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
    dynamoMock.on(DeleteCommand).resolves({});
    jest.clearAllMocks();
    mockDeleteResource.mockResolvedValue(undefined);
    _resetRegistryService();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const expectNothingDeleted = (): void => {
    expect(mockDeleteResource).not.toHaveBeenCalled();
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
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
      test("the delete gets the not-found text and deletes nothing", async () => {
        mockGetResource.mockResolvedValue(
          record("DRAFT", { createdBy: CREATOR }),
        );

        await expect(deleteToolConfigRegistry("tool-1", event)).rejects.toThrow(
          notFound,
        );

        expectNothingDeleted();
      });
    },
  );

  test("the creator may delete the DRAFT", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT", { createdBy: CREATOR }));

    const result = await deleteToolConfigRegistry(
      "tool-1",
      eventFor(["developer"], CREATOR),
    );

    expect(result.success).toBe(true);
    expect(mockDeleteResource).toHaveBeenCalledWith("tool", "tool-1");
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(2);
  });

  test("an admin of the organisation may delete the DRAFT of another user", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT", { createdBy: CREATOR }));

    const result = await deleteToolConfigRegistry(
      "tool-1",
      eventFor(["admin"], OTHER),
    );

    expect(result.success).toBe(true);
    expect(mockDeleteResource).toHaveBeenCalledTimes(1);
  });

  test("a developer is refused a DRAFT that has no createdBy", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT"));

    await expect(
      deleteToolConfigRegistry("tool-1", eventFor(["developer"], OTHER)),
    ).rejects.toThrow(notFound);

    expectNothingDeleted();
  });

  test("a call without an event is refused for a DRAFT", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT", { createdBy: CREATOR }));

    await expect(deleteToolConfigRegistry("tool-1")).rejects.toThrow();

    expectNothingDeleted();
  });

  test("a caller of another organisation is still refused by the organisation gate", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT", { createdBy: CREATOR }));

    await expect(
      deleteToolConfigRegistry(
        "tool-1",
        eventFor(["developer"], CREATOR, "other-org"),
      ),
    ).rejects.toThrow();

    expectNothingDeleted();
  });

  test("a record that is not DRAFT is not subject to the DRAFT rule", async () => {
    mockGetResource.mockResolvedValue(
      record("APPROVED", { createdBy: CREATOR }),
    );

    const result = await deleteToolConfigRegistry(
      "tool-1",
      eventFor(["developer"], OTHER),
    );

    expect(result.success).toBe(true);
    expect(mockDeleteResource).toHaveBeenCalledWith("tool", "tool-1");
  });
});
