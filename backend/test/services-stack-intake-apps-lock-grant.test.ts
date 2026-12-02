/**
 * Structural test: the intake-orchestration resolver Lambda takes the per-app
 * manifest lock (utils/app-manifest-lock.ts) when ensureAppAgentBindings
 * writes bindings, so its role needs PutItem and UpdateItem (already
 * granted) plus an owner-conditional DeleteItem on the apps table to release
 * it. Without DeleteItem every release fails and the lock lingers until its
 * 15 s expiry, stalling the next writer.
 */
import * as cdk from "aws-cdk-lib";
import { Match } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as s3 from "aws-cdk-lib/aws-s3";
import {
  scaffoldBackendAssetDirs,
  scaffoldServiceDockerfiles,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs([
  "src/schema",
  "src/lambda/cognito-secret-handler",
  "dist/lambda",
]);
scaffoldServiceDockerfiles();

import { ServicesStack } from "../lib/services-stack";

const APPSYNC_API_ID = "api123abc";
const APPSYNC_API_ARN = `arn:aws:appsync:us-west-2:123456789012:apis/${APPSYNC_API_ID}`;
const APPSYNC_URL =
  "https://api123abc.appsync-api.us-west-2.amazonaws.com/graphql";

function buildTemplate(): cdk.assertions.Template {
  const app = new cdk.App();
  const prereq = new cdk.Stack(app, "LockGrantPrereq", {
    env: { account: "123456789012", region: "us-west-2" },
  });
  const bus = new events.EventBus(prereq, "Bus", { eventBusName: "lock-bus" });
  const bucket = new s3.Bucket(prereq, "DocBucket");
  const membershipTable = new dynamodb.Table(prereq, "UserOrgMembership", {
    tableName: "citadel-user-org-membership-test",
    partitionKey: { name: "sub", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
  });
  const stack = new ServicesStack(app, "citadel-services-lock-grant-test", {
    environment: "test",
    agentEventBus: bus,
    documentBucket: bucket,
    userOrgMembershipTable: membershipTable,
    appSyncApiArn: APPSYNC_API_ARN,
    appSyncApiId: APPSYNC_API_ID,
    appSyncGraphqlUrl: APPSYNC_URL,
    env: { account: "123456789012", region: "us-west-2" },
  });
  return cdk.assertions.Template.fromStack(stack);
}

const APPS_ARN =
  "arn:aws:dynamodb:us-west-2:123456789012:table/citadel-apps-test";
const WORKFLOWS_ARN =
  "arn:aws:dynamodb:us-west-2:123456789012:table/citadel-workflows-test";

interface Stmt {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
}

describe("intake-orchestration resolver — per-app manifest lock grants on the apps table", () => {
  let template: cdk.assertions.Template;

  beforeAll(() => {
    template = buildTemplate();
  });

  function allStatements(): Stmt[] {
    return Object.values(template.findResources("AWS::IAM::Policy")).flatMap(
      (p) =>
        ((p as { Properties?: { PolicyDocument?: { Statement?: Stmt[] } } })
          .Properties?.PolicyDocument?.Statement ?? []) as Stmt[],
    );
  }

  test("grants dynamodb:DeleteItem on the apps table ARN", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Allow",
            Action: "dynamodb:DeleteItem",
            Resource: APPS_ARN,
          }),
        ]),
      },
    });
  });

  test("still grants PutItem and UpdateItem on the apps table (acquire and renew)", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Allow",
            Action: Match.arrayWith([
              "dynamodb:PutItem",
              "dynamodb:UpdateItem",
            ]),
            Resource: Match.arrayWith([APPS_ARN]),
          }),
        ]),
      },
    });
  });

  test("the DeleteItem grant is scoped to the apps table only, not the workflows table", () => {
    const deleteStatements = allStatements().filter((s) => {
      const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
      return (
        actions.includes("dynamodb:DeleteItem") &&
        JSON.stringify(s.Resource ?? "").includes(APPS_ARN)
      );
    });
    expect(deleteStatements.length).toBeGreaterThan(0);
    for (const s of deleteStatements) {
      expect(JSON.stringify(s.Resource)).not.toContain(WORKFLOWS_ARN);
    }
  });
});
