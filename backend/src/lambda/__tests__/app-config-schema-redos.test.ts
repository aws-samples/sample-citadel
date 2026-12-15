/**
 * Continuum 01a25ce23496: a user-chosen JSON Schema `pattern` reached Ajv's
 * backtracking RegExp in setAppConfigValues (30 s resolver) and in
 * validatePublishPreconditions (120 s publish Lambda). Both sinks now go
 * through backend/src/utils/app-config-validator.ts.
 */
process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AUTHORITY_UNITS_TABLE = "test-authority-units";
process.env.AWS_REGION = "us-east-1";
delete process.env.MODEL_CATALOG_TABLE;

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
mockClient(DynamoDBDocumentClient);

import {
  seedMockRegistry,
  resetMockRegistry,
} from "./fixtures/registry-service-mock";

jest.mock("../../services/registry-service", () => {
  const { getMockRegistryService } = jest.requireActual(
    "./fixtures/registry-service-mock",
  );
  const actual = jest.requireActual("../../services/registry-service");
  return {
    RegistryService: jest
      .fn()
      .mockImplementation(() => getMockRegistryService()),
    getRegistryService: jest.fn(() => getMockRegistryService()),
    _resetRegistryService: jest.fn(),
    isRegistryEnabled: jest.fn(() => true),
    TypeMismatchError: actual.TypeMismatchError,
    RegistryLifecycleError: actual.RegistryLifecycleError,
    decideRecord: actual.decideRecord,
    DECISION_STATUSES: actual.DECISION_STATUSES,
  };
});

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../registry-agent-record-resolver";
import { validatePublishPreconditions } from "../app-publish-handler";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

function makeEvent(fieldName: string, args: Record<string, unknown>) {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "user-123",
      claims: { sub: "user-123", "custom:organization": "org-1" },
    },
  } as unknown as HandlerEvent;
}

function seedApp(version: number, configSchema?: unknown) {
  seedMockRegistry("agent", "app-1", {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      appId: "app-1",
      manifest: {
        orgId: "org-1",
        version,
        status: "DRAFT",
        workflowIds: [],
        agentBindings: [],
        permissions: [],
        configSchema: configSchema ?? null,
        configValues: null,
        authConfig: null,
        createdBy: "user-123",
        access: {},
        routingConfig: null,
      },
    }),
  });
}

const EVIL = { type: "string", pattern: "^(a+)+$" };
const HOSTILE_VALUE = "a".repeat(32) + "!";
const BUDGET_MS = 2000;

beforeEach(() => {
  resetMockRegistry();
  ebMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
});

describe("setAppConfigSchema refuses regex keywords at store time", () => {
  test.each([
    ["pattern", { type: "string", pattern: "^(a+)+$" }],
    [
      "patternProperties",
      { type: "object", patternProperties: { "^(a+)+$": {} } },
    ],
    ["regex", { type: "string", format: "regex" }],
  ])("refuses %s and names the keyword", async (keyword, schema) => {
    seedApp(3);
    await expect(
      invokeHandler(
        makeEvent("setAppConfigSchema", {
          appId: "app-1",
          schema: JSON.stringify(schema),
          version: 3,
        }),
      ),
    ).rejects.toThrow(new RegExp(`Invalid JSON Schema.*${keyword}`));
  });

  test("refuses an oversized schema", async () => {
    seedApp(3);
    await expect(
      invokeHandler(
        makeEvent("setAppConfigSchema", {
          appId: "app-1",
          schema: JSON.stringify({
            type: "object",
            description: "x".repeat(70000),
          }),
          version: 3,
        }),
      ),
    ).rejects.toThrow(/larger than/);
  });

  test("still stores a schema with a format and a property named pattern", async () => {
    seedApp(3);
    const result = (await invokeHandler(
      makeEvent("setAppConfigSchema", {
        appId: "app-1",
        schema: JSON.stringify({
          type: "object",
          properties: {
            pattern: { type: "string" },
            contact: { type: "string", format: "email" },
          },
        }),
        version: 3,
      }),
    )) as { appId: string };
    expect(result.appId).toBe("app-1");
  });
});

describe("setAppConfigValues with a stored catastrophic pattern", () => {
  test("refuses the stored schema within the time budget instead of spinning", async () => {
    seedApp(3, EVIL);
    const started = Date.now();
    await expect(
      invokeHandler(
        makeEvent("setAppConfigValues", {
          appId: "app-1",
          values: JSON.stringify(HOSTILE_VALUE),
          version: 3,
        }),
      ),
    ).rejects.toThrow(/pattern/);
    expect(Date.now() - started).toBeLessThan(BUDGET_MS);
  });

  test("still validates values against a stored schema without refused keywords", async () => {
    seedApp(3, {
      type: "object",
      properties: { a: { type: "string", minLength: 2 } },
      required: ["a"],
    });
    await expect(
      invokeHandler(
        makeEvent("setAppConfigValues", {
          appId: "app-1",
          values: JSON.stringify({ a: "x" }),
          version: 3,
        }),
      ),
    ).rejects.toThrow(/Config validation failed/);
  });
});

describe("validatePublishPreconditions with a stored catastrophic pattern", () => {
  const metadata = { workflowIds: [] } as unknown as Parameters<
    typeof validatePublishPreconditions
  >[0];
  const bindings = [{ sortId: "AGENT#a1", agentId: "a1", status: "READY" }];

  test("reports the refused schema within the time budget instead of spinning", () => {
    const started = Date.now();
    const errors = validatePublishPreconditions(metadata, [
      ...bindings,
      { sortId: "CONFIG#schema", schema: EVIL },
      { sortId: "CONFIG#values", values: HOSTILE_VALUE },
    ] as never);
    expect(Date.now() - started).toBeLessThan(BUDGET_MS);
    expect(errors.join(" ")).toMatch(/pattern/);
  });

  test("still accepts values that satisfy a schema without refused keywords", () => {
    const errors = validatePublishPreconditions(metadata, [
      ...bindings,
      {
        sortId: "CONFIG#schema",
        schema: {
          type: "object",
          properties: { a: { type: "string", format: "email" } },
        },
      },
      { sortId: "CONFIG#values", values: { a: "a@example.com" } },
    ] as never);
    expect(errors).toEqual([]);
  });
});
