/**
 * CIT-477: AGENTCORE_RUNTIME invoke identity.
 *
 * The data-plane client is built with vended invoke-role credentials, or - only
 * for a record carrying a valid server-stamped admin approval for exactly this
 * target - the default chain (the platform identity). With neither it refuses.
 * A record that predates the marker is refused by default; a future
 * AGENTCORE_RUNTIME_LEGACY_CUTOFF opts into a grace period (with a metric).
 */
const mockSend = jest.fn();
jest.mock("@aws-sdk/client-bedrock-agentcore", () => ({
  BedrockAgentCoreClient: jest.fn(() => ({ send: mockSend })),
  InvokeAgentRuntimeCommand: jest.fn((input: unknown) => ({
    __cmd: "InvokeAgentRuntime",
    input,
  })),
}));

const mockEmitMetrics = jest.fn();
jest.mock("../../../utils/emf", () => ({
  __esModule: true,
  emitMetrics: (...a: unknown[]) => mockEmitMetrics(...a),
}));

import { AgentCoreRuntimeAdapter } from "../agentcore-runtime-adapter";
import { buildDefaultAgentSourceRegistry } from "../registry-factory";
import {
  AGENTCORE_LEGACY_CUTOFF_ENV,
  AgentCoreRuntimeIdentityError,
  stampPlatformTargetApproval,
} from "../../../utils/agentcore-runtime-identity";
import type {
  AgentCapabilityDescriptor,
  AgentInvocationBlock,
  InvokeRequest,
} from "../base";
import type { InvokeCredentials } from "../invoke-support";

const PLATFORM = "111122223333";
const CUSTOMER = "999988887777";
const PLATFORM_RUNTIME = `arn:aws:bedrock-agentcore:ap-southeast-2:${PLATFORM}:runtime/rt-platform`;
const CUSTOMER_RUNTIME = `arn:aws:bedrock-agentcore:ap-southeast-2:${CUSTOMER}:runtime/rt-customer`;

const ASSUMED: InvokeCredentials = {
  accessKeyId: "ASIA-ASSUMED",
  secretAccessKey: "assumed-secret-NEVER-LOG",
  sessionToken: "assumed-token",
};

const req: InvokeRequest = { prompt: "hi", sessionId: "s1", attributes: {} };

function descriptor(
  invocation: Partial<AgentInvocationBlock> = {},
): AgentCapabilityDescriptor {
  const inv: AgentInvocationBlock = {
    protocol: "AGENTCORE_RUNTIME",
    target: CUSTOMER_RUNTIME,
    auth: { mode: "SIGV4" },
    mode: "sync",
    region: "ap-southeast-2",
    ...invocation,
  };
  return {
    name: "agent-under-test",
    description: "",
    version: "1.0.0",
    skills: [],
    categories: [],
    inputSchema: {},
    outputSchema: {},
    invocation: inv,
    origin: {
      substrate: "agentcore_runtime",
      discoveredAt: "2026-12-02T00:00:00.000Z",
      ownership: "external",
    },
  };
}

function approvedPlatformDescriptor(): AgentCapabilityDescriptor {
  const d = descriptor({ target: PLATFORM_RUNTIME });
  stampPlatformTargetApproval(d.invocation, "admin-1");
  return d;
}

const clientCtor = (): jest.Mock =>
  jest.requireMock("@aws-sdk/client-bedrock-agentcore")
    .BedrockAgentCoreClient as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ACCOUNT_ID = PLATFORM;
  delete process.env[AGENTCORE_LEGACY_CUTOFF_ENV];
  mockSend.mockResolvedValue({
    contentType: "application/json",
    response: {
      transformToByteArray: async () =>
        new TextEncoder().encode(JSON.stringify({ output: "ok" })),
    },
  });
});

describe("AgentCoreRuntimeAdapter.invoke identity", () => {
  it("invokes with the vended credentials and needs no marker", async () => {
    const adapter = new AgentCoreRuntimeAdapter(undefined, {
      credentialProvider: ASSUMED,
    });
    const out = await adapter.invoke(req, descriptor());
    expect(out.output).toBe("ok");
    const cfg = clientCtor().mock.calls[0][0] as Record<string, unknown>;
    expect(cfg.credentials).toEqual(ASSUMED);
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("uses the platform identity for a valid admin approval of exactly this target", async () => {
    const adapter = new AgentCoreRuntimeAdapter();
    await adapter.invoke(req, approvedPlatformDescriptor());
    const cfg = clientCtor().mock.calls[0][0] as Record<string, unknown>;
    expect("credentials" in cfg).toBe(false);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("refuses with no credentials and no marker once the legacy cutoff has passed, without building a client", async () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    const adapter = new AgentCoreRuntimeAdapter();
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      AgentCoreRuntimeIdentityError,
    );
    expect(clientCtor()).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("refuses an injected sender too: the gate runs before any transport", async () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    const send = jest.fn();
    const adapter = new AgentCoreRuntimeAdapter({ send });
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      AgentCoreRuntimeIdentityError,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a marker that names a different target, whatever the cutoff", async () => {
    const d = approvedPlatformDescriptor();
    d.invocation.target = `arn:aws:bedrock-agentcore:ap-southeast-2:${PLATFORM}:runtime/swapped`;
    const adapter = new AgentCoreRuntimeAdapter();
    await expect(adapter.invoke(req, d)).rejects.toBeInstanceOf(
      AgentCoreRuntimeIdentityError,
    );
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("does not honour a marker when the platform account is unknown", async () => {
    delete process.env.ACCOUNT_ID;
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    const adapter = new AgentCoreRuntimeAdapter();
    await expect(
      adapter.invoke(req, approvedPlatformDescriptor()),
    ).rejects.toBeInstanceOf(AgentCoreRuntimeIdentityError);
  });

  it("refuses a default-credential invoke when no cutoff is set (refused by default), without building a client", async () => {
    const adapter = new AgentCoreRuntimeAdapter();
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      AgentCoreRuntimeIdentityError,
    );
    expect(clientCtor()).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("lets a legacy record through during a grace period (future cutoff) and counts it", async () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2099-01-01T00:00:00Z";
    const adapter = new AgentCoreRuntimeAdapter();
    const out = await adapter.invoke(req, descriptor());
    expect(out.output).toBe("ok");
    expect(mockEmitMetrics).toHaveBeenCalledTimes(1);
    const cfg = clientCtor().mock.calls[0][0] as Record<string, unknown>;
    expect("credentials" in cfg).toBe(false);
  });

  it("is wired through the default registry with the vended credentials", async () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    const registry = buildDefaultAgentSourceRegistry({
      credentialProvider: ASSUMED,
    });
    await registry.resolve("AGENTCORE_RUNTIME").invoke(req, descriptor());
    expect(mockSend).toHaveBeenCalledTimes(1);

    const bare = buildDefaultAgentSourceRegistry();
    await expect(
      bare.resolve("AGENTCORE_RUNTIME").invoke(req, descriptor()),
    ).rejects.toBeInstanceOf(AgentCoreRuntimeIdentityError);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});
