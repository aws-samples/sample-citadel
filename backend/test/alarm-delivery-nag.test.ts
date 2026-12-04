/**
 * alarm-delivery-nag.test.ts — CIT-571.
 *
 * Slack delivery creates an AWS Chatbot SlackChannelConfiguration. Its L2
 * role carries no managed policy and no wildcard grant, so cdk-nag raises no
 * AwsSolutions-IAM4 or -IAM5 finding for it. attachAlarmDelivery therefore
 * suppresses neither: the blanket IAM4/IAM5 suppressions that used to sit
 * there (no appliesTo, so they also silenced any later finding) were removed.
 *
 * This runs the AwsSolutions pack over a Slack-mode attachment, with an
 * encrypted topic (the Chatbot role is granted kms:Decrypt on its key), and
 * fails if an IAM4 or IAM5 finding appears on the Chatbot constructs. If a
 * CDK upgrade starts to attach a policy, this fails and the finding gets a
 * suppression that names it.
 */
import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as sns from "aws-cdk-lib/aws-sns";
import { AwsSolutionsChecks } from "cdk-nag";
import { attachAlarmDelivery } from "../lib/alarm-delivery";

function slackViolations(withKey: boolean): string[] {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "AlarmNag", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const encryptionKey = withKey ? new kms.Key(stack, "Key") : undefined;
  const topic = new sns.Topic(stack, "Topic", {
    masterKey: encryptionKey,
  });
  attachAlarmDelivery(stack, {
    config: { mode: "slack", workspaceId: "T012ABC", channelId: "C099XYZ" },
    environment: "test",
    topics: [{ topic, nameHint: "ops", encryptionKey }],
  });
  const report = new AwsSolutionsChecks(app).validateScope(app);
  return report.violations
    .filter((v) => /^AwsSolutions-IAM[45]/.test(v.ruleName))
    .filter((v) =>
      v.violatingResources.some((r) =>
        /AlarmSlack/.test(r.constructPath ?? ""),
      ),
    )
    .map((v) => v.ruleName);
}

describe("slack alarm delivery needs no IAM4 or IAM5 suppression", () => {
  test.each([
    ["an unencrypted topic", false],
    ["a CMK-encrypted topic", true],
  ])(
    "%s: the Chatbot constructs raise no IAM4 or IAM5 finding",
    (_n, withKey) => {
      expect(slackViolations(withKey)).toEqual([]);
    },
  );

  test("bite-proof: the same filter reports an IAM5 finding on a Slack-named wildcard grant", () => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "AlarmNagBite");
    const role = new iam.Role(stack, "AlarmSlackOps", {
      assumedBy: new iam.ServicePrincipal("chatbot.amazonaws.com"),
    });
    role.addToPolicy(
      new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: ["*"] }),
    );
    const found = new AwsSolutionsChecks(app)
      .validateScope(app)
      .violations.filter((v) => /^AwsSolutions-IAM5/.test(v.ruleName));
    expect(found.length).toBeGreaterThan(0);
  });
});
