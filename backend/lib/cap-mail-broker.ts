/**
 * cap-mail-broker.ts — the CDK side of the cap-mail capability broker
 * (CIT-786). Handler side: src/capabilities/mail/ and src/lambda/cap-mail-broker.ts.
 *
 * The broker `citadel-cap-mail-<env>` is built on the framework construct
 * (lib/capability-broker.ts). What is added depends on one deploy-time setting,
 * `CAP_MAIL_FROM_ADDRESS`, the one address mail is sent from:
 *
 *   - Not set (an environment with no verified sender identity): the function
 *     deploys with no SES grant, no sender in its environment, and no
 *     configuration set or alarm. Every call answers `not_configured`, and no
 *     SES call is ever made. The operator steps are in docs/RUNBOOKS.md.
 *   - Set: the function gets its sender and the configuration set
 *     `citadel-cap-mail-<env>` in its environment, and one grant,
 *     `ses:SendEmail` on the sender's identities and that configuration set,
 *     only when the From address is the sender (condition `ses:FromAddress`).
 *     A configuration set with reputation metrics and an alarm on the SES
 *     bounce rate are created. The SES identity itself (domain, DKIM, the
 *     production-access request and the bounce SNS topic) is the operator's
 *     one-time work; this stack never creates or verifies an identity.
 *
 * The sender is never taken from a request, and never hard-coded: it comes
 * from this setting, validated here at synth time with the same parser the
 * handler uses.
 */
import * as cdk from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cw_actions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import * as ses from "aws-cdk-lib/aws-ses";
import type * as sns from "aws-cdk-lib/aws-sns";
import type * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import { Construct } from "constructs";
import { parseSender } from "../src/capabilities/mail/addresses";
import {
  MAIL_CAPABILITY,
  MAIL_CONFIGURATION_SET_ENV,
  MAIL_FROM_ENV,
} from "../src/capabilities/mail/constants";
import { CapabilityBroker } from "./capability-broker";
import { describeAlarm } from "./runbook-links";

/** SES asks for a review at 5 percent and pauses sending at 10 percent. */
const BOUNCE_RATE_THRESHOLD = 0.05;

export interface CapMailBrokerProps {
  environment: string;
  code: lambda.Code;
  countersTable: dynamodb.ITable;
  /** The platform alarm topic the bounce-rate alarm notifies. */
  alarmTopic: sns.ITopic;
  /** The one address mail is sent from; unset or empty means not configured. */
  from?: string;
}

export class CapMailBroker extends Construct {
  readonly broker: CapabilityBroker;

  constructor(scope: Construct, id: string, props: CapMailBrokerProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);

    const requested = props.from?.trim();
    const sender = requested ? parseSender(requested) : undefined;
    if (requested && sender === undefined) {
      throw new Error(
        `${MAIL_FROM_ENV} must be one plain e-mail address with a public domain: ${JSON.stringify(requested)}`,
      );
    }

    this.broker = new CapabilityBroker(this, "Broker", {
      environment: props.environment,
      capability: MAIL_CAPABILITY,
      code: props.code,
      handler: "cap-mail-broker.handler",
      countersTable: props.countersTable,
      integrationsTableName: `citadel-integrations-${props.environment}`,
      governanceLedgerTableName: `citadel-governance-ledger-${props.environment}`,
    });

    new cdk.CfnOutput(stack, "CapMailBrokerUrl", {
      value: this.broker.functionUrl.url,
      description:
        "Function URL of the cap-mail broker (AWS_IAM; reach it by assuming the citadel-int-<id> role of an AWS_LAMBDA integration that names this function).",
    });

    if (sender === undefined) return;

    const configurationSetName = `citadel-cap-mail-${props.environment}`;
    new ses.ConfigurationSet(this, "ConfigurationSet", {
      configurationSetName,
      reputationMetrics: true,
      sendingEnabled: true,
    });

    this.broker.function.addEnvironment(MAIL_FROM_ENV, sender);
    this.broker.function.addEnvironment(
      MAIL_CONFIGURATION_SET_ENV,
      configurationSetName,
    );
    const arn = (resource: string) =>
      `arn:${stack.partition}:ses:${stack.region}:${stack.account}:${resource}`;
    this.broker.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ses:SendEmail"],
        resources: [
          arn(`identity/${sender}`),
          arn(`identity/${sender.slice(sender.indexOf("@") + 1)}`),
          arn(`configuration-set/${configurationSetName}`),
        ],
        conditions: { StringEquals: { "ses:FromAddress": sender } },
      }),
    );

    // The account's SES bounce rate: a high rate puts the sending of every
    // sender in the account under review.
    const bounceAlarm = new cloudwatch.Alarm(this, "BounceRateAlarm", {
      alarmName: `citadel-cap-mail-bounce-rate-${props.environment}`,
      metric: new cloudwatch.Metric({
        namespace: "AWS/SES",
        metricName: "Reputation.BounceRate",
        statistic: "Maximum",
        period: cdk.Duration.hours(1),
      }),
      threshold: BOUNCE_RATE_THRESHOLD,
      evaluationPeriods: 1,
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: describeAlarm(
        "The SES bounce rate of the account reached 5 percent. Amazon SES " +
          "puts an account under review at 5 percent and can pause its " +
          "sending at 10 percent.",
        "citadel-cap-mail-bounce-rate",
      ),
    });
    bounceAlarm.addAlarmAction(new cw_actions.SnsAction(props.alarmTopic));
  }
}
