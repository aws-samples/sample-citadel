/**
 * The fabricator request resolver checks the integrations a request ticks
 * against the caller's organisation (CIT-831), so its function needs the
 * integrations table name and a read grant on the `IntegrationIdIndex` of that
 * table and nothing else on it. The table is created by BackendStack and is
 * referenced by its deterministic name, as the fabrication-jobs table is.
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

describe("CitadelRegistryStack — fabricator request resolver reads integrations (CIT-831)", () => {
  const account = "123456789012";
  const region = "us-east-1";
  const tableName = "citadel-integrations-test";

  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const backendStack = new BackendStack(app, "TestBackendStackFabIntegrationsB", {
      environment: "test",
      env: { account, region },
    });
    const stack = new RegistryStack(app, "TestRegistryStackFabIntegrations", {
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

  test("the request resolver has INTEGRATIONS_TABLE set to the deterministic table name", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "fabricator-request-resolver.handler",
      Environment: {
        Variables: Match.objectLike({ INTEGRATIONS_TABLE: tableName }),
      },
    });
  });

  test("the only grant on the integrations table is Query on its IntegrationIdIndex", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const statements = Object.values(policies).flatMap(
      (policy: CfnPolicyResourceLike) =>
        (policy.Properties?.PolicyDocument?.Statement ?? []).filter((stmt) =>
          JSON.stringify(stmt.Resource ?? "").includes(tableName),
        ),
    );
    expect(statements).toHaveLength(1);
    const [stmt] = statements;
    expect(stmt.Effect).toBe("Allow");
    expect(stmt.Action).toBe("dynamodb:Query");
    expect(JSON.stringify(stmt.Resource)).toContain(
      `table/${tableName}/index/IntegrationIdIndex`,
    );
    expect(JSON.stringify(stmt.Resource)).not.toContain('"*"');
  });
});
