import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as appsync from "aws-cdk-lib/aws-appsync";
import { Bucket } from "aws-cdk-lib/aws-s3";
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

/** The Fabricator Lambda, pinned by its env signature. */
function findLogicalIdByEnv(template: Template, key: string): string {
  const resources = template.findResources("AWS::Lambda::Function", {
    Properties: Match.objectLike({
      Environment: { Variables: Match.objectLike({ [key]: Match.anyValue() }) },
    }),
  });
  const ids = Object.keys(resources);
  expect(ids).toHaveLength(1);
  return ids[0];
}

/**
 * Helper: find IAM policies attached to a given role logical ID.
 */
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
 * The fabricator stopped writing the AppsTable #META mirror in PR #800 (a
 * fabricated agent is an agent, not an app) and nothing under arbiter/
 * fabricator reads APPS_TABLE, so it gets neither the env var nor a grant on
 * the table. The supervisor still reads the table and keeps both.
 */
describe("Fabricator has no AppsTable wiring", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
    const fixture = createFixture(app);
    const stack = new ArbiterStack(app, "TestArbiterStackFab", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
      ...fixture,
    });
    template = Template.fromStack(stack);
  });

  const roleStatements = (logicalId: string) => {
    const roleRef =
      template.toJSON().Resources[logicalId].Properties.Role["Fn::GetAtt"][0];
    return findPoliciesForRole(template, roleRef).flatMap(
      (p) => p.Properties?.PolicyDocument?.Statement ?? [],
    );
  };
  const mentionsAppsTable = (stmt: unknown) =>
    JSON.stringify((stmt as { Resource?: unknown }).Resource).includes(
      "AppsTable",
    );

  test("the fabricator has no APPS_TABLE environment variable", () => {
    const id = findLogicalIdByEnv(template, "FABRICATION_JOBS_TABLE");
    const env =
      template.toJSON().Resources[id].Properties.Environment.Variables;

    expect(env).not.toHaveProperty("APPS_TABLE");
  });

  test("no statement on the fabricator role names the apps table", () => {
    const id = findLogicalIdByEnv(template, "FABRICATION_JOBS_TABLE");

    expect(roleStatements(id).filter(mentionsAppsTable)).toEqual([]);
  });

  test("control: the supervisor still has APPS_TABLE and a statement on the apps table", () => {
    const id = findLogicalIdByEnv(template, "WORKER_STATE_TABLE");
    const env =
      template.toJSON().Resources[id].Properties.Environment.Variables;

    expect(env).toHaveProperty("APPS_TABLE");
    expect(roleStatements(id).some(mentionsAppsTable)).toBe(true);
  });
});
