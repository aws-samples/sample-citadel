/**
 * CIT-563 — supervisor watchdog wiring in ArbiterStack.
 *
 * A worker message that dead-letters, or a lost `task.completion`, leaves a
 * WORKER_STATE_TABLE tracking row open for ever. The watchdog Lambda
 * (arbiter/supervisorWatchdog/index.py) runs on a schedule, fails the
 * orchestration behind a stale row (and any parked `awaiting_approval`
 * orchestration past its expiry), and emits `Citadel/Arbiter`
 * `StalledOrchestrations`. This suite pins the table TTL, the function and
 * its schedule, the least-privilege grants, and the two alarms.
 */
import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import { Bucket } from "aws-cdk-lib/aws-s3";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

function buildStack(): cdk.Stack {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStackWd", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test-wd",
  });
  const agentConfigTable = new dynamodb.Table(
    backendStack,
    "AgentConfigTable",
    {
      tableName: "citadel-agents-test-wd",
      partitionKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  const codeBucket = new Bucket(backendStack, "CodeBucket", {
    bucketName: "citadel-code-test-wd",
  });
  const executionSpecificationsTable = new dynamodb.Table(
    backendStack,
    "ExecutionSpecificationsTable",
    {
      tableName: "citadel-execution-specifications-test-wd",
      partitionKey: { name: "specId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  return new ArbiterStack(app, "TestArbiterStackWd", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
    agentEventBus,
    agentConfigTable,
    codeBucket,
    executionSpecificationsTable,
  });
}

type Statement = {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: { StringEquals?: Record<string, string | string[]> };
};
type Resource = {
  Type: string;
  Properties?: {
    AlarmName?: string;
    AlarmActions?: unknown[];
    AlarmDescription?: unknown;
    Handler?: string;
    Layers?: unknown[];
    DeadLetterConfig?: { TargetArn?: unknown };
    Environment?: { Variables?: Record<string, string> };
    Role?: { "Fn::GetAtt": string[] };
    Roles?: Array<{ Ref?: string }>;
    PolicyDocument?: { Statement?: Statement[] };
  };
};

describe("ArbiterStack — supervisor watchdog (CIT-563)", () => {
  let template: Template;
  let resources: Record<string, Resource>;

  beforeAll(() => {
    template = Template.fromStack(buildStack());
    resources = template.toJSON().Resources as Record<string, Resource>;
  });

  function watchdogFunction(): [string, Resource] {
    const found = Object.entries(resources).filter(
      ([id, r]) =>
        r.Type === "AWS::Lambda::Function" &&
        id.startsWith("OrchestrationWatchdogFunction"),
    );
    expect(found).toHaveLength(1);
    return found[0];
  }

  function statementsFor(roleLogicalId: string): Statement[] {
    const out: Statement[] = [];
    for (const r of Object.values(resources)) {
      if (r.Type !== "AWS::IAM::Policy") continue;
      const roles = (r.Properties?.Roles ?? []) as Array<{ Ref?: string }>;
      if (!roles.some((x) => x.Ref === roleLogicalId)) continue;
      out.push(...(r.Properties?.PolicyDocument?.Statement ?? []));
    }
    return out;
  }

  const actionsOf = (s: Statement): string[] =>
    ([] as string[]).concat(s.Action);

  describe("tracking table TTL", () => {
    test("WorkerStateTable expires rows on the `ttl` attribute", () => {
      template.hasResourceProperties("AWS::DynamoDB::Table", {
        TableName: "citadel-worker-state-test",
        TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
      });
    });
  });

  describe("orchestration status index (CIT-617)", () => {
    test("OrchestrationTable has a sparse, keys-only status-index on (status, instance)", () => {
      template.hasResourceProperties("AWS::DynamoDB::Table", {
        TableName: Match.stringLikeRegexp("orchestration"),
        GlobalSecondaryIndexes: [
          {
            IndexName: "status-index",
            KeySchema: [
              { AttributeName: "status", KeyType: "HASH" },
              { AttributeName: "instance", KeyType: "RANGE" },
            ],
            Projection: { ProjectionType: "KEYS_ONLY" },
          },
        ],
        AttributeDefinitions: Match.arrayWith([
          { AttributeName: "status", AttributeType: "S" },
          { AttributeName: "instance", AttributeType: "N" },
        ]),
      });
    });

    test("the worker-state table gains no index", () => {
      const tracking = Object.values(resources).find(
        (r) =>
          r.Type === "AWS::DynamoDB::Table" &&
          JSON.stringify(r.Properties).includes("citadel-worker-state-test"),
      ) as { Properties?: { GlobalSecondaryIndexes?: unknown } };
      expect(tracking.Properties?.GlobalSecondaryIndexes).toBeUndefined();
    });
  });

  describe("function", () => {
    test("runs index.handler from its own asset, on the shared layer, with a DLQ", () => {
      const [, fn] = watchdogFunction();
      expect(fn.Properties?.Handler).toBe("index.handler");
      expect(fn.Properties?.Layers).toHaveLength(1);
      expect(fn.Properties?.DeadLetterConfig?.TargetArn).toBeDefined();
    });

    test("gets the tables, the bus and the two windows through env", () => {
      const [, fn] = watchdogFunction();
      const env = fn.Properties?.Environment?.Variables ?? {};
      expect(Object.keys(env)).toEqual(
        expect.arrayContaining([
          "WATCHDOG_TRACKING_TABLE",
          "WATCHDOG_ORCHESTRATION_TABLE",
          "EVENT_BUS_NAME",
          "SUPERVISOR_STALL_TIMEOUT_SECONDS",
          "APPROVAL_TIMEOUT_SECONDS",
        ]),
      );
      expect(env.SUPERVISOR_STALL_TIMEOUT_SECONDS).toBe("3600");
      expect(env.APPROVAL_TIMEOUT_SECONDS).toBe("86400");
    });

    test("is triggered by a 5 minute EventBridge schedule", () => {
      template.hasResourceProperties("AWS::Events::Rule", {
        Name: "citadel-supervisor-watchdog-test",
        ScheduleExpression: "rate(5 minutes)",
        Targets: Match.arrayWith([Match.objectLike({ Arn: Match.anyValue() })]),
      });
    });
  });

  describe("least privilege", () => {
    function roleOf(): string {
      const [, fn] = watchdogFunction();
      return fn.Properties?.Role["Fn::GetAtt"][0];
    }

    test("PutMetricData is allowed only in Citadel/Arbiter", () => {
      const statements = statementsFor(roleOf()).filter((s) =>
        actionsOf(s).includes("cloudwatch:PutMetricData"),
      );
      expect(statements).toHaveLength(1);
      expect(
        statements[0].Condition?.StringEquals?.["cloudwatch:namespace"],
      ).toEqual("Citadel/Arbiter");
    });

    test("DeleteItem is granted on the worker-state table only", () => {
      const deleters = statementsFor(roleOf()).filter((s) =>
        actionsOf(s).includes("dynamodb:DeleteItem"),
      );
      expect(deleters).toHaveLength(1);
      expect(JSON.stringify(deleters[0].Resource)).toContain(
        "WorkerStateTable",
      );
      expect(JSON.stringify(deleters[0].Resource)).not.toContain(
        "OrchestrationTable",
      );
      expect(actionsOf(deleters[0]).sort()).toEqual(
        ["dynamodb:DeleteItem", "dynamodb:Scan"].sort(),
      );
    });

    test("orchestration table: GetItem and UpdateItem only (no Scan, no Query on the table)", () => {
      const onOrch = statementsFor(roleOf()).filter(
        (s) =>
          JSON.stringify(s.Resource).includes("OrchestrationTable") &&
          !JSON.stringify(s.Resource).includes("/index/"),
      );
      expect(onOrch).toHaveLength(1);
      expect(actionsOf(onOrch[0]).sort()).toEqual(
        ["dynamodb:GetItem", "dynamodb:UpdateItem"].sort(),
      );
      expect(JSON.stringify(onOrch[0].Resource)).not.toContain("/index/");
    });

    test("Query is granted on the status index of the orchestration table only (CIT-617)", () => {
      const queriers = statementsFor(roleOf()).filter((s) =>
        actionsOf(s).includes("dynamodb:Query"),
      );
      expect(queriers).toHaveLength(1);
      expect(actionsOf(queriers[0])).toEqual(["dynamodb:Query"]);
      const resource = JSON.stringify(queriers[0].Resource);
      expect(resource).toContain("OrchestrationTable");
      expect(resource).toMatch(/\/index\/status-index"/);
      expect(resource).not.toContain("WorkerStateTable");
      expect(resource).not.toContain("/index/*");
    });

    test("no dynamodb grant includes PutItem, BatchWriteItem, Query or a wildcard action, except the ledger's PutItem and the status-index Query", () => {
      // CIT-032: the one exception is the write-once deny finding of an
      // expired supervisor escalation request, on the governance ledger table
      // only. The watchdog still cannot write the tracking or orchestration
      // tables (no PutItem there), and nothing else on the ledger.
      // CIT-617: the other exception is Query on the orchestration table's
      // status index (asserted in its own test above).
      const [, fn] = watchdogFunction();
      const ledger = fn.Properties?.Environment?.Variables
        ?.GOVERNANCE_LEDGER_TABLE as { Ref: string };
      expect(ledger?.Ref).toBeDefined();
      const dynamo = statementsFor(roleOf()).filter((s) =>
        actionsOf(s).some((a) => a.startsWith("dynamodb:")),
      );
      expect(dynamo.length).toBeGreaterThan(0);
      const onLedger = dynamo.filter((s) =>
        JSON.stringify(s.Resource).includes(ledger.Ref),
      );
      expect(onLedger).toHaveLength(1);
      expect(actionsOf(onLedger[0])).toEqual(["dynamodb:PutItem"]);
      const indexQuery = dynamo.filter(
        (s) =>
          JSON.stringify(s.Resource).includes("OrchestrationTable") &&
          JSON.stringify(s.Resource).includes("/index/status-index"),
      );
      expect(indexQuery).toHaveLength(1);
      for (const s of dynamo.filter(
        (x) => !onLedger.includes(x) && !indexQuery.includes(x),
      )) {
        for (const a of actionsOf(s)) {
          expect(a).not.toMatch(/\*|PutItem|BatchWriteItem|Query/);
        }
      }
    });

    test("no statement grants dynamodb actions on Resource *", () => {
      const offenders = statementsFor(roleOf()).filter(
        (s) =>
          s.Effect === "Allow" &&
          s.Resource === "*" &&
          actionsOf(s).some((a) => a.startsWith("dynamodb:")),
      );
      expect(offenders).toEqual([]);
    });

    test("can put events on the bus (to tell the caller the task failed)", () => {
      const has = statementsFor(roleOf()).some((s) =>
        actionsOf(s).includes("events:PutEvents"),
      );
      expect(has).toBe(true);
    });
  });

  describe("alarms", () => {
    const find = (name: string) =>
      Object.values(resources).find(
        (r) =>
          r.Type === "AWS::CloudWatch::Alarm" &&
          r.Properties?.AlarmName === name,
      );

    test("stalled-orchestrations alarm pages on any StalledOrchestrations >= 1", () => {
      template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        AlarmName: "citadel-stalled-orchestrations-test",
        Namespace: "Citadel/Arbiter",
        MetricName: "StalledOrchestrations",
        Dimensions: [{ Name: "Component", Value: "SupervisorWatchdog" }],
        Statistic: "Sum",
        Period: 300,
        Threshold: 1,
        EvaluationPeriods: 1,
        ComparisonOperator: "GreaterThanOrEqualToThreshold",
        TreatMissingData: "notBreaching",
      });
    });

    test("watchdog error alarm fires on a single failed sweep", () => {
      template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        AlarmName: "citadel-supervisor-watchdog-errors-test",
        MetricName: "Errors",
        Threshold: 1,
        EvaluationPeriods: 1,
        ComparisonOperator: "GreaterThanOrEqualToThreshold",
        TreatMissingData: "notBreaching",
      });
    });

    test.each([
      "citadel-stalled-orchestrations-test",
      "citadel-supervisor-watchdog-errors-test",
    ])("%s has an alarm action and a runbook link", (name) => {
      const alarm = find(name);
      expect(alarm).toBeDefined();
      expect((alarm!.Properties?.AlarmActions ?? []).length).toBeGreaterThan(0);
      expect(JSON.stringify(alarm!.Properties?.AlarmDescription)).toMatch(
        /RUNBOOKS\.md#citadel-(stalled-orchestrations|supervisor-watchdog-errors)/,
      );
    });
  });
});
