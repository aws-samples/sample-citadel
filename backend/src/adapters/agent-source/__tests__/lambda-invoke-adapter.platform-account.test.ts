/**
 * LambdaInvokeAdapter.invoke reads the platform account id from ACCOUNT_ID,
 * the variable every other import path uses. AWS_ACCOUNT_ID and the adapter's
 * `defaultAccount` (a discovery fallback) must not decide the same-account check.
 */
import { LambdaInvokeAdapter } from "../lambda-invoke-adapter";
import type { AgentCapabilityDescriptor, InvokeRequest } from "../base";
import type { CommandSender } from "../invoke-support";
import { getPlatformAccountId } from "../invoke-support";

const PLATFORM = "123456789012";
const OTHER = "999888777666";

const req: InvokeRequest = { prompt: "hello", sessionId: "s1" };

function descriptorFor(target: string): AgentCapabilityDescriptor {
  return {
    name: "test",
    description: "",
    version: "1",
    skills: [],
    categories: [],
    inputSchema: {},
    outputSchema: {},
    invocation: {
      protocol: "LAMBDA_INVOKE",
      target,
      auth: { mode: "SIGV4" },
      mode: "sync",
      region: "us-east-1",
      account: PLATFORM,
    },
    origin: {
      sourceArn: target,
      substrate: "lambda",
      region: "us-east-1",
      account: PLATFORM,
      discoveredAt: new Date().toISOString(),
      ownership: "external",
    },
    fieldConfidence: {},
  } as AgentCapabilityDescriptor;
}

function makeSender(): CommandSender {
  return {
    send: jest.fn().mockResolvedValue({
      StatusCode: 200,
      Payload: new TextEncoder().encode('{"response":"ok"}'),
    }),
  };
}

const saved = {
  ACCOUNT_ID: process.env.ACCOUNT_ID,
  AWS_ACCOUNT_ID: process.env.AWS_ACCOUNT_ID,
  IMPORT_INVOKE_LEGACY_CUTOFF: process.env.IMPORT_INVOKE_LEGACY_CUTOFF,
};

beforeEach(() => {
  process.env.ACCOUNT_ID = PLATFORM;
  delete process.env.AWS_ACCOUNT_ID;
  process.env.IMPORT_INVOKE_LEGACY_CUTOFF = "2099-01-01T00:00:00Z";
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("getPlatformAccountId", () => {
  it("returns ACCOUNT_ID", () => {
    expect(getPlatformAccountId()).toBe(PLATFORM);
  });
  it("ignores AWS_ACCOUNT_ID", () => {
    delete process.env.ACCOUNT_ID;
    process.env.AWS_ACCOUNT_ID = OTHER;
    expect(getPlatformAccountId()).toBeUndefined();
  });
  it("treats an empty ACCOUNT_ID as unset", () => {
    process.env.ACCOUNT_ID = "";
    expect(getPlatformAccountId()).toBeUndefined();
  });
});

describe("LambdaInvokeAdapter same-account check uses ACCOUNT_ID", () => {
  it("accepts a platform-account ARN when only ACCOUNT_ID is set (no defaultAccount)", async () => {
    const sender = makeSender();
    const adapter = new LambdaInvokeAdapter(sender);
    const res = await adapter.invoke(
      req,
      descriptorFor(`arn:aws:lambda:us-east-1:${PLATFORM}:function:fn`),
    );
    expect(res.output).toBe("ok");
  });

  it("rejects a foreign-account ARN when only ACCOUNT_ID is set (no defaultAccount)", async () => {
    const sender = makeSender();
    const adapter = new LambdaInvokeAdapter(sender);
    await expect(
      adapter.invoke(
        req,
        descriptorFor(`arn:aws:lambda:us-east-1:${OTHER}:function:fn`),
      ),
    ).rejects.toThrow("Invalid resource reference");
    expect(sender.send).not.toHaveBeenCalled();
  });

  it("does not let a foreign AWS_ACCOUNT_ID override ACCOUNT_ID", async () => {
    process.env.AWS_ACCOUNT_ID = OTHER;
    const sender = makeSender();
    const adapter = new LambdaInvokeAdapter(sender);
    const res = await adapter.invoke(
      req,
      descriptorFor(`arn:aws:lambda:us-east-1:${PLATFORM}:function:fn`),
    );
    expect(res.output).toBe("ok");
    await expect(
      adapter.invoke(
        req,
        descriptorFor(`arn:aws:lambda:us-east-1:${OTHER}:function:fn`),
      ),
    ).rejects.toThrow("Invalid resource reference");
  });

  it("does not let a foreign defaultAccount override ACCOUNT_ID", async () => {
    const sender = makeSender();
    const adapter = new LambdaInvokeAdapter(sender, { defaultAccount: OTHER });
    const res = await adapter.invoke(
      req,
      descriptorFor(`arn:aws:lambda:us-east-1:${PLATFORM}:function:fn`),
    );
    expect(res.output).toBe("ok");
    await expect(
      adapter.invoke(
        req,
        descriptorFor(`arn:aws:lambda:us-east-1:${OTHER}:function:fn`),
      ),
    ).rejects.toThrow("Invalid resource reference");
  });
});
