/**
 * CIT-681 / CIT-714: the fabricator's design-assessment gate refuses a request
 * without a Project id under strict, and records a would-block finding under
 * shadow. To do that the FabricatorAgent function needs what the supervisor
 * already carries for the same job, and nothing more:
 *
 *   - the enforcement mode source: ENVIRONMENT plus ssm:GetParameter on the
 *     `enforce` parameter only (the gate reads no grandfathering cutoff, so no
 *     `effective_at` grant);
 *   - the per-organisation override read: ORGANIZATIONS_TABLE and the same
 *     attribute-scoped GetItem statement the other governed functions carry;
 *   - the write-once ledger: GOVERNANCE_LEDGER_TABLE, LEDGER_RETENTION_DAYS and
 *     dynamodb:PutItem on the ledger table (no read, no update, no delete).
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as appsync from "aws-cdk-lib/aws-appsync";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as path from "path";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

const ORG_TABLE_NAME = "citadel-organisations-test";
const ENFORCE_ARN =
  "arn:aws:ssm:us-east-1:123456789012:parameter/citadel/governance/enforce/test";

function mockTable(
  scope: cdk.Stack,
  id: string,
  tableName: string,
  pk: string,
): dynamodb.Table {
  return new dynamodb.Table(scope, id, {
    tableName,
    partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
}

function synth(): Template {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStackFabGov", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test",
  });
  const fanoutFunction = new lambda.Function(backendStack, "FanoutFunction", {
    runtime: lambda.Runtime.NODEJS_26_X,
    handler: "workflow-progress-fanout.handler",
    code: lambda.Code.fromAsset("dist/lambda"),
    timeout: cdk.Duration.seconds(30),
  });
  const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
    name: "mock-api",
    schema: appsync.SchemaFile.fromAsset(
      path.resolve(__dirname, "../src/schema/schema.graphql"),
    ),
  });
  const stack = new ArbiterStack(app, "TestArbiterStackFabGov", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
    agentEventBus,
    agentConfigTable: mockTable(
      backendStack,
      "AgentConfigTable",
      "citadel-agents-test",
      "agentId",
    ),
    codeBucket: new Bucket(backendStack, "CodeBucket", {
      bucketName: "citadel-code-test",
    }),
    workflowsTable: mockTable(
      backendStack,
      "WorkflowsTable",
      "citadel-workflows-test",
      "workflowId",
    ),
    executionsTable: mockTable(
      backendStack,
      "ExecutionsTable",
      "citadel-executions-test",
      "executionId",
    ),
    fanoutFunction,
    appSyncEndpoint: appSyncApi.graphqlUrl,
    executionSpecificationsTable: mockTable(
      backendStack,
      "ExecutionSpecificationsTable",
      "citadel-execution-specifications-test",
      "specId",
    ),
    organisationTable: dynamodb.Table.fromTableName(
      backendStack,
      "OrganisationTable",
      ORG_TABLE_NAME,
    ),
  });
  return Template.fromStack(stack);
}

interface Statement {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
  Condition?: unknown;
}
interface CfnPolicy {
  Properties: {
    Roles?: Array<{ Ref?: string }>;
    PolicyDocument?: { Statement?: Statement[] };
  };
}
interface CfnFunction {
  Properties?: {
    Role?: { Ref?: string; "Fn::GetAtt"?: [string, string] };
    Environment?: { Variables?: Record<string, unknown> };
  };
}

function fn(template: Template, prefix: string) {
  const fns = template.findResources("AWS::Lambda::Function");
  const match = Object.entries(fns).find(([id]) => id.startsWith(prefix));
  if (!match) throw new Error(`no function with logical id prefix ${prefix}`);
  return (match[1] as CfnFunction).Properties ?? {};
}

function statementsFor(template: Template, prefix: string): Statement[] {
  const props = fn(template, prefix);
  const role = props.Role?.Ref ?? props.Role?.["Fn::GetAtt"]?.[0];
  if (!role) throw new Error("function has no role reference");
  const policies = Object.values(
    template.findResources("AWS::IAM::Policy"),
  ) as unknown as CfnPolicy[];
  return policies
    .filter((p) => p.Properties.Roles?.some((r) => r.Ref === role))
    .flatMap((p) => p.Properties.PolicyDocument?.Statement ?? []);
}

const actionsOf = (s: Statement): string[] =>
  Array.isArray(s.Action) ? s.Action : s.Action ? [s.Action] : [];
const mentions = (s: Statement, text: string): boolean =>
  JSON.stringify(s.Resource ?? "").includes(text);

describe("ArbiterStack: FabricatorAgent governance mode and ledger wiring", () => {
  let template: Template;
  beforeAll(() => {
    template = synth();
  });

  test("carries the same ENVIRONMENT, ORGANIZATIONS_TABLE and ledger retention as the supervisor", () => {
    const fab = fn(template, "FabricatorAgent").Environment?.Variables ?? {};
    const sup = fn(template, "SupervisorAgent").Environment?.Variables ?? {};
    for (const key of [
      "ENVIRONMENT",
      "ORGANIZATIONS_TABLE",
      "LEDGER_RETENTION_DAYS",
      "GOVERNANCE_LEDGER_TABLE",
    ]) {
      expect(fab[key]).toBeDefined();
      expect(fab[key]).toEqual(sup[key]);
    }
    expect(fab.ENVIRONMENT).toBe("test");
    expect(fab.ORGANIZATIONS_TABLE).toBe(ORG_TABLE_NAME);
  });

  test("reads the enforce parameter and nothing else under /citadel/governance/", () => {
    const onParameters = statementsFor(template, "FabricatorAgent").filter(
      (s) => mentions(s, "/citadel/governance/"),
    );
    expect(onParameters).toHaveLength(1);
    expect(onParameters[0].Effect).toBe("Allow");
    expect(actionsOf(onParameters[0])).toEqual(["ssm:GetParameter"]);
    expect(onParameters[0].Resource).toEqual(ENFORCE_ARN);
  });

  test("the organisation read is the supervisor's statement, statement for statement", () => {
    const pick = (prefix: string) =>
      statementsFor(template, prefix).filter((s) =>
        mentions(s, `table/${ORG_TABLE_NAME}`),
      );
    const fab = pick("FabricatorAgent");
    expect(fab).toHaveLength(1);
    expect(actionsOf(fab[0])).toEqual(["dynamodb:GetItem"]);
    expect(fab).toEqual(pick("SupervisorAgent"));
  });

  test("writes the governance ledger with PutItem only", () => {
    const onLedger = statementsFor(template, "FabricatorAgent").filter((s) =>
      mentions(s, "GovernanceLedgerTable"),
    );
    expect(onLedger).toHaveLength(1);
    expect(onLedger[0].Effect).toBe("Allow");
    expect(actionsOf(onLedger[0])).toEqual(["dynamodb:PutItem"]);
    expect(JSON.stringify(onLedger[0].Resource)).not.toContain("*");
    expect(JSON.stringify(onLedger[0].Resource)).not.toContain("/index/");
  });

  test("can publish GovernanceModeUnresolved: Citadel/Workflows is among its metric namespaces", () => {
    const put = statementsFor(template, "FabricatorAgent").filter((s) =>
      actionsOf(s).includes("cloudwatch:PutMetricData"),
    );
    expect(put).toHaveLength(1);
    const namespaces = (
      put[0].Condition as {
        StringEquals: { "cloudwatch:namespace": string[] };
      }
    ).StringEquals["cloudwatch:namespace"];
    expect(namespaces).toContain("Citadel/Workflows");
  });
});
