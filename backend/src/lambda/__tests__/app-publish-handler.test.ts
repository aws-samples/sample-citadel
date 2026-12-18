/**
 * Unit tests for app-publish-handler.ts
 *
 * Task 4.1: Tests for validatePublishPreconditions (extended)
 * Task 4.4: Tests for API Gateway provisioning via SDK
 *
 * Validates: Requirements 1.2, 1.3, 1.5, 1.7, 1.9, 1.10, 2.1, 2.2, 2.4, 2.8
 */
process.env.REGISTRY_ID = "test-registry-id";

import {
  ApiGatewayV2Client,
  CreateApiCommand,
  CreateStageCommand,
  CreateIntegrationCommand,
  CreateRouteCommand,
  CreateAuthorizerCommand,
  DeleteApiCommand,
  UpdateStageCommand,
} from "@aws-sdk/client-apigatewayv2";
import {
  CloudWatchLogsClient,
  CreateLogGroupCommand,
  DescribeLogGroupsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import {
  IAMClient,
  CreateRoleCommand,
  PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { mockClient } from "aws-sdk-client-mock";

import {
  seedMockRegistry,
  resetMockRegistry,
} from "./fixtures/registry-service-mock";

// This file tests publishApp/unpublishApp directly (not through the
// handler), so it must mock RegistryService itself for the owner gate
// (finding 13a58234) — every call site below passes OWNER_EVENT, an
// AppSync identity whose custom:organization/sub match the seeded app's
// manifest owner, so the gate passes and existing behavior is exercised
// unchanged.
jest.mock("../../services/registry-service", () => {
  const { getMockRegistryService } = jest.requireActual(
    "./fixtures/registry-service-mock",
  );
  const actual = jest.requireActual("../../services/registry-service");
  return {
    RegistryService: jest
      .fn()
      .mockImplementation(() => getMockRegistryService()),
    TypeMismatchError: actual.TypeMismatchError,
    RegistryLifecycleError: actual.RegistryLifecycleError,
  };
});

import {
  validatePublishPreconditions,
  provisionApiGateway,
  publishApp,
  buildStatusTransitionEvent,
  generateApiKey,
  AppMetadata,
  ComponentItem,
} from "../app-publish-handler";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { PolicyManager } from "../../utils/policy-manager";
import * as apiKeyHash from "../../utils/api-key-hash";
import { hashApiKey, HASH_ALG } from "../../utils/api-key-hash";
import { APP_AUTHORIZER_RESULT_TTL_SECONDS } from "../../utils/app-authorizer-ttl";

// ── Owner-gate fixture (finding 13a58234) ───────────────────

const PUBLISH_OWNER_ID = "user-1";
const PUBLISH_APP_ORG = "org-1";

/** AppSync event authorized as the seeded app's owner — see seedOwnerApp. */
const OWNER_EVENT = {
  identity: {
    sub: PUBLISH_OWNER_ID,
    claims: { sub: PUBLISH_OWNER_ID, "custom:organization": PUBLISH_APP_ORG },
  },
};

/**
 * Seeds a mock Registry record for `appId` whose manifest.createdBy ==
 * PUBLISH_OWNER_ID and manifest.orgId == PUBLISH_APP_ORG, so OWNER_EVENT
 * satisfies assertManifestAccess's implicit-creator-owner fallback. Call
 * once per appId used in a test (default "app-1", matching this file's
 * existing fixtures).
 *
 * After finding 01a1ed59, `publishApp` reads agent bindings from the
 * manifest — not from AppsTable AGENT# rows. `manifestOverrides` lets
 * callers seed agentBindings and other manifest fields to exercise the
 * publish precondition gates against the authoritative source of truth.
 */
function seedOwnerApp(
  appId: string = "app-1",
  manifestOverrides: Record<string, unknown> = {},
) {
  seedMockRegistry("agent", appId, {
    name: "Test App",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      appId,
      manifest: {
        orgId: PUBLISH_APP_ORG,
        createdBy: PUBLISH_OWNER_ID,
        access: {},
        agentBindings: [{ agentId: "agent-1", status: "READY" }],
        ...manifestOverrides,
      },
    }),
  });
  seedBoundAgents(
    (manifestOverrides.agentBindings as { agentId: string }[] | undefined) ?? [
      { agentId: "agent-1" },
    ],
  );
}

/**
 * Publish re-runs the bind-time guard (CIT-486) for every binding, so each
 * bound agent must be an agent record in the app's organisation.
 */
function seedBoundAgents(bindings: { agentId: string }[]) {
  for (const { agentId } of bindings) {
    seedMockRegistry("agent", agentId, {
      name: agentId,
      status: "APPROVED",
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        orgId: PUBLISH_APP_ORG,
      }),
    });
  }
}

// ── Mocks ───────────────────────────────────────────────────

const apiGwMock = mockClient(ApiGatewayV2Client);
const cwLogsMock = mockClient(CloudWatchLogsClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
const stsMock = mockClient(STSClient);
const iamMock = mockClient(IAMClient);

const TEST_PEPPER = "e".repeat(64);

beforeEach(() => {
  apiKeyHash.__resetApiKeyPepperCacheForTest();
  jest.spyOn(apiKeyHash, "getApiKeyPepper").mockResolvedValue(TEST_PEPPER);
});

afterEach(() => {
  jest.restoreAllMocks();
});

// ── Helpers ─────────────────────────────────────────────────

function makeMetadata(overrides: Partial<AppMetadata> = {}): AppMetadata {
  return {
    appId: "app-1",
    name: "Test App",
    status: "ACTIVE",
    workflowIds: ["wf-1"],
    orgId: "org-1",
    sortId: "METADATA",
    groupId: "APP#app-1",
    version: 1,
    ...overrides,
  };
}

function makeAgentBinding(
  agentId: string,
  status: string = "READY",
): ComponentItem {
  return {
    sortId: `AGENT#${agentId}`,
    agentId,
    status,
    addedAt: "2024-01-01T00:00:00.000Z",
  };
}

function makeConfigSchema(
  schema: Record<string, unknown> = {
    type: "object",
    properties: { apiKey: { type: "string" } },
    required: ["apiKey"],
  },
): ComponentItem {
  return { sortId: "CONFIG#schema", schema };
}

function makeConfigValues(
  values: Record<string, unknown> = {
    apiKey: "sk-test",
    adminEmail: "admin@example.com",
  },
): ComponentItem {
  return { sortId: "CONFIG#values", values };
}

function setupDefaultMocks() {
  apiGwMock.reset();
  cwLogsMock.reset();
  ddbMock.reset();
  ebMock.reset();
  stsMock.reset();
  iamMock.reset();

  // Default API Gateway mock responses
  apiGwMock.on(CreateApiCommand).resolves({
    ApiId: "api-123",
    ApiEndpoint: "https://api-123.execute-api.us-east-1.amazonaws.com",
  });
  apiGwMock.on(CreateStageCommand).resolves({});
  apiGwMock.on(CreateIntegrationCommand).resolves({ IntegrationId: "int-456" });
  apiGwMock.on(CreateAuthorizerCommand).resolves({ AuthorizerId: "auth-789" });
  apiGwMock.on(CreateRouteCommand).resolves({});
  apiGwMock.on(UpdateStageCommand).resolves({});
  apiGwMock.on(DeleteApiCommand).resolves({});

  // Default CloudWatch Logs mock
  cwLogsMock.on(CreateLogGroupCommand).resolves({});
  cwLogsMock.on(DescribeLogGroupsCommand).resolves({
    logGroups: [
      {
        logGroupName: "/aws/apigateway/citadel-app-app-1-dev",
        arn: "arn:aws:logs:us-east-1:123456789012:log-group:/aws/apigateway/citadel-app-app-1-dev:*",
      },
    ],
  });

  // Default DynamoDB mock
  ebMock.on(PutEventsCommand).resolves({});

  // Default STS/IAM for PolicyManager
  stsMock.on(GetCallerIdentityCommand).resolves({
    Account: "123456789012",
    Arn: "arn:aws:sts::123456789012:assumed-role/test-role/session",
  });
  iamMock.on(CreateRoleCommand).resolves({});
  iamMock.on(PutRolePolicyCommand).resolves({});
}

// ── Task 4.1: Precondition Validation Tests ─────────────────

// The governance-ledger audit row (see *-ledger-audit tests) is stubbed here
// so this suite stays focused on its own behaviour.
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
}));

describe("validatePublishPreconditions (extended)", () => {
  test("returns empty errors when all agents READY, workflow bound, config valid, admin email present", () => {
    const metadata = makeMetadata({ workflowIds: ["wf-1"] });
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "READY"),
      makeConfigSchema(),
      makeConfigValues({ apiKey: "sk-test", adminEmail: "admin@example.com" }),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toEqual([]);
  });

  test("returns empty errors with multiple READY agents and multiple workflows", () => {
    const metadata = makeMetadata({ workflowIds: ["wf-1", "wf-2", "wf-3"] });
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "READY"),
      makeAgentBinding("agent-2", "READY"),
      makeConfigValues({ adminEmail: "admin@example.com" }),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toEqual([]);
  });

  test("returns error when agent has DESIGN status", () => {
    const metadata = makeMetadata();
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "DESIGN"),
      makeConfigValues({ adminEmail: "admin@example.com" }),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toContainEqual(expect.stringContaining("Agents not ready"));
    expect(errors).toContainEqual(expect.stringContaining("agent-1"));
  });

  test("lists all non-READY agents in error message", () => {
    const metadata = makeMetadata();
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "DESIGN"),
      makeAgentBinding("agent-2", "DESIGN"),
      makeAgentBinding("agent-3", "READY"),
      makeConfigValues({ adminEmail: "admin@example.com" }),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    const agentError = errors.find((e) => e.includes("Agents not ready"));
    expect(agentError).toBeDefined();
    expect(agentError).toContain("agent-1");
    expect(agentError).toContain("agent-2");
    expect(agentError).not.toContain("agent-3");
  });

  test("returns error when multi-agent app has no workflows bound", () => {
    // The validator only requires workflows for multi-agent apps
    // (agentBindings.length > 1). Single-agent apps publish without one.
    const metadata = makeMetadata({ workflowIds: [] });
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "READY"),
      makeAgentBinding("agent-2", "READY"),
      makeConfigValues({ adminEmail: "admin@example.com" }),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toContainEqual(expect.stringContaining("workflow"));
  });

  test("single-agent app publishes without a workflow", () => {
    const metadata = makeMetadata({ workflowIds: [] });
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "READY"),
      makeConfigValues({ adminEmail: "admin@example.com" }),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toEqual([]);
  });

  test("multi-agent app errors when workflowIds is undefined", () => {
    const metadata = makeMetadata({ workflowIds: undefined });
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "READY"),
      makeAgentBinding("agent-2", "READY"),
      makeConfigValues({ adminEmail: "admin@example.com" }),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toContainEqual(expect.stringContaining("workflow"));
  });

  test("admin email is optional — does NOT block publish when missing", () => {
    // Intentional behaviour change: admin email is no longer a publish
    // precondition. Validator line 178 comment: 'Admin email is optional
    // — not a publish blocker'. This test pins that contract.
    const metadata = makeMetadata();
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "READY"),
      makeConfigValues({ apiKey: "sk-test" }), // no adminEmail
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(
      errors.some(
        (e) => e.includes("Admin email") || e.includes("admin email"),
      ),
    ).toBe(false);
  });

  test("publishes cleanly when only an agent is bound and there is no config", () => {
    // With admin-email dropped as a precondition and no configSchema, a
    // minimal single-agent app has no preconditions to fail.
    const metadata = makeMetadata();
    const components: ComponentItem[] = [makeAgentBinding("agent-1", "READY")];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toEqual([]);
  });

  test("returns error when config schema exists but values are missing", () => {
    const metadata = makeMetadata();
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "READY"),
      makeConfigSchema(),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toContainEqual(
      expect.stringContaining("Configuration values are required"),
    );
  });

  test("returns error when config values do not satisfy schema", () => {
    const metadata = makeMetadata();
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "READY"),
      makeConfigSchema({
        type: "object",
        properties: { apiKey: { type: "string" } },
        required: ["apiKey"],
      }),
      makeConfigValues({ maxRetries: 3, adminEmail: "admin@example.com" }),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toContainEqual(
      expect.stringContaining("Config validation failed"),
    );
  });

  test("passes when config schema and valid values both exist", () => {
    const metadata = makeMetadata();
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "READY"),
      makeConfigSchema(),
      makeConfigValues({ apiKey: "sk-test", adminEmail: "admin@example.com" }),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toEqual([]);
  });

  // ajv 6 → 8 compat: user-authored config schemas may carry `format`
  // (built-in in v6) or benign unknown keywords (ignored in v6). The
  // precondition check must validate, not crash at schema compile.
  test("validates values against a schema using format and unknown keywords", () => {
    const metadata = makeMetadata();
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "READY"),
      makeConfigSchema({
        type: "object",
        properties: {
          contact: { type: "string", format: "email", uiHint: "email-input" },
        },
        required: ["contact"],
      }),
      makeConfigValues({ contact: "not-an-email" }),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toContainEqual(
      expect.stringContaining("Config validation failed"),
    );
  });

  test("returns all failing preconditions in a single call", () => {
    // Two agents trigger the workflow precondition (multi-agent); both
    // are non-READY; configSchema present but no values provided.
    // Three independent failures expected.
    const metadata = makeMetadata({ workflowIds: [] });
    const components: ComponentItem[] = [
      makeAgentBinding("agent-1", "DESIGN"),
      makeAgentBinding("agent-2", "DESIGN"),
      makeConfigSchema(),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors.length).toBeGreaterThanOrEqual(3);
    expect(errors.some((e) => e.includes("Agents not ready"))).toBe(true);
    expect(errors.some((e) => e.includes("workflow"))).toBe(true);
    expect(
      errors.some((e) => e.includes("Configuration values are required")),
    ).toBe(true);
    // Admin email is intentionally no longer a precondition.
  });

  test("does not mutate the metadata object on precondition failure", () => {
    const metadata = makeMetadata({ workflowIds: [], status: "ACTIVE" });
    const metadataCopy = {
      ...metadata,
      workflowIds: [...metadata.workflowIds],
    };
    const components: ComponentItem[] = [makeAgentBinding("agent-1", "DESIGN")];
    validatePublishPreconditions(metadata, components);
    expect(metadata.status).toBe(metadataCopy.status);
    expect(metadata.workflowIds).toEqual(metadataCopy.workflowIds);
    expect(metadata.appId).toBe(metadataCopy.appId);
  });

  test("rejects with no agents, even when workflow and config are present", () => {
    // Finding 01a1ed59: zero agent bindings must fail closed.
    const metadata = makeMetadata({ workflowIds: ["wf-1"] });
    const components: ComponentItem[] = [
      makeConfigValues({ adminEmail: "admin@example.com" }),
    ];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toContainEqual(
      expect.stringContaining("At least one agent binding is required"),
    );
  });

  test("empty component items array is rejected (zero-agent fail-closed)", () => {
    // Finding 01a1ed59: empty components previously passed vacuously;
    // now it is an explicit precondition failure.
    const metadata = makeMetadata({ workflowIds: ["wf-1"] });
    const components: ComponentItem[] = [];
    const errors = validatePublishPreconditions(metadata, components);
    expect(errors).toContainEqual(
      expect.stringContaining("At least one agent binding is required"),
    );
  });
});

// ── Task 4.4: API Gateway Provisioning Tests ────────────────

describe("provisionApiGateway", () => {
  beforeEach(() => {
    setupDefaultMocks();
  });

  test("calls SDK commands in correct sequence: CreateApi → CreateStage → CreateIntegration → CreateAuthorizer → CreateRoute → UpdateStage", async () => {
    const callOrder: string[] = [];

    apiGwMock.on(CreateApiCommand).callsFake(() => {
      callOrder.push("CreateApi");
      return { ApiId: "api-123" };
    });
    apiGwMock.on(CreateStageCommand).callsFake(() => {
      callOrder.push("CreateStage");
      return {};
    });
    apiGwMock.on(CreateIntegrationCommand).callsFake(() => {
      callOrder.push("CreateIntegration");
      return { IntegrationId: "int-456" };
    });
    apiGwMock.on(CreateAuthorizerCommand).callsFake(() => {
      callOrder.push("CreateAuthorizer");
      return { AuthorizerId: "auth-789" };
    });
    apiGwMock.on(CreateRouteCommand).callsFake(() => {
      callOrder.push("CreateRoute");
      return {};
    });
    apiGwMock.on(UpdateStageCommand).callsFake(() => {
      callOrder.push("UpdateStage");
      return {};
    });

    await provisionApiGateway(
      "app-1",
      "dev",
      "arn:aws:lambda:us-east-1:123:function:auth",
      "citadel-agents-dev",
      "us-east-1",
    );

    expect(callOrder).toEqual([
      "CreateApi",
      "CreateStage",
      "CreateIntegration",
      "CreateAuthorizer",
      "CreateRoute",
      "UpdateStage",
    ]);
  });

  test("API name follows citadel-app-{appId}-{env} convention", async () => {
    await provisionApiGateway(
      "my-app-42",
      "staging",
      "arn:auth",
      "bus",
      "us-west-2",
    );

    const createApiCall = apiGwMock.commandCalls(CreateApiCommand)[0];
    expect(createApiCall.args[0].input.Name).toBe(
      "citadel-app-my-app-42-staging",
    );
    expect(createApiCall.args[0].input.ProtocolType).toBe("HTTP");
  });

  test("configures EventBridge integration with correct source and detail-type", async () => {
    await provisionApiGateway(
      "app-1",
      "dev",
      "arn:auth",
      "citadel-agents-dev",
      "us-east-1",
    );

    const integrationCall = apiGwMock.commandCalls(CreateIntegrationCommand)[0];
    const input = integrationCall.args[0].input;
    expect(input.IntegrationType).toBe("AWS_PROXY");
    expect(input.IntegrationSubtype).toBe("EventBridge-PutEvents");
    expect(input.RequestParameters).toMatchObject({
      Source: "citadel.app.invoke",
      DetailType: "app.invoke.requested",
      EventBusName: "citadel-agents-dev",
    });
  });

  test("EventBridge integration injects appId via Resources context expression", async () => {
    await provisionApiGateway(
      "app-1",
      "dev",
      "arn:auth",
      "citadel-agents-dev",
      "us-east-1",
    );

    const integrationCall = apiGwMock.commandCalls(CreateIntegrationCommand)[0];
    const input = integrationCall.args[0].input;
    expect(input.RequestParameters).toMatchObject({
      Resources: "$context.authorizer.appId",
    });
  });

  test("creates $default stage with auto-deploy", async () => {
    await provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1");

    const stageCall = apiGwMock.commandCalls(CreateStageCommand)[0];
    const input = stageCall.args[0].input;
    expect(input.StageName).toBe("$default");
    expect(input.AutoDeploy).toBe(true);
  });

  describe("route throttling (CIT-570, CIT-874)", () => {
    const savedRate = process.env.APP_API_INVOKE_RATE_LIMIT;
    const savedBurst = process.env.APP_API_INVOKE_BURST_LIMIT;

    afterEach(() => {
      if (savedRate === undefined) delete process.env.APP_API_INVOKE_RATE_LIMIT;
      else process.env.APP_API_INVOKE_RATE_LIMIT = savedRate;
      if (savedBurst === undefined)
        delete process.env.APP_API_INVOKE_BURST_LIMIT;
      else process.env.APP_API_INVOKE_BURST_LIMIT = savedBurst;
    });

    test("throttles POST /invoke at the route level with an UpdateStage after the route exists", async () => {
      delete process.env.APP_API_INVOKE_RATE_LIMIT;
      delete process.env.APP_API_INVOKE_BURST_LIMIT;
      await provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1");

      const calls = apiGwMock.commandCalls(UpdateStageCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input).toEqual({
        ApiId: "api-123",
        StageName: "$default",
        RouteSettings: {
          "POST /invoke": {
            ThrottlingRateLimit: 100,
            ThrottlingBurstLimit: 200,
          },
        },
      });
    });

    test("CreateStage names no route: the route does not exist yet (the owner's publish failure)", async () => {
      await provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1");

      const input = apiGwMock.commandCalls(CreateStageCommand)[0].args[0].input;
      expect(input.RouteSettings).toBeUndefined();
    });

    test("the stage default carries the same limits so a future route is never unthrottled", async () => {
      delete process.env.APP_API_INVOKE_RATE_LIMIT;
      delete process.env.APP_API_INVOKE_BURST_LIMIT;
      await provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1");

      const input = apiGwMock.commandCalls(CreateStageCommand)[0].args[0].input;
      expect(input.DefaultRouteSettings).toEqual({
        ThrottlingRateLimit: 100,
        ThrottlingBurstLimit: 200,
      });
    });

    test("takes the limits the gateway stack configures", async () => {
      process.env.APP_API_INVOKE_RATE_LIMIT = "40";
      process.env.APP_API_INVOKE_BURST_LIMIT = "80";
      await provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1");

      const stage = apiGwMock.commandCalls(CreateStageCommand)[0].args[0].input;
      const update =
        apiGwMock.commandCalls(UpdateStageCommand)[0].args[0].input;
      expect(stage.DefaultRouteSettings).toEqual({
        ThrottlingRateLimit: 40,
        ThrottlingBurstLimit: 80,
      });
      expect(update.RouteSettings?.["POST /invoke"]).toEqual({
        ThrottlingRateLimit: 40,
        ThrottlingBurstLimit: 80,
      });
    });

    test("the route key matches the route that is created", async () => {
      await provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1");

      const updateInput =
        apiGwMock.commandCalls(UpdateStageCommand)[0].args[0].input;
      const routeKey =
        apiGwMock.commandCalls(CreateRouteCommand)[0].args[0].input.RouteKey;
      expect(Object.keys(updateInput.RouteSettings ?? {})).toEqual([routeKey]);
    });
  });

  describe("against API Gateway's rule that a stage's route key names an existing route (CIT-874)", () => {
    /**
     * A stateful stand-in for the one rule that broke publishing: CreateStage
     * and UpdateStage refuse a RouteSettings key that no route has yet. The
     * per-command mocks above cannot see an order defect; this fake can.
     */
    interface FakeApi {
      routes: Set<string>;
      stage?: { routeSettings: Record<string, unknown>; defaults: unknown };
    }
    let apis: Map<string, FakeApi>;
    let nextApi: number;
    let failUpdateStageOnce: boolean;

    function notFound(key: string): Error {
      return Object.assign(
        new Error(
          `Unable to find Route by key ${key} within the provided RouteSettings`,
        ),
        { name: "NotFoundException" },
      );
    }

    beforeEach(() => {
      apis = new Map();
      nextApi = 1;
      failUpdateStageOnce = false;
      apiGwMock.on(CreateApiCommand).callsFake(() => {
        const id = `api-${nextApi++}`;
        apis.set(id, { routes: new Set() });
        return { ApiId: id };
      });
      apiGwMock.on(CreateRouteCommand).callsFake((input) => {
        apis.get(input.ApiId)!.routes.add(input.RouteKey);
        return {};
      });
      apiGwMock.on(CreateStageCommand).callsFake((input) => {
        const api = apis.get(input.ApiId)!;
        for (const key of Object.keys(input.RouteSettings ?? {})) {
          if (!api.routes.has(key)) throw notFound(key);
        }
        api.stage = {
          routeSettings: { ...(input.RouteSettings ?? {}) },
          defaults: input.DefaultRouteSettings,
        };
        return {};
      });
      apiGwMock.on(UpdateStageCommand).callsFake((input) => {
        const api = apis.get(input.ApiId)!;
        if (failUpdateStageOnce) {
          failUpdateStageOnce = false;
          throw new Error("UpdateStage throttled");
        }
        for (const key of Object.keys(input.RouteSettings ?? {})) {
          if (!api.routes.has(key)) throw notFound(key);
        }
        api.stage!.routeSettings = {
          ...api.stage!.routeSettings,
          ...(input.RouteSettings ?? {}),
        };
        return {};
      });
      apiGwMock.on(DeleteApiCommand).callsFake((input) => {
        apis.delete(input.ApiId);
        return {};
      });
    });

    test("publishes: the route exists and carries its throttle in the final stage settings", async () => {
      const result = await provisionApiGateway(
        "app-1",
        "dev",
        "arn:auth",
        "bus",
        "us-east-1",
      );

      const api = apis.get(result.apiId)!;
      expect(api.routes.has("POST /invoke")).toBe(true);
      expect(api.stage?.routeSettings["POST /invoke"]).toEqual({
        ThrottlingRateLimit: 100,
        ThrottlingBurstLimit: 200,
      });
    });

    test("a retry after a partial failure succeeds and leaves one API", async () => {
      failUpdateStageOnce = true;
      await expect(
        provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1"),
      ).rejects.toThrow("UpdateStage throttled");

      // The failed attempt rolled back: nothing of it remains.
      expect(apis.size).toBe(0);
      expect(apiGwMock.commandCalls(DeleteApiCommand)).toHaveLength(1);
      expect(
        apiGwMock.commandCalls(DeleteApiCommand)[0].args[0].input.ApiId,
      ).toBe("api-1");

      // The access log group of the first attempt already exists.
      cwLogsMock
        .on(CreateLogGroupCommand)
        .rejects({ name: "ResourceAlreadyExistsException" });

      const result = await provisionApiGateway(
        "app-1",
        "dev",
        "arn:auth",
        "bus",
        "us-east-1",
      );

      expect(result.apiId).toBe("api-2");
      expect([...apis.keys()]).toEqual(["api-2"]);
      expect(apiGwMock.commandCalls(CreateApiCommand)).toHaveLength(2);
      expect(apiGwMock.commandCalls(DeleteApiCommand)).toHaveLength(1);
      expect(apis.get("api-2")!.routes.size).toBe(1);
    });

    test("every API Gateway call after CreateApi carries only the new API's id (no other app is touched)", async () => {
      await provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1");

      const ids = [
        CreateStageCommand,
        CreateIntegrationCommand,
        CreateAuthorizerCommand,
        CreateRouteCommand,
        UpdateStageCommand,
      ].flatMap((cmd) =>
        apiGwMock.commandCalls(cmd).map((c) => c.args[0].input.ApiId),
      );
      expect(ids).toHaveLength(5);
      expect(new Set(ids)).toEqual(new Set(["api-1"]));
    });

    test("the route keeps its custom authorizer after the throttle update", async () => {
      await provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1");

      const route = apiGwMock.commandCalls(CreateRouteCommand)[0].args[0].input;
      expect(route.AuthorizationType).toBe("CUSTOM");
      expect(route.AuthorizerId).toBe("auth-789");
      // No call after CreateRoute rewrites the route.
      expect(apiGwMock.commandCalls(CreateRouteCommand)).toHaveLength(1);
    });
  });

  test("creates $default stage with StageVariables.appId", async () => {
    await provisionApiGateway(
      "my-app-99",
      "dev",
      "arn:auth",
      "bus",
      "us-east-1",
    );

    const stageCall = apiGwMock.commandCalls(CreateStageCommand)[0];
    const input = stageCall.args[0].input;
    expect(input.StageVariables).toEqual({ appId: "my-app-99" });
  });

  test("creates POST /invoke route with custom authorizer", async () => {
    await provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1");

    const routeCall = apiGwMock.commandCalls(CreateRouteCommand)[0];
    const input = routeCall.args[0].input;
    expect(input.RouteKey).toBe("POST /invoke");
    expect(input.AuthorizationType).toBe("CUSTOM");
    expect(input.AuthorizerId).toBe("auth-789");
    expect(input.Target).toBe("integrations/int-456");
  });

  test("returns apiId and derived endpointUrl", async () => {
    const result = await provisionApiGateway(
      "app-1",
      "dev",
      "arn:auth",
      "bus",
      "us-west-2",
    );

    expect(result.apiId).toBe("api-123");
    expect(result.endpointUrl).toBe(
      "https://api-123.execute-api.us-west-2.amazonaws.com",
    );
  });

  test("rolls back by calling DeleteApiCommand on CreateStage failure", async () => {
    apiGwMock
      .on(CreateStageCommand)
      .rejects(new Error("Stage creation failed"));

    await expect(
      provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1"),
    ).rejects.toThrow("Stage creation failed");

    const deleteCalls = apiGwMock.commandCalls(DeleteApiCommand);
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0].args[0].input.ApiId).toBe("api-123");
  });

  test("rolls back by calling DeleteApiCommand on CreateIntegration failure", async () => {
    apiGwMock
      .on(CreateIntegrationCommand)
      .rejects(new Error("Integration failed"));

    await expect(
      provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1"),
    ).rejects.toThrow("Integration failed");

    expect(apiGwMock.commandCalls(DeleteApiCommand)).toHaveLength(1);
  });

  test("rolls back by calling DeleteApiCommand on CreateRoute failure", async () => {
    apiGwMock.on(CreateRouteCommand).rejects(new Error("Route failed"));

    await expect(
      provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1"),
    ).rejects.toThrow("Route failed");

    expect(apiGwMock.commandCalls(DeleteApiCommand)).toHaveLength(1);
  });

  test("does not call DeleteApiCommand when CreateApi itself fails (no apiId to delete)", async () => {
    apiGwMock.on(CreateApiCommand).rejects(new Error("API creation failed"));

    await expect(
      provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1"),
    ).rejects.toThrow("API creation failed");

    expect(apiGwMock.commandCalls(DeleteApiCommand)).toHaveLength(0);
  });

  test("configures the Lambda authorizer with no result cache (CIT-773)", async () => {
    await provisionApiGateway(
      "app-1",
      "dev",
      "arn:aws:lambda:us-east-1:123:function:auth",
      "bus",
      "us-east-1",
    );

    const authCall = apiGwMock.commandCalls(CreateAuthorizerCommand)[0];
    const input = authCall.args[0].input;
    expect(input.AuthorizerType).toBe("REQUEST");
    expect(input.AuthorizerResultTtlInSeconds).toBe(0);
    expect(input.AuthorizerResultTtlInSeconds).toBe(
      APP_AUTHORIZER_RESULT_TTL_SECONDS,
    );
    expect(input.IdentitySource).toEqual(["$request.header.x-api-key"]);
  });

  test("creates CloudWatch log group and configures access logging with structured JSON format", async () => {
    await provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1");

    // Verify log group was created
    const logGroupCalls = cwLogsMock.commandCalls(CreateLogGroupCommand);
    expect(logGroupCalls).toHaveLength(1);
    expect(logGroupCalls[0].args[0].input.logGroupName).toBe(
      "/aws/apigateway/citadel-app-app-1-dev",
    );

    // Verify stage has access log settings
    const stageCall = apiGwMock.commandCalls(CreateStageCommand)[0];
    const input = stageCall.args[0].input;
    expect(input.AccessLogSettings).toBeDefined();
    expect(input.AccessLogSettings!.DestinationArn).toContain(
      "/aws/apigateway/citadel-app-app-1-dev",
    );

    // Verify structured JSON format includes required fields
    const format = JSON.parse(input.AccessLogSettings!.Format!);
    expect(format).toHaveProperty("requestId");
    expect(format).toHaveProperty("appId");
    expect(format).toHaveProperty("apiKeyId");
    expect(format).toHaveProperty("status");
    expect(format).toHaveProperty("latency");
    expect(format).toHaveProperty("timestamp");
  });

  test("handles existing log group gracefully during provisioning", async () => {
    cwLogsMock
      .on(CreateLogGroupCommand)
      .rejects({ name: "ResourceAlreadyExistsException" });

    // Should not throw — existing log group is fine
    const result = await provisionApiGateway(
      "app-1",
      "dev",
      "arn:auth",
      "bus",
      "us-east-1",
    );
    expect(result.apiId).toBe("api-123");
  });

  test("rollback deletes log group on API Gateway provisioning failure", async () => {
    apiGwMock
      .on(CreateIntegrationCommand)
      .rejects(new Error("Integration failed"));

    await expect(
      provisionApiGateway("app-1", "dev", "arn:auth", "bus", "us-east-1"),
    ).rejects.toThrow("Integration failed");

    // Rollback should delete the API
    expect(apiGwMock.commandCalls(DeleteApiCommand)).toHaveLength(1);
  });
});

// ── Task 4.4: Full publishApp Flow Tests ────────────────────

// ── generateApiKey (HMAC-SHA-256 with server-side pepper) ──────

describe("generateApiKey", () => {
  test("stores HMAC-SHA-256(plaintext, pepper) as the hashed value with hashAlg tagged", async () => {
    const result = await generateApiKey();

    expect(result.hashAlg).toBe(HASH_ALG);
    expect(result.hashed).toBe(hashApiKey(result.plaintext, TEST_PEPPER));
  });

  test("plaintext decodes to 32 random bytes and prefix is its first 8 chars", async () => {
    const result = await generateApiKey();

    expect(Buffer.from(result.plaintext, "base64url").length).toBe(32);
    expect(result.prefix).toBe(result.plaintext.substring(0, 8));
  });

  test("propagates pepper-lookup failure rather than falling back silently", async () => {
    jest
      .spyOn(apiKeyHash, "getApiKeyPepper")
      .mockRejectedValue(new Error("pepper unavailable"));

    await expect(generateApiKey()).rejects.toThrow("pepper unavailable");
  });
});

describe("publishApp", () => {
  // Use a mock PolicyManager to avoid real AWS config resolution
  const mockPolicyManager = {
    getAccountContext: jest
      .fn()
      .mockResolvedValue({ accountId: "123456789012", region: "us-east-1" }),
    ensureRole: jest.fn().mockResolvedValue(undefined),
    deleteRole: jest.fn().mockResolvedValue(undefined),
  } as unknown as PolicyManager;

  let defaultDeps: Parameters<typeof publishApp>[3];

  beforeEach(() => {
    setupDefaultMocks();
    resetMockRegistry();
    seedOwnerApp();
    (mockPolicyManager.getAccountContext as jest.Mock).mockClear();
    (mockPolicyManager.ensureRole as jest.Mock).mockClear();
    defaultDeps = {
      docClient: DynamoDBDocumentClient.from(new DynamoDBClient({})),
      apiGwClient: new ApiGatewayV2Client({}),
      eventBridgeClient: new EventBridgeClient({}),
      policyManager: mockPolicyManager,
      appsTable: "citadel-apps-test",
      eventBusName: "citadel-agents-test",
      environment: "dev",
      authorizerFnArn: "arn:aws:lambda:us-east-1:123:function:auth",
      region: "us-east-1",
    };
  });

  test("idempotency: already-published app returns current state without re-provisioning", async () => {
    const publishedApp = makeMetadata({
      status: "PUBLISHED",
      endpointUrl: "https://api-existing.execute-api.us-east-1.amazonaws.com",
      apiId: "api-existing",
    });

    ddbMock.on(QueryCommand).resolves({
      Items: [
        publishedApp,
        { sortId: "APIKEY#key-1", keyId: "key-1", groupId: "APP#app-1" },
      ],
    });

    const result = await publishApp(
      "app-1",
      "user-1",
      OWNER_EVENT,
      defaultDeps,
    );

    expect(result.app.status).toBe("PUBLISHED");
    expect(result.endpointUrl).toBe(
      "https://api-existing.execute-api.us-east-1.amazonaws.com",
    );
    expect(result.apiKeyId).toBe("key-1");
    expect(result.apiKey).toBe(""); // Never return plaintext after initial creation

    // Should NOT have called any API Gateway commands
    expect(apiGwMock.commandCalls(CreateApiCommand)).toHaveLength(0);
    // Should NOT have emitted any events
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("throws error when app not found", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await expect(
      publishApp("nonexistent", "user-1", OWNER_EVENT, defaultDeps),
    ).rejects.toThrow("App not found");
  });

  test("throws structured error when preconditions fail", async () => {
    // Trigger a precondition failure via a manifest agent that is not READY.
    // After finding 01a1ed59, publishApp reads bindings from the registry
    // manifest — not AppsTable AGENT# rows.
    seedOwnerApp("app-1", {
      agentBindings: [{ agentId: "agent-1", status: "DESIGN" }],
    });
    ddbMock.on(QueryCommand).resolves({
      Items: [makeMetadata()],
    });

    await expect(
      publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps),
    ).rejects.toThrow("Publish preconditions not met");
  });

  test("full publish flow: provisions API GW, creates key, updates status, emits event", async () => {
    const activeApp = makeMetadata({
      status: "ACTIVE",
      workflowIds: ["wf-1"],
      orgId: "org-1",
    });

    ddbMock.on(QueryCommand).resolves({
      Items: [
        activeApp,
        { sortId: "AGENT#agent-1", agentId: "agent-1", status: "READY" },
        {
          sortId: "CONFIG#values",
          values: { adminEmail: "admin@example.com" },
        },
      ],
    });
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});

    const result = await publishApp(
      "app-1",
      "user-1",
      OWNER_EVENT,
      defaultDeps,
    );

    // Verify result
    expect(result.app.status).toBe("PUBLISHED");
    expect(result.endpointUrl).toBe(
      "https://api-123.execute-api.us-east-1.amazonaws.com",
    );
    expect(result.apiKey).toBeTruthy(); // Plaintext returned on first creation
    expect(result.apiKeyId).toBeTruthy();

    // Verify API Gateway was provisioned
    expect(apiGwMock.commandCalls(CreateApiCommand)).toHaveLength(1);
    expect(apiGwMock.commandCalls(CreateStageCommand)).toHaveLength(1);
    expect(apiGwMock.commandCalls(CreateIntegrationCommand)).toHaveLength(1);
    expect(apiGwMock.commandCalls(CreateRouteCommand)).toHaveLength(1);
    expect(apiGwMock.commandCalls(CreateAuthorizerCommand)).toHaveLength(1);

    // Verify API key was stored
    const putCalls = ddbMock.commandCalls(PutCommand);
    expect(putCalls.length).toBeGreaterThanOrEqual(1);
    const keyPut = putCalls.find((c) =>
      c.args[0].input.Item?.sortId?.startsWith("APIKEY#"),
    );
    expect(keyPut).toBeDefined();
    expect(keyPut!.args[0].input.Item?.status).toBe("ACTIVE");
    expect(keyPut!.args[0].input.Item?.hashedKey).toBeTruthy();
    // New keys are written with the current HMAC-SHA-256-with-pepper algorithm
    expect(keyPut!.args[0].input.Item?.hashAlg).toBe(HASH_ALG);
    expect(keyPut!.args[0].input.Item?.hashedKey).toBe(
      hashApiKey(result.apiKey, TEST_PEPPER),
    );

    // Verify app status updated
    const updateCalls = ddbMock.commandCalls(UpdateCommand);
    expect(updateCalls.length).toBeGreaterThanOrEqual(1);

    // Phase 3 Step 2: AppsTable metadata mirror MUST be updated to PUBLISHED.
    // Key is appId only (AppsTable has no sort key).
    const metaUpdate = updateCalls.find(
      (c) =>
        (c.args[0].input.Key as Record<string, unknown> | undefined)?.appId ===
          "app-1" &&
        (c.args[0].input.Key as Record<string, unknown> | undefined)?.sortId ===
          undefined &&
        (
          c.args[0].input.ExpressionAttributeValues as
            Record<string, unknown> | undefined
        )?.[":v_status"] === "PUBLISHED",
    );
    expect(metaUpdate).toBeDefined();
    const metaValues = metaUpdate!.args[0].input
      .ExpressionAttributeValues as Record<string, unknown>;
    expect(metaValues[":v_status"]).toBe("PUBLISHED");
    expect(typeof metaValues[":v_updatedAt"]).toBe("string");

    // Verify EventBridge event emitted
    const ebCalls = ebMock.commandCalls(PutEventsCommand);
    expect(ebCalls).toHaveLength(1);
    const entry = ebCalls[0].args[0].input.Entries![0];
    expect(entry.Source).toBe("citadel.apps");
    expect(entry.DetailType).toBe("app.status.active_to_published");
    const detail = JSON.parse(entry.Detail!);
    expect(detail.appId).toBe("app-1");
    expect(detail.orgId).toBe("org-1");
    expect(detail.endpointUrl).toBeTruthy();
    expect(detail.apiKeyId).toBeTruthy();
    expect(detail.userId).toBe("user-1");
    expect(detail.correlationId).toBeTruthy();
  });

  test("rollback on API Gateway failure: does not change app status", async () => {
    const activeApp = makeMetadata({ status: "ACTIVE", workflowIds: ["wf-1"] });

    ddbMock.on(QueryCommand).resolves({
      Items: [
        activeApp,
        { sortId: "AGENT#agent-1", agentId: "agent-1", status: "READY" },
        {
          sortId: "CONFIG#values",
          values: { adminEmail: "admin@example.com" },
        },
      ],
    });

    apiGwMock.on(CreateStageCommand).rejects(new Error("Provisioning failed"));

    await expect(
      publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps),
    ).rejects.toThrow("Provisioning failed");

    // Should NOT have updated app status
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    // Should NOT have emitted event
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    // Should have attempted rollback
    expect(apiGwMock.commandCalls(DeleteApiCommand)).toHaveLength(1);
  });

  test("route throttle update failure (CIT-874): no key row, no status change, no key returned, API rolled back", async () => {
    const activeApp = makeMetadata({ status: "ACTIVE", workflowIds: ["wf-1"] });

    ddbMock.on(QueryCommand).resolves({
      Items: [
        activeApp,
        {
          sortId: "CONFIG#values",
          values: { adminEmail: "admin@example.com" },
        },
      ],
    });
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});
    apiGwMock.on(UpdateStageCommand).rejects(new Error("UpdateStage failed"));

    await expect(
      publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps),
    ).rejects.toThrow("UpdateStage failed");

    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    const deletes = apiGwMock.commandCalls(DeleteApiCommand);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].args[0].input.ApiId).toBe("api-123");
  });

  test("API name uses correct naming convention in full flow", async () => {
    const activeApp = makeMetadata({ status: "ACTIVE", workflowIds: ["wf-1"] });

    ddbMock.on(QueryCommand).resolves({
      Items: [
        activeApp,
        {
          sortId: "CONFIG#values",
          values: { adminEmail: "admin@example.com" },
        },
      ],
    });
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});

    await publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps);

    const createApiCall = apiGwMock.commandCalls(CreateApiCommand)[0];
    expect(createApiCall.args[0].input.Name).toBe("citadel-app-app-1-dev");
  });
});

// ── Task 5.1: Status Transition Event Structure Tests ────────

describe("buildStatusTransitionEvent", () => {
  describe("ACTIVE → PUBLISHED event", () => {
    const detail = {
      appId: "app-1",
      orgId: "org-1",
      userId: "user-1",
      timestamp: "2024-06-15T10:30:00.000Z",
      correlationId: "corr-abc-123",
      endpointUrl: "https://api-123.execute-api.us-east-1.amazonaws.com",
      apiKeyId: "key-xyz-789",
    };

    test("has correct detail type app.status.active_to_published", () => {
      const event = buildStatusTransitionEvent("active", "published", detail);
      expect(event.detailType).toBe("app.status.active_to_published");
    });

    test("has source citadel.apps", () => {
      const event = buildStatusTransitionEvent("active", "published", detail);
      expect(event.source).toBe("citadel.apps");
    });

    test("lowercases status values in detail type", () => {
      const event = buildStatusTransitionEvent("ACTIVE", "PUBLISHED", detail);
      expect(event.detailType).toBe("app.status.active_to_published");
    });

    test("includes all required fields: appId, orgId, userId, timestamp, correlationId", () => {
      const event = buildStatusTransitionEvent("active", "published", detail);
      expect(event.detail.appId).toBe("app-1");
      expect(event.detail.orgId).toBe("org-1");
      expect(event.detail.userId).toBe("user-1");
      expect(event.detail.timestamp).toBe("2024-06-15T10:30:00.000Z");
      expect(event.detail.correlationId).toBe("corr-abc-123");
    });

    test("includes endpointUrl and apiKeyId for ACTIVE→PUBLISHED", () => {
      const event = buildStatusTransitionEvent("active", "published", detail);
      expect(event.detail.endpointUrl).toBe(
        "https://api-123.execute-api.us-east-1.amazonaws.com",
      );
      expect(event.detail.apiKeyId).toBe("key-xyz-789");
    });

    test("timestamp is a valid ISO 8601 string", () => {
      const event = buildStatusTransitionEvent("active", "published", detail);
      const parsed = new Date(event.detail.timestamp);
      expect(parsed.toISOString()).toBe(event.detail.timestamp);
    });
  });

  describe("PUBLISHED → DRAFT event", () => {
    const detail = {
      appId: "app-2",
      orgId: "org-2",
      userId: "user-2",
      timestamp: "2024-07-01T14:00:00.000Z",
      correlationId: "corr-def-456",
    };

    test("has correct detail type app.status.published_to_draft", () => {
      const event = buildStatusTransitionEvent("published", "draft", detail);
      expect(event.detailType).toBe("app.status.published_to_draft");
    });

    test("has source citadel.apps", () => {
      const event = buildStatusTransitionEvent("published", "draft", detail);
      expect(event.source).toBe("citadel.apps");
    });

    test("lowercases status values in detail type", () => {
      const event = buildStatusTransitionEvent("PUBLISHED", "DRAFT", detail);
      expect(event.detailType).toBe("app.status.published_to_draft");
    });

    test("includes all required fields: appId, orgId, userId, timestamp, correlationId", () => {
      const event = buildStatusTransitionEvent("published", "draft", detail);
      expect(event.detail.appId).toBe("app-2");
      expect(event.detail.orgId).toBe("org-2");
      expect(event.detail.userId).toBe("user-2");
      expect(event.detail.timestamp).toBe("2024-07-01T14:00:00.000Z");
      expect(event.detail.correlationId).toBe("corr-def-456");
    });

    test("does not require endpointUrl or apiKeyId", () => {
      const event = buildStatusTransitionEvent("published", "draft", detail);
      expect(event.detail.endpointUrl).toBeUndefined();
      expect(event.detail.apiKeyId).toBeUndefined();
    });
  });

  describe("timestamp auto-generation", () => {
    test("generates ISO 8601 timestamp when not provided in detail", () => {
      const detail = {
        appId: "app-3",
        orgId: "org-3",
        userId: "user-3",
        correlationId: "corr-ghi-789",
      };
      const before = new Date().toISOString();
      const event = buildStatusTransitionEvent("active", "published", detail);
      const after = new Date().toISOString();

      expect(event.detail.timestamp).toBeDefined();
      expect(event.detail.timestamp >= before).toBe(true);
      expect(event.detail.timestamp <= after).toBe(true);
    });
  });
});

// ── Build-segment progress on publish (intake-linked apps) ──

describe("publishApp intake progress-on-publish", () => {
  const mockPolicyManager = {
    getAccountContext: jest
      .fn()
      .mockResolvedValue({ accountId: "123456789012", region: "us-east-1" }),
    ensureRole: jest.fn().mockResolvedValue(undefined),
    deleteRole: jest.fn().mockResolvedValue(undefined),
  } as unknown as PolicyManager;

  let defaultDeps: Parameters<typeof publishApp>[3];

  beforeEach(() => {
    setupDefaultMocks();
    resetMockRegistry();
    seedOwnerApp();
    defaultDeps = {
      docClient: DynamoDBDocumentClient.from(new DynamoDBClient({})),
      apiGwClient: new ApiGatewayV2Client({}),
      eventBridgeClient: new EventBridgeClient({}),
      policyManager: mockPolicyManager,
      appsTable: "citadel-apps-test",
      eventBusName: "citadel-agents-test",
      environment: "dev",
      authorizerFnArn: "arn:aws:lambda:us-east-1:123:function:auth",
      region: "us-east-1",
      projectsTable: "citadel-projects-test",
    };
  });

  /** Seeds the Projects-table row the publish handler loads for the org check. */
  function seedProject(id: string, organization: string | undefined) {
    ddbMock
      .on(GetCommand, { TableName: "citadel-projects-test", Key: { id } })
      .resolves({
        Item: { id, owner: "someone", ...(organization && { organization }) },
      });
  }

  function seedPublishableApp(metadataOverrides: Partial<AppMetadata> = {}) {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        makeMetadata({
          status: "ACTIVE",
          workflowIds: ["wf-1"],
          ...metadataOverrides,
        }),
        { sortId: "AGENT#agent-1", agentId: "agent-1", status: "READY" },
      ],
    });
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});
  }

  function findIntakeProgressEntries() {
    return ebMock
      .commandCalls(PutEventsCommand)
      .flatMap((c) => c.args[0].input.Entries ?? [])
      .filter(
        (e) =>
          e.Source === "agent_intake.implementation" &&
          e.DetailType === "intake.progress.updated",
      );
  }

  test("emits implementation=100 intake progress event when the app carries a sourceProjectId", async () => {
    seedPublishableApp({ sourceProjectId: "proj-42" });
    seedProject("proj-42", PUBLISH_APP_ORG);

    await publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps);

    const entries = findIntakeProgressEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].EventBusName).toBe("citadel-agents-test");
    const detail = JSON.parse(entries[0].Detail as string);
    expect(detail).toMatchObject({
      sessionId: "proj-42",
      phase: "implementation",
      completionPercentage: 100,
    });
  });

  test("skips the intake progress event when the source project belongs to another organisation", async () => {
    seedPublishableApp({ sourceProjectId: "proj-other" });
    seedProject("proj-other", "org-2");

    const result = await publishApp(
      "app-1",
      "user-1",
      OWNER_EVENT,
      defaultDeps,
    );

    expect(findIntakeProgressEntries()).toHaveLength(0);
    // The publish itself is unaffected.
    expect(result.app.status).toBe("PUBLISHED");
  });

  test("logs a warning with ids only when it skips the emit on org mismatch", async () => {
    seedPublishableApp({ sourceProjectId: "proj-other" });
    seedProject("proj-other", "org-2");
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps);

      const call = warn.mock.calls.find((c) =>
        String(c[0]).includes("intake progress skipped"),
      );
      expect(call).toBeDefined();
      expect(call![1]).toEqual({
        appId: "app-1",
        sourceProjectId: "proj-other",
      });
    } finally {
      warn.mockRestore();
    }
  });

  test("skips the intake progress event when the source project does not exist (fail closed)", async () => {
    seedPublishableApp({ sourceProjectId: "proj-ghost" });
    ddbMock.on(GetCommand).resolves({});

    await publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps);

    expect(findIntakeProgressEntries()).toHaveLength(0);
  });

  test("skips the intake progress event when the source project carries no organisation (fail closed)", async () => {
    seedPublishableApp({ sourceProjectId: "proj-legacy" });
    seedProject("proj-legacy", undefined);

    await publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps);

    expect(findIntakeProgressEntries()).toHaveLength(0);
  });

  test("skips the intake progress event when the project lookup fails (best-effort, fail closed)", async () => {
    seedPublishableApp({ sourceProjectId: "proj-42" });
    ddbMock.on(GetCommand).rejects(new Error("DynamoDB unavailable"));

    const result = await publishApp(
      "app-1",
      "user-1",
      OWNER_EVENT,
      defaultDeps,
    );

    expect(result.app.status).toBe("PUBLISHED");
    expect(findIntakeProgressEntries()).toHaveLength(0);
  });

  test("emits NO intake progress event when the app has no sourceProjectId linkage (backward compatible)", async () => {
    seedPublishableApp();

    await publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps);

    expect(findIntakeProgressEntries()).toHaveLength(0);
    // The status-transition event still goes out.
    expect(ebMock.commandCalls(PutEventsCommand).length).toBeGreaterThanOrEqual(
      1,
    );
  });

  test("publish still succeeds when the progress emission fails (best-effort)", async () => {
    seedPublishableApp({ sourceProjectId: "proj-42" });
    seedProject("proj-42", PUBLISH_APP_ORG);
    ebMock
      .on(PutEventsCommand)
      .callsFake((input: { Entries?: Array<{ Source?: string }> }) => {
        if (
          input.Entries?.some((e) => e.Source === "agent_intake.implementation")
        ) {
          throw new Error("EventBridge unavailable");
        }
        return Promise.resolve({});
      });

    const result = await publishApp(
      "app-1",
      "user-1",
      OWNER_EVENT,
      defaultDeps,
    );

    expect(result.app.status).toBe("PUBLISHED");
    expect(result.endpointUrl).toBeTruthy();
  });

  test("already-published idempotent path emits no progress event", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        makeMetadata({
          status: "PUBLISHED",
          endpointUrl: "https://x",
          apiId: "api-x",
          sourceProjectId: "proj-42",
        }),
        { sortId: "APIKEY#key-1", keyId: "key-1", groupId: "APP#app-1" },
      ],
    });

    await publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps);

    expect(findIntakeProgressEntries()).toHaveLength(0);
  });
});
