/**
 * The fabricator request resolver checks the Project a Create Worker request
 * names against the caller's organisation (CIT-850,
 * `assertProjectOrgAccess`), so its function needs the projects table's name,
 * a read of one row of it, and the role gate's mode (a platform admin is
 * confined to its own organisation under strict). Nothing wider: the apps
 * table is still not given to this function.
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

type Json = Record<string, any>;

describe("CitadelRegistryStack: fabricator request resolver checks the named project (CIT-850)", () => {
  const account = "123456789012";
  const region = "us-east-1";

  let template: Template;

  function resolverFunction(): { id: string; props: Json } {
    const fns = template.findResources("AWS::Lambda::Function", {
      Properties: { Handler: "fabricator-request-resolver.handler" },
    });
    const ids = Object.keys(fns);
    expect(ids).toHaveLength(1);
    return { id: ids[0], props: fns[ids[0]].Properties };
  }

  function statementsOfResolverRole(): Json[] {
    const roleId = (resolverFunction().props.Role as Json)["Fn::GetAtt"][0];
    const policies = template.findResources("AWS::IAM::Policy");
    return Object.values(policies)
      .filter((policy: CfnPolicyResourceLike) =>
        (policy.Properties?.Roles ?? []).some(
          (r: Json) => r.Ref === roleId,
        ),
      )
      .flatMap(
        (policy: CfnPolicyResourceLike) =>
          policy.Properties?.PolicyDocument?.Statement ?? [],
      );
  }

  beforeAll(() => {
    const app = new cdk.App();
    const backendStack = new BackendStack(app, "TestBackendStackFabProject", {
      environment: "test",
      env: { account, region },
    });
    const stack = new RegistryStack(app, "TestRegistryStackFabProject", {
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

  test("the resolver has PROJECTS_TABLE set to the projects table's name", () => {
    const vars = resolverFunction().props.Environment.Variables as Json;
    // The table belongs to BackendStack; the name arrives as its export.
    expect(JSON.stringify(vars.PROJECTS_TABLE)).toMatch(
      /ExportsOutputRefProjectsTable/,
    );
  });

  test("the resolver has the role gate's mode parameter", () => {
    const vars = resolverFunction().props.Environment.Variables as Json;
    expect(vars.ROLE_GATE_PARAMETER).toBe("/citadel/authz/role-gate/test");
    expect(vars.ENVIRONMENT).toBe("test");
  });

  test("the only grant on the projects table is GetItem on that table", () => {
    const stmts = statementsOfResolverRole().filter((s) =>
      JSON.stringify(s.Resource ?? "").includes("ProjectsTable"),
    );
    expect(stmts).toHaveLength(1);
    const [stmt] = stmts;
    expect(stmt.Effect).toBe("Allow");
    expect(stmt.Action).toBe("dynamodb:GetItem");
    expect(JSON.stringify(stmt.Resource)).toMatch(/ProjectsTable.*Arn/);
    expect(JSON.stringify(stmt.Resource)).not.toContain('"*"');
  });

  test("the resolver may read the role gate's mode parameter and no other role-gate parameter", () => {
    const stmts = statementsOfResolverRole().filter((s) =>
      JSON.stringify(s.Resource ?? "").includes("/citadel/authz/role-gate/test"),
    );
    expect(stmts).toHaveLength(1);
    expect(stmts[0].Action).toBe("ssm:GetParameter");
  });

  test("the resolver is still not given the apps table", () => {
    const vars = resolverFunction().props.Environment.Variables as Json;
    expect(vars).not.toHaveProperty("APPS_TABLE");
    template.hasResourceProperties(
      "AWS::Lambda::Function",
      Match.objectLike({ Handler: "fabricator-request-resolver.handler" }),
    );
  });
});
