/**
 * CIT-218 — AgentImportResolver invoke grants (replaces the CIT-176 scoping
 * guard for the account-wide invoke allows).
 *
 * The resolver holds no `lambda:InvokeFunction`, `execute-api:Invoke`,
 * `bedrock-agentcore:Invoke*` or `bedrock:InvokeAgent` of its own. An approved
 * platform-account import is invoked under its own `citadel-imp-<id>` role:
 * the resolver may create or write such a role only while it carries the
 * import permissions boundary, may delete and tag these roles, and may assume
 * them (and no other role of this account). Cross-account roles are still
 * assumed only with an external id.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as path from "path";
import { scaffoldBackendAssetDirs } from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

import { RegistryStack } from "../lib/registry-stack";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const MESSAGE_HANDLER_ROLE = `arn:aws:iam::${ACCOUNT}:role/message-handler-role`;
const IMPORT_BOUNDARY = `arn:aws:iam::${ACCOUNT}:policy/citadel-boundary-imp-test`;

interface CfnIamStatement {
  Effect?: string;
  Action: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, string>>;
  [key: string]: unknown;
}

interface CfnIamPolicyResource {
  Properties?: {
    Roles?: Array<{ Ref?: string }>;
    PolicyDocument?: {
      Statement?: CfnIamStatement[];
    };
  };
}

interface CfnLambdaFunctionResource {
  Properties?: {
    Handler?: string;
    Role?: { "Fn::GetAtt"?: [string, string] };
  };
}

function actionsOf(stmt: CfnIamStatement): string[] {
  return Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
}

describe("CIT-218 — AgentImportResolver invoke grants and invoke roles", () => {
  let importPolicyStatements: CfnIamStatement[];
  let importEnvironment: Record<string, unknown>;

  beforeAll(() => {
    const app = new cdk.App();
    const backendStack = new cdk.Stack(app, "MockBackendStack", {
      env: { account: ACCOUNT, region: REGION },
    });

    const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
      eventBusName: "citadel-agents-test",
    });

    const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
      name: "mock-api",
      schema: appsync.SchemaFile.fromAsset(
        path.resolve(__dirname, "../src/schema/schema.graphql"),
      ),
    });

    const makeTable = (id: string, name: string) =>
      new dynamodb.Table(backendStack, id, {
        tableName: name,
        partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });

    const stack = new RegistryStack(app, "TestRegistryStackInvokeScoping", {
      environment: "test",
      env: { account: ACCOUNT, region: REGION },
      appSyncApi,
      agentEventBus,
      appsTable: makeTable("AppsTable", "citadel-apps-test"),
      workflowsTable: makeTable("WorkflowsTable", "citadel-workflows-test"),
      agentConfigTable: makeTable(
        "AgentConfigTable",
        "citadel-agent-config-test",
      ),
      modelCatalogTable: makeTable(
        "ModelCatalogTable",
        "citadel-model-catalog-test",
      ),
      idempotencyTable: makeTable(
        "IdempotencyTable",
        "citadel-idempotency-test",
      ),
      userPool: new cognito.UserPool(backendStack, "UserPool"),
      adrsTable: makeTable("AdrsTable", "citadel-adrs-test"),
      organisationTable: makeTable(
        "OrganisationTable",
        "citadel-organisations-test",
      ),
      projectsTable: makeTable("ProjectsTable", "citadel-projects-test"),
      userOrgMembershipTable: makeTable(
        "UserOrgMembershipTable",
        "citadel-user-org-membership-test",
      ),
      agentMessageHandlerRoleArn: MESSAGE_HANDLER_ROLE,
    });

    const template = Template.fromStack(stack);

    // Find the agent-import resolver Lambda's role
    const lambdas = template.findResources("AWS::Lambda::Function") as Record<
      string,
      CfnLambdaFunctionResource
    >;
    const importLambda = Object.values(lambdas).find(
      (l) => l.Properties?.Handler === "agent-import-resolver.handler",
    );
    expect(importLambda).toBeDefined();
    const roleLogicalId = importLambda!.Properties!.Role!["Fn::GetAtt"]![0];
    importEnvironment =
      (
        importLambda!.Properties as {
          Environment?: { Variables?: Record<string, unknown> };
        }
      ).Environment?.Variables ?? {};

    // Collect all IAM policy statements attached to that role
    const policies = template.findResources("AWS::IAM::Policy") as Record<
      string,
      CfnIamPolicyResource
    >;
    importPolicyStatements = [];
    for (const policy of Object.values(policies)) {
      const roles = policy.Properties?.Roles ?? [];
      const matchesRole = roles.some((r) => r.Ref === roleLogicalId);
      if (!matchesRole) continue;
      const stmts = policy.Properties?.PolicyDocument?.Statement ?? [];
      importPolicyStatements.push(...stmts);
    }
  });

  const allows = () =>
    importPolicyStatements.filter((s) => s.Effect !== "Deny");
  const resourcesOf = (s: CfnIamStatement): string[] =>
    (Array.isArray(s.Resource) ? s.Resource : [s.Resource]).filter(
      (r): r is string => typeof r === "string",
    );

  test("no statement of the role names an invoke action, and no wildcard invoke resource remains", () => {
    const invoke = importPolicyStatements
      .flatMap(actionsOf)
      .filter((a) =>
        /^(lambda:Invoke|execute-api:|bedrock:Invoke|bedrock-agentcore:Invoke)/.test(
          a,
        ),
      );
    expect(invoke).toEqual([]);
    const resources = importPolicyStatements.flatMap(resourcesOf).join("\n");
    expect(resources).not.toMatch(/function:\*/);
    expect(resources).not.toMatch(/runtime\/\*/);
    expect(resources).not.toMatch(/agent-alias\/\*/);
    expect(resources).not.toMatch(/execute-api:/);
  });

  test("cross-account sts:AssumeRole keeps the Null sts:ExternalId false condition", () => {
    const assumeStmt = importPolicyStatements.find(
      (s) =>
        actionsOf(s).length === 1 &&
        actionsOf(s)[0] === "sts:AssumeRole" &&
        resourcesOf(s).includes("arn:aws:iam::*:role/*"),
    );
    expect(assumeStmt).toBeDefined();
    expect(assumeStmt!.Condition).toEqual({
      Null: { "sts:ExternalId": "false" },
    });
  });

  test("the only in-account assume is on citadel-imp-* roles", () => {
    const stmt = importPolicyStatements.find(
      (s) =>
        actionsOf(s).includes("sts:AssumeRole") &&
        resourcesOf(s).some((r) => r.includes(ACCOUNT)),
    );
    expect(stmt).toBeDefined();
    expect(stmt!.Effect).toBe("Allow");
    expect(resourcesOf(stmt!)).toEqual([
      `arn:aws:iam::${ACCOUNT}:role/citadel-imp-*`,
    ]);
  });

  describe("minting citadel-imp-* roles", () => {
    test("CreateRole and PutRolePolicy are allowed only on citadel-imp-* roles and only under the import boundary", () => {
      const stmt = allows().find((s) =>
        actionsOf(s).includes("iam:CreateRole"),
      );
      expect(stmt).toBeDefined();
      expect(actionsOf(stmt!).sort()).toEqual([
        "iam:CreateRole",
        "iam:PutRolePolicy",
      ]);
      expect(resourcesOf(stmt!)).toEqual([
        `arn:aws:iam::${ACCOUNT}:role/citadel-imp-*`,
      ]);
      expect(stmt!.Condition).toEqual({
        StringEquals: { "iam:PermissionsBoundary": IMPORT_BOUNDARY },
      });
    });

    test("no other statement can create a role or write a role policy", () => {
      const writers = allows().filter((s) =>
        actionsOf(s).some((a) =>
          [
            "iam:CreateRole",
            "iam:PutRolePolicy",
            "iam:AttachRolePolicy",
            "iam:UpdateAssumeRolePolicy",
            "iam:PassRole",
          ].includes(a),
        ),
      );
      expect(writers).toHaveLength(1);
    });

    test("management actions are delete, read and tag on citadel-imp-* roles only", () => {
      const stmt = allows().find((s) =>
        actionsOf(s).includes("iam:DeleteRole"),
      );
      expect(stmt).toBeDefined();
      expect(actionsOf(stmt!).sort()).toEqual([
        "iam:DeleteRole",
        "iam:DeleteRolePolicy",
        "iam:GetRole",
        "iam:TagRole",
      ]);
      expect(resourcesOf(stmt!)).toEqual([
        `arn:aws:iam::${ACCOUNT}:role/citadel-imp-*`,
      ]);
    });

    test("changing or removing a boundary is denied on every role", () => {
      const stmt = importPolicyStatements.find((s) => s.Effect === "Deny");
      expect(stmt).toBeDefined();
      expect(actionsOf(stmt!).sort()).toEqual([
        "iam:DeleteRolePermissionsBoundary",
        "iam:PutRolePermissionsBoundary",
      ]);
    });

    test("the function is told the import boundary ARN and trusts the message handler role", () => {
      expect(importEnvironment.PERMISSIONS_BOUNDARY_ARN_IMPORT).toBe(
        IMPORT_BOUNDARY,
      );
      expect(importEnvironment.IMPORT_INVOKE_TRUSTED_ROLE_ARNS).toBe(
        MESSAGE_HANDLER_ROLE,
      );
    });
  });
});
