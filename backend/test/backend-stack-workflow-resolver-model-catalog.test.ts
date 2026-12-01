import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import * as path from "path";
import * as fs from "fs";

// Ensure asset directories exist for CDK synthesis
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

interface SynthFunction {
  Properties: {
    Role: { "Fn::GetAtt": [string, string] };
    Environment: { Variables: { MODEL_CATALOG_TABLE?: { Ref: string } } };
  };
}

interface SynthPolicy {
  Properties: {
    Roles: { Ref: string }[];
    PolicyDocument: {
      Statement: { Action: string | string[]; Resource: unknown }[];
    };
  };
}

describe("BackendStack — WorkflowResolverFunction model catalog wiring", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "TestWorkflowModelCatalog", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
    });
    template = Template.fromStack(stack);
  });

  test("has MODEL_CATALOG_TABLE in its env for the node modelOverride check", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "workflow-resolver.handler",
      Environment: {
        Variables: Match.objectLike({ MODEL_CATALOG_TABLE: Match.anyValue() }),
      },
    });
  });

  test("its role can GetItem the model catalog table", () => {
    const functions = template.findResources("AWS::Lambda::Function", {
      Properties: { Handler: "workflow-resolver.handler" },
    });
    const fn = Object.values(functions)[0] as unknown as SynthFunction;
    const roleId = fn.Properties.Role["Fn::GetAtt"][0];
    const catalogRef = fn.Properties.Environment.Variables.MODEL_CATALOG_TABLE;
    expect(catalogRef).toBeDefined();

    const policies = Object.values(
      template.findResources("AWS::IAM::Policy"),
    ) as unknown as SynthPolicy[];
    const grantsCatalogGetItem = policies
      .filter((p) => p.Properties.Roles.some((r) => r.Ref === roleId))
      .some((p) =>
        p.Properties.PolicyDocument.Statement.some(
          (st) =>
            [st.Action].flat().includes("dynamodb:GetItem") &&
            JSON.stringify(st.Resource).includes(catalogRef!.Ref),
        ),
      );
    expect(grantsCatalogGetItem).toBe(true);
  });
});
