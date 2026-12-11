/**
 * CIT-760 sibling check: the record createApp writes reads back through the
 * REAL RegistryService, over a fake registry client that stores what was
 * written (fixtures/fake-registry-client.ts).
 */
// Env vars MUST be set BEFORE the resolver imports (module-load capture).
process.env.REGISTRY_ID = "test-registry";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.PROJECTS_TABLE = "citadel-projects-test";
process.env.CONVERSATIONS_TABLE = "citadel-conversations-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-west-2_testpool";
process.env.AWS_REGION = "us-east-1";
delete process.env.AUTHORITY_UNITS_TABLE;

import { AgentRegistryControlClient } from "@aws-sdk/client-agent-registry-control";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  RegistryService,
  TypeMismatchError,
} from "../../services/registry-service";
import { resolveKind } from "../../utils/citadel-kind";
import { createApp } from "../registry-agent-record-resolver";
import {
  installFakeRegistry,
  FakeRegistry,
} from "./fixtures/fake-registry-client";

jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
}));

const registryStub = mockClient(AgentRegistryControlClient);
const ddbStub = mockClient(DynamoDBDocumentClient);
const ebStub = mockClient(EventBridgeClient);

let fake: FakeRegistry;
let service: RegistryService;

beforeEach(() => {
  registryStub.reset();
  ddbStub.reset();
  ebStub.reset();
  ddbStub.onAnyCommand().resolves({});
  fake = installFakeRegistry(registryStub);
  service = new RegistryService({
    registryId: "test-registry",
    region: "us-east-1",
  });
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("createApp read-back (CIT-760 sibling check)", () => {
  it("creates a record that getResource returns as an app", async () => {
    const result = (await createApp(
      { orgId: "org-1", name: "Fixture App", description: "d" },
      "user-123",
    )) as { appId: string };

    const record = await service.getResource("agent", result.appId);
    expect(record).not.toBeNull();
    expect(resolveKind(record)).toBe("app");
  });

  it("writes the app stamp and a manifest", async () => {
    const result = (await createApp(
      { orgId: "org-1", name: "Fixture App", description: "d" },
      "user-123",
    )) as { appId: string };

    const descriptor = fake.descriptor(result.appId);
    expect(descriptor.citadelKind).toBe("app");
    expect(descriptor).toHaveProperty("manifest");
  });

  it("does not let the record be read as a tool", async () => {
    const result = (await createApp(
      { orgId: "org-1", name: "Fixture App", description: "d" },
      "user-123",
    )) as { appId: string };

    await expect(
      service.getResource("tool", result.appId),
    ).rejects.toBeInstanceOf(TypeMismatchError);
  });
});
