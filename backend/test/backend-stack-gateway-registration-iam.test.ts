/**
 * CIT-740: deleteIntegration hands the teardown to gatewayRegistrationHandler
 * (integration.disconnect.requested, keepResources=false). That handler deletes
 * the integration's secret (`/citadel/integrations/<org>/<type>-<id>`) and the
 * SSM parameters under the same prefix, then the DynamoDB row. Its role must
 * allow exactly those deletes, scoped to that name prefix, or the stored
 * third-party credentials outlive the integration.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as path from "path";

for (const dir of [
  path.resolve(__dirname, "../src/schema"),
  path.resolve(__dirname, "../dist/lambda"),
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";

jest.setTimeout(60000);

type Json = Record<string, unknown>;

describe("BackendStack: gateway registration handler teardown IAM (CIT-740)", () => {
  const account = "123456789012";
  const region = "us-east-1";
  const SECRET_ARN = `arn:aws:secretsmanager:${region}:${account}:secret:/citadel/integrations/*`;
  const PARAM_ARN = `arn:aws:ssm:${region}:${account}:parameter/citadel/integrations/*`;
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "TestBackendStackGatewayRegIam", {
      environment: "test",
      env: { account, region },
    });
    template = Template.fromStack(stack);
  });

  function handlerStatements(): Json[] {
    const fn = Object.values(template.findResources("AWS::Lambda::Function"))
      .map((r) => r as Json)
      .find(
        (r) =>
          (r.Properties as Json).Handler ===
          "gateway-registration-handler.handler",
      );
    if (!fn) throw new Error("no gateway-registration-handler function");
    const roleRef = ((fn.Properties as Json).Role as Json)["Fn::GetAtt"] as [
      string,
      string,
    ];
    return Object.values(template.findResources("AWS::IAM::Policy"))
      .map((p) => p as Json)
      .filter((p) =>
        (((p.Properties as Json).Roles as Json[]) ?? []).some(
          (r) => r.Ref === roleRef[0],
        ),
      )
      .flatMap(
        (p) =>
          (((p.Properties as Json).PolicyDocument as Json)
            .Statement as Json[]) ?? [],
      );
  }

  const actionsOf = (st: Json): string[] =>
    ([] as string[]).concat((st.Action as string | string[]) ?? []);
  const resourcesOf = (st: Json): unknown[] =>
    ([] as unknown[]).concat(st.Resource ?? []);
  const allowing = (action: string): Json[] =>
    handlerStatements().filter(
      (st) => st.Effect === "Allow" && actionsOf(st).includes(action),
    );

  test("can delete integration secrets, on the integrations name prefix only", () => {
    const grants = allowing("secretsmanager:DeleteSecret");
    expect(grants).toHaveLength(1);
    expect(resourcesOf(grants[0])).toEqual([SECRET_ARN]);
  });

  test("can delete SSM parameters under the integrations prefix, and only delete them", () => {
    const grants = allowing("ssm:DeleteParameter").filter((st) =>
      resourcesOf(st).includes(PARAM_ARN),
    );
    expect(grants).toHaveLength(1);
    expect(actionsOf(grants[0])).toEqual(["ssm:DeleteParameter"]);
    expect(resourcesOf(grants[0])).toEqual([PARAM_ARN]);
  });

  test("never gets secret or parameter deletes on a wildcard resource", () => {
    for (const action of [
      "secretsmanager:DeleteSecret",
      "ssm:DeleteParameter",
    ]) {
      for (const st of allowing(action)) {
        expect(resourcesOf(st)).not.toContain("*");
      }
    }
  });

  test("still reads integration secrets and keeps its gateway parameter grants", () => {
    expect(allowing("secretsmanager:GetSecretValue")).toHaveLength(1);
    const gatewayParam = allowing("ssm:DeleteParameter").some((st) =>
      resourcesOf(st).includes(
        `arn:aws:ssm:${region}:${account}:parameter/citadel/gateway/*`,
      ),
    );
    expect(gatewayParam).toBe(true);
  });
});
