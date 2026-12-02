/**
 * The seed-eval-suites custom resource emits governance.eval.seed.heal.blocked
 * through emitGovernanceEvent (src/utils/notifier-base.ts), which sends to
 * `process.env.EVENT_BUS_NAME || "default"`. The function used to set neither
 * the variable nor an events:PutEvents grant, so the event went to the default
 * bus and the call was denied (caught and logged by the handler).
 *
 * These assertions pin the CDK side of the fix: the platform bus name reaches
 * the function's environment and the function's role may put events on that
 * bus's ARN.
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

jest.setTimeout(60000);

interface CfnFunction {
  Properties?: {
    Handler?: string;
    Role?: { "Fn::GetAtt"?: [string, string] };
    Environment?: { Variables?: Record<string, unknown> };
  };
}
interface CfnPolicy {
  Properties?: {
    Roles?: Array<{ Ref?: string }>;
    PolicyDocument?: {
      Statement?: Array<{
        Effect?: string;
        Action?: string | string[];
        Resource?: unknown;
      }>;
    };
  };
}

describe("BackendStack — SeedEvalSuitesFunction event bus wiring", () => {
  let template: Template;
  let busLogicalId: string;
  let fn: CfnFunction;
  let roleLogicalId: string;

  beforeAll(() => {
    const app = new cdk.App({ context: { adminEmail: "test@example.com" } });
    const stack = new BackendStack(app, "TestBackendStack", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
    });
    template = Template.fromStack(stack);

    const buses = Object.keys(template.findResources("AWS::Events::EventBus"));
    expect(buses).toHaveLength(1);
    busLogicalId = buses[0];

    const fns = template.findResources("AWS::Lambda::Function") as Record<
      string,
      CfnFunction
    >;
    const entry = Object.values(fns).find(
      (f) => f.Properties?.Handler === "seed-eval-suites/index.handler",
    );
    if (!entry) throw new Error("seed-eval-suites function not found");
    fn = entry;
    roleLogicalId = fn.Properties!.Role!["Fn::GetAtt"]![0];
  });

  test("EVENT_BUS_NAME is set to the platform bus name", () => {
    expect(fn.Properties?.Environment?.Variables?.EVENT_BUS_NAME).toEqual({
      Ref: busLogicalId,
    });
  });

  test("the function's role is granted events:PutEvents on the platform bus ARN", () => {
    const policies = template.findResources("AWS::IAM::Policy") as Record<
      string,
      CfnPolicy
    >;
    const putEventsResources = Object.values(policies)
      .filter((p) => p.Properties?.Roles?.some((r) => r.Ref === roleLogicalId))
      .flatMap((p) => p.Properties?.PolicyDocument?.Statement ?? [])
      .filter(
        (s) =>
          s.Effect === "Allow" &&
          [s.Action].flat().includes("events:PutEvents"),
      )
      .map((s) => s.Resource);

    expect(putEventsResources).toEqual([
      { "Fn::GetAtt": [busLogicalId, "Arn"] },
    ]);
  });
});
