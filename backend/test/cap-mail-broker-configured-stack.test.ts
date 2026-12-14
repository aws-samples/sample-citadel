/**
 * CIT-786: the arbiter stack reads CAP_MAIL_FROM_ADDRESS and wires the mail
 * broker from it. With the setting present the broker gets its sender, the
 * single SES grant and the bounce alarm; the stack's other alarms are
 * unchanged. Nothing here deploys or calls AWS.
 */
import {
  scaffoldArbiterStubs,
  scaffoldBackendAssetDirs,
  scaffoldServiceDockerfiles,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs([
  "dist/lambda",
  "src/schema",
  "src/lambda/cognito-secret-handler",
  "src/lambda/seed-admin-user",
  "src/lambda/seed-organizations",
]);
scaffoldServiceDockerfiles();
scaffoldArbiterStubs();

import { Template } from "aws-cdk-lib/assertions";
import { ENV, synthAllStacks } from "./helpers/synth-all-stacks";

const SENDER = "noreply@mail.example.org";
let template: Template;
let saved: string | undefined;

beforeAll(() => {
  saved = process.env.CAP_MAIL_FROM_ADDRESS;
  process.env.CAP_MAIL_FROM_ADDRESS = SENDER;
  try {
    template = synthAllStacks().templates.arbiter;
  } finally {
    if (saved === undefined) delete process.env.CAP_MAIL_FROM_ADDRESS;
    else process.env.CAP_MAIL_FROM_ADDRESS = saved;
  }
});

test("the broker's function gets the sender and the configuration set from the setting", () => {
  template.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "citadel-cap-mail-test",
    Environment: {
      Variables: {
        CAP_MAIL_FROM_ADDRESS: SENDER,
        CAP_MAIL_CONFIGURATION_SET: "citadel-cap-mail-test",
      },
    },
  });
});

test("the stack holds exactly one SES grant: SendEmail, pinned to the sender", () => {
  const statements = Object.values(
    template.findResources("AWS::IAM::Policy"),
  ).flatMap(
    (p) =>
      (
        p as {
          Properties: {
            PolicyDocument: {
              Statement: {
                Action: string | string[];
                Condition?: unknown;
                Resource: unknown;
              }[];
            };
          };
        }
      ).Properties.PolicyDocument.Statement,
  );
  const ses = statements.filter((s) =>
    ([] as string[]).concat(s.Action).some((a) => a.startsWith("ses:")),
  );
  expect(ses).toHaveLength(1);
  expect(([] as string[]).concat(ses[0].Action)).toEqual(["ses:SendEmail"]);
  expect(ses[0].Condition).toEqual({
    StringEquals: { "ses:FromAddress": SENDER },
  });
  expect(JSON.stringify(ses[0].Resource)).toContain(
    `:ses:${ENV.region}:${ENV.account}:identity/${SENDER}`,
  );
});

test("the configuration set and the bounce alarm exist, and the alarm notifies a topic", () => {
  template.resourceCountIs("AWS::SES::ConfigurationSet", 1);
  const alarms = template.findResources("AWS::CloudWatch::Alarm", {
    Properties: { AlarmName: "citadel-cap-mail-bounce-rate-test" },
  });
  const [alarm] = Object.values(alarms) as {
    Properties: { AlarmActions: unknown[] };
  }[];
  expect(alarm.Properties.AlarmActions).toHaveLength(1);
});
