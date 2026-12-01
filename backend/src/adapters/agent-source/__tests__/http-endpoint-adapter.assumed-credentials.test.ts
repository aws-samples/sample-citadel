/**
 * Security regression: the HTTP_ENDPOINT SIGV4 signer must sign with the
 * credentials ASSUMED from the operator-supplied cross-account invoke role, and
 * never with this Lambda's default credential chain (the platform identity).
 *
 *   - credentialProvider supplied  -> SignatureV4 is built with THOSE credentials;
 *                                     the default provider is never constructed.
 *   - cross-account roleArn but NO credentialProvider (nothing was vended)
 *                                  -> SIGV4 is REFUSED: no signer, no default
 *                                     provider, no outbound request.
 *   - same-account / no roleArn    -> unchanged (default chain).
 *   - non-SIGV4 modes              -> unaffected.
 *
 * `@aws-sdk/signature-v4` and `@aws-sdk/credential-provider-node` are mocked so
 * the credentials each signer is built with can be asserted directly.
 */
const mockSign = jest.fn(async () => ({
  headers: { authorization: "AWS4-SIGNED" },
}));
const mockSignatureV4 = jest.fn(() => ({ sign: mockSign }));
jest.mock("@aws-sdk/signature-v4", () => ({
  SignatureV4: mockSignatureV4,
}));

const DEFAULT_CHAIN = jest.fn(async () => ({
  accessKeyId: "PLATFORM-DEFAULT",
  secretAccessKey: "platform-secret",
}));
const mockDefaultProvider = jest.fn(() => DEFAULT_CHAIN);
jest.mock("@aws-sdk/credential-provider-node", () => ({
  defaultProvider: mockDefaultProvider,
}));

import { HttpEndpointAdapter } from "../http-endpoint-adapter";
import type {
  AgentCapabilityDescriptor,
  AgentInvocationBlock,
  InvokeRequest,
} from "../base";
import type { InvokeCredentials } from "../invoke-support";
import type { SafeResponse } from "../../../utils/url-safety";

const TARGET = "https://api.example.com/agent";
const DEPLOY_ACCOUNT = "111122223333";
const FOREIGN_ACCOUNT = "999988887777";
const CROSS_ROLE = `arn:aws:iam::${FOREIGN_ACCOUNT}:role/CitadelInvoke`;
const SAME_ROLE = `arn:aws:iam::${DEPLOY_ACCOUNT}:role/SameAccount`;

const ASSUMED: InvokeCredentials = {
  accessKeyId: "ASIA-ASSUMED",
  secretAccessKey: "assumed-secret-NEVER-LOG",
  sessionToken: "assumed-token",
};

const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

function makeTransport(): jest.Mock {
  return jest.fn(async (): Promise<SafeResponse> => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify({ output: "ok" })),
  }));
}

function descriptorFor(
  invocation: Partial<AgentInvocationBlock>,
): AgentCapabilityDescriptor {
  const full: AgentInvocationBlock = {
    protocol: "HTTP_ENDPOINT",
    target: TARGET,
    auth: { mode: "SIGV4" },
    mode: "sync",
    region: "us-east-1",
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
    invocation: full,
    origin: {
      substrate: "http",
      discoveredAt: "2026-06-28T00:00:00.000Z",
      ownership: "external",
    },
  };
}

const baseReq: InvokeRequest = { prompt: "hello", sessionId: "s1" };

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ACCOUNT_ID = DEPLOY_ACCOUNT;
});

afterAll(() => {
  delete process.env.ACCOUNT_ID;
});

describe("HttpEndpointAdapter SIGV4 — assumed credentials", () => {
  it("signs with the injected credentialProvider and never builds the default provider", async () => {
    const transport = makeTransport();
    const adapter = new HttpEndpointAdapter({
      transport,
      dnsLookup: publicLookup,
      credentialProvider: ASSUMED,
    });

    await adapter.invoke(baseReq, descriptorFor({ roleArn: CROSS_ROLE }));

    expect(mockSignatureV4).toHaveBeenCalledTimes(1);
    const cfg = (mockSignatureV4.mock.calls[0] as unknown[])[0] as {
      credentials: unknown;
      region: string;
    };
    expect(cfg.credentials).toEqual(ASSUMED);
    expect(cfg.region).toBe("us-east-1");
    expect(mockDefaultProvider).not.toHaveBeenCalled();
    expect(DEFAULT_CHAIN).not.toHaveBeenCalled();
    expect(mockSign).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("accepts an async credential provider function", async () => {
    const provider = jest.fn(async () => ASSUMED);
    const adapter = new HttpEndpointAdapter({
      transport: makeTransport(),
      dnsLookup: publicLookup,
      credentialProvider: provider,
    });

    await adapter.invoke(baseReq, descriptorFor({ roleArn: CROSS_ROLE }));

    const cfg = (mockSignatureV4.mock.calls[0] as unknown[])[0] as {
      credentials: unknown;
    };
    expect(cfg.credentials).toBe(provider);
    expect(mockDefaultProvider).not.toHaveBeenCalled();
  });

  it("REFUSES SIGV4 for a cross-account role when no credentials were vended (no default-chain fallback)", async () => {
    const transport = makeTransport();
    const adapter = new HttpEndpointAdapter({
      transport,
      dnsLookup: publicLookup,
    });

    await expect(
      adapter.invoke(baseReq, descriptorFor({ roleArn: CROSS_ROLE })),
    ).rejects.toThrow(/assumed|credentials/i);

    expect(mockSignatureV4).not.toHaveBeenCalled();
    expect(mockDefaultProvider).not.toHaveBeenCalled();
    expect(DEFAULT_CHAIN).not.toHaveBeenCalled();
    expect(mockSign).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it("keeps the default chain for a same-account role (unchanged)", async () => {
    const transport = makeTransport();
    const adapter = new HttpEndpointAdapter({
      transport,
      dnsLookup: publicLookup,
    });

    await adapter.invoke(baseReq, descriptorFor({ roleArn: SAME_ROLE }));

    expect(mockDefaultProvider).toHaveBeenCalledTimes(1);
    const cfg = (mockSignatureV4.mock.calls[0] as unknown[])[0] as {
      credentials: unknown;
    };
    expect(cfg.credentials).toBe(DEFAULT_CHAIN);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("keeps the default chain when no roleArn is set (unchanged)", async () => {
    const transport = makeTransport();
    const adapter = new HttpEndpointAdapter({
      transport,
      dnsLookup: publicLookup,
    });

    await adapter.invoke(baseReq, descriptorFor({}));

    expect(mockDefaultProvider).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("does not refuse a non-SIGV4 call that carries a cross-account roleArn (no signing involved)", async () => {
    const transport = makeTransport();
    const adapter = new HttpEndpointAdapter({
      transport,
      dnsLookup: publicLookup,
    });

    await adapter.invoke(
      baseReq,
      descriptorFor({ roleArn: CROSS_ROLE, auth: { mode: "NONE" } }),
    );

    expect(mockSignatureV4).not.toHaveBeenCalled();
    expect(mockDefaultProvider).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("an injected signerFactory receives the assumed credentials", async () => {
    const sign = jest.fn(async () => ({ headers: { authorization: "X" } }));
    const signerFactory = jest.fn(() => ({ sign }));
    const adapter = new HttpEndpointAdapter({
      transport: makeTransport(),
      dnsLookup: publicLookup,
      signerFactory,
      credentialProvider: ASSUMED,
    });

    await adapter.invoke(baseReq, descriptorFor({ roleArn: CROSS_ROLE }));

    expect(signerFactory).toHaveBeenCalledWith("us-east-1", ASSUMED);
  });
});
