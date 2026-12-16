/**
 * CIT-847: the agent config resolver checks each integration a save adds
 * against the integrations table. The grant is one Query on the table's
 * IntegrationIdIndex, with no table-level access, and the function is told
 * the table name.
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

const POLICY = "AgentConfigResolverFunctionServiceRoleDefaultPolicy";
const FUNCTION = "AgentConfigResolverFunction";

interface IamStatement {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
}

type Resources = Record<
  string,
  {
    Type?: string;
    Properties?: {
      PolicyDocument?: { Statement?: IamStatement[] };
      Environment?: { Variables?: Record<string, unknown> };
    };
  }
>;

function synth(): Resources {
  const app = new cdk.App();
  const stack = new BackendStack(app, "AgentConfigIntegrationsStack", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
  });
  return Template.fromStack(stack).toJSON().Resources as Resources;
}

const actionsOf = (s: IamStatement): string[] =>
  ([] as string[]).concat(s.Action);

describe("agent config resolver: integrations lookup (CIT-847)", () => {
  const resources = synth();
  const policyKey = Object.keys(resources).find((k) => k.startsWith(POLICY));
  const statements =
    (policyKey && resources[policyKey].Properties?.PolicyDocument?.Statement) ||
    [];

  test("the function is told the integrations table", () => {
    const key = Object.keys(resources).find(
      (k) =>
        k.startsWith(FUNCTION) && resources[k].Type === "AWS::Lambda::Function",
    );
    expect(key).toBeDefined();
    const vars = resources[key!].Properties?.Environment?.Variables ?? {};
    expect(JSON.stringify(vars.INTEGRATIONS_TABLE)).toContain(
      "IntegrationsTable",
    );
  });

  test("it may Query the IntegrationIdIndex of the integrations table and nothing else on it", () => {
    const onIntegrations = statements.filter((s) =>
      JSON.stringify(s.Resource).includes("IntegrationsTable"),
    );
    expect(onIntegrations).toHaveLength(1);
    expect(actionsOf(onIntegrations[0])).toEqual(["dynamodb:Query"]);
    expect(onIntegrations[0].Effect).toBe("Allow");
    const resource = JSON.stringify(onIntegrations[0].Resource);
    expect(resource).toContain("/index/IntegrationIdIndex");
    expect(([] as unknown[]).concat(onIntegrations[0].Resource)).toHaveLength(
      1,
    );
  });
});
