/**
 * CIT-702 (decision 34441a33, option A): a tool configuration holds at most
 * one external binding, because the circuit breaker resolves only the first
 * one (arbiter/governance/tool_breaker_logic.py, resolve_breaker_target).
 * Covers the legacy and the registry-backed create and update paths. No test
 * calls AWS: DynamoDB and the registry service are mocked.
 */
process.env.INTEGRATIONS_TABLE = "citadel-integrations-test";
process.env.DATASTORES_TABLE = "citadel-datastores-test";
process.env.TOOLS_CONFIG_TABLE = "citadel-tools-test";
process.env.REGISTRY_ID = "test-registry";

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  BatchGetCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

const mockGetResource = jest.fn();
const mockCreateResource = jest.fn();
const mockUpdateResource = jest.fn();
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getRegistryId: () => "test-registry",
    createResource: mockCreateResource,
    getResource: mockGetResource,
    updateResource: mockUpdateResource,
    serializeCustomMetadata: (meta: unknown) => JSON.stringify(meta),
    deserializeCustomMetadata: (
      json: string | null,
      defaults: Record<string, unknown>,
    ) => (json ? { ...defaults, ...JSON.parse(json) } : defaults),
    toRegistryStatus: () => "APPROVED",
    toInternalState: () => "active",
    mapToToolConfig: (r: { recordId: string }) => ({ toolId: r.recordId }),
  })),
}));

import {
  assertSingleExternalBinding,
  createToolConfigRegistry,
  handler,
  updateToolConfigRegistry,
  _resetRegistryService,
} from "../tool-config-resolver";

const invoke = handler as unknown as (event: unknown) => Promise<unknown>;

const INT = { integrationId: "int-1", integrationType: "JIRA" };
const INT2 = { integrationId: "int-2", integrationType: "SLACK" };
const DS = { dataStoreId: "ds-1", dataStoreType: "S3" };
const DS2 = { dataStoreId: "ds-2", dataStoreType: "DYNAMODB" };

const RULE = /at most one external binding/;

const makeEvent = (fieldName: string, input: Record<string, unknown>) => ({
  info: { fieldName },
  arguments: { input },
  identity: { sub: "test-user", claims: { "custom:organization": "org-a" } },
});

describe("assertSingleExternalBinding (CIT-702)", () => {
  test("accepts no bindings, one integration, or one data store", () => {
    expect(() =>
      assertSingleExternalBinding(undefined, undefined),
    ).not.toThrow();
    expect(() => assertSingleExternalBinding([], [])).not.toThrow();
    expect(() => assertSingleExternalBinding([INT], [])).not.toThrow();
    expect(() => assertSingleExternalBinding(null, [DS])).not.toThrow();
  });

  test("refuses two integrations, two data stores, and one of each", () => {
    expect(() => assertSingleExternalBinding([INT, INT2], [])).toThrow(RULE);
    expect(() => assertSingleExternalBinding([], [DS, DS2])).toThrow(RULE);
    expect(() => assertSingleExternalBinding([INT], [DS])).toThrow(RULE);
  });

  test("the error names the rule and the circuit breaker", () => {
    expect(() => assertSingleExternalBinding([INT], [DS])).toThrow(
      /^Validation error: .*circuit breaker/,
    );
  });

  test("counts like the breaker: entries without an id do not count", () => {
    expect(() =>
      assertSingleExternalBinding([INT, { integrationId: "" }, null, "x"], []),
    ).not.toThrow();
  });

  test("never throws anything but a validation error on hostile input", () => {
    for (const bad of ["s", 5, {}, [[]], [undefined], true]) {
      expect(() => assertSingleExternalBinding(bad, bad)).not.toThrow();
    }
  });
});

describe("createToolConfig / updateToolConfig, legacy table (CIT-702)", () => {
  const saved = process.env.REGISTRY_ENABLED;

  beforeEach(() => {
    dynamoMock.reset();
    process.env.REGISTRY_ENABLED = "false";
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    dynamoMock.on(QueryCommand).resolves({
      Items: [{ integrationId: "int-1", orgId: "org-a" }],
    });
    dynamoMock.on(BatchGetCommand).resolves({
      Responses: {
        "citadel-datastores-test": [{ dataStoreId: "ds-1", orgId: "org-a" }],
      },
    });
    dynamoMock.on(PutCommand).resolves({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (saved === undefined) delete process.env.REGISTRY_ENABLED;
    else process.env.REGISTRY_ENABLED = saved;
  });

  const putCalls = () => dynamoMock.commandCalls(PutCommand);

  const existingRow = (extra: Record<string, unknown>) => ({
    toolId: "t1",
    orgId: "org-a",
    config: "{}",
    state: "active",
    categories: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  });

  test("create refuses two integration bindings and writes nothing", async () => {
    await expect(
      invoke(
        makeEvent("createToolConfig", {
          toolId: "t1",
          config: "{}",
          integrationBindings: [INT, INT2],
        }),
      ),
    ).rejects.toThrow(RULE);
    expect(putCalls()).toHaveLength(0);
  });

  test("create refuses one integration plus one data store", async () => {
    await expect(
      invoke(
        makeEvent("createToolConfig", {
          toolId: "t1",
          config: "{}",
          integrationBindings: [INT],
          dataStoreBindings: [DS],
        }),
      ),
    ).rejects.toThrow(RULE);
    expect(putCalls()).toHaveLength(0);
  });

  test("create accepts exactly one binding", async () => {
    await invoke(
      makeEvent("createToolConfig", {
        toolId: "t1",
        config: "{}",
        integrationBindings: [INT],
      }),
    );
    expect(putCalls()).toHaveLength(1);
  });

  test("update refuses a binding list that makes two with the stored one", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: existingRow({ dataStoreBindings: [DS] }),
    });
    await expect(
      invoke(
        makeEvent("updateToolConfig", {
          toolId: "t1",
          integrationBindings: [INT],
        }),
      ),
    ).rejects.toThrow(RULE);
    expect(putCalls()).toHaveLength(0);
  });

  test("update that replaces the stored binding with one is accepted", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: existingRow({ dataStoreBindings: [DS] }),
    });
    await invoke(
      makeEvent("updateToolConfig", {
        toolId: "t1",
        dataStoreBindings: [],
        integrationBindings: [INT],
      }),
    );
    expect(putCalls()).toHaveLength(1);
  });

  test("an existing two-binding row can still change state when bindings are untouched", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: existingRow({ integrationBindings: [INT, INT2] }),
    });
    await invoke(
      makeEvent("updateToolConfig", { toolId: "t1", state: "inactive" }),
    );
    expect(putCalls()).toHaveLength(1);
  });

  test("an existing two-binding row is refused when an update sends bindings that stay above one", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: existingRow({ integrationBindings: [INT, INT2] }),
    });
    await expect(
      invoke(
        makeEvent("updateToolConfig", {
          toolId: "t1",
          integrationBindings: [INT, INT2],
        }),
      ),
    ).rejects.toThrow(RULE);
    expect(putCalls()).toHaveLength(0);
  });
});

describe("createToolConfigRegistry / updateToolConfigRegistry (CIT-702)", () => {
  beforeEach(() => {
    _resetRegistryService();
    mockGetResource.mockReset();
    mockCreateResource.mockReset();
    mockUpdateResource.mockReset();
    dynamoMock.reset();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  test("create refuses two external bindings before any registry call", async () => {
    await expect(
      createToolConfigRegistry({
        toolId: "t1",
        config: "{}",
        integrationBindings: [INT],
        dataStoreBindings: [DS],
      } as never),
    ).rejects.toThrow(RULE);
    expect(mockCreateResource).not.toHaveBeenCalled();
  });

  test("update refuses a binding list that makes two with the stored one", async () => {
    mockGetResource.mockResolvedValue({
      recordId: "t1",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        orgId: "org-a",
        // CIT-767: makeEvent's caller created the stored DRAFT.
        createdBy: "test-user",
        integrationBindings: [INT],
      }),
    });
    await expect(
      updateToolConfigRegistry(
        { toolId: "t1", dataStoreBindings: [DS] } as never,
        "test-user",
        makeEvent("updateToolConfig", {}) as never,
      ),
    ).rejects.toThrow(RULE);
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });
});
