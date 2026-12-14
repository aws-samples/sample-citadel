/**
 * ArbiterStack: the agent runner function (CIT-812, decision D8 option C).
 *
 * The worker (`citadel-worker-wrapper-<env>`) holds the broad execution role
 * and runs no agent code. The agent child runs in `citadel-agent-runner-<env>`,
 * whose execution role holds no data permissions: if agent code reads that
 * function's environment or memory it finds a role that can write logs and
 * traces and nothing else. These tests pin that: the role, the single invoke
 * grant from the worker, the empty environment, no trigger and no VPC.
 *
 * Why it exists: the worker's earlier control (`prctl(PR_SET_DUMPABLE, 0)`
 * at import, commit ff1f1249) is refused by the Lambda sandbox, so the worker
 * could not start. See arbiter/workerWrapper/agent_runner_host.py.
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

// CloudFormation resources as plain JSON.
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("ArbiterStack — agent runner function", () => {
  let template: Template;
  let runnerLogicalId: string;
  let workerLogicalId: string;

  const resources = (type: string): Record<string, Json> =>
    template.findResources(type) as Record<string, Json>;

  const idByName = (name: string): string => {
    const found = Object.entries(resources("AWS::Lambda::Function")).find(
      ([, r]) => r.Properties.FunctionName === name,
    );
    if (!found) throw new Error(`no Lambda function named ${name}`);
    return found[0];
  };

  const statementsOf = (policy: Json): Json[] => {
    const s = policy.Properties.PolicyDocument.Statement;
    return Array.isArray(s) ? s : [s];
  };

  const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

  const roleIdOf = (fnLogicalId: string): string =>
    resources("AWS::Lambda::Function")[fnLogicalId].Properties.Role[
      "Fn::GetAtt"
    ][0];

  // Inline policies and managed policies attached to a role.
  const allPolicies = (): Record<string, Json> => ({
    ...resources("AWS::IAM::Policy"),
    ...resources("AWS::IAM::ManagedPolicy"),
  });

  const policiesOfRole = (roleId: string): Json[] =>
    Object.values(allPolicies()).filter((p) =>
      ((p.Properties.Roles ?? []) as Json[]).some((r) => r.Ref === roleId),
    );

  beforeAll(() => {
    const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
    const backendStack = new cdk.Stack(app, "MockBackendStackAgentRunner", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
      eventBusName: "citadel-agents-test-ar",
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
      "citadel-agents-test-ar",
      "agentId",
    );
    const workflowsTable = mkTable(
      "WorkflowsTable",
      "citadel-workflows-test-ar",
      "workflowId",
    );
    const executionsTable = mkTable(
      "ExecutionsTable",
      "citadel-executions-test-ar",
      "executionId",
    );
    const executionSpecificationsTable = mkTable(
      "ExecutionSpecificationsTable",
      "citadel-execution-specifications-test-ar",
      "specId",
    );
    const codeBucket = new Bucket(backendStack, "CodeBucket", {
      bucketName: "citadel-code-test-ar",
    });
    const fanoutFunction = new lambda.Function(backendStack, "FanoutFunction", {
      runtime: lambda.Runtime.NODEJS_26_X,
      handler: "workflow-progress-fanout.handler",
      code: lambda.Code.fromAsset("dist/lambda"),
      timeout: cdk.Duration.seconds(30),
    });
    const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
      name: "mock-api-ar",
      schema: appsync.SchemaFile.fromAsset(
        path.resolve(__dirname, "../src/schema/schema.graphql"),
      ),
    });

    const stack = new ArbiterStack(app, "TestArbiterStackAgentRunner", {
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
    runnerLogicalId = idByName("citadel-agent-runner-test");
    workerLogicalId = idByName("citadel-worker-wrapper-test");
  });

  test("the runner has the deterministic functionName citadel-agent-runner-<env>", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "citadel-agent-runner-test",
      Handler: "agent_runner_host.lambda_handler",
      Timeout: 900,
    });
  });

  test("the runner role holds only log and trace permissions", () => {
    const roleId = roleIdOf(runnerLogicalId);
    const actions = policiesOfRole(roleId)
      .flatMap(statementsOf)
      .flatMap((s) => asArray(s.Action));
    const outside = actions.filter(
      (a) => !String(a).startsWith("logs:") && !String(a).startsWith("xray:"),
    );
    expect(outside).toEqual([]);

    const role = resources("AWS::IAM::Role")[roleId];
    const managed = JSON.stringify(role.Properties.ManagedPolicyArns ?? []);
    expect(managed).toContain("AWSLambdaBasicExecutionRole");
    expect(asArray(role.Properties.ManagedPolicyArns ?? [])).toHaveLength(1);
  });

  test("the runner role has no data, identity, lambda or event permission", () => {
    const roleId = roleIdOf(runnerLogicalId);
    const text = JSON.stringify(policiesOfRole(roleId));
    for (const service of [
      "dynamodb",
      "s3",
      "iam",
      "sts",
      "lambda",
      "events",
      "kms",
      "sqs",
      "sns",
      "ssm",
      "secretsmanager",
      "bedrock",
      "cloudwatch",
    ]) {
      expect(text).not.toContain(`"${service}:`);
    }
  });

  test("the runner environment holds no table, bucket, key or credential", () => {
    const fn = resources("AWS::Lambda::Function")[runnerLogicalId];
    const vars = fn.Properties.Environment?.Variables ?? {};
    // Only the logging settings every function in the app gets; nothing that
    // references a resource (a Ref or GetAtt would be an object, not a string).
    expect(
      Object.keys(vars).filter((k) => !k.startsWith("POWERTOOLS_")),
    ).toEqual([]);
    expect(Object.values(vars).filter((v) => typeof v !== "string")).toEqual(
      [],
    );
  });

  test("only the worker role may invoke the runner", () => {
    const invokers = Object.entries(allPolicies()).filter(([, p]) =>
      statementsOf(p).some(
        (s) =>
          asArray(s.Action).includes("lambda:InvokeFunction") &&
          JSON.stringify(s.Resource).includes(runnerLogicalId),
      ),
    );
    expect(invokers).toHaveLength(1);
    const workerRoleId = roleIdOf(workerLogicalId);
    expect(invokers[0][1].Properties.Roles).toEqual([{ Ref: workerRoleId }]);
    // no resource-based permission lets another principal invoke it
    const perms = Object.values(resources("AWS::Lambda::Permission")).filter(
      (p) =>
        JSON.stringify(p.Properties.FunctionName).includes(runnerLogicalId),
    );
    expect(perms).toEqual([]);
  });

  test("the invoke grant names exactly the runner, not a wildcard", () => {
    const workerRoleId = roleIdOf(workerLogicalId);
    const grant = policiesOfRole(workerRoleId)
      .flatMap(statementsOf)
      .find(
        (s) =>
          asArray(s.Action).includes("lambda:InvokeFunction") &&
          JSON.stringify(s.Resource).includes(runnerLogicalId),
      );
    expect(grant).toBeDefined();
    // exactly the function ARN: no wildcard, no `:*` qualifier
    expect(grant.Resource).toEqual({ "Fn::GetAtt": [runnerLogicalId, "Arn"] });
  });

  test("the worker is told which function runs agent code", () => {
    const worker = resources("AWS::Lambda::Function")[workerLogicalId];
    expect(
      worker.Properties.Environment.Variables.AGENT_RUNNER_FUNCTION,
    ).toEqual({
      Ref: runnerLogicalId,
    });
  });

  test("the runner has no event source and no VPC", () => {
    const mappings = Object.values(
      resources("AWS::Lambda::EventSourceMapping"),
    ).filter((m) =>
      JSON.stringify(m.Properties.FunctionName).includes(runnerLogicalId),
    );
    expect(mappings).toEqual([]);
    const fn = resources("AWS::Lambda::Function")[runnerLogicalId];
    expect(fn.Properties.VpcConfig).toBeUndefined();
  });

  test("the runner has no reserved concurrency until the owner decides the cap", () => {
    const fn = resources("AWS::Lambda::Function")[runnerLogicalId];
    expect(fn.Properties.ReservedConcurrentExecutions).toBeUndefined();
  });
});
