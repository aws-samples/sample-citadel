/**
 * ArbiterStack: the worker wrapper Lambda is not attached to a VPC (CIT-781).
 *
 * With no VpcConfig a Lambda function has the default Lambda network, which
 * allows outbound internet access, and the agent child process the worker
 * spawns has the same network. docs/RISK_REGISTER.md (RR-17) records that as
 * the current state, and the capability brokers (E36) depend on it. This test
 * pins the state: if the stack gains a VPC or the worker gains a VpcConfig,
 * it fails, and RR-17 must be updated in the same change, with the result of
 * `node scripts/report-worker-egress.mjs`.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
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

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

describe("ArbiterStack — worker wrapper network", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
    const backendStack = new cdk.Stack(app, "MockBackendStackWorkerNet", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
      eventBusName: "citadel-agents-test-wnet",
    });
    const mkTable = (id: string, name: string, pk: string) =>
      new dynamodb.Table(backendStack, id, {
        tableName: name,
        partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
    const agentConfigTable = mkTable(
      "AgentConfigTable",
      "citadel-agents-test-wnet",
      "agentId",
    );
    const workflowsTable = mkTable(
      "WorkflowsTable",
      "citadel-workflows-test-wnet",
      "workflowId",
    );
    const executionsTable = mkTable(
      "ExecutionsTable",
      "citadel-executions-test-wnet",
      "executionId",
    );
    const executionSpecificationsTable = mkTable(
      "ExecutionSpecificationsTable",
      "citadel-execution-specifications-test-wnet",
      "specId",
    );
    const codeBucket = new Bucket(backendStack, "CodeBucket", {
      bucketName: "citadel-code-test-wnet",
    });
    const fanoutFunction = new lambda.Function(backendStack, "FanoutFunction", {
      runtime: lambda.Runtime.NODEJS_26_X,
      handler: "workflow-progress-fanout.handler",
      code: lambda.Code.fromAsset("dist/lambda"),
      timeout: cdk.Duration.seconds(30),
    });
    const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
      name: "mock-api-wnet",
      schema: appsync.SchemaFile.fromAsset(
        path.resolve(__dirname, "../src/schema/schema.graphql"),
      ),
    });

    const stack = new ArbiterStack(app, "TestArbiterStackWorkerNet", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
      agentEventBus,
      agentConfigTable,
      codeBucket,
      workflowsTable,
      executionsTable,
      fanoutFunction,
      appSyncEndpoint: appSyncApi.graphqlUrl,
      executionSpecificationsTable,
    });
    template = Template.fromStack(stack);
  });

  test("the worker function has no VpcConfig (RR-17)", () => {
    const functions = template.findResources("AWS::Lambda::Function", {
      Properties: { FunctionName: "citadel-worker-wrapper-test" },
    });
    const names = Object.keys(functions);
    expect(names).toHaveLength(1);
    expect(functions[names[0]].Properties.VpcConfig).toBeUndefined();
  });

  test("the stack defines no VPC resource and no function in a VPC (RR-17)", () => {
    expect(Object.keys(template.findResources("AWS::EC2::VPC"))).toHaveLength(
      0,
    );
    expect(
      Object.keys(template.findResources("AWS::EC2::Subnet")),
    ).toHaveLength(0);
    const inVpc = Object.entries(
      template.findResources("AWS::Lambda::Function"),
    ).filter(
      ([, r]) =>
        (r as { Properties: { VpcConfig?: unknown } }).Properties.VpcConfig !==
        undefined,
    );
    expect(inVpc.map(([id]) => id)).toEqual([]);
  });
});
