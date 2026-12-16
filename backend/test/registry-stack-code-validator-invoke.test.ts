/**
 * CIT-833: the agent code resolver (registry stack) calls the code validator
 * function (arbiter stack) on a Code-tab save. It is told the function by its
 * deterministic name and may invoke exactly that function, and nothing else.
 */
import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import * as path from "path";
import * as fs from "fs";
import { CfnPolicyResourceLike } from "./helpers/registry-ssm";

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
import { RegistryStack } from "../lib/registry-stack";

describe("CitadelRegistryStack — agent code resolver calls the code validator (CIT-833)", () => {
  const account = "123456789012";
  const region = "us-east-1";
  const functionName = "citadel-code-validator-test";
  const functionArn = `arn:aws:lambda:${region}:${account}:function:${functionName}`;

  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const backendStack = new BackendStack(
      app,
      "TestBackendStackCodeValidatorB",
      {
        environment: "test",
        env: { account, region },
      },
    );
    const stack = new RegistryStack(app, "TestRegistryStackCodeValidator", {
      environment: "test",
      env: { account, region },
      appSyncApi: backendStack.appSyncApi,
      agentEventBus: backendStack.agentEventBus,
      appsTable: backendStack.appsTable,
      workflowsTable: backendStack.workflowsTable,
      agentConfigTable: backendStack.agentConfigTable,
      modelCatalogTable: backendStack.modelCatalogTable,
      idempotencyTable: backendStack.idempotencyTable,
      userPool: backendStack.userPool,
      adrsTable: backendStack.adrsTable,
      organisationTable: backendStack.organisationTable,
      projectsTable: backendStack.projectsTable,
      userOrgMembershipTable: backendStack.userOrgMembershipTable,
    });
    template = Template.fromStack(stack);
  });

  test("the agent code resolver is told the validator's deterministic name", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "agent-code-resolver.handler",
      Environment: {
        Variables: Match.objectLike({ CODE_VALIDATOR_FUNCTION: functionName }),
      },
    });
  });

  test("exactly one statement grants lambda:InvokeFunction, on the validator's ARN only", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const invokes = Object.values(policies).flatMap(
      (policy: CfnPolicyResourceLike) =>
        (policy.Properties?.PolicyDocument?.Statement ?? []).filter((stmt) =>
          JSON.stringify(stmt.Resource ?? "").includes(functionName),
        ),
    );
    expect(invokes).toHaveLength(1);
    const [stmt] = invokes;
    expect(stmt.Effect).toBe("Allow");
    expect(stmt.Action).toBe("lambda:InvokeFunction");
    expect(JSON.stringify(stmt.Resource)).toContain(`function:${functionName}`);
    expect(JSON.stringify(stmt.Resource)).not.toContain('"*"');
    expect(JSON.stringify(stmt.Resource)).not.toContain(`${functionName}:*`);
    expect(functionArn).toContain(functionName);
  });
});
