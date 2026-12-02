/**
 * Per-app manifest lock rows live in the AppsTable (utils/app-manifest-lock.ts).
 *  - The table enables DynamoDB TTL on `ttl` so lock rows nobody released are
 *    garbage collected (exclusion itself never depends on TTL).
 *  - Every Lambda that takes the lock can PutItem / UpdateItem / DeleteItem on
 *    the table: the workflow resolver (binding mirror) here, the registry
 *    resolver in registry-stack.test.ts, the intake resolver in
 *    services-stack-intake-apps-lock-grant.test.ts.
 */
import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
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

interface CfnIamStatement {
  Action: string | string[];
  Resource?: unknown;
}
interface CfnPolicy {
  Properties?: {
    Roles?: unknown;
    PolicyDocument?: { Statement?: CfnIamStatement[] };
  };
}

describe("BackendStack — AppsTable per-app manifest lock support", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "TestBackendStack", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
    });
    template = Template.fromStack(stack);
  });

  test("AppsTable enables DynamoDB TTL on the `ttl` attribute", () => {
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "citadel-apps-test",
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
    });
  });

  test("AppsTable key schema is unchanged: appId partition key, no sort key", () => {
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "citadel-apps-test",
      KeySchema: [{ AttributeName: "appId", KeyType: "HASH" }],
    });
  });

  test("workflow-resolver role can PutItem, UpdateItem and DeleteItem on the apps table", () => {
    const fns = template.findResources("AWS::Lambda::Function", {
      Properties: Match.objectLike({ Handler: "workflow-resolver.handler" }),
    });
    const fn = Object.values(fns)[0] as {
      Properties?: { Role?: { "Fn::GetAtt"?: [string, string] } };
    };
    const roleRef = fn.Properties?.Role?.["Fn::GetAtt"]?.[0];
    expect(roleRef).toBeDefined();

    const actions = Object.values(template.findResources("AWS::IAM::Policy"))
      .filter((p) =>
        JSON.stringify((p as CfnPolicy).Properties?.Roles).includes(
          roleRef as string,
        ),
      )
      .flatMap(
        (p) => (p as CfnPolicy).Properties?.PolicyDocument?.Statement ?? [],
      )
      .filter((st) => JSON.stringify(st.Resource ?? "").includes("AppsTable"))
      .flatMap((st) => (Array.isArray(st.Action) ? st.Action : [st.Action]));
    for (const action of [
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
    ]) {
      expect(actions).toContain(action);
    }
  });
});
