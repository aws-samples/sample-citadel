/**
 * Role gate wiring for registry-agent-record-resolver (CIT-721).
 *
 * bindWorkflowToApp calls the workflow write gate (utils/write-gate.ts) for a
 * workflow that has no app yet. The gate reads the role-gate mode parameter,
 * the live-membership mode parameter and the caller's membership row. Without
 * ROLE_GATE_PARAMETER the mode resolves to strict whatever the stage, so the
 * resolver needs all three environment variables and the two scoped reads.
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

describe("registry-agent-record-resolver: role gate wiring", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const env = { account: "123456789012", region: "us-east-1" };
    const backendStack = new BackendStack(app, "TestBackendRoleGate", {
      environment: "test",
      env,
    });
    const registryStack = new RegistryStack(app, "TestRegistryRoleGate", {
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

  function resolver(): CfnLambdaProps {
    const fns = template.findResources("AWS::Lambda::Function");
    const id = Object.keys(fns).find(
      (k) => (fns[k].Properties as CfnLambdaProps).Handler === HANDLER,
    );
    expect(id).toBeDefined();
    return fns[id!].Properties as CfnLambdaProps;
  }

  function statements(): Array<{ actions: string[]; resource: string }> {
    const roleRef = resolver().Role?.["Fn::GetAtt"]?.[0];
    expect(roleRef).toBeDefined();
    return Object.values(template.findResources("AWS::IAM::Policy"))
      .filter((p) =>
        ((p.Properties as CfnPolicyProps).Roles ?? []).some(
          (r) => r.Ref === roleRef,
        ),
      )
      .flatMap(
        (p) => (p.Properties as CfnPolicyProps).PolicyDocument?.Statement ?? [],
      )
      .map((s) => ({
        actions: Array.isArray(s.Action) ? s.Action : [s.Action ?? ""],
        resource: JSON.stringify(s.Resource),
      }));
  }

  test("names the role-gate parameter, the live-membership parameter and the membership table", () => {
    const vars = resolver().Environment?.Variables;
    expect(vars?.ROLE_GATE_PARAMETER).toBe("/citadel/authz/role-gate/test");
    expect(vars?.LIVE_MEMBERSHIP_PARAMETER).toBe(
      "/citadel/authz/live-membership/test",
    );
    expect(vars).toHaveProperty("USER_ORG_MEMBERSHIP_TABLE");
    expect(vars?.ENVIRONMENT).toBe("test");
  });

  test.each(["role-gate", "live-membership"])(
    "can read only the %s parameter from SSM, with no wildcard",
    (name) => {
      const hit = statements().filter(
        (s) =>
          s.actions.includes("ssm:GetParameter") &&
          s.resource.includes(`parameter/citadel/authz/${name}/test`),
      );
      expect(hit).toHaveLength(1);
      expect(hit[0].resource).not.toContain("*");
    },
  );

  test("reads the caller's membership row with GetItem only", () => {
    const hit = statements().filter((s) =>
      s.resource.includes("UserOrgMembership"),
    );
    const actions = hit.flatMap((s) => s.actions);
    expect(actions).toContain("dynamodb:GetItem");
    expect(
      actions.filter((a) => /Scan|Query|Put|Update|Delete|Write/.test(a)),
    ).toEqual([]);
  });
});

describe("fabrication-event subscription authorizer: role gate wiring (CIT-657 PR 7)", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const env = { account: "123456789012", region: "us-east-1" };
    const backendStack = new BackendStack(app, "TestBackendChatterGate", {
      environment: "test",
      env,
    });
    const registryStack = new RegistryStack(app, "TestRegistryChatterGate", {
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

  function authorizer(): CfnLambdaProps {
    const fns = template.findResources("AWS::Lambda::Function");
    const hits = Object.values(fns)
      .map((f) => f.Properties as CfnLambdaProps)
      .filter((p) => p.Handler === "chatter-subscription-authorizer.handler");
    expect(hits).toHaveLength(1);
    return hits[0];
  }

  test("names the role-gate parameter and the environment", () => {
    const vars = authorizer().Environment?.Variables;
    expect(vars?.ROLE_GATE_PARAMETER).toBe("/citadel/authz/role-gate/test");
    expect(vars?.ENVIRONMENT).toBe("test");
  });

  test("can read only the role-gate parameter from SSM, with no wildcard", () => {
    const roleRef = authorizer().Role?.["Fn::GetAtt"]?.[0];
    const hit = Object.values(template.findResources("AWS::IAM::Policy"))
      .filter((p) =>
        ((p.Properties as CfnPolicyProps).Roles ?? []).some(
          (r) => r.Ref === roleRef,
        ),
      )
      .flatMap(
        (p) => (p.Properties as CfnPolicyProps).PolicyDocument?.Statement ?? [],
      )
      .filter((s) =>
        JSON.stringify(s.Resource).includes(
          "parameter/citadel/authz/role-gate/test",
        ),
      );
    expect(hit).toHaveLength(1);
    expect(hit[0].Action).toBe("ssm:GetParameter");
    expect(JSON.stringify(hit[0].Resource)).not.toContain("*");
  });
});
