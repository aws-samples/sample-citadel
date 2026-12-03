/**
 * Organisation lookup wiring for registry-agent-record-resolver.
 *
 * assertAgentBindableToApp accepts organisation ids that differ only by
 * letter case when the organisations table proves they are one organisation
 * (utils/org-identity.ts). The resolver needs ORGANIZATIONS_TABLE and a
 * dynamodb:Scan grant on that table. Without them the lookup fails closed and
 * a case-only difference keeps refusing the bind.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as path from "path";
import * as fs from "fs";

const assetDirs = [
  path.resolve(__dirname, "../dist/lambda"),
  path.resolve(__dirname, "../src/schema"),
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
];
for (const dir of assetDirs) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";
import { RegistryStack } from "../lib/registry-stack";

const HANDLER = "registry-agent-record-resolver.handler";

interface CfnLambdaProps {
  Handler?: string;
  Environment?: { Variables?: Record<string, unknown> };
  Role?: { "Fn::GetAtt"?: [string, string] };
}

interface CfnPolicyProps {
  Roles?: Array<{ Ref: string }>;
  PolicyDocument?: {
    Statement?: Array<{ Action?: string | string[]; Resource?: unknown }>;
  };
}

describe("registry-agent-record-resolver: organisation lookup wiring", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const env = { account: "123456789012", region: "us-east-1" };
    const backendStack = new BackendStack(app, "TestBackendOrgLookup", {
      environment: "test",
      env,
    });
    const registryStack = new RegistryStack(app, "TestRegistryOrgLookup", {
      environment: "test",
      env,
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
    template = Template.fromStack(registryStack);
  });

  function resolver(): { id: string; props: CfnLambdaProps } {
    const fns = template.findResources("AWS::Lambda::Function");
    const id = Object.keys(fns).find(
      (k) => (fns[k].Properties as CfnLambdaProps).Handler === HANDLER,
    );
    expect(id).toBeDefined();
    return { id: id!, props: fns[id!].Properties as CfnLambdaProps };
  }

  test("has the ORGANIZATIONS_TABLE environment variable", () => {
    expect(resolver().props.Environment?.Variables).toHaveProperty(
      "ORGANIZATIONS_TABLE",
    );
  });

  test("can Scan the organisations table, and only read it", () => {
    const roleRef = resolver().props.Role?.["Fn::GetAtt"]?.[0];
    expect(roleRef).toBeDefined();
    const policies = Object.values(template.findResources("AWS::IAM::Policy"));
    const statements = policies
      .filter((p) =>
        ((p.Properties as CfnPolicyProps).Roles ?? []).some(
          (r) => r.Ref === roleRef,
        ),
      )
      .flatMap(
        (p) => (p.Properties as CfnPolicyProps).PolicyDocument?.Statement ?? [],
      )
      .filter((s) => JSON.stringify(s.Resource).includes("OrganisationTable"));

    const actions = statements.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action ?? ""],
    );
    expect(actions).toContain("dynamodb:Scan");
    expect(actions.filter((a) => /Put|Update|Delete|Write/.test(a))).toEqual(
      [],
    );
  });
});
