/**
 * Guard test: the project runs the latest Lambda Node.js runtime and carries
 * no AwsSolutions-L1 suppression for it.
 *
 * Verifies:
 *  1. NODE_RUNTIME is NODEJS_26_X (nodejs26.x).
 *  2. The SuppressNodejsL1Nag aspect module is gone and bin/app.ts does not
 *     reference it.
 *  3. Synthesized Node.js CfnFunctions (built from NODE_RUNTIME) carry no
 *     AwsSolutions-L1 suppression, at resource or stack level.
 */
import * as fs from "fs";
import * as path from "path";
import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NODE_RUNTIME } from "../runtime-constants";

interface NagSuppression {
  id: string;
  reason: string;
}

interface CfnResource {
  Type: string;
  Properties?: Record<string, unknown>;
  Metadata?: {
    cdk_nag?: {
      rules_to_suppress?: NagSuppression[];
    };
  };
}

const LIB_DIR = path.resolve(__dirname, "..");
const APP_TS = path.resolve(LIB_DIR, "..", "bin", "app.ts");

function synthTemplate(): {
  Resources: Record<string, CfnResource>;
  Metadata?: { cdk_nag?: { rules_to_suppress?: NagSuppression[] } };
} {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const stack = new cdk.Stack(app, "L1GuardStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  for (const id of ["NodejsFn", "NodejsFn2"]) {
    new lambda.Function(stack, id, {
      runtime: NODE_RUNTIME,
      handler: "index.handler",
      code: lambda.Code.fromInline("exports.handler = () => {}"),
    });
  }
  return app.synth().getStackByName(stack.stackName).template;
}

describe("Node.js runtime adoption guard", () => {
  it("NODE_RUNTIME is NODEJS_26_X", () => {
    expect(NODE_RUNTIME).toBe(lambda.Runtime.NODEJS_26_X);
    expect(NODE_RUNTIME.name).toBe("nodejs26.x");
  });

  it("synthesized Node.js functions use nodejs26.x and never nodejs24.x", () => {
    const { Resources } = synthTemplate();
    const runtimes = Object.values(Resources)
      .filter((r) => r.Type === "AWS::Lambda::Function")
      .map((r) => r.Properties?.Runtime);
    expect(runtimes.length).toBeGreaterThanOrEqual(2);
    expect(runtimes.every((r) => r === "nodejs26.x")).toBe(true);
  });

  it("the SuppressNodejsL1Nag aspect module no longer exists", () => {
    expect(
      fs.existsSync(path.join(LIB_DIR, "nag-l1-suppression-aspect.ts")),
    ).toBe(false);
  });

  it("bin/app.ts does not register an L1 suppression aspect", () => {
    const src = fs.readFileSync(APP_TS, "utf-8");
    expect(src).not.toMatch(/SuppressNodejsL1Nag/);
    expect(src).not.toMatch(/nag-l1-suppression-aspect/);
  });

  it("no Node.js CfnFunction carries an AwsSolutions-L1 suppression", () => {
    const { Resources } = synthTemplate();
    const violations: string[] = [];
    for (const [logicalId, resource] of Object.entries(Resources)) {
      if (resource.Type !== "AWS::Lambda::Function") continue;
      const l1 = (resource.Metadata?.cdk_nag?.rules_to_suppress ?? []).filter(
        (s) => s.id === "AwsSolutions-L1",
      );
      if (l1.length > 0)
        violations.push(`${logicalId}: unexpected L1 suppression`);
    }
    expect(violations).toEqual([]);
  });

  it("no stack-level AwsSolutions-L1 suppression exists", () => {
    const template = synthTemplate();
    const stackSuppressions =
      template.Metadata?.cdk_nag?.rules_to_suppress ?? [];
    expect(stackSuppressions.filter((s) => s.id === "AwsSolutions-L1")).toEqual(
      [],
    );
  });
});
