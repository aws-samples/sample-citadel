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

// CIT-866: tenant isolation is create-only, so the runner is a new function with
// a new name. The old name, `citadel-agent-runner-<env>`, must not come back.
const RUNNER_NAME = "citadel-agent-runner-tenant-test";
const OLD_RUNNER_NAME = "citadel-agent-runner-test";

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
    runnerLogicalId = idByName(RUNNER_NAME);
    workerLogicalId = idByName("citadel-worker-wrapper-test");
  });

  test("the runner has the deterministic functionName citadel-agent-runner-tenant-<env>", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: RUNNER_NAME,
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
        FunctionName: RUNNER_NAME,
        Handler: "agent_runner_host.lambda_handler",
      });
    });
  });

  // CIT-866 (decision D37, option D2): one execution environment per
  // organisation. The mode cannot be switched on an existing function, so the
  // runner is created again under a new name.
  describe("tenant isolation (CIT-866)", () => {
    test("the runner is created with tenant isolation per tenant (synth)", () => {
      const fn = resources("AWS::Lambda::Function")[runnerLogicalId];
      expect(fn.Properties.TenancyConfig).toEqual({
        TenantIsolationMode: "PER_TENANT",
      });
    });

    test("no other function of the stack has a tenancy setting", () => {
      const others = Object.entries(resources("AWS::Lambda::Function")).filter(
        ([id, r]) => id !== runnerLogicalId && r.Properties.TenancyConfig,
      );
      expect(others.map(([id]) => id)).toEqual([]);
    });

    test("the stack holds exactly one agent runner function and not the old name", () => {
      const runners = Object.values(resources("AWS::Lambda::Function")).filter(
        (r) =>
          String(r.Properties.FunctionName ?? "").startsWith(
            "citadel-agent-runner",
          ),
      );
      expect(runners.map((r) => r.Properties.FunctionName)).toEqual([
        RUNNER_NAME,
      ]);
      expect(JSON.stringify(template.toJSON())).not.toContain(
        `"${OLD_RUNNER_NAME}"`,
      );
    });

    // What Lambda documents as incompatible with tenant isolation: none of it
    // may be added to the runner (a deploy would fail or the mode would not hold).
    test("the runner has no function URL, provisioned concurrency, SnapStart or alias", () => {
      const fn = resources("AWS::Lambda::Function")[runnerLogicalId];
      expect(fn.Properties.SnapStart).toBeUndefined();
      for (const type of [
        "AWS::Lambda::Url",
        "AWS::Lambda::Alias",
        "AWS::Lambda::Version",
      ]) {
        const hits = Object.values(resources(type)).filter((r) =>
          JSON.stringify(
            r.Properties.FunctionName ?? r.Properties.TargetFunctionArn ?? "",
          ).includes(runnerLogicalId),
        );
        expect(hits).toEqual([]);
      }
    });

    // The limit of tenant environments is 2,500 per 1,000 concurrent
    // executions (documented). At the runner's reservation that is 2.5 per
    // reserved execution (derived, linear). The reservation is chosen so the
    // limit leaves headroom over the organisations of an environment, and stays
    // above the worker's own cap plus the two stragglers CIT-814 keeps free.
    test("the reservation gives at least 40 tenant environments (derived: 2.5 per reserved execution)", () => {
      const fn = resources("AWS::Lambda::Function")[runnerLogicalId];
      const reserved = fn.Properties.ReservedConcurrentExecutions as number;
      expect(reserved).toBe(20);
      expect(reserved * 2.5).toBeGreaterThanOrEqual(40);
      expect(reserved).toBeGreaterThanOrEqual(8 + 2);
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
  test("the runner reserves 20 concurrent executions (CIT-866 raised it from 10; see the tenant isolation block)", () => {
    const fn = resources("AWS::Lambda::Function")[runnerLogicalId];
    expect(fn.Properties.ReservedConcurrentExecutions).toBe(20);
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
    expect(doc).toContain("reserved concurrency of 20");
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

// CIT-866: the docs say what the new boundary is and what the function is called.
describe("runner tenant isolation docs (CIT-866)", () => {
  const read = (f: string): string =>
    fs.readFileSync(path.join(__dirname, "..", "..", "docs", f), "utf8");
  const section = (doc: string, from: string, to: string): string => {
    const start = doc.indexOf(from);
    expect(start).toBeGreaterThan(-1);
    const end = doc.indexOf(to, start + from.length);
    expect(end).toBeGreaterThan(start);
    return doc.slice(start, end);
  };

  test.each(["RUNBOOKS.md", "AGENT_PERMISSIONS.md", "ARCHITECTURE.md"])(
    "%s names the runner citadel-agent-runner-tenant-<env> and never the old name",
    (file) => {
      const doc = read(file);
      expect(doc).toContain("citadel-agent-runner-tenant-<env>");
      expect(doc).not.toContain("citadel-agent-runner-<env>");
    },
  );

  test("RISK_REGISTER.md RR-17 names the new runner function", () => {
    const doc = read("RISK_REGISTER.md");
    expect(doc).not.toContain("citadel-agent-runner-<env>");
  });

  test("AGENT_PERMISSIONS.md states the boundary: one environment per organisation, none shared across organisations, shared within one", () => {
    const doc = read("AGENT_PERMISSIONS.md");
    expect(doc).toContain("tenant isolation");
    expect(doc).toMatch(/tenant id is the organisation/i);
    expect(doc).toMatch(
      /never reused (across|for another) (organisation|tenant)/i,
    );
    expect(doc).toMatch(/agents of one organisation (still )?share/i);
    expect(doc).toContain("RR-28");
  });

  test("RISK_REGISTER.md holds RR-28 with a review date, what the probe showed and what stays open", () => {
    const doc = read("RISK_REGISTER.md");
    const row = doc.split("\n").find((l) => l.startsWith("| RR-28 |"));
    expect(row).toBeDefined();
    expect(row).toMatch(/\| 20\d\d-\d\d-\d\d +\|$/);
    expect(row).toContain("same organisation");
    expect(row).toContain("tenant isolation");
    expect(row).toMatch(/\/proc\/<ppid>\/mem|memory/);
    expect(row).toMatch(/ambiguous/i);
    expect(row).toContain("RR-17");
  });

  test("RUNBOOKS.md says what happens above the tenant environment limit and which alarm sees it", () => {
    const doc = read("RUNBOOKS.md");
    const throttles = section(
      doc,
      '<a id="citadel-agent-runner-throttles"></a>',
      '<a id="citadel-offfrontier-escalations"></a>',
    );
    expect(throttles).toContain("reserved concurrency of 20");
    expect(throttles).not.toContain("reserved concurrency of 10");
    expect(throttles).toContain("TooManyRequestsException");
    expect(throttles).toMatch(/2,500/);
    const failures = section(
      doc,
      '<a id="citadel-agent-runner-failures"></a>',
      '<a id="citadel-agent-runner-throttles"></a>',
    );
    expect(failures).toContain("TooManyRequestsException");
    expect(failures).toContain("AgentRunnerFailed");
  });

  test("RUNBOOKS.md has a read-only after-deploy check for the tenant id in the runner's log", () => {
    const doc = read("RUNBOOKS.md");
    expect(doc).toContain("agent_run_tenant");
    expect(doc).toContain("TenantIsolationMode");
  });

  // CIT-878: the deploy of 9cd93bf7 stopped at deploy.sh's replacement gate and
  // never reached CloudFormation. The runner function is a hard replacement
  // (FunctionName and TenancyConfig require replacement), and no doc told the
  // operator to pass --allow-replacements.
  describe("the deploy that replaces the runner function (CIT-878)", () => {
    const failures = (): string =>
      section(
        read("RUNBOOKS.md"),
        '<a id="citadel-agent-runner-failures"></a>',
        '<a id="citadel-agent-runner-throttles"></a>',
      );

    test("deploy.sh still refuses a hard replacement and names the flag the docs rely on", () => {
      const script = fs.readFileSync(
        path.join(__dirname, "..", "..", "deploy.sh"),
        "utf8",
      );
      expect(script).toContain("Hard replacement detected");
      expect(script).toContain("--allow-replacements) ALLOW_REPLACEMENTS=true");
    });

    test("RUNBOOKS.md names --allow-replacements and the gate's refusal for this deploy", () => {
      const text = failures();
      expect(text).toContain("--allow-replacements");
      expect(text).toContain("Hard replacement detected");
      expect(text).toContain("AgentRunner");
    });

    test("RUNBOOKS.md tells the operator to read the gate's list first, because the flag admits every hard replacement", () => {
      const text = failures();
      expect(text).toMatch(/every hard replacement/i);
      expect(text).toMatch(/only (hard )?replacement[^.]*AgentRunner/i);
    });

    test("RUNBOOKS.md says the flag is for the first deploy only and the replacement is a new function name", () => {
      const text = failures();
      expect(text).toMatch(/first deploy/i);
      expect(text).toMatch(/later deploys? (do not|does not|need no)/i);
      expect(text).toContain("citadel-agent-runner-tenant-<env>");
    });

    test("RUNBOOKS.md places the flag step before the read-only after-deploy check", () => {
      const text = failures();
      const flag = text.indexOf("--allow-replacements");
      const after = text.indexOf(
        "After a deploy that changes the runner function",
      );
      expect(flag).toBeGreaterThan(-1);
      expect(after).toBeGreaterThan(flag);
    });

    test("DEPLOYMENT.md points the replacement gate at the runner function entry", () => {
      const doc = read("DEPLOYMENT.md");
      const gate = section(doc, "Hard replacement detected", "### 6.");
      expect(gate).toContain("--allow-replacements");
      expect(gate).toContain("RUNBOOKS.md#citadel-agent-runner-failures");
    });
  });
});
