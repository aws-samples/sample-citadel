/**
 * enrichWithDecision/getToolDecision (the decision#<toolId> side-record read)
 * must not map SDK/IAM errors to "no decision". A swallowed AccessDenied made
 * an approved tool look undecided (class 1: data-correctness). A missing
 * side-record (GetItem with no Item) is the only not-found answer.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

const mockGetResource = jest.fn();
const mockMapToToolConfig = jest.fn();

jest.mock("@aws-sdk/client-cloudwatch", () => ({
  CloudWatchClient: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({}),
  })),
  PutMetricDataCommand: jest.fn().mockImplementation((input: unknown) => input),
}));

jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    mapToToolConfig: mockMapToToolConfig,
  })),
  RegistryRecordStatusValues: {
    DRAFT: "DRAFT",
    PENDING_APPROVAL: "PENDING_APPROVAL",
    APPROVED: "APPROVED",
    REJECTED: "REJECTED",
    DEPRECATED: "DEPRECATED",
  },
  decideRecord: jest.fn(),
  DECISION_STATUSES: new Set(["APPROVED", "REJECTED"]),
}));

import {
  getToolConfigRegistry,
  _resetRegistryService,
} from "../tool-config-resolver";

const event = { identity: { claims: { "custom:organization": "org-a" } } };

const named = (name: string): Error =>
  Object.assign(new Error(`${name} from SDK`), { name });

describe("getToolConfigRegistry — decision side-record read errors surface", () => {
  const originalEnv = process.env;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    dynamoMock.reset();
    process.env = {
      ...originalEnv,
      TOOLS_CONFIG_TABLE: "test-tools",
      REGISTRY_ENABLED: "true",
      REGISTRY_ID: "test-registry",
    };
    _resetRegistryService();
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    mockGetResource.mockResolvedValue({ recordId: "rec-1" });
    mockMapToToolConfig.mockReturnValue({
      toolId: "tool-1",
      orgId: "org-a",
      name: "SearchTool",
    });
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test.each(["AccessDeniedException", "ThrottlingException"])(
    "rejects with %s instead of returning the tool without decision metadata",
    async (name) => {
      dynamoMock.on(GetCommand).rejects(named(name));
      await expect(
        getToolConfigRegistry("tool-1", event),
      ).rejects.toMatchObject({ name });
    },
  );

  test("logs the error name before rethrowing", async () => {
    dynamoMock.on(GetCommand).rejects(named("AccessDeniedException"));
    await expect(getToolConfigRegistry("tool-1", event)).rejects.toBeDefined();
    expect(JSON.stringify(warnSpy.mock.calls)).toContain(
      "AccessDeniedException",
    );
  });

  test("not-found case: no decision side-record still returns the tool unchanged", async () => {
    dynamoMock.on(GetCommand).resolves({});
    const result = await getToolConfigRegistry("tool-1", event);
    expect(result).toMatchObject({ toolId: "tool-1", name: "SearchTool" });
    expect(result?.decidedBy).toBeUndefined();
  });
});
