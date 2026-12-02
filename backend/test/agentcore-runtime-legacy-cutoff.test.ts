/**
 * CIT-477: AGENTCORE_RUNTIME_LEGACY_CUTOFF wiring.
 *
 * Records imported before the platform-target approval marker existed keep
 * invoking until this ISO date (utils/agentcore-runtime-identity.ts). It is
 * unset by default and comes from the `agentcoreRuntimeLegacyCutoff` context
 * when given (validated at synth), on the function that dispatches imported
 * invocations.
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
import { agentcoreRuntimeLegacyCutoffEnv } from "../lib/agentcore-runtime-legacy-cutoff";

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

describe("agentcoreRuntimeLegacyCutoffEnv", () => {
  const scopeWith = (value: unknown) =>
    ({
      node: { tryGetContext: () => value },
    }) as unknown as Parameters<typeof agentcoreRuntimeLegacyCutoffEnv>[0];

  it("is empty when the context is absent or blank", () => {
    expect(agentcoreRuntimeLegacyCutoffEnv(scopeWith(undefined))).toEqual({});
    expect(agentcoreRuntimeLegacyCutoffEnv(scopeWith(""))).toEqual({});
  });

  it("returns the variable for an ISO date", () => {
    expect(
      agentcoreRuntimeLegacyCutoffEnv(scopeWith("2027-03-01T00:00:00Z")),
    ).toEqual({ AGENTCORE_RUNTIME_LEGACY_CUTOFF: "2027-03-01T00:00:00Z" });
  });

  it.each(["next tuesday", 42])("rejects %p", (value) => {
    expect(() => agentcoreRuntimeLegacyCutoffEnv(scopeWith(value))).toThrow(
      /agentcoreRuntimeLegacyCutoff/,
    );
  });
});

describe("BackendStack: AgentCore runtime legacy cutoff", () => {
  it("is unset by default on the message handler", () => {
    const template = synth();
    expect(
      lambdaEnv(template, "agent-message-handler.handler")
        .AGENTCORE_RUNTIME_LEGACY_CUTOFF,
    ).toBeUndefined();
  });

  it("reaches the message handler from the context", () => {
    const template = synth({
      agentcoreRuntimeLegacyCutoff: "2027-03-01T00:00:00Z",
    });
    expect(
      lambdaEnv(template, "agent-message-handler.handler")
        .AGENTCORE_RUNTIME_LEGACY_CUTOFF,
    ).toBe("2027-03-01T00:00:00Z");
  });

  it("fails the synth for an unparseable cutoff", () => {
    expect(() => synth({ agentcoreRuntimeLegacyCutoff: "soon" })).toThrow(
      /agentcoreRuntimeLegacyCutoff/,
    );
  });
});
