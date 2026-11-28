/**
 * Structural test: the health monitor Lambda assumes the datastore scoped
 * role (PolicyManager.assumeScopedRole(id, acct, "datastore") builds
 * role/citadel-ds-{id}), so its role policy must allow sts:AssumeRole on
 * role/citadel-ds-* and must not grant the unrelated citadel-agent-* prefix.
 */
import * as cdk from "aws-cdk-lib";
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
  const prereq = new cdk.Stack(app, "HealthGrantPrereq", {
    env: { account: "123456789012", region: "us-west-2" },
  });
  const bus = new events.EventBus(prereq, "Bus", { eventBusName: "gsi-bus" });
  const bucket = new s3.Bucket(prereq, "DocBucket");
  const membershipTable = new dynamodb.Table(prereq, "UserOrgMembership", {
    tableName: "citadel-user-org-membership-test",
    partitionKey: { name: "sub", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
  });
  const stack = new ServicesStack(app, "citadel-services-health-grant-test", {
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

interface PolicyResource {
  Properties: {
    Roles: Array<{ Ref: string }>;
    PolicyDocument: {
      Statement: Array<{
        Effect: string;
        Action: string | string[];
        Resource: unknown;
      }>;
    };
  };
}

function monitorAssumeRoleResources(
  template: cdk.assertions.Template,
): string[] {
  const policies = template.findResources("AWS::IAM::Policy") as Record<
    string,
    PolicyResource
  >;
  const out: string[] = [];
  for (const policy of Object.values(policies)) {
    const { Roles, PolicyDocument } = policy.Properties;
    if (
      !Roles.some((r) => r.Ref.startsWith("HealthMonitorFunctionServiceRole"))
    ) {
      continue;
    }
    for (const stmt of PolicyDocument.Statement) {
      const actions = ([] as string[]).concat(stmt.Action);
      if (stmt.Effect === "Allow" && actions.includes("sts:AssumeRole")) {
        out.push(
          ...([] as unknown[])
            .concat(stmt.Resource)
            .map((r) => JSON.stringify(r)),
        );
      }
    }
  }
  return out;
}

describe("health monitor role — sts:AssumeRole grant", () => {
  let resources: string[];

  beforeAll(() => {
    resources = monitorAssumeRoleResources(buildTemplate());
  });

  test("allows sts:AssumeRole on role/citadel-ds-*", () => {
    expect(resources.some((r) => r.includes("role/citadel-ds-*"))).toBe(true);
  });

  test("does not allow sts:AssumeRole on role/citadel-agent-*", () => {
    expect(resources.some((r) => r.includes("role/citadel-agent-"))).toBe(
      false,
    );
  });
});
