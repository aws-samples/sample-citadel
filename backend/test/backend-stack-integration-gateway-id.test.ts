/**
 * CIT-475: updateIntegration moves a live MCP gateway target to the new
 * serverUrl, so the integration resolver reads the shared gateway's id. The id
 * is published to SSM at `/citadel/gateway-id-<env>` after deploy, and the
 * function carries its name in GATEWAY_ID_PARAM. It needs a read of exactly
 * that parameter (not the `/citadel/gateway-id-*` wildcard the registration
 * handler holds) and UpdateGatewayTarget on the gateway.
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

type Json = Record<string, unknown>;

describe("BackendStack: integration resolver gateway id read (CIT-475)", () => {
  const account = "123456789012";
  const region = "us-east-1";
  const PARAM_NAME = "/citadel/gateway-id-test";
  const PARAM_ARN = `arn:aws:ssm:${region}:${account}:parameter${PARAM_NAME}`;
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "TestBackendStackGatewayId", {
      environment: "test",
      env: { account, region },
    });
    template = Template.fromStack(stack);
  });

  function statements(handler: string): Json[] {
    const fn = Object.values(template.findResources("AWS::Lambda::Function"))
      .map((r) => r as Json)
      .find((r) => (r.Properties as Json).Handler === handler);
    if (!fn) throw new Error(`no function with handler ${handler}`);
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

  test("names the gateway id parameter in GATEWAY_ID_PARAM", () => {
    const fn = Object.values(template.findResources("AWS::Lambda::Function"))
      .map((r) => r as Json)
      .find(
        (r) =>
          (r.Properties as Json).Handler === "integration-resolver.handler",
      );
    const env = ((fn!.Properties as Json).Environment as Json)
      .Variables as Json;
    expect(env.GATEWAY_ID_PARAM).toBe(PARAM_NAME);
  });

  test("can read exactly the gateway id parameter, with no wildcard", () => {
    const reads = statements("integration-resolver.handler").filter(
      (st) =>
        st.Effect === "Allow" &&
        actionsOf(st).includes("ssm:GetParameter") &&
        JSON.stringify(st.Resource).includes("gateway-id"),
    );
    expect(reads).toHaveLength(1);
    expect(actionsOf(reads[0])).toEqual(["ssm:GetParameter"]);
    expect(reads[0].Resource).toBe(PARAM_ARN);
  });

  test("can update gateway targets", () => {
    const grants = statements("integration-resolver.handler").some((st) =>
      actionsOf(st).includes("bedrock-agentcore:UpdateGatewayTarget"),
    );
    expect(grants).toBe(true);
  });

  // CIT-600: compensation and the Confluence target re-sync.
  test("can move a secret's AWSCURRENT label back, on integration secrets only", () => {
    const grants = statements("integration-resolver.handler").filter(
      (st) =>
        st.Effect === "Allow" &&
        actionsOf(st).includes("secretsmanager:UpdateSecretVersionStage"),
    );
    expect(grants).toHaveLength(1);
    expect(JSON.stringify(grants[0].Resource)).toContain(
      "secret:/citadel/integrations/*",
    );
  });

  test("can read the Confluence OpenAPI schema from the schemas bucket", () => {
    const grants = statements("integration-resolver.handler").filter(
      (st) => st.Effect === "Allow" && actionsOf(st).includes("s3:GetObject"),
    );
    expect(grants).toHaveLength(1);
    expect(actionsOf(grants[0])).toEqual(["s3:GetObject"]);
    expect(grants[0].Resource).toBe(
      `arn:aws:s3:::citadel-schemas-test-${account}-${region}/*`,
    );
  });
});
