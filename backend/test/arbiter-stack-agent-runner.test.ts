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
import * as fs from "fs";
import * as path from "path";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import {
  ArbiterStack,
  buildAgentRunnerBundlingHook,
} from "../lib/arbiter-stack";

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
    // Only the logging settings every function in the app gets and the wrapper
    // path (CIT-852); nothing that references a resource (a Ref or GetAtt
    // would be an object, not a string).
    expect(
      Object.keys(vars).filter((k) => !k.startsWith("POWERTOOLS_")),
    ).toEqual(["AWS_LAMBDA_EXEC_WRAPPER"]);
    expect(Object.values(vars).filter((v) => typeof v !== "string")).toEqual(
      [],
    );
  });

  // CIT-852: one run per process. The runtime's own loop would keep one process
  // for many tenants' runs; the wrapper starts a bootstrap that serves one event
  // and exits, so Lambda starts a new environment for the next run.
  describe("one run per process (CIT-852)", () => {
    const workerWrapperDir = path.resolve(
      __dirname,
      "../../arbiter/workerWrapper",
    );

    test("the runner starts the one-run bootstrap through the exec wrapper", () => {
      const fn = resources("AWS::Lambda::Function")[runnerLogicalId];
      expect(fn.Properties.Environment.Variables.AWS_LAMBDA_EXEC_WRAPPER).toBe(
        "/var/task/agent_runner_wrapper.sh",
      );
    });

    test("the wrapper and the bootstrap it starts are in the function's code directory", () => {
      const wrapper = fs.readFileSync(
        path.join(workerWrapperDir, "agent_runner_wrapper.sh"),
        "utf8",
      );
      expect(wrapper).toContain("agent_runner_bootstrap.py");
      expect(
        fs.existsSync(path.join(workerWrapperDir, "agent_runner_bootstrap.py")),
      ).toBe(true);
    });

    test("only the runner is started through the wrapper, not the worker", () => {
      const worker = resources("AWS::Lambda::Function")[workerLogicalId];
      expect(
        worker.Properties.Environment.Variables.AWS_LAMBDA_EXEC_WRAPPER,
      ).toBeUndefined();
    });

    test("the bundled asset makes the wrapper executable after bundling", () => {
      const hook = buildAgentRunnerBundlingHook();
      const after = hook.afterBundling("/asset-input", "/asset-output");
      expect(after).toContain(
        "chmod 755 /asset-output/agent_runner_wrapper.sh",
      );
      // the layer-package strip still runs
      expect(after.some((c) => c.includes("/asset-output/boto3"))).toBe(true);
    });

    test("the function keeps its handler name; the host refuses what the runtime loop would pass it", () => {
      template.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: "citadel-agent-runner-test",
        Handler: "agent_runner_host.lambda_handler",
      });
    });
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

  // CIT-814 (decision D12, option A): cap, alarm, and no automatic retry.
  test("the runner reserves 10 concurrent executions", () => {
    const fn = resources("AWS::Lambda::Function")[runnerLogicalId];
    expect(fn.Properties.ReservedConcurrentExecutions).toBe(10);
  });

  test("the worker queue event source runs at most 8 workers at once, the worker is not reserved", () => {
    const mappings = Object.values(
      resources("AWS::Lambda::EventSourceMapping"),
    ).filter((m) =>
      JSON.stringify(m.Properties.FunctionName).includes(workerLogicalId),
    );
    expect(mappings).toHaveLength(1);
    expect(mappings[0].Properties.BatchSize).toBe(1);
    expect(mappings[0].Properties.ScalingConfig).toEqual({
      MaximumConcurrency: 8,
    });
    const worker = resources("AWS::Lambda::Function")[workerLogicalId];
    expect(worker.Properties.ReservedConcurrentExecutions).toBeUndefined();
  });

  describe("runner alarms", () => {
    const alarmNamed = (name: string): Json => {
      const found = Object.values(resources("AWS::CloudWatch::Alarm")).find(
        (a) => a.Properties.AlarmName === name,
      );
      if (!found) throw new Error(`no alarm named ${name}`);
      return found.Properties;
    };

    test("citadel-agent-runner-throttles-test watches the runner's Throttles at >= 1 in 5 minutes", () => {
      const a = alarmNamed("citadel-agent-runner-throttles-test");
      expect(a.Namespace).toBe("AWS/Lambda");
      expect(a.MetricName).toBe("Throttles");
      expect(a.Statistic).toBe("Sum");
      expect(a.Period).toBe(300);
      expect(a.EvaluationPeriods).toBe(1);
      expect(a.Threshold).toBe(1);
      expect(a.ComparisonOperator).toBe("GreaterThanOrEqualToThreshold");
      expect(a.TreatMissingData).toBe("notBreaching");
      expect(a.Dimensions).toEqual([
        { Name: "FunctionName", Value: { Ref: runnerLogicalId } },
      ]);
    });

    // CIT-872 (decision D36, option B). The runner's process exits after every
    // run, so on dev the runner's Errors metric counted 1 per run and the
    // Errors alarm was in ALARM after three runs. The worker is the invoker and
    // counts the runs the runner failed (`AgentRunnerFailed`, an EMF line, no
    // dimension).
    test("citadel-agent-runner-failures-test watches the worker's AgentRunnerFailed count at >= 1 in 5 minutes", () => {
      const a = alarmNamed("citadel-agent-runner-failures-test");
      expect(a.Namespace).toBe("Citadel/Workflows");
      expect(a.MetricName).toBe("AgentRunnerFailed");
      expect(a.Statistic).toBe("Sum");
      expect(a.Period).toBe(300);
      expect(a.EvaluationPeriods).toBe(1);
      expect(a.Threshold).toBe(1);
      expect(a.ComparisonOperator).toBe("GreaterThanOrEqualToThreshold");
      expect(a.TreatMissingData).toBe("notBreaching");
      expect(a.Dimensions).toBeUndefined();
    });

    test("no alarm watches the runner's own Errors metric", () => {
      const onRunnerErrors = Object.values(
        resources("AWS::CloudWatch::Alarm"),
      ).filter(
        (a) =>
          a.Properties.Namespace === "AWS/Lambda" &&
          a.Properties.MetricName === "Errors" &&
          JSON.stringify(a.Properties.Dimensions ?? []).includes(
            runnerLogicalId,
          ),
      );
      expect(onRunnerErrors).toEqual([]);
      expect(
        Object.values(resources("AWS::CloudWatch::Alarm")).some(
          (a) => a.Properties.AlarmName === "citadel-agent-runner-errors-test",
        ),
      ).toBe(false);
    });

    test.each([
      ["citadel-agent-runner-failures-test", "citadel-agent-runner-failures"],
      ["citadel-agent-runner-throttles-test", "citadel-agent-runner-throttles"],
    ])(
      "%s has an alarm action and a runbook link to an existing section",
      (name, anchor) => {
        const a = alarmNamed(name);
        expect((a.AlarmActions ?? []).length).toBeGreaterThan(0);
        expect(String(a.AlarmDescription)).toContain(`RUNBOOKS.md#${anchor}`);
        const doc = fs.readFileSync(
          path.join(__dirname, "..", "..", "docs", "RUNBOOKS.md"),
          "utf8",
        );
        expect(doc).toContain(`<a id="${anchor}"></a>`);
      },
    );
  });
});

describe("runner docs (CIT-814)", () => {
  const read = (f: string): string =>
    fs.readFileSync(path.join(__dirname, "..", "..", "docs", f), "utf8");

  test("RUNBOOKS.md no longer tells the operator to raise a reserved concurrency the worker does not have", () => {
    const doc = read("RUNBOOKS.md");
    expect(doc).not.toContain(
      "check the worker agent wrapper's `Throttles` and `ConcurrentExecutions` against its reserved concurrency",
    );
    expect(doc).not.toContain(
      "Raise reserved concurrency on the worker agent wrapper.",
    );
  });

  test("the runner runbook sections say AgentRunnerUnavailable is not retried and may double-run", () => {
    const doc = read("RUNBOOKS.md");
    const start = doc.indexOf('<a id="citadel-agent-runner-failures"></a>');
    expect(start).toBeGreaterThan(-1);
    const end = doc.indexOf('<a id="citadel-agent-runner-throttles"></a>');
    expect(end).toBeGreaterThan(start);
    const section = doc.slice(start, end);
    expect(section).toContain("AgentRunnerUnavailable");
    expect(section).toContain("retryableErrors");
    expect(section).toMatch(/twice|double/);
  });

  test("AGENT_PERMISSIONS.md states the cap and that AgentRunnerUnavailable is not retried", () => {
    const doc = read("AGENT_PERMISSIONS.md");
    expect(doc).toContain("reserved concurrency of 10");
    expect(doc).toContain("`AgentRunnerUnavailable` is not retried");
  });

  test("RUNBOOKS.md has no section for the retired runner Errors alarm and lists the failures alarm", () => {
    const doc = read("RUNBOOKS.md");
    expect(doc).not.toContain("citadel-agent-runner-errors");
    expect(doc).toContain(
      "- [citadel-agent-runner-failures](#citadel-agent-runner-failures)",
    );
  });

  test("the runner runbook says the Errors metric counts every run and names the metric to read", () => {
    const doc = read("RUNBOOKS.md");
    const start = doc.indexOf('<a id="citadel-agent-runner-failures"></a>');
    expect(start).toBeGreaterThan(-1);
    const end = doc.indexOf('<a id="citadel-agent-runner-throttles"></a>');
    const section = doc.slice(start, end);
    expect(section).toContain("AgentRunnerFailed");
    expect(section).toContain("Runtime.ExitError");
    expect(section).toMatch(/every run/);
  });

  test("AGENT_PERMISSIONS.md documents the reused environment, the restart cost and what the repository cannot show", () => {
    const doc = read("AGENT_PERMISSIONS.md");
    expect(doc).toContain("`AgentRunnerFailed`");
    expect(doc).toMatch(/execution environment (is|may be) reused/);
    expect(doc).toContain("Runtime.ExitError");
    expect(doc).toMatch(/not (shown|covered|checked) by (any )?test/);
  });

  test("the dashboard throttle search names the worker function that exists", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "..", "lib", "telemetry-stack.ts"),
      "utf8",
    );
    expect(src).not.toContain("citadel-worker-agent-wrapper-");
    expect(src).toContain("citadel-worker-wrapper-${props.environment}");
  });
});
