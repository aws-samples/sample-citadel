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

// CIT-834: the tool-execution ledger broker. The agent child holds no ledger
// credential; its idempotency hook calls this function's AWS_IAM URL with the
// agent's own session, and the broker holds the ledger grants.
function buildTemplate(
  environment: string,
  withExecutionsTable = true,
): Template {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: `citadel-agents-${environment}`,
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
    `citadel-agents-${environment}`,
    "agentId",
  );
  const workflowsTable = mkTable(
    "WorkflowsTable",
    `citadel-workflows-${environment}`,
    "workflowId",
  );
  const executionsTable = mkTable(
    "ExecutionsTable",
    `citadel-executions-${environment}`,
    "executionId",
  );
  const executionSpecificationsTable = mkTable(
    "ExecutionSpecificationsTable",
    `citadel-execution-specifications-${environment}`,
    "specId",
  );
  const codeBucket = new Bucket(backendStack, "CodeBucket", {
    bucketName: `citadel-code-${environment}`,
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
    environment,
    env: { account: "123456789012", region: "us-east-1" },
    agentEventBus,
    agentConfigTable,
    codeBucket,
    workflowsTable,
    ...(withExecutionsTable && { executionsTable }),
    fanoutFunction,
    appSyncEndpoint: appSyncApi.graphqlUrl,
    executionSpecificationsTable,
  });
  return Template.fromStack(stack);
}

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Resource = { Type: string; Properties: Record<string, Json> };
type Statement = {
  Effect?: string;
  Action: string | string[];
  Resource?: Json;
  Condition?: Json;
};

function broker(template: Template): [string, Resource] | undefined {
  const found = Object.entries(
    template.findResources("AWS::Lambda::Function", {
      Properties: { FunctionName: "citadel-tool-ledger-test" },
    }),
  ) as Array<[string, Resource]>;
  return found[0];
}

function roleStatements(template: Template, roleLogicalId: string) {
  const policies = Object.values(
    template.findResources("AWS::IAM::Policy"),
  ) as Resource[];
  return policies
    .filter((p) =>
      (p.Properties.Roles ?? []).some(
        (r: { Ref?: string }) => r.Ref === roleLogicalId,
      ),
    )
    .flatMap((p) => p.Properties.PolicyDocument.Statement as Statement[]);
}

const actionsOf = (s: Statement): string[] =>
  Array.isArray(s.Action) ? s.Action : [s.Action];

describe("ArbiterStack — tool-execution ledger broker (CIT-834)", () => {
  let template: Template;
  let brokerId: string;
  let brokerFn: Resource;

  beforeAll(() => {
    template = buildTemplate("test");
    const found = broker(template);
    expect(found).toBeDefined();
    [brokerId, brokerFn] = found!;
  });

  test("the broker is a Python function named outside the citadel-cap family", () => {
    expect(brokerFn.Properties.FunctionName).toBe("citadel-tool-ledger-test");
    expect(brokerFn.Properties.FunctionName).not.toMatch(/^citadel-cap-/);
    expect(brokerFn.Properties.Runtime).toMatch(/^python/);
    expect(brokerFn.Properties.Handler).toBe("index.handler");
  });

  test("its only way in is a function URL with auth type AWS_IAM", () => {
    const urls = Object.values(
      template.findResources("AWS::Lambda::Url"),
    ) as Resource[];
    const mine = urls.filter((u) =>
      JSON.stringify(u.Properties.TargetFunctionArn).includes(brokerId),
    );
    expect(mine).toHaveLength(1);
    expect(mine[0].Properties.AuthType).toBe("AWS_IAM");
  });

  test("no resource policy lets any principal invoke the broker", () => {
    const permissions = Object.values(
      template.findResources("AWS::Lambda::Permission"),
    ) as Resource[];
    for (const p of permissions) {
      if (JSON.stringify(p.Properties.FunctionName).includes(brokerId)) {
        expect(p.Properties.FunctionUrlAuthType).not.toBe("NONE");
        expect(p.Properties.Principal).not.toBe("*");
      }
    }
  });

  test("the broker's environment names the tables and the offload bucket, and never its own switch", () => {
    const vars = brokerFn.Properties.Environment.Variables;
    expect(
      Object.keys(vars)
        .filter((k) => !k.startsWith("POWERTOOLS_"))
        .sort(),
    ).toEqual(
      [
        "ENVIRONMENT",
        "EXECUTIONS_TABLE",
        "TOOL_EXECUTION_LEDGER_TABLE",
        "TOOL_RESULT_BUCKET",
        "TOOL_RESULT_KMS_KEY_ID",
      ].sort(),
    );
  });

  test("its role holds the ledger grants, the exact-key execution read and the offload prefix, and no Delete, Scan or Query", () => {
    const statements = roleStatements(
      template,
      (brokerFn.Properties.Role["Fn::GetAtt"] as string[])[0],
    );
    const dynamo = statements.filter((s) =>
      actionsOf(s).some((a) => a.startsWith("dynamodb:")),
    );
    const flat = dynamo.map((s) => [...actionsOf(s)].sort());
    expect(flat).toEqual(
      expect.arrayContaining([
        ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"],
        ["dynamodb:GetItem"],
        ["dynamodb:ConditionCheckItem"],
      ]),
    );
    for (const s of statements) {
      for (const a of actionsOf(s)) {
        expect(a).not.toMatch(
          /DeleteItem|Scan|Query|BatchWrite|BatchGet|TransactGet|dynamodb:\*|s3:\*|DeleteObject|ListBucket/,
        );
      }
    }
    const check = dynamo.find((s) =>
      actionsOf(s).includes("dynamodb:ConditionCheckItem"),
    );
    expect(check.Condition).toEqual({
      "ForAllValues:StringEquals": {
        "dynamodb:Attributes": ["nodeResults", "executionId"],
      },
    });
    const s3 = statements.find((s) => actionsOf(s).includes("s3:PutObject"));
    expect(actionsOf(s3).sort()).toEqual(["s3:GetObject", "s3:PutObject"]);
    expect(JSON.stringify(s3.Resource)).toContain("/tool-results/*");
  });

  test("no grant of the broker role has a wildcard resource for DynamoDB", () => {
    const statements = roleStatements(
      template,
      (brokerFn.Properties.Role["Fn::GetAtt"] as string[])[0],
    );
    for (const s of statements) {
      if (actionsOf(s).some((a) => a.startsWith("dynamodb:"))) {
        expect(JSON.stringify(s.Resource)).not.toMatch(/"\*"/);
      }
    }
  });

  test("the worker receives the broker URL as configuration and not as the child's switch", () => {
    const workers = Object.values(
      template.findResources("AWS::Lambda::Function", {
        Properties: { Handler: "index.lambda_handler" },
      }),
    ) as Resource[];
    const worker = workers.find(
      (w) => w.Properties.Environment?.Variables?.TOOL_EXECUTION_LEDGER_TABLE,
    );
    expect(worker).toBeDefined();
    const vars = worker!.Properties.Environment.Variables;
    const urlLogicalIds = Object.entries(
      template.findResources("AWS::Lambda::Url"),
    )
      .filter(([, u]) =>
        JSON.stringify((u as Resource).Properties.TargetFunctionArn).includes(
          brokerId,
        ),
      )
      .map(([id]) => id);
    expect(urlLogicalIds).toHaveLength(1);
    expect(vars.LEDGER_BROKER_URL).toEqual({
      "Fn::GetAtt": [urlLogicalIds[0], "FunctionUrl"],
    });
    expect(vars).not.toHaveProperty("CITADEL_LEDGER_BROKER_URL");
  });

  test("the credential vender is told the broker's name and, outside production, the smoke table's", () => {
    const venders = Object.values(
      template.findResources("AWS::Lambda::Function", {
        Properties: { Handler: "agent-credential-vender.handler" },
      }),
    ) as Resource[];
    expect(venders).toHaveLength(1);
    const vars = venders[0].Properties.Environment.Variables;
    expect(vars.LEDGER_BROKER_FUNCTION_NAME).toBe("citadel-tool-ledger-test");
    expect(vars.SMOKE_MARKER_TABLE_NAME).toBe("citadel-smoke-idempotency-test");
  });

  test("the vender gains no grant on the ledger or on the broker's URL", () => {
    const venders = Object.values(
      template.findResources("AWS::Lambda::Function", {
        Properties: { Handler: "agent-credential-vender.handler" },
      }),
    ) as Resource[];
    const roleId = (venders[0].Properties.Role["Fn::GetAtt"] as string[])[0];
    const text = JSON.stringify(roleStatements(template, roleId));
    expect(text).not.toContain("InvokeFunctionUrl");
    expect(text).not.toContain("tool-execution-ledger");
  });

  test("the agent runner function gains nothing", () => {
    const runners = Object.entries(
      template.findResources("AWS::Lambda::Function"),
    ).filter(([, r]) =>
      JSON.stringify((r as Resource).Properties.FunctionName ?? "").includes(
        "agent-runner",
      ),
    ) as Array<[string, Resource]>;
    for (const [, runner] of runners) {
      const roleId = (runner.Properties.Role["Fn::GetAtt"] as string[])[0];
      const text = JSON.stringify(roleStatements(template, roleId));
      expect(text).not.toContain("dynamodb");
      expect(text).not.toContain("InvokeFunctionUrl");
    }
  });
});

describe("ArbiterStack — ledger broker in production and without an executions table", () => {
  test("production has the broker and no smoke table name on the vender", () => {
    const template = buildTemplate("prod");
    const venders = Object.values(
      template.findResources("AWS::Lambda::Function", {
        Properties: { Handler: "agent-credential-vender.handler" },
      }),
    ) as Resource[];
    const vars = venders[0].Properties.Environment.Variables;
    expect(vars.LEDGER_BROKER_FUNCTION_NAME).toBe("citadel-tool-ledger-prod");
    expect(vars).not.toHaveProperty("SMOKE_MARKER_TABLE_NAME");
  });

  test("without the executions table there is no broker and nothing names it", () => {
    const template = buildTemplate("test", false);
    expect(broker(template)).toBeUndefined();
    const text = JSON.stringify(template.toJSON());
    expect(text).not.toContain("citadel-tool-ledger");
    expect(text).not.toContain("LEDGER_BROKER_URL");
  });
});
