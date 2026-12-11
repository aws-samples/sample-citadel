/**
 * CIT-760 sibling check: the tool record the smoke-echo seeder writes reads
 * back through the REAL RegistryService, over a fake registry client that
 * stores what was written (fixtures/fake-registry-client.ts). The seeder
 * itself runs unmodified; only its CloudFormation response call is stubbed.
 */
import type { CloudFormationCustomResourceEvent, Context } from "aws-lambda";
import { AgentRegistryControlClient } from "@aws-sdk/client-agent-registry-control";
import { mockClient } from "aws-sdk-client-mock";
import {
  RegistryService,
  TypeMismatchError,
} from "../../services/registry-service";
import { resolveKind } from "../../utils/citadel-kind";
import {
  handler,
  TOOL_ID,
  _resetSeedSmokeEchoTool,
} from "../seed-smoke-echo-tool/index";
import {
  installFakeRegistry,
  FakeRegistry,
} from "./fixtures/fake-registry-client";

// Stub the CFN response call; keep https.Agent for the SDK's own handlers.
jest.mock("https", () => ({
  ...jest.requireActual("https"),
  request: jest.fn((_opts: unknown, cb: () => void) => ({
    on: jest.fn(),
    write: jest.fn(),
    end: jest.fn(() => cb()),
  })),
}));

const registryStub = mockClient(AgentRegistryControlClient);

const ECHO_FUNCTION_ARN =
  "arn:aws:lambda:us-east-1:123456789012:function:citadel-smoke-echo-dev";
const event = {
  RequestType: "Create",
  ServiceToken: "arn:aws:lambda:us-east-1:123456789012:function:test",
  ResponseURL: "https://cfn-response.example.com",
  StackId: "arn:aws:cloudformation:us-east-1:123456789012:stack/test/guid",
  RequestId: "test-request-id",
  ResourceType: "Custom::SeedSmokeEchoTool",
  LogicalResourceId: "SeedSmokeEchoToolResource",
  ResourceProperties: {
    ServiceToken: "arn:aws:lambda:us-east-1:123456789012:function:test",
  },
  PhysicalResourceId: TOOL_ID,
} as unknown as CloudFormationCustomResourceEvent;
const context = {
  logStreamName: "test-log-stream",
  getRemainingTimeInMillis: () => 180_000,
} as unknown as Context;

const originalEnv = process.env;
let fake: FakeRegistry;
let service: RegistryService;

beforeEach(() => {
  process.env = {
    ...originalEnv,
    ENVIRONMENT: "dev",
    SMOKE_FIXTURES_ENABLED: "true",
    SMOKE_ECHO_FUNCTION_ARN: ECHO_FUNCTION_ARN,
    REGISTRY_ID: "test-registry-id",
    AWS_REGION: "us-east-1",
  };
  _resetSeedSmokeEchoTool();
  registryStub.reset();
  fake = installFakeRegistry(registryStub);
  service = new RegistryService({
    registryId: "test-registry-id",
    region: "us-east-1",
  });
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.env = originalEnv;
  jest.restoreAllMocks();
});

describe("smoke-echo seeder read-back (CIT-760 sibling check)", () => {
  it("creates a record that getResource returns as a tool", async () => {
    await handler(event, context, () => undefined);

    expect(fake.records.size).toBe(1);
    const [recordId] = [...fake.records.keys()];
    const record = await service.getResource("tool", recordId);
    expect(record).not.toBeNull();
    expect(resolveKind(record)).toBe("tool");
  });

  it("does not let the record be read as an agent", async () => {
    await handler(event, context, () => undefined);

    const [recordId] = [...fake.records.keys()];
    await expect(service.getResource("agent", recordId)).rejects.toBeInstanceOf(
      TypeMismatchError,
    );
  });
});
