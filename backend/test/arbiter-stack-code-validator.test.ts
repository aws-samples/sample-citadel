/**
 * ArbiterStack: the code validator function (CIT-833, decision B).
 *
 * A Code-tab save calls it with the agent's code and records what it says. It
 * runs the fabricator's validator (`code_validation.py`) and nothing else, so
 * its execution role holds logs and traces only, it has no environment
 * variable that names a table, bucket, key or credential (only the two
 * Powertools logging settings), it has no trigger, and it is not in a VPC.
 * Only the agent code resolver of the registry stack may invoke it (an
 * identity grant in that stack; there is no resource policy here).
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

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("ArbiterStack — code validator function", () => {
  let template: Template;
  let validatorLogicalId: string;

  const resources = (type: string): Record<string, Json> =>
    template.findResources(type) as Record<string, Json>;
  const statementsOf = (policy: Json): Json[] => {
    const s = policy.Properties.PolicyDocument.Statement;
    return Array.isArray(s) ? s : [s];
  };
  const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

  beforeAll(() => {
    const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
    const backendStack = new cdk.Stack(app, "MockBackendStackCodeValidator", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
      eventBusName: "citadel-agents-test-cv",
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
      "citadel-agents-test-cv",
      "agentId",
    );
    const workflowsTable = mkTable(
      "WorkflowsTable",
      "citadel-workflows-test-cv",
      "workflowId",
    );
    const executionsTable = mkTable(
      "ExecutionsTable",
      "citadel-executions-test-cv",
      "executionId",
    );
    const executionSpecificationsTable = mkTable(
      "ExecutionSpecificationsTable",
      "citadel-execution-specifications-test-cv",
      "specId",
    );
    const codeBucket = new Bucket(backendStack, "CodeBucket", {
      bucketName: "citadel-code-test-cv",
    });
    const fanoutFunction = new lambda.Function(backendStack, "FanoutFunction", {
      runtime: lambda.Runtime.NODEJS_26_X,
      handler: "workflow-progress-fanout.handler",
      code: lambda.Code.fromAsset("dist/lambda"),
      timeout: cdk.Duration.seconds(30),
    });
    const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
      name: "mock-api-cv",
      schema: appsync.SchemaFile.fromAsset(
        path.resolve(__dirname, "../src/schema/schema.graphql"),
      ),
    });
    const stack = new ArbiterStack(app, "TestArbiterStackCodeValidator", {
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
    const found = Object.entries(resources("AWS::Lambda::Function")).find(
      ([, r]) => r.Properties.FunctionName === "citadel-code-validator-test",
    );
    if (!found) throw new Error("no function citadel-code-validator-test");
    validatorLogicalId = found[0];
  });

  test("has the deterministic name and handler, and a short timeout", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "citadel-code-validator-test",
      Handler: "code_validator_handler.lambda_handler",
      Timeout: 30,
    });
  });

  test("its role holds only log and trace permissions", () => {
    const fn = resources("AWS::Lambda::Function")[validatorLogicalId];
    const roleId = fn.Properties.Role["Fn::GetAtt"][0];
    const policies = Object.values({
      ...resources("AWS::IAM::Policy"),
      ...resources("AWS::IAM::ManagedPolicy"),
    }).filter((p) =>
      ((p.Properties.Roles ?? []) as Json[]).some((r) => r.Ref === roleId),
    );
    const actions = policies
      .flatMap(statementsOf)
      .flatMap((s) => asArray(s.Action));
    expect(
      actions.filter(
        (a) => !String(a).startsWith("logs:") && !String(a).startsWith("xray:"),
      ),
    ).toEqual([]);
    const text = JSON.stringify(policies);
    for (const service of [
      "dynamodb",
      "s3",
      "iam",
      "sts",
      "lambda",
      "events",
      "kms",
      "sqs",
      "ssm",
      "secretsmanager",
      "bedrock",
    ]) {
      expect(text).not.toContain(`"${service}:`);
    }
  });

  test("its environment holds no table, bucket, key or credential", () => {
    const fn = resources("AWS::Lambda::Function")[validatorLogicalId];
    const vars = fn.Properties.Environment?.Variables ?? {};
    expect(
      Object.keys(vars).filter((k) => !k.startsWith("POWERTOOLS_")),
    ).toEqual([]);
    expect(Object.values(vars).filter((v) => typeof v !== "string")).toEqual(
      [],
    );
  });

  test("it has no event source, no VPC and no resource policy", () => {
    const mappings = Object.values(
      resources("AWS::Lambda::EventSourceMapping"),
    ).filter((m) =>
      JSON.stringify(m.Properties.FunctionName).includes(validatorLogicalId),
    );
    expect(mappings).toEqual([]);
    const fn = resources("AWS::Lambda::Function")[validatorLogicalId];
    expect(fn.Properties.VpcConfig).toBeUndefined();
    const perms = Object.values(resources("AWS::Lambda::Permission")).filter(
      (p) =>
        JSON.stringify(p.Properties.FunctionName).includes(validatorLogicalId),
    );
    expect(perms).toEqual([]);
  });

  test("no identity policy in this stack lets a role invoke it", () => {
    const invokers = Object.values({
      ...resources("AWS::IAM::Policy"),
      ...resources("AWS::IAM::ManagedPolicy"),
    }).filter((p) =>
      statementsOf(p).some(
        (s) =>
          asArray(s.Action).some((a) =>
            String(a).startsWith("lambda:Invoke"),
          ) && JSON.stringify(s.Resource).includes(validatorLogicalId),
      ),
    );
    expect(invokers).toEqual([]);
  });
});
