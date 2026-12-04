import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as path from "path";
import * as fs from "fs";

// Ensure asset directories exist for CDK synthesis
const assetDirs = [path.resolve(__dirname, "../dist/lambda")];
for (const dir of assetDirs) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { GatewayStack, GatewayStackProps } from "../lib/gateway-stack";
import {
  CfnPolicyResourceLike,
  expectNoRegistryExportImports,
  expectRegistryGenerationBesideRegistryId,
  registrySsmParamLogicalIds,
  TemplateJson,
} from "./helpers/registry-ssm";

function createTestStack(extraProps: Partial<GatewayStackProps> = {}): {
  stack: GatewayStack;
  template: Template;
} {
  const app = new cdk.App();

  // Create a helper stack to hold shared resources
  const helperStack = new cdk.Stack(app, "HelperStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const appsTable = new dynamodb.Table(helperStack, "AppsTable", {
    tableName: "citadel-apps-test",
    partitionKey: { name: "appId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const eventBus = new events.EventBus(helperStack, "EventBus", {
    eventBusName: "citadel-agents-test",
  });

  const idempotencyTable = new dynamodb.Table(helperStack, "IdempotencyTable", {
    tableName: "citadel-idempotency-test",
    partitionKey: { name: "eventId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const agentConfigTable = new dynamodb.Table(helperStack, "AgentConfigTable", {
    tableName: "citadel-agents-test",
    partitionKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const organisationTable = new dynamodb.Table(
    helperStack,
    "OrganisationTable",
    {
      tableName: "citadel-organisations-test",
      partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );

  const projectsTable = new dynamodb.Table(helperStack, "ProjectsTable", {
    tableName: "citadel-projects-test",
    partitionKey: { name: "id", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const stack = new GatewayStack(app, "TestGatewayStack", {
    env: { account: "123456789012", region: "us-east-1" },
    environment: "test",
    appsTable,
    eventBus,
    idempotencyTable,
    agentConfigTable,
    organisationTable,
    projectsTable,
    ...extraProps,
  });

  const template = Template.fromStack(stack);
  return { stack, template };
}

describe("GatewayStack — Shared Lambda Functions (Task 1.1)", () => {
  let template: Template;

  beforeAll(() => {
    ({ template } = createTestStack());
  });

  // --- AppApiAuthorizer Lambda ---
  test("creates AppApiAuthorizer Lambda with Node.js 26.x runtime", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "nodejs26.x",
      Handler: "app-api-authorizer.handler",
      Timeout: 10,
    });
  });

  test("AppApiAuthorizer has APPS_TABLE environment variable", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "app-api-authorizer.handler",
      Environment: {
        Variables: Match.objectLike({
          APPS_TABLE: Match.anyValue(),
        }),
      },
    });
  });

  // --- AppPublishHandler Lambda ---
  test("creates AppPublishHandler Lambda with Node.js 26.x runtime and 120s timeout", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "nodejs26.x",
      Handler: "app-publish-handler.handler",
      Timeout: 120,
    });
  });

  test("AppPublishHandler has required environment variables", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "app-publish-handler.handler",
      Environment: {
        Variables: Match.objectLike({
          APPS_TABLE: Match.anyValue(),
          EVENT_BUS_NAME: Match.anyValue(),
          ENVIRONMENT: "test",
          AUTHORIZER_FUNCTION_ARN: Match.anyValue(),
          IDEMPOTENCY_TABLE: Match.anyValue(),
        }),
      },
    });
  });

  // Regression guard for the fail-open gap: without AGENT_CONFIG_TABLE,
  // getLegacyAgentRow always returns null and publishApp silently skips
  // every unresolved bound agent instead of falling back to the legacy
  // catalog.
  test("AppPublishHandler has AGENT_CONFIG_TABLE environment variable", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "app-publish-handler.handler",
      Environment: {
        Variables: Match.objectLike({
          AGENT_CONFIG_TABLE: Match.anyValue(),
        }),
      },
    });
  });

  // The publish handler loads the app's sourceProjectId project and emits
  // intake.progress.updated only on an org match; unset, the lookup cannot
  // run and the emit is skipped.
  test("AppPublishHandler has PROJECTS_TABLE and a GetItem-only grant on the projects table", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "app-publish-handler.handler",
      Environment: {
        Variables: Match.objectLike({ PROJECTS_TABLE: Match.anyValue() }),
      },
    });
    const policies = template.findResources("AWS::IAM::Policy");
    const lambdas = template.findResources("AWS::Lambda::Function");
    const handlerLogicalId = Object.keys(lambdas).find(
      (k) => lambdas[k].Properties?.Handler === "app-publish-handler.handler",
    );
    const roleRef =
      lambdas[handlerLogicalId!].Properties.Role?.["Fn::GetAtt"]?.[0];
    const projectStmts = (Object.values(policies) as CfnPolicyResourceLike[])
      .filter((p) => (p.Properties?.Roles ?? []).some((r) => r.Ref === roleRef))
      .flatMap((p) => p.Properties?.PolicyDocument?.Statement ?? [])
      .filter((s) =>
        JSON.stringify(s.Resource ?? "").includes("ProjectsTable"),
      );
    expect(projectStmts.length).toBeGreaterThan(0);
    for (const s of projectStmts) {
      expect(s.Action).toBe("dynamodb:GetItem");
    }
  });

  // --- Owner-gate registry wiring (finding 13a58234; SSM-resolved per
  // finding 8b7ee8af) ---
  test("AppPublishHandler has REGISTRY_ID environment variable Ref'ing the SSM registry-id parameter", () => {
    const { idParam } = registrySsmParamLogicalIds(
      template.toJSON() as TemplateJson,
      "test",
    );
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "app-publish-handler.handler",
      Environment: {
        Variables: Match.objectLike({
          REGISTRY_ID: { Ref: idParam },
        }),
      },
    });
  });

  test("every function with REGISTRY_ID also carries REGISTRY_GENERATION", () => {
    expectRegistryGenerationBesideRegistryId(template.toJSON() as TemplateJson);
  });

  test("the template does NOT import the backend registry exports (SSM is the only sharing channel)", () => {
    expectNoRegistryExportImports(template.toJSON() as TemplateJson);
  });

  // --- API-key HMAC pepper wiring (authorizer + publish handler) ---
  test("AppApiAuthorizer has ENVIRONMENT environment variable", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "app-api-authorizer.handler",
      Environment: {
        Variables: Match.objectLike({
          ENVIRONMENT: "test",
        }),
      },
    });
  });

  test("AppApiAuthorizer role grants ssm:GetParameter on the app-api-key-pepper parameter", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Allow",
            Action: "ssm:GetParameter",
            Resource: Match.stringLikeRegexp(
              "parameter/citadel/test/app-api-key-pepper",
            ),
          }),
        ]),
      },
    });
  });

  test("AppApiAuthorizer role grants kms:Decrypt on the SSM-managed key alias", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Allow",
            Action: "kms:Decrypt",
            Resource: Match.stringLikeRegexp("alias/aws/ssm"),
          }),
        ]),
      },
    });
  });

  test("AppPublishHandler role grants ssm:GetParameter on the app-api-key-pepper parameter", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const lambdas = template.findResources("AWS::Lambda::Function");
    const handlerLogicalId = Object.keys(lambdas).find(
      (k) => lambdas[k].Properties?.Handler === "app-publish-handler.handler",
    );
    expect(handlerLogicalId).toBeDefined();
    const handlerRoleRef =
      lambdas[handlerLogicalId!].Properties.Role?.["Fn::GetAtt"]?.[0];
    expect(handlerRoleRef).toBeDefined();

    const handlerPolicies = (
      Object.values(policies) as CfnPolicyResourceLike[]
    ).filter((p) =>
      (p.Properties?.Roles ?? []).some((r) => r.Ref === handlerRoleRef),
    );

    const matched = handlerPolicies.some((policy: CfnPolicyResourceLike) =>
      (policy.Properties?.PolicyDocument?.Statement ?? []).some((stmt) => {
        const actions: string[] = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        const resourceStr = JSON.stringify(stmt.Resource ?? "");
        return (
          actions.includes("ssm:GetParameter") &&
          resourceStr.includes("parameter/citadel/test/app-api-key-pepper")
        );
      }),
    );
    expect(matched).toBe(true);
  });

  test("AppPublishHandler role grants ssm:GetParameter on the governance enforcement parameters", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const lambdas = template.findResources("AWS::Lambda::Function");
    const handlerLogicalId = Object.keys(lambdas).find(
      (k) => lambdas[k].Properties?.Handler === "app-publish-handler.handler",
    );
    expect(handlerLogicalId).toBeDefined();
    const handlerRoleRef =
      lambdas[handlerLogicalId!].Properties.Role?.["Fn::GetAtt"]?.[0];
    expect(handlerRoleRef).toBeDefined();

    const handlerPolicies = (
      Object.values(policies) as CfnPolicyResourceLike[]
    ).filter((p) =>
      (p.Properties?.Roles ?? []).some((r) => r.Ref === handlerRoleRef),
    );

    const matched = handlerPolicies.some((policy: CfnPolicyResourceLike) =>
      (policy.Properties?.PolicyDocument?.Statement ?? []).some((stmt) => {
        const actions: string[] = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        const resourceStr = JSON.stringify(stmt.Resource ?? "");
        return (
          actions.includes("ssm:GetParameter") &&
          resourceStr.includes("parameter/citadel/governance/enforce/test") &&
          resourceStr.includes("parameter/citadel/governance/effective_at/test")
        );
      }),
    );
    expect(matched).toBe(true);
  });

  test("AppPublishHandler role grants kms:Decrypt on the SSM-managed key alias", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const lambdas = template.findResources("AWS::Lambda::Function");
    const handlerLogicalId = Object.keys(lambdas).find(
      (k) => lambdas[k].Properties?.Handler === "app-publish-handler.handler",
    );
    const handlerRoleRef =
      lambdas[handlerLogicalId!].Properties.Role?.["Fn::GetAtt"]?.[0];

    const handlerPolicies = (
      Object.values(policies) as CfnPolicyResourceLike[]
    ).filter((p) =>
      (p.Properties?.Roles ?? []).some((r) => r.Ref === handlerRoleRef),
    );

    const matched = handlerPolicies.some((policy: CfnPolicyResourceLike) =>
      (policy.Properties?.PolicyDocument?.Statement ?? []).some((stmt) => {
        const actions: string[] = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        const resourceStr = JSON.stringify(stmt.Resource ?? "");
        return (
          actions.includes("kms:Decrypt") &&
          resourceStr.includes("alias/aws/ssm")
        );
      }),
    );
    expect(matched).toBe(true);
  });

  // --- AppMetricsHandler Lambda ---
  test("creates AppMetricsHandler Lambda with Node.js 26.x runtime and 60s timeout", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "nodejs26.x",
      Handler: "app-metrics-handler.handler",
      Timeout: 60,
    });
  });

  test("AppMetricsHandler has APPS_TABLE environment variable", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "app-metrics-handler.handler",
      Environment: {
        Variables: Match.objectLike({
          APPS_TABLE: Match.anyValue(),
        }),
      },
    });
  });

  // --- Exactly 3 Lambda functions ---
  test("creates exactly 3 Lambda functions", () => {
    template.resourceCountIs("AWS::Lambda::Function", 3);
  });
});

describe("GatewayStack — IAM Permissions (Task 1.1)", () => {
  let template: Template;

  beforeAll(() => {
    ({ template } = createTestStack());
  });

  test("publish handler has API Gateway management permissions", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: Match.arrayWith([
              "apigateway:POST",
              "apigateway:GET",
              "apigateway:DELETE",
              "apigateway:PUT",
              "apigateway:PATCH",
            ]),
            Resource: "arn:aws:apigateway:*::/apis*",
          }),
        ]),
      },
    });
  });

  test("publish handler creates and writes policy on citadel-agent-* roles only with the agent boundary (CIT-557)", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Allow",
            Action: ["iam:CreateRole", "iam:PutRolePolicy"],
            Resource: "arn:aws:iam::123456789012:role/citadel-agent-*",
            Condition: {
              StringEquals: {
                "iam:PermissionsBoundary":
                  "arn:aws:iam::123456789012:policy/citadel-boundary-agent-test",
              },
            },
          }),
        ]),
      },
    });
  });

  test("publish handler keeps its unconditioned role management on citadel-agent-* roles and the EventBridge role", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Allow",
            Action: [
              "iam:DeleteRole",
              "iam:DeleteRolePolicy",
              "iam:TagRole",
              "iam:GetRole",
              "iam:PassRole",
            ],
            Resource: Match.arrayWith([
              "arn:aws:iam::123456789012:role/citadel-agent-*",
              Match.objectLike({ "Fn::GetAtt": Match.anyValue() }),
            ]),
          }),
        ]),
      },
    });
  });

  test("publish handler has STS:AssumeRole scoped to citadel-agent-* roles", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "sts:AssumeRole",
            Resource: Match.stringLikeRegexp(
              "arn:aws:iam::123456789012:role/citadel-agent-\\*",
            ),
          }),
        ]),
      },
    });
  });

  test("publish handler has STS:GetCallerIdentity permission (requires Resource::*)", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "sts:GetCallerIdentity",
            Resource: "*",
          }),
        ]),
      },
    });
  });

  // --- Registry read grant (finding 13a58234) ---
  // Regression guard: without this grant/env, the owner gate wiring
  // silently fails closed in production (GetResource throws an access
  // error) rather than merely being untested — asserting its presence
  // here prevents that regression from shipping unnoticed.
  test("publish handler has agent-registry:GetRegistryRecord scoped to the SSM-resolved registry ARN (read-only, no list/write)", () => {
    const { arnParam } = registrySsmParamLogicalIds(
      template.toJSON() as TemplateJson,
      "test",
    );
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Allow",
            Action: "agent-registry:GetRegistryRecord",
            Resource: Match.arrayWith([
              { Ref: arnParam },
              { "Fn::Join": ["", [{ Ref: arnParam }, "/*"]] },
            ]),
          }),
        ]),
      },
    });
  });

  test("publish handler's registry grant does NOT include list or write actions", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const lambdas = template.findResources("AWS::Lambda::Function");
    const handlerLogicalId = Object.keys(lambdas).find(
      (k) => lambdas[k].Properties?.Handler === "app-publish-handler.handler",
    );
    const handlerRoleRef =
      lambdas[handlerLogicalId!].Properties.Role?.["Fn::GetAtt"]?.[0];

    const handlerPolicies = (
      Object.values(policies) as CfnPolicyResourceLike[]
    ).filter((p) =>
      (p.Properties?.Roles ?? []).some((r) => r.Ref === handlerRoleRef),
    );

    const registryStatements = handlerPolicies.flatMap(
      (policy: CfnPolicyResourceLike) =>
        (policy.Properties?.PolicyDocument?.Statement ?? []).filter((stmt) => {
          const actions: string[] = Array.isArray(stmt.Action)
            ? stmt.Action
            : [stmt.Action];
          return actions.some((a) => a.startsWith("agent-registry:"));
        }),
    );
    expect(registryStatements.length).toBeGreaterThan(0);
    for (const stmt of registryStatements) {
      const actions: string[] = Array.isArray(stmt.Action)
        ? stmt.Action
        : [stmt.Action];
      expect(actions).toEqual(["agent-registry:GetRegistryRecord"]);
    }
  });

  // Regression guard: without this grant, getLegacyAgentRow's DynamoDB read
  // against AGENT_CONFIG_TABLE throws AccessDenied and publishApp silently
  // skips every unresolved bound agent (fail-open on the approval gate).
  test("publish handler role grants dynamodb read on the agent config table", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const lambdas = template.findResources("AWS::Lambda::Function");
    const handlerLogicalId = Object.keys(lambdas).find(
      (k) => lambdas[k].Properties?.Handler === "app-publish-handler.handler",
    );
    expect(handlerLogicalId).toBeDefined();
    const handlerRoleRef =
      lambdas[handlerLogicalId!].Properties.Role?.["Fn::GetAtt"]?.[0];

    const handlerPolicies = (
      Object.values(policies) as CfnPolicyResourceLike[]
    ).filter((p) =>
      (p.Properties?.Roles ?? []).some((r) => r.Ref === handlerRoleRef),
    );

    const matched = handlerPolicies.some((policy: CfnPolicyResourceLike) =>
      (policy.Properties?.PolicyDocument?.Statement ?? []).some((stmt) => {
        const actions: string[] = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        return (
          actions.includes("dynamodb:GetItem") &&
          actions.includes("dynamodb:BatchGetItem") &&
          !actions.some((a) => a.startsWith("dynamodb:PutItem")) &&
          !actions.some((a) => a.startsWith("dynamodb:UpdateItem")) &&
          !actions.some((a) => a.startsWith("dynamodb:DeleteItem"))
        );
      }),
    );
    expect(matched).toBe(true);
  });
});

describe("GatewayStack — SSM Parameter Export (Task 1.1)", () => {
  let template: Template;

  beforeAll(() => {
    ({ template } = createTestStack());
  });

  test("exports authorizer function ARN as SSM parameter", () => {
    template.hasResourceProperties("AWS::SSM::Parameter", {
      Type: "String",
      Name: Match.stringLikeRegexp("/citadel/authorizer-arn-test"),
    });
  });
});

describe("GatewayStack — per-app HTTP API route throttling (CIT-570)", () => {
  // AWS WAF cannot be associated with API Gateway HTTP APIs, so the publish
  // handler throttles POST /invoke on each per-app API instead. The stack
  // configures the limits the handler applies when it creates the stage.
  function publishHandlerEnv(template: Template): Record<string, unknown> {
    const fns = Object.values(
      template.findResources("AWS::Lambda::Function", {
        Properties: { Handler: "app-publish-handler.handler" },
      }),
    );
    expect(fns).toHaveLength(1);
    return fns[0].Properties.Environment.Variables;
  }

  test("the publish handler gets the default invoke limits", () => {
    const { template } = createTestStack();
    expect(publishHandlerEnv(template)).toMatchObject({
      APP_API_INVOKE_RATE_LIMIT: "100",
      APP_API_INVOKE_BURST_LIMIT: "200",
    });
  });

  test("the stack props override the invoke limits", () => {
    const { template } = createTestStack({
      appApiInvokeRateLimit: 20,
      appApiInvokeBurstLimit: 60,
    });
    expect(publishHandlerEnv(template)).toMatchObject({
      APP_API_INVOKE_RATE_LIMIT: "20",
      APP_API_INVOKE_BURST_LIMIT: "60",
    });
  });

  test("a non-positive or fractional limit fails synth", () => {
    expect(() => createTestStack({ appApiInvokeRateLimit: 0 })).toThrow(
      /appApiInvokeRateLimit/,
    );
    expect(() => createTestStack({ appApiInvokeBurstLimit: 1.5 })).toThrow(
      /appApiInvokeBurstLimit/,
    );
  });

  test("a burst below the rate fails synth rather than being silently raised", () => {
    expect(() =>
      createTestStack({
        appApiInvokeRateLimit: 300,
        appApiInvokeBurstLimit: 100,
      }),
    ).toThrow(/appApiInvokeBurstLimit/);
  });
});
