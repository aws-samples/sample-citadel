/**
 * CIT-760 sibling check: the record importAgent writes reads back through the
 * REAL RegistryService, over a fake registry client that stores what was
 * written (fixtures/fake-registry-client.ts). The collaborators that reach AWS
 * (events, ADR, secrets, authority grant, flag reader, discovery) are mocked as
 * in agent-import-resolver-replace-gateway.test.ts; the registry is not.
 */
const mockExtractOrgFromEvent = jest.fn();
const mockIsAdminFromEvent = jest.fn(() => false);
const mockHasRoleFromEvent = jest.fn(() => false);
// CIT-218: no IAM or STS call from a suite that is not about the invoke role.
jest.mock("../../utils/import-invoke-role", () =>
  jest
    .requireActual("./fixtures/import-invoke-role-mock")
    .importInvokeRoleMockFactory(),
);
jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: (...args: unknown[]) => mockExtractOrgFromEvent(...args),
  isAdminFromEvent: (...args: unknown[]) => mockIsAdminFromEvent(...args),
  hasRoleFromEvent: (...args: unknown[]) => mockHasRoleFromEvent(...args),
}));

jest.mock("../../utils/events", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/events"),
  publishEvent: jest.fn(),
}));
jest.mock("../registry-agent-authority-lifecycle", () => ({
  __esModule: true,
  grantFabricatorAuthority: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../utils/governance-flag", () => ({
  __esModule: true,
  getGovernanceEnforce: jest.fn().mockResolvedValue("permissive"),
  resolveEnforcementModeForOrgName: jest.fn().mockResolvedValue("permissive"),
}));
jest.mock("../adr-resolver", () => ({
  __esModule: true,
  createADR: jest.fn().mockResolvedValue({ adrId: "adr-import-1" }),
}));
jest.mock("../../utils/credential-manager", () => ({
  __esModule: true,
  storeAgentInvocationSecret: jest.fn(),
}));
jest.mock("../../utils/external-id", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/external-id"),
  resolveOrgExternalId: jest.fn().mockResolvedValue("ORG-MINTED-ID"),
  resolveHopExternalId: jest.fn().mockResolvedValue("ORG-MINTED-ID"),
}));
jest.mock("../../adapters/agent-source/registry-factory", () => ({
  __esModule: true,
  buildDefaultAgentSourceRegistry: jest.fn(() => ({ resolve: jest.fn() })),
}));

import { AgentRegistryControlClient } from "@aws-sdk/client-agent-registry-control";
import { mockClient } from "aws-sdk-client-mock";
import {
  RegistryService,
  TypeMismatchError,
} from "../../services/registry-service";
import { resolveKind } from "../../utils/citadel-kind";
import { importAgent, _resetRegistryService } from "../agent-import-resolver";
import {
  installFakeRegistry,
  FakeRegistry,
} from "./fixtures/fake-registry-client";

const registryStub = mockClient(AgentRegistryControlClient);

const ORG = "test-org-a";
const SOURCE_ARN =
  "arn:aws:bedrock-agentcore:us-east-1:111122223333:runtime/pay";
const event = {
  identity: { claims: { "custom:organization": ORG }, sub: "user-1" },
};

function validInput(): Record<string, unknown> {
  return {
    name: "PaymentsAgent",
    manifest: { name: "PaymentsAgent", description: "d", version: "1.0.0" },
    invocation: {
      protocol: "AGENTCORE_RUNTIME",
      target: SOURCE_ARN,
      auth: { mode: "SIGV4" },
      mode: "sync",
    },
    origin: {
      sourceArn: SOURCE_ARN,
      substrate: "agentcore_runtime",
      discoveredAt: "2026-06-26T00:00:00.000Z",
      ownership: "external",
    },
    categories: ["payments"],
  };
}

let fake: FakeRegistry;
let service: RegistryService;

beforeEach(() => {
  process.env.REGISTRY_ENABLED = "true";
  process.env.REGISTRY_ID = "test-registry";
  process.env.AWS_REGION = "us-east-1";
  process.env.ACCOUNT_ID = "111122223333";
  _resetRegistryService();
  registryStub.reset();
  fake = installFakeRegistry(registryStub);
  service = new RegistryService({
    registryId: "test-registry",
    region: "us-east-1",
  });
  mockExtractOrgFromEvent.mockResolvedValue(ORG);
  mockIsAdminFromEvent.mockReturnValue(true);
  mockHasRoleFromEvent.mockReturnValue(false);
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("importAgent read-back (CIT-760 sibling check)", () => {
  it("creates a record that getResource returns as an agent", async () => {
    const result = (await importAgent(validInput(), event)) as {
      agentId: string;
    };

    const record = await service.getResource("agent", result.agentId);
    expect(record).not.toBeNull();
    expect(resolveKind(record)).toBe("agent");
  });

  it("writes the agent stamp and a manifest", async () => {
    const result = (await importAgent(validInput(), event)) as {
      agentId: string;
    };

    const descriptor = fake.descriptor(result.agentId);
    expect(descriptor.citadelKind).toBe("agent");
    expect(descriptor).toHaveProperty("manifest");
  });

  it("reads an imported agent as an agent even when its manifest holds an app-only key", async () => {
    // The imported manifest comes from the foreign agent. An `access` key in it
    // is an app marker to the shape inference; the server stamp decides.
    const input = validInput();
    input.manifest = {
      name: "PaymentsAgent",
      description: "d",
      version: "1.0.0",
      access: {},
    };

    const result = (await importAgent(input, event)) as { agentId: string };

    const record = await service.getResource("agent", result.agentId);
    expect(resolveKind(record)).toBe("agent");
  });

  it("does not let the record be read as a tool", async () => {
    const result = (await importAgent(validInput(), event)) as {
      agentId: string;
    };

    await expect(
      service.getResource("tool", result.agentId),
    ).rejects.toBeInstanceOf(TypeMismatchError);
  });
});
