/**
 * CIT-477/CIT-487: IMPORT_INVOKE_LEGACY_CUTOFF wiring.
 *
 * Records imported before the platform-target approval marker existed keep
 * invoking until this ISO date (utils/import-invoke-identity.ts), for every
 * import protocol that falls back to the platform identity (AgentCore
 * runtime, Lambda function, Bedrock agent). It is unset by default and comes
 * from the `importInvokeLegacyCutoff` context when given (validated at synth),
 * on the functions that dispatch imported invocations. The CIT-477 context name
 * `agentcoreRuntimeLegacyCutoff` is still honoured.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as path from "path";
import * as fs from "fs";

const assetDirs = [
  path.resolve(__dirname, "../src/schema"),
  path.resolve(__dirname, "../dist/lambda"),
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
];
for (const dir of assetDirs) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";
import { importInvokeLegacyCutoffEnv } from "../lib/import-invoke-legacy-cutoff";

function synth(context?: Record<string, string>): Template {
  const app = new cdk.App({ context });
  const stack = new BackendStack(app, "TestBackendStack", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
  });
  return Template.fromStack(stack);
}

type Fn = {
  Properties: {
    Handler?: string;
    Environment?: { Variables?: Record<string, unknown> };
  };
};

function lambdaEnv(template: Template, handler: string) {
  const fns = Object.values(
    template.findResources("AWS::Lambda::Function"),
  ) as Fn[];
  const fn = fns.find((f) => f.Properties.Handler === handler);
  expect(fn).toBeDefined();
  return fn!.Properties.Environment?.Variables ?? {};
}

describe("importInvokeLegacyCutoffEnv", () => {
  const scopeWith = (context: Record<string, unknown>) =>
    ({
      node: { tryGetContext: (key: string) => context[key] },
    }) as unknown as Parameters<typeof importInvokeLegacyCutoffEnv>[0];

  it("is empty when the context is absent or blank", () => {
    expect(importInvokeLegacyCutoffEnv(scopeWith({}))).toEqual({});
    expect(
      importInvokeLegacyCutoffEnv(scopeWith({ importInvokeLegacyCutoff: "" })),
    ).toEqual({});
  });

  it("returns the variable for an ISO date", () => {
    expect(
      importInvokeLegacyCutoffEnv(
        scopeWith({ importInvokeLegacyCutoff: "2027-03-01T00:00:00Z" }),
      ),
    ).toEqual({ IMPORT_INVOKE_LEGACY_CUTOFF: "2027-03-01T00:00:00Z" });
  });

  it("still honours the CIT-477 context name", () => {
    expect(
      importInvokeLegacyCutoffEnv(
        scopeWith({ agentcoreRuntimeLegacyCutoff: "2027-03-01T00:00:00Z" }),
      ),
    ).toEqual({ IMPORT_INVOKE_LEGACY_CUTOFF: "2027-03-01T00:00:00Z" });
  });

  it("lets the new context name win over the old one", () => {
    expect(
      importInvokeLegacyCutoffEnv(
        scopeWith({
          importInvokeLegacyCutoff: "2028-01-01T00:00:00Z",
          agentcoreRuntimeLegacyCutoff: "2027-03-01T00:00:00Z",
        }),
      ),
    ).toEqual({ IMPORT_INVOKE_LEGACY_CUTOFF: "2028-01-01T00:00:00Z" });
  });

  it.each([
    ["importInvokeLegacyCutoff", "next tuesday"],
    ["importInvokeLegacyCutoff", 42],
    ["agentcoreRuntimeLegacyCutoff", "next tuesday"],
  ])("rejects %s = %p", (key, value) => {
    expect(() =>
      importInvokeLegacyCutoffEnv(scopeWith({ [key]: value })),
    ).toThrow(new RegExp(key));
  });
});

describe("BackendStack: import invoke legacy cutoff", () => {
  it("is unset by default on the message handler (default-credential invokes are refused)", () => {
    const template = synth();
    const env = lambdaEnv(template, "agent-message-handler.handler");
    expect(env.IMPORT_INVOKE_LEGACY_CUTOFF).toBeUndefined();
    expect(env.AGENTCORE_RUNTIME_LEGACY_CUTOFF).toBeUndefined();
  });

  it("reaches the message handler from the context", () => {
    const template = synth({
      importInvokeLegacyCutoff: "2027-03-01T00:00:00Z",
    });
    expect(
      lambdaEnv(template, "agent-message-handler.handler")
        .IMPORT_INVOKE_LEGACY_CUTOFF,
    ).toBe("2027-03-01T00:00:00Z");
  });

  it("reaches the message handler from the CIT-477 context name", () => {
    const template = synth({
      agentcoreRuntimeLegacyCutoff: "2027-03-01T00:00:00Z",
    });
    expect(
      lambdaEnv(template, "agent-message-handler.handler")
        .IMPORT_INVOKE_LEGACY_CUTOFF,
    ).toBe("2027-03-01T00:00:00Z");
  });

  it("fails the synth for an unparseable cutoff", () => {
    expect(() => synth({ importInvokeLegacyCutoff: "soon" })).toThrow(
      /importInvokeLegacyCutoff/,
    );
  });
});
