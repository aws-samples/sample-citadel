/**
 * CIT-487: BEDROCK_AGENT invoke identity (the CIT-477 rule).
 *
 * The lazily-loaded BedrockAgentRuntimeClient is built with vended invoke-role
 * credentials, or - only for a record carrying a valid server-stamped admin
 * approval for exactly this target - the default chain (the platform
 * identity). With neither it refuses. A record that predates the marker is
 * refused by default; a future IMPORT_INVOKE_LEGACY_CUTOFF opts into a grace
 * period (with a metric).
 */
const mockSend = jest.fn();
jest.mock(
  "@aws-sdk/client-bedrock-agent-runtime",
  () => ({
    BedrockAgentRuntimeClient: jest.fn(() => ({ send: mockSend })),
    InvokeAgentCommand: jest.fn((input: unknown) => ({
      __cmd: "InvokeAgent",
      input,
    })),
  }),
  { virtual: true },
);

const mockEmitMetrics = jest.fn();
jest.mock("../../../utils/emf", () => ({
  __esModule: true,
  emitMetrics: (...a: unknown[]) => mockEmitMetrics(...a),
}));

import { BedrockAgentAdapter } from "../bedrock-agent-adapter";
import { buildDefaultAgentSourceRegistry } from "../registry-factory";
import {
  AGENTCORE_LEGACY_CUTOFF_ENV,
  IMPORT_INVOKE_LEGACY_CUTOFF_ENV,
  ImportInvokeIdentityError,
  stampPlatformTargetApproval,
} from "../../../utils/import-invoke-identity";
import type {
  AgentCapabilityDescriptor,
  AgentInvocationBlock,
  InvokeRequest,
} from "../base";
import type { InvokeCredentials } from "../invoke-support";

const PLATFORM = "111122223333";
const CUSTOMER = "999988887777";
const HANDLE = "AGENT12345/ALIAS12345";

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
    protocol: "BEDROCK_AGENT",
    target: HANDLE,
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
      substrate: "bedrock_agent",
      discoveredAt: "2026-12-02T00:00:00.000Z",
      ownership: "external",
    },
  };
}

function approvedDescriptor(): AgentCapabilityDescriptor {
  const d = descriptor();
  stampPlatformTargetApproval(d.invocation, "admin-1");
  return d;
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const clientCtor = (): jest.Mock =>
  jest.requireMock("@aws-sdk/client-bedrock-agent-runtime")
    .BedrockAgentRuntimeClient as jest.Mock;

const PAST = "2020-01-01T00:00:00Z";
const FUTURE = "2099-01-01T00:00:00Z";

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ACCOUNT_ID = PLATFORM;
  delete process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV];
  delete process.env[AGENTCORE_LEGACY_CUTOFF_ENV];
  async function* completion(): AsyncGenerator<{
    chunk: { bytes: Uint8Array };
  }> {
    yield { chunk: { bytes: enc("ok") } };
  }
  mockSend.mockResolvedValue({ completion: completion() });
});

describe("BedrockAgentAdapter.invoke identity", () => {
  it("invokes with the vended credentials and needs no marker", async () => {
    const adapter = new BedrockAgentAdapter({ credentialProvider: ASSUMED });
    const out = await adapter.invoke(req, descriptor());
    expect(out.output).toBe("ok");
    const cfg = clientCtor().mock.calls[0][0] as Record<string, unknown>;
    expect(cfg.credentials).toEqual(ASSUMED);
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("uses the platform identity for a valid admin approval of exactly this target", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const adapter = new BedrockAgentAdapter();
    await adapter.invoke(req, approvedDescriptor());
    const cfg = clientCtor().mock.calls[0][0] as Record<string, unknown>;
    expect("credentials" in cfg).toBe(false);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("refuses with no credentials and no marker once the legacy cutoff has passed, without loading the SDK", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const loadModule = jest.fn();
    const adapter = new BedrockAgentAdapter({ loadModule });
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
    expect(loadModule).not.toHaveBeenCalled();
    expect(clientCtor()).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("refuses an injected client too: the gate runs before any transport", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const send = jest.fn();
    const adapter = new BedrockAgentAdapter({
      client: { send },
      createCommand: (i) => i,
    });
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a marker that names a different target, whatever the cutoff", async () => {
    const d = approvedDescriptor();
    d.invocation.target = "AGENT99999/ALIAS99999";
    const adapter = new BedrockAgentAdapter();
    await expect(adapter.invoke(req, d)).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("does not honour a marker when the platform account is unknown", async () => {
    delete process.env.ACCOUNT_ID;
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const adapter = new BedrockAgentAdapter();
    await expect(
      adapter.invoke(req, approvedDescriptor()),
    ).rejects.toBeInstanceOf(ImportInvokeIdentityError);
  });

  it("does not honour a marker on a record that claims another account", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const d = descriptor({ account: CUSTOMER });
    stampPlatformTargetApproval(d.invocation, "admin-1");
    const adapter = new BedrockAgentAdapter();
    await expect(adapter.invoke(req, d)).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
  });

  it("refuses a default-credential invoke when no cutoff is set (refused by default), without loading the SDK", async () => {
    const adapter = new BedrockAgentAdapter();
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
    expect(clientCtor()).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("refuses a default-credential invoke when the cutoff is unparseable", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "soon";
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const adapter = new BedrockAgentAdapter();
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
    expect(mockSend).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("lets a legacy record through during a grace period (future cutoff) and counts it under its protocol", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = FUTURE;
    const adapter = new BedrockAgentAdapter();
    const out = await adapter.invoke(req, descriptor());
    expect(out.output).toBe("ok");
    expect(mockEmitMetrics).toHaveBeenCalledTimes(1);
    expect(mockEmitMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ dimensions: { Protocol: "BEDROCK_AGENT" } }),
    );
    const cfg = clientCtor().mock.calls[0][0] as Record<string, unknown>;
    expect("credentials" in cfg).toBe(false);
  });

  it("still honours the CIT-477 cutoff name", async () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = PAST;
    const adapter = new BedrockAgentAdapter();
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
  });

  it("is wired through the default registry with the vended credentials", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const registry = buildDefaultAgentSourceRegistry({
      credentialProvider: ASSUMED,
    });
    await registry.resolve("BEDROCK_AGENT").invoke(req, descriptor());
    expect(mockSend).toHaveBeenCalledTimes(1);

    const bare = buildDefaultAgentSourceRegistry();
    await expect(
      bare.resolve("BEDROCK_AGENT").invoke(req, descriptor()),
    ).rejects.toBeInstanceOf(ImportInvokeIdentityError);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});
