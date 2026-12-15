/**
 * CIT-760: a record the agent-config and tool-config resolvers write must read
 * back through the REAL RegistryService.
 *
 * createAgentConfigRegistry writes a descriptor with `citadelKind: "agent"` and
 * no `manifest`. RegistryService.getResource used to decide the kind from the
 * shape alone (a missing manifest means a tool), so the read-back inside
 * createResource threw `TypeMismatchError: ... is not an agent (no manifest)`
 * on every call and left the record in the registry. The suites that cover the
 * resolver mock RegistryService, so none of them saw it.
 *
 * Here the resolver runs over the real RegistryService and a fake registry
 * client that stores what was written (fixtures/fake-registry-client.ts).
 */
process.env.REGISTRY_ENABLED = "true";
process.env.REGISTRY_ID = "test-registry";
process.env.AWS_REGION = "us-east-1";
process.env.AGENT_CONFIG_TABLE = "test-agents";
process.env.TOOLS_CONFIG_TABLE = "test-tools";

import { AgentRegistryControlClient } from "@aws-sdk/client-agent-registry-control";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  RegistryService,
  TypeMismatchError,
} from "../../services/registry-service";
import { resolveKind } from "../../utils/citadel-kind";
import {
  createAgentConfigRegistry,
  deleteAgentConfigRegistry,
  _resetRegistryService as resetAgentRegistry,
} from "../agent-config-resolver";
import {
  createToolConfigRegistry,
  updateToolConfigRegistry,
  _resetRegistryService as resetToolRegistry,
} from "../tool-config-resolver";
import {
  installFakeRegistry,
  FakeRegistry,
} from "./fixtures/fake-registry-client";

// The delete path writes an audit row and checks references before it deletes.
// Neither is under test here, so both are stubbed to the permissive case.
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  recordDeleteAudit: jest.fn().mockResolvedValue("finding-1"),
}));
jest.mock("../../utils/agent-referrers", () => ({
  ...jest.requireActual("../../utils/agent-referrers"),
  findAgentReferrers: jest.fn().mockResolvedValue([]),
}));

const registryStub = mockClient(AgentRegistryControlClient);
const ddbStub = mockClient(DynamoDBDocumentClient);

const ORG = "test-org-a";
const architectEvent = {
  identity: {
    sub: "user-architect",
    claims: {
      "custom:organization": ORG,
      "cognito:groups": ["architect"],
    },
  },
};

const AGENT_CONFIG = JSON.stringify({
  name: "smoke-release-fixture-agent",
  description: "fixture",
});
const TOOL_CONFIG = JSON.stringify({
  name: "fixture-tool",
  description: "fixture tool",
});

let fake: FakeRegistry;
let service: RegistryService;

beforeEach(() => {
  registryStub.reset();
  ddbStub.reset();
  ddbStub.onAnyCommand().resolves({});
  fake = installFakeRegistry(registryStub);
  resetAgentRegistry();
  resetToolRegistry();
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

describe("createAgentConfigRegistry read-back (CIT-760)", () => {
  it("creates a record that getResource returns as an agent", async () => {
    const created = await createAgentConfigRegistry(
      { agentId: "hint", config: AGENT_CONFIG },
      architectEvent,
    );

    const record = await service.getResource("agent", created.agentId);
    expect(record).not.toBeNull();
    expect(resolveKind(record)).toBe("agent");
  });

  it("writes a descriptor with the server stamp and no manifest", async () => {
    const created = await createAgentConfigRegistry(
      { agentId: "hint", config: AGENT_CONFIG },
      architectEvent,
    );

    const descriptor = fake.descriptor(created.agentId);
    expect(descriptor.citadelKind).toBe("agent");
    expect(descriptor).not.toHaveProperty("manifest");
  });

  it("lists the new record among the agents and not among the tools", async () => {
    const created = await createAgentConfigRegistry(
      { agentId: "hint", config: AGENT_CONFIG },
      architectEvent,
    );

    const agents = await service.listResources("agent");
    const tools = await service.listResources("tool");
    expect(agents.map((r) => r.recordId)).toContain(created.agentId);
    expect(tools.map((r) => r.recordId)).not.toContain(created.agentId);
  });

  it("does not let the record be read as a tool", async () => {
    const created = await createAgentConfigRegistry(
      { agentId: "hint", config: AGENT_CONFIG },
      architectEvent,
    );

    await expect(
      service.getResource("tool", created.agentId),
    ).rejects.toBeInstanceOf(TypeMismatchError);
  });

  it("creates and activates a record (submit-for-approval path)", async () => {
    const created = await createAgentConfigRegistry(
      { agentId: "hint", config: AGENT_CONFIG, state: "active" },
      architectEvent,
    );

    expect(fake.records.get(created.agentId)?.status).toBe("PENDING_APPROVAL");
    expect(await service.getResource("agent", created.agentId)).not.toBeNull();
  });

  it("keeps a caller-supplied appId from changing the kind", async () => {
    const created = await createAgentConfigRegistry(
      { agentId: "hint", config: AGENT_CONFIG, appId: "app-1" },
      architectEvent,
    );

    const record = await service.getResource("agent", created.agentId);
    expect(resolveKind(record)).toBe("agent");
    expect(fake.descriptor(created.agentId).appId).toBe("app-1");
  });
});

describe("createToolConfigRegistry read-back (CIT-760)", () => {
  it("creates a record that getResource returns as a tool", async () => {
    const created = await createToolConfigRegistry(
      { toolId: "hint", config: TOOL_CONFIG },
      "user-architect",
      architectEvent,
    );

    const record = await service.getResource("tool", created.toolId);
    expect(record).not.toBeNull();
    expect(resolveKind(record)).toBe("tool");
  });

  it("creates and activates a record (submit-for-approval path)", async () => {
    const created = await createToolConfigRegistry(
      { toolId: "hint", config: TOOL_CONFIG, state: "active" },
      "user-architect",
      architectEvent,
    );

    expect(fake.records.get(created.toolId)?.status).toBe("PENDING_APPROVAL");
  });

  it("keeps a caller-supplied appId from turning the tool into an app", async () => {
    const created = await createToolConfigRegistry(
      { toolId: "hint", config: TOOL_CONFIG, appId: "app-1" },
      "user-architect",
      architectEvent,
    );

    const record = await service.getResource("tool", created.toolId);
    expect(resolveKind(record)).toBe("tool");
  });

  it("lists the new tool among the tools and not among the agents", async () => {
    const created = await createToolConfigRegistry(
      { toolId: "hint", config: TOOL_CONFIG, appId: "app-1" },
      "user-architect",
      architectEvent,
    );

    const tools = await service.listResources("tool");
    const agents = await service.listResources("agent");
    expect(tools.map((r) => r.recordId)).toContain(created.toolId);
    expect(agents.map((r) => r.recordId)).not.toContain(created.toolId);
  });

  it("does not let the record be read as an agent", async () => {
    const created = await createToolConfigRegistry(
      { toolId: "hint", config: TOOL_CONFIG },
      "user-architect",
      architectEvent,
    );

    await expect(
      service.getResource("agent", created.toolId),
    ).rejects.toBeInstanceOf(TypeMismatchError);
  });
});

describe("updateToolConfigRegistry keeps the server's kind (CIT-760)", () => {
  // The update rebuilds the descriptor from a fixed field list. If it drops
  // `citadelKind`, the kind falls back to the shape, and a caller-supplied
  // `appId` (an app marker) then makes the tool read as an app, which the
  // agent type gate accepts.
  it("keeps the tool stamp on a content update", async () => {
    const created = await createToolConfigRegistry(
      { toolId: "hint", config: TOOL_CONFIG },
      "user-architect",
      architectEvent,
    );

    await updateToolConfigRegistry(
      { toolId: created.toolId, config: TOOL_CONFIG, appId: "app-1" },
      "user-architect",
      architectEvent,
    );

    expect(fake.descriptor(created.toolId).citadelKind).toBe("tool");
  });

  it("keeps the tool stamp when a content update is submitted for review", async () => {
    const created = await createToolConfigRegistry(
      { toolId: "hint", config: TOOL_CONFIG },
      "user-architect",
      architectEvent,
    );

    await updateToolConfigRegistry(
      {
        toolId: created.toolId,
        config: TOOL_CONFIG,
        appId: "app-1",
        status: "PENDING_APPROVAL",
      },
      "user-architect",
      architectEvent,
    );

    expect(fake.descriptor(created.toolId).citadelKind).toBe("tool");
  });

  it("does not let an appId set on update make the tool readable as an agent", async () => {
    const created = await createToolConfigRegistry(
      { toolId: "hint", config: TOOL_CONFIG },
      "user-architect",
      architectEvent,
    );

    await updateToolConfigRegistry(
      { toolId: created.toolId, config: TOOL_CONFIG, appId: "app-1" },
      "user-architect",
      architectEvent,
    );

    expect(await service.getResource("tool", created.toolId)).not.toBeNull();
    await expect(
      service.getResource("agent", created.toolId),
    ).rejects.toBeInstanceOf(TypeMismatchError);
  });
});

describe("records written by the arbiter (descriptor shapes pinned from arbiter/)", () => {
  // The fabricator and the seeder write through boto3 and never run this
  // backend's code, so their descriptors are pinned here as the shapes
  // arbiter/fabricator/index.py (store_agent_config_registry, tool store) and
  // arbiter/seedConfig/index.py build.
  it("reads a fabricated agent (stamp, manifest) as an agent", async () => {
    fake.seed({
      recordId: "recfabagent1",
      name: "fab-agent",
      descriptor: {
        categories: ["worker"],
        state: "inactive",
        manifest: { name: "fab-agent", version: 1, tools: [] },
        config: {},
        createdBy: "user-1",
        orgId: ORG,
        citadelKind: "agent",
        appId: "app-1",
      },
    });
    expect(await service.getResource("agent", "recfabagent1")).not.toBeNull();
  });

  it("reads a fabricated tool that carries an appId as a tool", async () => {
    fake.seed({
      recordId: "recfabtool1",
      name: "fab-tool",
      descriptor: {
        categories: [],
        state: "active",
        config: {},
        createdBy: "user-1",
        orgId: ORG,
        citadelKind: "tool",
        appId: "app-1",
      },
    });
    expect(await service.getResource("tool", "recfabtool1")).not.toBeNull();
  });

  it("reads a seeded agent (manifest, no stamp) as an agent", async () => {
    fake.seed({
      recordId: "recseedagt1",
      name: "seed-agent",
      descriptor: {
        categories: ["built-in", "worker", "demo"],
        state: "active",
        manifest: { name: "seed-agent", version: 1, tools: [] },
        config: {},
        createdBy: "seedConfig",
        orgId: "All Organizations",
      },
    });
    expect(await service.getResource("agent", "recseedagt1")).not.toBeNull();
  });
});

describe("deleteAgentConfigRegistry on a record with no manifest (CIT-760 orphan)", () => {
  // The descriptor createAgentConfigRegistry wrote before the fix: stamp and
  // tenant fields, no manifest. This is the shape of the orphan record left in
  // dev by the failed smoke setup.
  const ORPHAN_ID = "recorphan001";
  const orphanDescriptor = {
    citadelKind: "agent",
    categories: [],
    icon: "",
    state: "active",
    orgId: ORG,
    createdBy: "user-architect",
  };

  it("removes the record from the registry", async () => {
    fake.seed({
      recordId: ORPHAN_ID,
      name: "smoke-release-fixture-agent",
      description: AGENT_CONFIG,
      descriptor: orphanDescriptor,
    });

    const result = await deleteAgentConfigRegistry(ORPHAN_ID, architectEvent);

    expect(result.success).toBe(true);
    expect(fake.records.has(ORPHAN_ID)).toBe(false);
  });

  it("refuses a caller from another organisation and keeps the record", async () => {
    fake.seed({
      recordId: ORPHAN_ID,
      name: "smoke-release-fixture-agent",
      description: AGENT_CONFIG,
      descriptor: orphanDescriptor,
    });
    const otherOrg = {
      identity: {
        sub: "user-other",
        claims: {
          "custom:organization": "other-org",
          "cognito:groups": ["architect"],
        },
      },
    };

    const result = await deleteAgentConfigRegistry(ORPHAN_ID, otherOrg);

    expect(result.success).toBe(false);
    expect(fake.records.has(ORPHAN_ID)).toBe(true);
  });

  it("refuses a caller without the architect role and keeps the record", async () => {
    fake.seed({
      recordId: ORPHAN_ID,
      name: "smoke-release-fixture-agent",
      description: AGENT_CONFIG,
      descriptor: orphanDescriptor,
    });
    const developer = {
      identity: {
        sub: "user-dev",
        claims: {
          "custom:organization": ORG,
          "cognito:groups": ["developer"],
        },
      },
    };

    const result = await deleteAgentConfigRegistry(ORPHAN_ID, developer);

    expect(result.success).toBe(false);
    expect(fake.records.has(ORPHAN_ID)).toBe(true);
  });

  it("does not delete a tool record through the agent delete", async () => {
    fake.seed({
      recordId: "rectool00001",
      name: "a-tool",
      descriptor: {
        citadelKind: "tool",
        orgId: ORG,
        config: "{}",
      },
    });

    const result = await deleteAgentConfigRegistry(
      "rectool00001",
      architectEvent,
    );

    expect(result.success).toBe(false);
    expect(fake.records.has("rectool00001")).toBe(true);
  });
});
