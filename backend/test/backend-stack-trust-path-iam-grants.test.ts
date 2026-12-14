/**
 * The agent-config-resolver inspects an imported agent's execution role with
 * read-only IAM calls (computeTrustPath attestFromIam). Same-account roles are
 * read under the resolver's own role, so that role must be allowed every call
 * the inspection issues, including GetPolicy/GetPolicyVersion on AWS-managed
 * policies (literal `aws` account segment), and nothing that writes.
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

const ACCOUNT = "123456789012";

interface CfnStatement {
  Effect?: string;
  Action: string | string[];
  Resource?: unknown;
}

interface CfnResource {
  Type: string;
  Properties?: {
    Handler?: string;
    Role?: { "Fn::GetAtt"?: [string, string] };
    Roles?: Array<{ Ref?: string }>;
    PolicyDocument?: { Statement?: CfnStatement[] };
  };
}

function actionsOf(stmt: CfnStatement): string[] {
  return Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
}

function resourcesOf(stmt: CfnStatement): string[] {
  const r = stmt.Resource;
  return (Array.isArray(r) ? r : [r]).filter(
    (x): x is string => typeof x === "string",
  );
}

describe("BackendStack — agent-config-resolver IAM inspection grants", () => {
  let statements: CfnStatement[];

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "TestBackendStackTrustPathIam", {
      environment: "test",
      env: { account: ACCOUNT, region: "us-east-1" },
    });
    const resources = Template.fromStack(stack).toJSON().Resources as Record<
      string,
      CfnResource
    >;
    const fn = Object.values(resources).find(
      (r) =>
        r.Type === "AWS::Lambda::Function" &&
        r.Properties?.Handler === "agent-config-resolver.handler",
    );
    expect(fn).toBeDefined();
    const roleLogicalId = fn!.Properties?.Role?.["Fn::GetAtt"]?.[0];
    statements = [];
    for (const r of Object.values(resources)) {
      if (r.Type !== "AWS::IAM::Policy") continue;
      if (!r.Properties?.Roles?.some((role) => role.Ref === roleLogicalId)) {
        continue;
      }
      statements.push(...(r.Properties.PolicyDocument?.Statement ?? []));
    }
  });

  const grantedOn = (action: string): string[] =>
    statements
      .filter((s) => s.Effect === "Allow" && actionsOf(s).includes(action))
      .flatMap(resourcesOf);

  test.each([
    "iam:GetRole",
    "iam:GetRolePolicy",
    "iam:ListRolePolicies",
    "iam:ListAttachedRolePolicies",
  ])("%s is allowed on this account's roles", (action) => {
    expect(grantedOn(action)).toContain(`arn:aws:iam::${ACCOUNT}:role/*`);
  });

  test.each(["iam:GetPolicy", "iam:GetPolicyVersion"])(
    "%s is allowed on customer-managed and AWS-managed policies",
    (action) => {
      const resources = grantedOn(action);
      expect(resources).toContain(`arn:aws:iam::${ACCOUNT}:policy/*`);
      expect(resources).toContain("arn:aws:iam::aws:policy/*");
    },
  );

  test("no IAM write or PassRole action is granted to the resolver, except deleting citadel-imp-* invoke roles (CIT-218)", () => {
    const isWrite = (a: string) =>
      a.startsWith("iam:") &&
      !/^iam:(Get|List)[A-Za-z]*$/.test(a) &&
      a !== "iam:SimulatePrincipalPolicy";
    const writes = statements.flatMap(actionsOf).filter(isWrite);
    // The one write: removing the invoke role of an imported agent together
    // with the record. No create, no policy write, no PassRole.
    expect([...new Set(writes)].sort()).toEqual([
      "iam:DeleteRole",
      "iam:DeleteRolePolicy",
    ]);
    const deleteResources = statements
      .filter((s) => s.Effect === "Allow" && actionsOf(s).some(isWrite))
      .flatMap(resourcesOf);
    expect(deleteResources).toEqual([
      `arn:aws:iam::${ACCOUNT}:role/citadel-imp-*`,
    ]);
  });
});
