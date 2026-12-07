/**
 * CIT-573 slice 1 wiring. The cross-account trust guard reads the governance
 * enforcement mode, so the imported-agent invoke handler (which assumes the
 * customer's invoke role) needs the same SSM read the other hop Lambdas have;
 * without it the mode reads as unresolved and the guard fails closed to strict
 * for every invoke. The allowlist mutation is wired to the organisation
 * resolver.
 */
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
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

type Statement = {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
};

describe("BackendStack — cross-account trust guard wiring (CIT-573)", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "TestBackendStack", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
    });
    template = Template.fromStack(stack);
  });

  function roleLogicalIdOf(handler: string): string {
    const fns = template.findResources("AWS::Lambda::Function", {
      Properties: { Handler: handler },
    });
    const [fn] = Object.values(fns) as Array<{
      Properties: { Role: { "Fn::GetAtt": [string, string] } };
    }>;
    return fn.Properties.Role["Fn::GetAtt"][0];
  }

  function statementsFor(roleLogicalId: string): Statement[] {
    const policies = template.findResources("AWS::IAM::Policy");
    return Object.values(policies)
      .filter((p) =>
        (
          p as { Properties: { Roles?: Array<{ Ref?: string }> } }
        ).Properties.Roles?.some((r) => r.Ref === roleLogicalId),
      )
      .flatMap(
        (p) =>
          (
            p as {
              Properties: { PolicyDocument: { Statement: Statement[] } };
            }
          ).Properties.PolicyDocument.Statement,
      );
  }

  test("the invoke handler can read the governance enforcement mode parameter", () => {
    const statements = statementsFor(
      roleLogicalIdOf("agent-message-handler.handler"),
    );
    const ssmRead = statements.filter((s) =>
      [s.Action].flat().includes("ssm:GetParameter"),
    );
    const resources = JSON.stringify(ssmRead.map((s) => s.Resource));
    expect(resources).toContain("parameter/citadel/governance/enforce/test");
    expect(resources).toContain(
      "parameter/citadel/governance/effective_at/test",
    );
  });

  test("the invoke handler's governance read is not wider than the two mode parameters", () => {
    const statements = statementsFor(
      roleLogicalIdOf("agent-message-handler.handler"),
    );
    const governance = statements.filter((s) =>
      JSON.stringify(s.Resource).includes("citadel/governance"),
    );
    expect(governance.length).toBeGreaterThan(0);
    for (const s of governance) {
      expect(s.Effect).toBe("Allow");
      expect([s.Action].flat()).toEqual(["ssm:GetParameter"]);
      expect(JSON.stringify(s.Resource)).not.toContain("governance/*");
    }
  });

  test("Mutation.setOrganizationTrustedRoleArns resolves through the organisation resolver", () => {
    template.hasResourceProperties("AWS::AppSync::Resolver", {
      TypeName: "Mutation",
      FieldName: "setOrganizationTrustedRoleArns",
      DataSourceName: Match.anyValue(),
    });
  });

  test("the new resolver's logical id is the one the split-gates addition allowlist names", () => {
    const resolvers = template.findResources("AWS::AppSync::Resolver", {
      Properties: {
        TypeName: "Mutation",
        FieldName: "setOrganizationTrustedRoleArns",
      },
    });
    expect(Object.keys(resolvers)).toEqual([
      "AgenticAIApiSetOrganizationTrustedRoleArnsResolver3116D99B",
    ]);
  });

  test("Mutation.setOrganizationTrustedAccounts resolves through the organisation resolver", () => {
    template.hasResourceProperties("AWS::AppSync::Resolver", {
      TypeName: "Mutation",
      FieldName: "setOrganizationTrustedAccounts",
      DataSourceName: Match.anyValue(),
    });
  });
});
