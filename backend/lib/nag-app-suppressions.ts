/**
 * The stack-wide IAM4/IAM5 suppressions bin/app.ts applies to every stack
 * (CIT-571: moved out of bin/app.ts so a test can run the real list).
 *
 * Every entry carries `appliesTo`, and the shim (nag-suppressions-compat.ts)
 * refuses an IAM4 or IAM5 suppression without it, so a new `Resource: "*"` or
 * an unlisted managed policy still fails synth.
 */
import type { NagPackSuppression } from "./nag-suppressions-compat";

// Legitimate repeated patterns across app Lambdas. `appliesTo` narrows each
// suppression so unrelated wildcards still fire. Track-for-followup:
// AAF-TODO replace AWSLambdaBasicExecutionRole with explicit inline logs
// policies and narrow grant-generated wildcards.
export const appLambdaSuppressions: NagPackSuppression[] = [
  {
    id: "AwsSolutions-IAM4",
    reason:
      "AWSLambdaBasicExecutionRole is the documented default for CloudWatch Logs; scope is logs:CreateLogGroup/Stream/PutLogEvents on the function's own log group. Tracked: AAF-NAG-IAM4.",
    appliesTo: [
      "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
      "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSAppSyncPushToCloudWatchLogs",
    ],
  },
  {
    id: "AwsSolutions-IAM5",
    reason:
      "Scoped wildcards required by AWS APIs and CDK patterns: DynamoDB GSI /index/*, CloudWatch Logs, Lambda version wildcards (:*), S3 path prefixes, citadel-scoped Secrets/SSM/bedrock-agentcore ARNs, each also in its cross-stack export form. Each pattern is narrow; unscoped Resource::* is still flagged, and role-name wildcards are named per function in bin/app.ts. Tracked: AAF-NAG-IAM5.",
    appliesTo: [
      { regex: "/^Resource::<.+\\.Arn>\\/index\\/\\*$/g" },
      // The same GSI wildcard when the table belongs to another stack: the
      // grant names the CloudFormation export, not a construct attribute.
      {
        regex:
          "/^Resource::[a-z0-9-]+:ExportsOutputFnGetAtt[A-Za-z0-9]+Arn[A-Za-z0-9]+\\/index\\/\\*$/g",
      },
      // Object keys and agent code prefixes of a bucket that belongs to another
      // stack (grantRead/Put on an imported bucket). `agents/*/*` is the
      // record-scoped key form of the agent code bucket (CIT-759).
      {
        regex:
          "/^Resource::[a-z0-9-]+:ExportsOutputFnGetAtt[A-Za-z0-9]+Arn[A-Za-z0-9]+\\/(agents\\/(\\*\\/)?)?\\*$/g",
      },
      // Lambda version/alias wildcard on a function that belongs to another stack.
      {
        regex:
          "/^Resource::[a-z0-9-]+:ExportsOutputFnGetAtt[A-Za-z0-9]+Arn[A-Za-z0-9]+:\\*$/g",
      },
      {
        regex:
          "/^Resource::arn:<AWS::Partition>:logs:.*:.*:log-group:\\/aws\\/lambda\\/\\*.*$/g",
      },
      { regex: "/^Resource::arn:aws:logs:.*:.*:log-group:\\*.*$/g" },
      { regex: "/^Resource::<.+\\.Arn>:\\*$/g" },
      { regex: "/^Resource::arn:aws:lambda:.*:.*:function:.+:\\*$/g" },
      { regex: "/^Resource::arn:aws:s3:::.+\\/\\*$/g" },
      {
        regex:
          "/^Resource::arn:aws:secretsmanager:.*:.*:secret:\\/citadel\\/.+\\/\\*$/g",
      },
      {
        regex: "/^Resource::arn:aws:ssm:.*:.*:parameter\\/citadel\\/.+\\*$/g",
      },
      { regex: "/^Resource::arn:aws:bedrock-agentcore:.*:.*:.+\\/\\*$/g" },
      // Role-name wildcards (citadel-agent-*, citadel-ds-*, citadel-int-*) are NOT
      // allowed stack-wide: bin/app.ts names each function that may hold one, so
      // a new grant on a vended-role family fails synth (CIT-571).
      {
        regex:
          "/^Action::s3:(GetBucket|GetObject|List|Abort|DeleteObject|PutObject)\\*$/g",
      },
      {
        regex: "/^Resource::arn:aws:bedrock:.*::foundation-model\\/.+\\*$/g",
      },
      {
        regex: "/^Resource::arn:aws:bedrock:.*:.*:inference-profile\\/\\*$/g",
      },
      {
        regex:
          "/^Resource::arn:aws:logs:.*:.*:log-group:\\/aws\\/bedrock-agentcore\\/.+.*$/g",
      },
      {
        regex:
          "/^Resource::arn:aws:secretsmanager:.*:.*:secret:bedrock-agentcore-identity!.+\\*$/g",
      },
      { regex: "/^Resource::<.+\\.Arn>\\/\\*$/g" },
      { regex: "/^Resource::<.+\\.Arn>\\/tool-results\\/\\*$/g" },
      { regex: "/^Resource::<.+\\.Arn>\\/tools\\/\\*$/g" },
      {
        regex:
          "/^Resource::arn:aws:bedrock-agentcore:.*:.*:workload-identity-directory\\/.+-\\*$/g",
      },
      {
        regex:
          "/^Resource::arn:aws:bedrock-agentcore:.*:.*:credential-provider\\/integration-\\*$/g",
      },
      { regex: "/^Resource::arn:aws:apigateway:.*::\\/apis\\*$/g" },
    ],
  },
];
