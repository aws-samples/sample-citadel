/**
 * GovernanceModeUnresolved alarm — the CDK half of the fail-closed
 * governance enforcement-mode fallback.
 *
 * Both readers (arbiter/governance/hierarchy.py and
 * backend/src/utils/governance-flag.ts) fail closed to the last-known-good
 * mode, else 'strict', and emit one `Citadel/Workflows`
 * `GovernanceModeUnresolved` (Count, Dimensions: [{Name: Reason}]) metric
 * per unresolved read. `org_read_error` (CIT-217 slice 2) is emitted when a
 * per-organisation override row cannot be read. `cutoff_missing` (G27) is
 * emitted when the mode is shadow or strict and `effective_at` is absent,
 * "__EMPTY__" or unparseable. This alarm pages on Sum > 0 over 5 minutes, with
 * missing data NOT_BREACHING, and routes through the same
 * `operationalAlarms` action wiring as FabricatorStalePendingClaimAlarm.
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

const ALARM_NAME = "citadel-governance-mode-unresolved-test";

function buildStack(): cdk.Stack {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStackGov", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test-gov",
  });
  const agentConfigTable = new dynamodb.Table(
    backendStack,
    "AgentConfigTable",
    {
      tableName: "citadel-agents-test-gov",
      partitionKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  const codeBucket = new Bucket(backendStack, "CodeBucket", {
    bucketName: "citadel-code-test-gov",
  });
  const executionSpecificationsTable = new dynamodb.Table(
    backendStack,
    "ExecutionSpecificationsTable",
    {
      tableName: "citadel-execution-specifications-test-gov",
      partitionKey: { name: "specId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  return new ArbiterStack(app, "TestArbiterStackGov", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
    agentEventBus,
    agentConfigTable,
    codeBucket,
    executionSpecificationsTable,
  });
}

type AlarmResource = {
  Type: string;
  Properties?: Record<string, unknown>;
};

describe("ArbiterStack — GovernanceModeUnresolved alarm", () => {
  let template: Template;
  beforeAll(() => {
    template = Template.fromStack(buildStack());
  });

  test("alarm sums the five Reason series of Citadel/Workflows GovernanceModeUnresolved, > 0 over 5m, missing data not breaching", () => {
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: ALARM_NAME,
      Threshold: 0,
      ComparisonOperator: "GreaterThanThreshold",
      EvaluationPeriods: 1,
      DatapointsToAlarm: 1,
      TreatMissingData: "notBreaching",
      Metrics: Match.arrayWith([
        Match.objectLike({
          Expression:
            "FILL(env_unset, 0) + FILL(ssm_err, 0) + FILL(invalid, 0) + FILL(org_err, 0) + FILL(cutoff, 0)",
          ReturnData: true,
        }),
      ]),
    });
  });

  test.each([
    "environment_unset",
    "ssm_error",
    "invalid_value",
    "org_read_error",
    "cutoff_missing",
  ])(
    "alarm covers Reason=%s with Sum statistic on a 5 minute period",
    (reason) => {
      template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        AlarmName: ALARM_NAME,
        Metrics: Match.arrayWith([
          Match.objectLike({
            MetricStat: Match.objectLike({
              Metric: Match.objectLike({
                Namespace: "Citadel/Workflows",
                MetricName: "GovernanceModeUnresolved",
                Dimensions: [{ Name: "Reason", Value: reason }],
              }),
              Period: 300,
              Stat: "Sum",
            }),
            ReturnData: false,
          }),
        ]),
      });
    },
  );

  test("alarm has at least one AlarmAction (shared alarm-delivery path)", () => {
    const resources = template.toJSON().Resources as Record<
      string,
      AlarmResource
    >;
    const entry = Object.values(resources).find(
      (r) =>
        r.Type === "AWS::CloudWatch::Alarm" &&
        r.Properties?.AlarmName === ALARM_NAME,
    );
    expect(entry).toBeDefined();
    const actions = (entry!.Properties?.AlarmActions ?? []) as unknown[];
    expect(actions.length).toBeGreaterThan(0);
  });

  test("an alarm on a Reason value the readers do not emit is not present (negative control)", () => {
    const resources = template.toJSON().Resources as Record<
      string,
      AlarmResource
    >;
    const entry = Object.values(resources).find(
      (r) =>
        r.Type === "AWS::CloudWatch::Alarm" &&
        r.Properties?.AlarmName === ALARM_NAME,
    );
    const metrics = (entry!.Properties?.Metrics ?? []) as Array<{
      MetricStat?: { Metric?: { Dimensions?: Array<{ Value: string }> } };
    }>;
    const reasons = metrics
      .flatMap((m) => m.MetricStat?.Metric?.Dimensions ?? [])
      .map((d) => d.Value)
      .sort();
    expect(reasons).toEqual([
      "cutoff_missing",
      "environment_unset",
      "invalid_value",
      "org_read_error",
      "ssm_error",
    ]);
  });
});
