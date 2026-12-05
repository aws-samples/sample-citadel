import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as appsync from "aws-cdk-lib/aws-appsync";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as fs from "fs";
import * as path from "path";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";
import { CfnPolicyResourceLike } from "./helpers/registry-ssm";

// Ensure asset directories exist for CDK synthesis
scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

// PythonFunction resolves entry paths from backend/lib/ via a repo-anchored root.
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

/** The credential vender Lambda, pinned by its handler. */
function findVenderResources(template: Template) {
  return template.findResources("AWS::Lambda::Function", {
    Properties: Match.objectLike({
      Handler: "agent-credential-vender.handler",
    }),
  });
}

/** IAM policies attached to a given role logical ID. */
function findPoliciesForRole(
  template: Template,
  roleLogicalId: string,
): CfnPolicyResourceLike[] {
  const all = template.toJSON().Resources as Record<
    string,
    CfnPolicyResourceLike
  >;
  return Object.values(all).filter(
    (r) =>
      r.Type === "AWS::IAM::Policy" &&
      r.Properties?.Roles?.some((role) => role.Ref === roleLogicalId),
  );
}

/** Shared fixture: creates the BackendStack dependencies for ArbiterStack. */
function createFixture(app: cdk.App) {
  const backendStack = new cdk.Stack(app, "MockBackendStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test",
  });

  const agentConfigTable = new dynamodb.Table(
    backendStack,
    "AgentConfigTable",
    {
      tableName: "citadel-agents-test",
      partitionKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );

  const codeBucket = new Bucket(backendStack, "CodeBucket", {
    bucketName: "citadel-code-test",
  });

  const workflowsTable = new dynamodb.Table(backendStack, "WorkflowsTable", {
    tableName: "citadel-workflows-test",
    partitionKey: { name: "workflowId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const executionsTable = new dynamodb.Table(backendStack, "ExecutionsTable", {
    tableName: "citadel-executions-test",
    partitionKey: { name: "executionId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const fanoutFunction = new lambda.Function(backendStack, "FanoutFunction", {
    runtime: lambda.Runtime.NODEJS_26_X,
    handler: "workflow-progress-fanout.handler",
    code: lambda.Code.fromAsset("dist/lambda"),
    timeout: cdk.Duration.seconds(30),
  });

  const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
    name: "mock-api",
    schema: appsync.SchemaFile.fromAsset(
      path.resolve(__dirname, "../src/schema/schema.graphql"),
    ),
  });

  const appsTable = new dynamodb.Table(backendStack, "AppsTable", {
    tableName: "citadel-apps-test",
    partitionKey: { name: "appId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const executionSpecificationsTable = new dynamodb.Table(
    backendStack,
    "ExecutionSpecificationsTable",
    {
      tableName: "citadel-execution-specifications-test",
      partitionKey: { name: "specId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );

  return {
    agentEventBus,
    agentConfigTable,
    codeBucket,
    workflowsTable,
    executionsTable,
    fanoutFunction,
    appSyncEndpoint: appSyncApi.graphqlUrl,
    appsTable,
    executionSpecificationsTable,
  };
}

/**
 * CIT-626: the credential vender fails closed when MODEL_CATALOG_TABLE is
 * unset, so every stack that deploys the vender must set it and grant read
 * access to the catalog.
 */
describe("AgentCredentialVender model catalog wiring (CIT-626)", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
    const fixture = createFixture(app);
    const stack = new ArbiterStack(app, "TestArbiterStackVender", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
      ...fixture,
    });
    template = Template.fromStack(stack);
  });

  test("the vender has MODEL_CATALOG_TABLE set to the environment's catalog table", () => {
    const resources = Object.values(findVenderResources(template));
    expect(resources).toHaveLength(1);
    const env = (
      resources[0] as { Properties: { Environment: { Variables: object } } }
    ).Properties.Environment.Variables;
    expect(env).toMatchObject({
      MODEL_CATALOG_TABLE: "citadel-model-catalog-test",
    });
  });

  test("the vender role can read the model catalog table", () => {
    const [id] = Object.keys(findVenderResources(template));
    const roleRef =
      template.toJSON().Resources[id].Properties.Role["Fn::GetAtt"][0];
    const statements = findPoliciesForRole(template, roleRef).flatMap(
      (p) => p.Properties?.PolicyDocument?.Statement ?? [],
    );
    const catalogRead = statements.filter(
      (s: { Action?: unknown; Resource?: unknown }) =>
        JSON.stringify(s.Resource).includes("citadel-model-catalog-test") &&
        JSON.stringify(s.Action).includes("dynamodb:GetItem"),
    );
    expect(catalogRead.length).toBeGreaterThan(0);
  });

  test("only ArbiterStack deploys the vender, so no other stack can omit the variable", () => {
    const libDir = path.resolve(__dirname, "../lib");
    const deployers = fs
      .readdirSync(libDir)
      .filter((f) => f.endsWith(".ts"))
      .filter((f) =>
        fs
          .readFileSync(path.join(libDir, f), "utf8")
          .includes("agent-credential-vender.handler"),
      );
    expect(deployers).toEqual(["arbiter-stack.ts"]);
  });
});
