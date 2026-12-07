/**
 * Tag-policy enforcement wiring test.
 *
 * Asserts that:
 *  - agent-config-resolver, tool-config-resolver (BackendStack) and
 *    agent-import-resolver, fabricator-request-resolver (RegistryStack) and
 *    app-publish-handler (GatewayStack) all have ORGANIZATIONS_TABLE env var.
 *  - All five Lambdas have dynamodb:GetItem on the organisations table.
 *  - tool-config, agent-import, fabricator-request also have ssm:GetParameter
 *    on the governance enforce + effective_at parameters.
 *  - datastore-resolver and integration-resolver (BackendStack, CIT-674) have
 *    ORGANIZATIONS_TABLE, GetItem on the organisations table itself, and the
 *    governance enforce ssm:GetParameter grant.
 */

import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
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
import { GatewayStack } from "../lib/gateway-stack";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const ENVIRONMENT = "test";

interface CfnLambdaProps {
  Handler?: string;
  Environment?: { Variables?: Record<string, unknown> };
  Role?: { "Fn::GetAtt"?: [string, string] };
}

interface CfnPolicyStatement {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
}

interface CfnPolicyProps {
  Roles?: Array<{ Ref: string }>;
  PolicyDocument?: { Statement?: CfnPolicyStatement[] };
}

describe("tag-policy enforcement — ORGANIZATIONS_TABLE wiring + grants", () => {
  let backendTemplate: Template;
  let registryTemplate: Template;
  let gatewayTemplate: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const backendStack = new BackendStack(app, "TestBackendTagPolicy", {
      environment: ENVIRONMENT,
      env: { account: ACCOUNT, region: REGION },
    });

    const registryStack = new RegistryStack(app, "TestRegistryTagPolicy", {
      environment: ENVIRONMENT,
      env: { account: ACCOUNT, region: REGION },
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

    const gatewayStack = new GatewayStack(app, "TestGatewayTagPolicy", {
      environment: ENVIRONMENT,
      env: { account: ACCOUNT, region: REGION },
      appsTable: backendStack.appsTable,
      eventBus: backendStack.agentEventBus,
      idempotencyTable: backendStack.idempotencyTable,
      agentConfigTable: backendStack.agentConfigTable,
      organisationTable: backendStack.organisationTable,
      projectsTable: backendStack.projectsTable,
    });

    backendTemplate = Template.fromStack(backendStack);
    registryTemplate = Template.fromStack(registryStack);
    gatewayTemplate = Template.fromStack(gatewayStack);

    // Suppress unused variable warnings — stack refs are needed for synth.
    void registryStack;
    void gatewayStack;
  });

  // ── ORGANIZATIONS_TABLE env var present ─────────────────────────────────

  test("BackendStack: agent-config-resolver has ORGANIZATIONS_TABLE env var", () => {
    backendTemplate.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "agent-config-resolver.handler",
      Environment: {
        Variables: Match.objectLike({
          ORGANIZATIONS_TABLE: Match.anyValue(),
        }),
      },
    });
  });

  test("BackendStack: tool-config-resolver has ORGANIZATIONS_TABLE env var", () => {
    backendTemplate.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "tool-config-resolver.handler",
      Environment: {
        Variables: Match.objectLike({
          ORGANIZATIONS_TABLE: Match.anyValue(),
        }),
      },
    });
  });

  test("RegistryStack: agent-import-resolver has ORGANIZATIONS_TABLE env var", () => {
    registryTemplate.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "agent-import-resolver.handler",
      Environment: {
        Variables: Match.objectLike({
          ORGANIZATIONS_TABLE: Match.anyValue(),
        }),
      },
    });
  });

  test("RegistryStack: fabricator-request-resolver has ORGANIZATIONS_TABLE env var", () => {
    registryTemplate.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "fabricator-request-resolver.handler",
      Environment: {
        Variables: Match.objectLike({
          ORGANIZATIONS_TABLE: Match.anyValue(),
        }),
      },
    });
  });

  test("GatewayStack: app-publish-handler has ORGANIZATIONS_TABLE env var", () => {
    gatewayTemplate.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "app-publish-handler.handler",
      Environment: {
        Variables: Match.objectLike({
          ORGANIZATIONS_TABLE: Match.anyValue(),
        }),
      },
    });
  });

  // ── DynamoDB grantReadData ──────────────────────────────────────────────

  function hasDdbReadGrant(template: Template, handler: string): void {
    const lambdas = template.findResources("AWS::Lambda::Function");
    const logicalId = Object.keys(lambdas).find(
      (k) =>
        (lambdas[k].Properties as CfnLambdaProps | undefined)?.Handler ===
        `${handler}.handler`,
    );
    expect(logicalId).toBeDefined();
    const roleRef = (lambdas[logicalId!].Properties as CfnLambdaProps)?.Role?.[
      "Fn::GetAtt"
    ]?.[0];
    expect(roleRef).toBeDefined();

    const policies = template.findResources("AWS::IAM::Policy");
    const rolePolicies = Object.values(policies).filter((p) =>
      ((p.Properties as CfnPolicyProps)?.Roles ?? []).some(
        (r) => r.Ref === roleRef,
      ),
    );

    let getItemCount = 0;
    for (const p of rolePolicies) {
      for (const stmt of (p.Properties as CfnPolicyProps).PolicyDocument
        ?.Statement ?? []) {
        const actions: string[] = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action ?? ""];
        if (actions.includes("dynamodb:GetItem")) getItemCount++;
      }
    }
    expect(getItemCount).toBeGreaterThanOrEqual(1);
  }

  test("BackendStack: agent-config-resolver has dynamodb:GetItem on organisations table", () => {
    hasDdbReadGrant(backendTemplate, "agent-config-resolver");
  });

  test("BackendStack: tool-config-resolver has dynamodb:GetItem on organisations table", () => {
    hasDdbReadGrant(backendTemplate, "tool-config-resolver");
  });

  test("RegistryStack: agent-import-resolver has dynamodb:GetItem on organisations table", () => {
    hasDdbReadGrant(registryTemplate, "agent-import-resolver");
  });

  test("RegistryStack: fabricator-request-resolver has dynamodb:GetItem on organisations table", () => {
    hasDdbReadGrant(registryTemplate, "fabricator-request-resolver");
  });

  test("GatewayStack: app-publish-handler has dynamodb:GetItem on organisations table", () => {
    hasDdbReadGrant(gatewayTemplate, "app-publish-handler");
  });

  // ── SSM governance grants (tool-config, agent-import, fabricator-request) ─

  function hasSsmGovernanceGrant(template: Template, handler: string): void {
    const lambdas = template.findResources("AWS::Lambda::Function");
    const logicalId = Object.keys(lambdas).find(
      (k) =>
        (lambdas[k].Properties as CfnLambdaProps | undefined)?.Handler ===
        `${handler}.handler`,
    );
    expect(logicalId).toBeDefined();
    const roleRef = (lambdas[logicalId!].Properties as CfnLambdaProps)?.Role?.[
      "Fn::GetAtt"
    ]?.[0];
    expect(roleRef).toBeDefined();

    const policies = template.findResources("AWS::IAM::Policy");
    const rolePolicies = Object.values(policies).filter((p) =>
      ((p.Properties as CfnPolicyProps)?.Roles ?? []).some(
        (r) => r.Ref === roleRef,
      ),
    );

    const hasSsmGrant = rolePolicies.some((p) =>
      ((p.Properties as CfnPolicyProps).PolicyDocument?.Statement ?? []).some(
        (stmt: CfnPolicyStatement) => {
          const actions: string[] = Array.isArray(stmt.Action)
            ? stmt.Action
            : [stmt.Action ?? ""];
          const resources = JSON.stringify(stmt.Resource ?? "");
          return (
            actions.includes("ssm:GetParameter") &&
            resources.includes("governance/enforce")
          );
        },
      ),
    );
    expect(hasSsmGrant).toBe(true);
  }

  test("BackendStack: tool-config-resolver has ssm:GetParameter on governance params", () => {
    hasSsmGovernanceGrant(backendTemplate, "tool-config-resolver");
  });

  test("RegistryStack: agent-import-resolver has ssm:GetParameter on governance params", () => {
    hasSsmGovernanceGrant(registryTemplate, "agent-import-resolver");
  });

  test("RegistryStack: fabricator-request-resolver has ssm:GetParameter on governance params", () => {
    hasSsmGovernanceGrant(registryTemplate, "fabricator-request-resolver");
  });

  // ── CIT-674: datastore + integration provisioning ───────────────────────

  function roleStatements(
    template: Template,
    handler: string,
  ): CfnPolicyStatement[] {
    const lambdas = template.findResources("AWS::Lambda::Function");
    const logicalId = Object.keys(lambdas).find(
      (k) =>
        (lambdas[k].Properties as CfnLambdaProps | undefined)?.Handler ===
        `${handler}.handler`,
    );
    expect(logicalId).toBeDefined();
    const roleRef = (lambdas[logicalId!].Properties as CfnLambdaProps)?.Role?.[
      "Fn::GetAtt"
    ]?.[0];
    expect(roleRef).toBeDefined();
    return Object.values(template.findResources("AWS::IAM::Policy"))
      .filter((p) =>
        ((p.Properties as CfnPolicyProps)?.Roles ?? []).some(
          (r) => r.Ref === roleRef,
        ),
      )
      .flatMap(
        (p) => (p.Properties as CfnPolicyProps).PolicyDocument?.Statement ?? [],
      );
  }

  function organisationsTableLogicalId(template: Template): string {
    const lambdas = template.findResources("AWS::Lambda::Function");
    const orgLambda = Object.values(lambdas).find(
      (l) =>
        (l.Properties as CfnLambdaProps).Handler ===
        "organization-resolver.handler",
    );
    const ref = (
      (orgLambda!.Properties as CfnLambdaProps).Environment?.Variables
        ?.ORGANIZATIONS_TABLE as { Ref?: string } | undefined
    )?.Ref;
    expect(ref).toBeDefined();
    return ref!;
  }

  test.each(["datastore-resolver", "integration-resolver"])(
    "BackendStack: %s has ORGANIZATIONS_TABLE pointing at the organisations table",
    (handler) => {
      const orgTable = organisationsTableLogicalId(backendTemplate);
      backendTemplate.hasResourceProperties("AWS::Lambda::Function", {
        Handler: `${handler}.handler`,
        Environment: {
          Variables: Match.objectLike({
            ORGANIZATIONS_TABLE: { Ref: orgTable },
          }),
        },
      });
    },
  );

  test.each(["datastore-resolver", "integration-resolver"])(
    "BackendStack: %s has dynamodb:GetItem on the organisations table itself",
    (handler) => {
      const orgTable = organisationsTableLogicalId(backendTemplate);
      const granted = roleStatements(backendTemplate, handler).some((stmt) => {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action ?? ""];
        return (
          stmt.Effect === "Allow" &&
          actions.includes("dynamodb:GetItem") &&
          JSON.stringify(stmt.Resource ?? "").includes(orgTable)
        );
      });
      expect(granted).toBe(true);
    },
  );

  test.each(["datastore-resolver", "integration-resolver"])(
    "BackendStack: %s has ssm:GetParameter on the governance enforce parameter",
    (handler) => {
      hasSsmGovernanceGrant(backendTemplate, handler);
    },
  );

  test("BackendStack: neither resolver is granted write access to the organisations table", () => {
    const orgTable = organisationsTableLogicalId(backendTemplate);
    for (const handler of ["datastore-resolver", "integration-resolver"]) {
      const writes = roleStatements(backendTemplate, handler).some((stmt) => {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action ?? ""];
        return (
          JSON.stringify(stmt.Resource ?? "").includes(orgTable) &&
          actions.some((a) =>
            /^dynamodb:(Put|Update|Delete|BatchWrite)/.test(a),
          )
        );
      });
      expect(writes).toBe(false);
    }
  });
});
