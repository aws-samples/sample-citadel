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

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

// This stack is built WITHOUT the AppSync API, so the admin API's resolver
// Lambda (the table's only writer) is absent and the worker is the only holder
// of the table. The full picture with the API is in
// arbiter-stack-approval-policy-admin.test.ts.
//
// CIT-031: the org-scoped approval policy table (RETAIN + PITR + deletion
// protection, key orgId/policyId), the env var that switches the worker's
// policy phase on, and the read-only worker grant scoped to that one table.
describe("ArbiterStack — approval policies table (CIT-031)", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
    const backendStack = new cdk.Stack(app, "MockBackendStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
      eventBusName: "citadel-agents-test",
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
      "citadel-agents-test",
      "agentId",
    );
    const workflowsTable = mkTable(
      "WorkflowsTable",
      "citadel-workflows-test",
      "workflowId",
    );
    const executionsTable = mkTable(
      "ExecutionsTable",
      "citadel-executions-test",
      "executionId",
    );
    const executionSpecificationsTable = mkTable(
      "ExecutionSpecificationsTable",
      "citadel-execution-specifications-test",
      "specId",
    );
    const codeBucket = new Bucket(backendStack, "CodeBucket", {
      bucketName: "citadel-code-test",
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

    const stack = new ArbiterStack(app, "TestArbiterStack", {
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

  const policiesTable = () =>
    template.findResources("AWS::DynamoDB::Table", {
      Properties: { TableName: "citadel-approval-policies-test" },
    });

  test("table is keyed by orgId (hash) and policyId (range), on demand, PITR, SSE", () => {
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "citadel-approval-policies-test",
      KeySchema: [
        { AttributeName: "orgId", KeyType: "HASH" },
        { AttributeName: "policyId", KeyType: "RANGE" },
      ],
      AttributeDefinitions: Match.arrayWith([
        { AttributeName: "orgId", AttributeType: "S" },
        { AttributeName: "policyId", AttributeType: "S" },
      ]),
      BillingMode: "PAY_PER_REQUEST",
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      SSESpecification: Match.objectLike({ SSEEnabled: true }),
      DeletionProtectionEnabled: true,
    });
  });

  test("table is RETAIN for deletion and update-replace, and has no TTL", () => {
    template.hasResource("AWS::DynamoDB::Table", {
      Properties: Match.objectLike({
        TableName: "citadel-approval-policies-test",
      }),
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
    const [res] = Object.values(policiesTable()) as Array<{
      Properties: Record<string, unknown>;
    }>;
    expect(res.Properties.TimeToLiveSpecification).toBeUndefined();
  });

  test("table has no stream and no secondary index (v1 reads one org by key)", () => {
    const [res] = Object.values(policiesTable()) as Array<{
      Properties: Record<string, unknown>;
    }>;
    expect(res.Properties.StreamSpecification).toBeUndefined();
    expect(res.Properties.GlobalSecondaryIndexes).toBeUndefined();
  });

  test("worker function env carries APPROVAL_POLICIES_TABLE pointing at the table", () => {
    const [logicalId] = Object.keys(policiesTable());
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "index.lambda_handler",
      Environment: {
        Variables: Match.objectLike({
          APPROVAL_POLICIES_TABLE: { Ref: logicalId },
        }),
      },
    });
  });

  test("only the worker function receives APPROVAL_POLICIES_TABLE", () => {
    const fns = template.findResources("AWS::Lambda::Function");
    const withEnv = Object.entries(fns).filter(
      ([, fn]) =>
        (
          fn as {
            Properties?: {
              Environment?: { Variables?: Record<string, unknown> };
            };
          }
        ).Properties?.Environment?.Variables?.APPROVAL_POLICIES_TABLE !==
        undefined,
    );
    expect(withEnv).toHaveLength(1);
  });

  test("the worker grant on the table is read-only (GetItem/Query/BatchGetItem)", () => {
    const [policiesLogicalId] = Object.keys(policiesTable());
    const policies = template.findResources("AWS::IAM::Policy");
    const forbidden = [
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:BatchWriteItem",
      "dynamodb:Scan",
      "dynamodb:*",
    ];
    let sawGrant = false;
    for (const policy of Object.values(policies)) {
      for (const stmt of policy.Properties.PolicyDocument.Statement) {
        if (!JSON.stringify(stmt.Resource ?? "").includes(policiesLogicalId)) {
          continue;
        }
        sawGrant = true;
        const actions: string[] = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        for (const f of forbidden) expect(actions).not.toContain(f);
        expect(actions).toEqual(
          expect.arrayContaining(["dynamodb:GetItem", "dynamodb:Query"]),
        );
        expect(stmt.Effect).toBe("Allow");
        // Scoped to this table's ARN, no wildcard resource, no index ARNs.
        expect(JSON.stringify(stmt.Resource)).not.toContain("/index/");
        expect(stmt.Resource).not.toBe("*");
      }
    }
    expect(sawGrant).toBe(true);
  });

  test("no other role is granted the table", () => {
    const [policiesLogicalId] = Object.keys(policiesTable());
    const policies = template.findResources("AWS::IAM::Policy");
    const holders = Object.entries(policies)
      .filter(([, p]) =>
        JSON.stringify(p.Properties.PolicyDocument).includes(policiesLogicalId),
      )
      .map(([id]) => id);
    expect(holders).toHaveLength(1);
    expect(holders[0]).toMatch(/WorkerAgentWrapper/);
  });
});
