/**
 * Organisation lookup wiring for intake-orchestration-resolver.
 *
 * The resolver bundles registry-agent-record-resolver's assertAgentBindableToApp
 * (ensureAppAgentBindings -> addAppComponent / updateAgentBinding), which
 * accepts organisation ids that differ only by letter case when the
 * organisations table proves they are one organisation
 * (utils/org-identity.ts). That needs ORGANIZATIONS_TABLE and a dynamodb:Scan
 * grant on the table, the same pair the registry resolver has. Without them
 * the lookup fails closed and the intake path keeps refusing a case-only
 * difference. The table is BackendStack-owned and this stack uses
 * deterministic names for BackendStack tables (a construct reference would be
 * a cross-stack dependency).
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

const HANDLER = "intake-orchestration-resolver.handler";
const APPSYNC_API_ID = "api123abc";
const APPSYNC_API_ARN = `arn:aws:appsync:us-west-2:123456789012:apis/${APPSYNC_API_ID}`;
const APPSYNC_URL =
  "https://api123abc.appsync-api.us-west-2.amazonaws.com/graphql";
const ORG_TABLE = "citadel-organisations-test";
const ORG_TABLE_ARN = `arn:aws:dynamodb:us-west-2:123456789012:table/${ORG_TABLE}`;

interface CfnLambdaProps {
  Handler?: string;
  Environment?: { Variables?: Record<string, unknown> };
  Role?: { "Fn::GetAtt"?: [string, string] };
}
interface Stmt {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
}
interface CfnPolicyProps {
  Roles?: Array<{ Ref: string }>;
  PolicyDocument?: { Statement?: Stmt[] };
}

function buildTemplate(): cdk.assertions.Template {
  const app = new cdk.App();
  const prereq = new cdk.Stack(app, "OrgLookupPrereq", {
    env: { account: "123456789012", region: "us-west-2" },
  });
  const bus = new events.EventBus(prereq, "Bus", { eventBusName: "org-bus" });
  const bucket = new s3.Bucket(prereq, "DocBucket");
  const membershipTable = new dynamodb.Table(prereq, "UserOrgMembership", {
    tableName: "citadel-user-org-membership-test",
    partitionKey: { name: "sub", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
  });
  const stack = new ServicesStack(app, "citadel-services-org-lookup-test", {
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

describe("intake-orchestration-resolver: organisation lookup wiring", () => {
  let template: cdk.assertions.Template;

  beforeAll(() => {
    template = buildTemplate();
  });

  function resolver(): CfnLambdaProps {
    const fns = template.findResources("AWS::Lambda::Function");
    const id = Object.keys(fns).find(
      (k) => (fns[k].Properties as CfnLambdaProps).Handler === HANDLER,
    );
    expect(id).toBeDefined();
    return fns[id!].Properties as CfnLambdaProps;
  }

  function orgStatements(): Stmt[] {
    const roleRef = resolver().Role?.["Fn::GetAtt"]?.[0];
    expect(roleRef).toBeDefined();
    return Object.values(template.findResources("AWS::IAM::Policy"))
      .map((p) => p.Properties as CfnPolicyProps)
      .filter((p) => (p.Roles ?? []).some((r) => r.Ref === roleRef))
      .flatMap((p) => p.PolicyDocument?.Statement ?? [])
      .filter((s) => JSON.stringify(s.Resource ?? "").includes(ORG_TABLE_ARN));
  }

  test("has ORGANIZATIONS_TABLE pointing at the organisations table", () => {
    expect(resolver().Environment?.Variables).toHaveProperty(
      "ORGANIZATIONS_TABLE",
      ORG_TABLE,
    );
  });

  test("can Scan the organisations table", () => {
    const actions = orgStatements().flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action ?? ""],
    );
    expect(actions).toContain("dynamodb:Scan");
  });

  test("only reads the organisations table: Scan and nothing else", () => {
    const actions = orgStatements().flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action ?? ""],
    );
    expect([...new Set(actions)]).toEqual(["dynamodb:Scan"]);
    for (const s of orgStatements()) expect(s.Effect).toBe("Allow");
  });
});
