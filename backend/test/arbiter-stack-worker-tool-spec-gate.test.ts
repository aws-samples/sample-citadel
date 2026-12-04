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

// CIT-578 (finding ef2332be): the worker's dispatch-time ExecutionSpecification
// gate reads the tools table. Without TOOLS_CONFIG_TABLE on the function the
// gate never ran, so the worker must carry the table name, read-only access to
// it, and the specs table the gate then checks.
describe("ArbiterStack — worker tool/spec gate wiring (CIT-578)", () => {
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

  const toolsTableLogicalId = (): string => {
    const tables = template.findResources("AWS::DynamoDB::Table", {
      Properties: { TableName: "citadel-tools-test" },
    });
    const ids = Object.keys(tables);
    expect(ids).toHaveLength(1);
    return ids[0];
  };

  interface FunctionResource {
    Properties: {
      Role: { "Fn::GetAtt": string[] };
      Environment: { Variables: Record<string, unknown> };
    };
  }
  interface PolicyResource {
    Properties: {
      Roles?: { Ref?: string }[];
      PolicyDocument: {
        Statement: {
          Effect: string;
          Action: string | string[];
          Resource: unknown;
        }[];
      };
    };
  }

  const workerFunction = (): [string, FunctionResource] => {
    const fns = template.findResources("AWS::Lambda::Function", {
      Properties: { FunctionName: "citadel-worker-wrapper-test" },
    });
    const entries = Object.entries(fns);
    expect(entries).toHaveLength(1);
    return entries[0] as [string, FunctionResource];
  };

  test("worker env points TOOLS_CONFIG_TABLE at the tools table", () => {
    const [, fn] = workerFunction();
    expect(fn.Properties.Environment.Variables.TOOLS_CONFIG_TABLE).toEqual({
      Ref: toolsTableLogicalId(),
    });
  });

  test("worker env still carries the specs table the gate checks next", () => {
    const [, fn] = workerFunction();
    expect(
      fn.Properties.Environment.Variables.EXECUTION_SPECS_TABLE,
    ).toBeDefined();
  });

  test("the step runner keeps its own TOOLS_CONFIG_TABLE", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "python3.15",
      Timeout: 300,
      Environment: {
        Variables: Match.objectLike({
          TOOLS_CONFIG_TABLE: { Ref: toolsTableLogicalId() },
        }),
      },
    });
  });

  test("worker role can read the tools table (BatchGetItem) and nothing more", () => {
    const [, fn] = workerFunction();
    const roleId: string = fn.Properties.Role["Fn::GetAtt"][0];
    const toolsId = toolsTableLogicalId();

    const policies = template.findResources("AWS::IAM::Policy");
    const actions = new Set<string>();
    for (const policy of Object.values(policies) as PolicyResource[]) {
      const roles = policy.Properties.Roles ?? [];
      if (!roles.some((r) => r.Ref === roleId)) continue;
      for (const stmt of policy.Properties.PolicyDocument.Statement) {
        if (stmt.Effect !== "Allow") continue;
        if (!JSON.stringify(stmt.Resource).includes(toolsId)) continue;
        for (const a of [stmt.Action].flat()) actions.add(a);
      }
    }

    expect(actions.has("dynamodb:BatchGetItem")).toBe(true);
    expect(actions.has("dynamodb:GetItem")).toBe(true);
    const writes = [...actions].filter((a) =>
      /PutItem|UpdateItem|DeleteItem|BatchWriteItem|Scan|\*$/.test(a),
    );
    expect(writes).toEqual([]);
  });
});
