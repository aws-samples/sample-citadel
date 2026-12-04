/**
 * GovernancePolicyInvalid alarm (CIT-576).
 *
 * arbiter/governance/hierarchy.py counts every policy row that fails
 * validation (an unusable expiry, a rule with an unknown operator, a layer with
 * no rules attribute, an unset policy table, ...) in
 * `Citadel/Workflows GovernancePolicyInvalid`. The per-row series carries Kind
 * and Reason dimensions, and Reason is open-ended, so the loader also emits one
 * dimension-free total per state load. A CloudWatch alarm cannot SEARCH and a
 * metric only matches its exact dimension set, so this alarm reads the total.
 *
 * Under strict a defective row also stops granting authority or denies every
 * dispatch, so without this alarm an operator sees blocked agents and no signal
 * that a policy row is the cause.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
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

const ALARM_NAME = "citadel-governance-policy-invalid-test";

function buildStack(): cdk.Stack {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStackPolicyInvalid", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test-pi",
  });
  const agentConfigTable = new dynamodb.Table(
    backendStack,
    "AgentConfigTable",
    {
      tableName: "citadel-agents-test-pi",
      partitionKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  const codeBucket = new Bucket(backendStack, "CodeBucket", {
    bucketName: "citadel-code-test-pi",
  });
  const executionSpecificationsTable = new dynamodb.Table(
    backendStack,
    "ExecutionSpecificationsTable",
    {
      tableName: "citadel-execution-specifications-test-pi",
      partitionKey: { name: "specId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  return new ArbiterStack(app, "TestArbiterStackPolicyInvalid", {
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

describe("ArbiterStack — GovernancePolicyInvalid alarm", () => {
  let template: Template;
  beforeAll(() => {
    template = Template.fromStack(buildStack());
  });

  test("alarm reads the dimension-free total, Sum > 0 over 5m, missing data not breaching", () => {
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: ALARM_NAME,
      Namespace: "Citadel/Workflows",
      MetricName: "GovernancePolicyInvalid",
      Statistic: "Sum",
      Period: 300,
      Threshold: 0,
      ComparisonOperator: "GreaterThanThreshold",
      EvaluationPeriods: 1,
      DatapointsToAlarm: 1,
      TreatMissingData: "notBreaching",
    });
  });

  test("alarm carries no dimensions: the per-row Kind/Reason series are different metrics", () => {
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
    expect(entry!.Properties?.Dimensions).toBeUndefined();
  });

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

  test("alarm description links its runbook anchor", () => {
    const resources = template.toJSON().Resources as Record<
      string,
      AlarmResource
    >;
    const entry = Object.values(resources).find(
      (r) =>
        r.Type === "AWS::CloudWatch::Alarm" &&
        r.Properties?.AlarmName === ALARM_NAME,
    );
    expect(String(entry!.Properties?.AlarmDescription)).toContain(
      "citadel-governance-policy-invalid",
    );
  });
});
