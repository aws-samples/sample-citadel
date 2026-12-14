/**
 * CIT-813: the integration resolver tests a capability broker integration by
 * reading the broker's function URL configuration. The grant is one read
 * action on the platform's own brokers of this environment. It adds no invoke
 * action and no sts:AssumeRole.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as path from "path";
import { scaffoldBackendAssetDirs } from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

const EXTRA_ASSET_DIRS = [
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
];
for (const dir of EXTRA_ASSET_DIRS) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";

jest.setTimeout(60000);

const ACCOUNT_ID = "123456789012";
const REGION = "us-east-1";
const POLICY = "IntegrationResolverFunctionServiceRoleDefaultPolicy";

interface IamStatement {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
}

function resolverStatements(): IamStatement[] {
  const app = new cdk.App();
  const stack = new BackendStack(app, "BrokerUrlReadGrantStack", {
    environment: "test",
    env: { account: ACCOUNT_ID, region: REGION },
  });
  const resources = Template.fromStack(stack).toJSON().Resources as Record<
    string,
    { Properties?: { PolicyDocument?: { Statement?: IamStatement[] } } }
  >;
  const key = Object.keys(resources).find((k) => k.startsWith(POLICY));
  if (!key) throw new Error("integration resolver policy not found");
  return resources[key].Properties?.PolicyDocument?.Statement ?? [];
}

const actionsOf = (s: IamStatement): string[] =>
  ([] as string[]).concat(s.Action);

describe("integration resolver: broker function URL read (CIT-813)", () => {
  const statements = resolverStatements();
  const lambdaStatements = statements.filter((s) =>
    actionsOf(s).some((a) => a.startsWith("lambda:")),
  );

  test("holds exactly one lambda statement: lambda:GetFunctionUrlConfig", () => {
    expect(lambdaStatements).toHaveLength(1);
    expect(actionsOf(lambdaStatements[0])).toEqual([
      "lambda:GetFunctionUrlConfig",
    ]);
    expect(lambdaStatements[0].Effect).toBe("Allow");
  });

  test("the grant covers only citadel-cap functions of this account, region and environment", () => {
    expect(JSON.stringify(lambdaStatements[0].Resource)).toContain(
      `arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:citadel-cap-*-test`,
    );
    expect(([] as unknown[]).concat(lambdaStatements[0].Resource)).toHaveLength(
      1,
    );
  });

  test("the resolver still holds no invoke action and no sts:AssumeRole", () => {
    const all = statements.flatMap(actionsOf);
    expect(all.filter((a) => /^lambda:Invoke/.test(a))).toEqual([]);
    expect(all).not.toContain("sts:AssumeRole");
  });
});
