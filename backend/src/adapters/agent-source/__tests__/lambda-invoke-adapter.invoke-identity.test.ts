/**
 * CIT-487: LAMBDA_INVOKE invoke identity (the CIT-477 rule).
 *
 * The data-plane client is built with vended invoke-role credentials, or - only
 * for a record carrying a valid server-stamped admin approval for exactly this
 * target - the default chain (the platform identity). With neither it refuses.
 * A record that predates the marker is refused by default; a future
 * IMPORT_INVOKE_LEGACY_CUTOFF opts into a grace period (with a metric).
 */
const mockSend = jest.fn();
jest.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: jest.fn(() => ({ send: mockSend })),
  InvokeCommand: jest.fn((input: unknown) => ({ __cmd: "Invoke", input })),
}));

const mockEmitMetrics = jest.fn();
jest.mock("../../../utils/emf", () => ({
  __esModule: true,
  emitMetrics: (...a: unknown[]) => mockEmitMetrics(...a),
}));

import { LambdaInvokeAdapter } from "../lambda-invoke-adapter";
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
const PLATFORM_FN = `arn:aws:lambda:ap-southeast-2:${PLATFORM}:function:platform-fn`;
const CUSTOMER_FN = `arn:aws:lambda:ap-southeast-2:${CUSTOMER}:function:customer-fn`;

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
    protocol: "LAMBDA_INVOKE",
    target: CUSTOMER_FN,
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
      substrate: "lambda",
      discoveredAt: "2026-12-02T00:00:00.000Z",
      ownership: "external",
    },
  };
}

function approvedPlatformDescriptor(): AgentCapabilityDescriptor {
  const d = descriptor({ target: PLATFORM_FN });
  stampPlatformTargetApproval(d.invocation, "admin-1");
  return d;
}

const clientCtor = (): jest.Mock =>
  jest.requireMock("@aws-sdk/client-lambda").LambdaClient as jest.Mock;

const PAST = "2020-01-01T00:00:00Z";
const FUTURE = "2099-01-01T00:00:00Z";

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ACCOUNT_ID = PLATFORM;
  delete process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV];
  delete process.env[AGENTCORE_LEGACY_CUTOFF_ENV];
  mockSend.mockResolvedValue({
    Payload: new TextEncoder().encode(JSON.stringify({ output: "ok" })),
  });
});

describe("LambdaInvokeAdapter.invoke identity", () => {
  it("invokes with the vended credentials and needs no marker", async () => {
    const adapter = new LambdaInvokeAdapter(undefined, {
      credentialProvider: ASSUMED,
    });
    const out = await adapter.invoke(req, descriptor({ account: CUSTOMER }));
    expect(out.output).toBe("ok");
    const cfg = clientCtor().mock.calls[0][0] as Record<string, unknown>;
    expect(cfg.credentials).toEqual(ASSUMED);
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("uses the platform identity for a valid admin approval of exactly this target", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const adapter = new LambdaInvokeAdapter(undefined, {
      defaultAccount: PLATFORM,
    });
    await adapter.invoke(req, approvedPlatformDescriptor());
    const cfg = clientCtor().mock.calls[0][0] as Record<string, unknown>;
    expect("credentials" in cfg).toBe(false);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("refuses with no credentials and no marker once the legacy cutoff has passed, without building a client", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const adapter = new LambdaInvokeAdapter();
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
    expect(clientCtor()).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("refuses an injected sender too: the gate runs before any transport", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const send = jest.fn();
    const adapter = new LambdaInvokeAdapter({ send });
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a bare function name with no credentials once the cutoff has passed", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const adapter = new LambdaInvokeAdapter();
    await expect(
      adapter.invoke(req, descriptor({ target: "my-function" })),
    ).rejects.toBeInstanceOf(ImportInvokeIdentityError);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("refuses a marker that names a different target, whatever the cutoff", async () => {
    const d = approvedPlatformDescriptor();
    d.invocation.target = `arn:aws:lambda:ap-southeast-2:${PLATFORM}:function:swapped`;
    const adapter = new LambdaInvokeAdapter(undefined, {
      defaultAccount: PLATFORM,
    });
    await expect(adapter.invoke(req, d)).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("does not honour a marker when the platform account is unknown", async () => {
    delete process.env.ACCOUNT_ID;
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const adapter = new LambdaInvokeAdapter();
    await expect(
      adapter.invoke(req, approvedPlatformDescriptor()),
    ).rejects.toBeInstanceOf(ImportInvokeIdentityError);
  });

  it("does not honour a marker on a function outside the platform account", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const d = descriptor({ target: CUSTOMER_FN });
    stampPlatformTargetApproval(d.invocation, "admin-1");
    const adapter = new LambdaInvokeAdapter();
    await expect(adapter.invoke(req, d)).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
  });

  it("refuses a default-credential invoke when no cutoff is set (refused by default), without building a client", async () => {
    const adapter = new LambdaInvokeAdapter();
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
    const adapter = new LambdaInvokeAdapter();
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
    expect(mockSend).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("lets a legacy record through during a grace period (future cutoff) and counts it under its protocol", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = FUTURE;
    const adapter = new LambdaInvokeAdapter();
    // A legacy record on a platform-account function: the same-account ARN
    // check (ACCOUNT_ID) still applies to default-credential invokes.
    const out = await adapter.invoke(req, descriptor({ target: PLATFORM_FN }));
    expect(out.output).toBe("ok");
    expect(mockEmitMetrics).toHaveBeenCalledTimes(1);
    expect(mockEmitMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ dimensions: { Protocol: "LAMBDA_INVOKE" } }),
    );
    const cfg = clientCtor().mock.calls[0][0] as Record<string, unknown>;
    expect("credentials" in cfg).toBe(false);
  });

  it("still honours the CIT-477 cutoff name", async () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = PAST;
    const adapter = new LambdaInvokeAdapter();
    await expect(adapter.invoke(req, descriptor())).rejects.toBeInstanceOf(
      ImportInvokeIdentityError,
    );
  });

  it("is wired through the default registry with the vended credentials", async () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = PAST;
    const registry = buildDefaultAgentSourceRegistry({
      credentialProvider: ASSUMED,
    });
    await registry
      .resolve("LAMBDA_INVOKE")
      .invoke(req, descriptor({ account: CUSTOMER }));
    expect(mockSend).toHaveBeenCalledTimes(1);

    const bare = buildDefaultAgentSourceRegistry();
    await expect(
      bare.resolve("LAMBDA_INVOKE").invoke(req, descriptor()),
    ).rejects.toBeInstanceOf(ImportInvokeIdentityError);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});
