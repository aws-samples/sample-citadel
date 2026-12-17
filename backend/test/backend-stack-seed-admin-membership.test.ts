/**
 * CIT-857: the seed-admin-user function writes the seeded admin's
 * UserOrgMembership row. The function therefore needs the membership table
 * name in its environment and `dynamodb:PutItem` on that one table, and
 * nothing wider.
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

describe("BackendStack seed-admin-user membership row (CIT-857)", () => {
  let template: Template;
  let seedLogicalId: string;
  let seedFn: Json;

  beforeAll(() => {
    const app = new cdk.App({
      context: { adminEmail: "test-admin@example.com" },
    });
    const stack = new BackendStack(app, "TestSeedAdminStack", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
    });
    template = Template.fromStack(stack);
    const fns = template.findResources("AWS::Lambda::Function");
    const hit = Object.entries(fns).find(([id]) =>
      id.startsWith("SeedAdminUserFunction"),
    );
    if (!hit) throw new Error("SeedAdminUserFunction not found");
    [seedLogicalId, seedFn] = hit as [string, Json];
  });

  function tableLogicalId(): string {
    const tables = template.findResources("AWS::DynamoDB::Table");
    const hit = Object.entries(tables).find(
      ([, t]) =>
        (t as Json).Properties.TableName === "citadel-user-org-membership-test",
    );
    if (!hit) throw new Error("membership table not found");
    return hit[0];
  }

  test("the function receives the membership table name", () => {
    const env = seedFn.Properties.Environment.Variables;
    expect(env.USER_ORG_MEMBERSHIP_TABLE).toEqual({ Ref: tableLogicalId() });
  });

  function seedPolicyStatements(): Json[] {
    const roleRef = seedFn.Properties.Role["Fn::GetAtt"][0];
    const policies = template.findResources("AWS::IAM::Policy");
    return Object.values(policies)
      .filter((p) =>
        ((p as Json).Properties.Roles as Json[]).some((r) => r.Ref === roleRef),
      )
      .flatMap((p) => (p as Json).Properties.PolicyDocument.Statement);
  }

  test("the function may PutItem on the membership table only", () => {
    const putStatements = seedPolicyStatements().filter((s) =>
      [].concat(s.Action).some((a: string) => a.startsWith("dynamodb:")),
    );
    expect(putStatements).toHaveLength(1);
    const st = putStatements[0];
    expect(st.Effect).toBe("Allow");
    expect(st.Action).toBe("dynamodb:PutItem");
    expect(st.Resource).toEqual({
      "Fn::GetAtt": [tableLogicalId(), "Arn"],
    });
  });

  test("no other statement of the function reaches DynamoDB", () => {
    const wildcard = seedPolicyStatements().filter((s) =>
      [].concat(s.Action).includes("dynamodb:*"),
    );
    expect(wildcard).toHaveLength(0);
    expect(seedLogicalId).toMatch(/^SeedAdminUserFunction/);
  });
});
