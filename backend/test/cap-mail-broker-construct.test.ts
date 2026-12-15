/**
 * cap-mail-broker-construct.test.ts — CIT-786: the cap-mail broker's CDK
 * construct, with and without a configured sender.
 *
 * Without a sender (dev has no verified identity) the broker deploys with no
 * SES grant, no configuration set and no alarm. With one it gets exactly one
 * SES grant, pinned to the sender address by an `ses:FromAddress` condition,
 * and a configuration set and a bounce-rate alarm. Everything is read from
 * the synthesised template; nothing here deploys or calls AWS.
 */
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as sns from "aws-cdk-lib/aws-sns";
import { AwsSolutionsChecks } from "cdk-nag";
import { CapMailBroker } from "../lib/cap-mail-broker";
import { CapabilityCountersTable } from "../lib/capability-broker";
import { appLambdaSuppressions } from "../lib/nag-app-suppressions";
import {
  AppliesToAwareChecks,
  NagSuppressions,
} from "../lib/nag-suppressions-compat";
import { EnableLambdaTracing } from "../lib/tracing-aspect";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const ENV = "test";

type Stmt = {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: unknown;
};

function build(from: string | undefined, options: { nag?: boolean } = {}) {
  const app = new cdk.App();
  if (options.nag) {
    cdk.Validations.of(app).addPlugins(
      new AppliesToAwareChecks(new AwsSolutionsChecks(app, { verbose: false })),
    );
  }
  const stack = new cdk.Stack(app, "MailStack", {
    env: { account: ACCOUNT, region: REGION },
  });
  const counters = new CapabilityCountersTable(stack, "Counters", {
    environment: ENV,
  });
  const alarmTopic = sns.Topic.fromTopicArn(
    stack,
    "Alarms",
    `arn:aws:sns:${REGION}:${ACCOUNT}:citadel-alarms-${ENV}`,
  );
  new CapMailBroker(stack, "CapMailBroker", {
    environment: ENV,
    code: lambda.Code.fromInline("exports.handler = async () => ({})"),
    countersTable: counters.table,
    alarmTopic,
    from,
  });
  if (options.nag) {
    cdk.Aspects.of(stack).add(new EnableLambdaTracing());
    NagSuppressions.addStackSuppressions(stack, appLambdaSuppressions, true);
  }
  return { app, stack };
}

function statements(template: Template): Stmt[] {
  return Object.values(template.findResources("AWS::IAM::Policy")).flatMap(
    (p) =>
      (p as { Properties: { PolicyDocument: { Statement: Stmt[] } } })
        .Properties.PolicyDocument.Statement,
  );
}
const actionsOf = (s: Stmt) => ([] as string[]).concat(s.Action);

describe("a broker with no sender configured", () => {
  const template = Template.fromStack(build(undefined).stack);

  test("is the citadel-cap-mail function behind an AWS_IAM function URL", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: `citadel-cap-mail-${ENV}`,
      Handler: "cap-mail-broker.handler",
    });
    template.hasResourceProperties("AWS::Lambda::Url", { AuthType: "AWS_IAM" });
    template.resourceCountIs("AWS::Lambda::Permission", 0);
  });

  test("holds no SES grant at all and carries no sender in its environment", () => {
    expect(
      statements(template)
        .flatMap(actionsOf)
        .filter((a) => a.startsWith("ses:")),
    ).toEqual([]);
    const fn = Object.values(
      template.findResources("AWS::Lambda::Function"),
    ).find(
      (f) =>
        (f as { Properties: { FunctionName?: string } }).Properties
          .FunctionName === `citadel-cap-mail-${ENV}`,
    ) as {
      Properties: { Environment: { Variables: Record<string, unknown> } };
    };
    expect(Object.keys(fn.Properties.Environment.Variables)).not.toContain(
      "CAP_MAIL_FROM_ADDRESS",
    );
    expect(Object.keys(fn.Properties.Environment.Variables)).not.toContain(
      "CAP_MAIL_CONFIGURATION_SET",
    );
  });

  test("creates no configuration set and no alarm", () => {
    template.resourceCountIs("AWS::SES::ConfigurationSet", 0);
    template.resourceCountIs("AWS::CloudWatch::Alarm", 0);
  });

  test("an empty setting is the same as none", () => {
    const t = Template.fromStack(build("").stack);
    t.resourceCountIs("AWS::SES::ConfigurationSet", 0);
  });
});

describe("a broker with a sender configured", () => {
  const template = Template.fromStack(build("Noreply@Mail.Example.ORG").stack);

  test("has one SES grant: SendEmail on the sender's identities and the configuration set, only for that From address", () => {
    const ses = statements(template).filter((s) =>
      actionsOf(s).some((a) => a.startsWith("ses:")),
    );
    expect(ses).toHaveLength(1);
    expect(actionsOf(ses[0])).toEqual(["ses:SendEmail"]);
    expect(ses[0].Effect).toBe("Allow");
    expect(JSON.stringify(ses[0].Resource)).toContain(
      `:ses:${REGION}:${ACCOUNT}:identity/Noreply@mail.example.org`,
    );
    expect(JSON.stringify(ses[0].Resource)).toContain(
      `:ses:${REGION}:${ACCOUNT}:identity/mail.example.org`,
    );
    expect(JSON.stringify(ses[0].Resource)).toContain(
      `:ses:${REGION}:${ACCOUNT}:configuration-set/citadel-cap-mail-${ENV}`,
    );
    expect(([] as unknown[]).concat(ses[0].Resource)).toHaveLength(3);
    expect(ses[0].Condition).toEqual({
      StringEquals: { "ses:FromAddress": "Noreply@mail.example.org" },
    });
  });

  test("no statement of the role has a wildcard resource, and no other SES, IAM, STS or secret action", () => {
    for (const s of statements(template)) {
      expect(([] as unknown[]).concat(s.Resource)).not.toContain("*");
    }
    const actions = statements(template).flatMap(actionsOf);
    expect(
      actions.filter((a) => a.startsWith("ses:") && a !== "ses:SendEmail"),
    ).toEqual([]);
    expect(
      actions.filter((a) => /^(iam|sts|secretsmanager|s3|kms):/.test(a)),
    ).toEqual([]);
  });

  test("passes the sender and the configuration set to the function, the sender from stack configuration only", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: `citadel-cap-mail-${ENV}`,
      Environment: {
        Variables: Match.objectLike({
          CAP_MAIL_FROM_ADDRESS: "Noreply@mail.example.org",
          CAP_MAIL_CONFIGURATION_SET: `citadel-cap-mail-${ENV}`,
        }),
      },
    });
  });

  test("creates the configuration set with reputation metrics on", () => {
    template.hasResourceProperties("AWS::SES::ConfigurationSet", {
      Name: `citadel-cap-mail-${ENV}`,
      ReputationOptions: { ReputationMetricsEnabled: true },
      SendingOptions: { SendingEnabled: true },
    });
  });

  test("raises an alarm on the SES bounce rate, to the platform topic, linked to its runbook", () => {
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: `citadel-cap-mail-bounce-rate-${ENV}`,
      Namespace: "AWS/SES",
      MetricName: "Reputation.BounceRate",
      Threshold: 0.05,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      TreatMissingData: "notBreaching",
      AlarmDescription: Match.stringLikeRegexp(
        "docs/RUNBOOKS\\.md#citadel-cap-mail-bounce-rate",
      ),
      AlarmActions: [`arn:aws:sns:${REGION}:${ACCOUNT}:citadel-alarms-${ENV}`],
    });
  });

  test("publishes the function URL as an output", () => {
    template.hasOutput("CapMailBrokerUrl", {});
  });
});

describe("a sender that is not one plain address", () => {
  test.each([
    ["a display name", "Citadel <noreply@example.org>"],
    ["CRLF and a header", "noreply@example.org\r\nBcc: x@evil.com"],
    ["a list", "a@example.org,b@example.org"],
    ["no domain", "noreply"],
  ])("fails the synth for %s", (_label, from) => {
    expect(() => build(from)).toThrow(/CAP_MAIL_FROM_ADDRESS/);
  });
});

describe("the broker passes the AwsSolutions pack under the real suppressions", () => {
  test.each([
    ["without a sender", undefined],
    ["with a sender", "noreply@mail.example.org"],
  ])("synthesises with no unsuppressed finding %s", (_label, from) => {
    const { app } = build(from, { nag: true });
    expect(() => app.synth()).not.toThrow();
  });
});
