/**
 * CIT-742: the seeder keeps a `createdAt` the agents table already holds when
 * the registry gives it none (arbiter/seedConfig/index.py,
 * `_existing_created_at`). That needs one read of the canonical row, and
 * `grantWriteData` does not include GetItem.
 *
 * The grant is GetItem only, on the agents table, limited with
 * `dynamodb:Attributes` to the one attribute the seeder projects, so the
 * seeder cannot read a row's config, manifest or any other attribute.
 * `Null: dynamodb:Attributes: false` makes a ProjectionExpression mandatory
 * (with `ForAllValues` alone a request that names no attributes would satisfy
 * the condition). No Query, Scan or BatchGetItem is granted.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as fs from "fs";
import * as path from "path";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

type Statement = {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};

function synth(): Template {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStackSeedRead", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test",
  });
  const mkTable = (id: string, name: string, pk: string) =>
    new dynamodb.Table(backendStack, id, {
      tableName: name,
      partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  const stack = new ArbiterStack(app, "TestArbiterStackSeedRead", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
    agentEventBus,
    agentConfigTable: mkTable(
      "AgentConfigTable",
      "citadel-agents-test",
      "agentId",
    ),
    codeBucket: new Bucket(backendStack, "CodeBucket", {
      bucketName: "citadel-code-test",
    }),
    executionSpecificationsTable: mkTable(
      "ExecutionSpecificationsTable",
      "citadel-execution-specifications-test",
      "specId",
    ),
  });
  return Template.fromStack(stack);
}

/** Every statement of every policy attached to the seed function's role. */
function seederStatements(template: Template): Statement[] {
  const policies = template.findResources("AWS::IAM::Policy");
  const out: Statement[] = [];
  for (const policy of Object.values(policies)) {
    const props = (policy as { Properties: Record<string, unknown> })
      .Properties;
    const roles = JSON.stringify(props.Roles ?? []);
    if (!roles.includes("SeedAgentConfigFunctionServiceRole")) continue;
    const doc = props.PolicyDocument as { Statement: Statement[] };
    out.push(...doc.Statement);
  }
  return out;
}

const actionsOf = (s: Statement): string[] =>
  Array.isArray(s.Action) ? s.Action : s.Action ? [s.Action] : [];

describe("ArbiterStack: seeder read of the canonical row's createdAt (CIT-742)", () => {
  let statements: Statement[];
  beforeAll(() => {
    statements = seederStatements(synth());
  });

  test("the seeder role is found and keeps its table write grant", () => {
    const writes = statements.filter((s) =>
      actionsOf(s).includes("dynamodb:PutItem"),
    );
    expect(writes.length).toBeGreaterThan(0);
  });

  test("the seeder can call GetItem", () => {
    const reads = statements.filter((s) =>
      actionsOf(s).includes("dynamodb:GetItem"),
    );
    expect(reads.length).toBe(1);
    expect(reads[0].Effect).toBe("Allow");
  });

  test("the GetItem statement names one table, never a wildcard", () => {
    const read = statements.find((s) =>
      actionsOf(s).includes("dynamodb:GetItem"),
    )!;
    expect(actionsOf(read)).toEqual(["dynamodb:GetItem"]);
    expect(Array.isArray(read.Resource)).toBe(false);
    expect(JSON.stringify(read.Resource)).not.toContain("*");
  });

  test("the read is limited to the createdAt attribute and needs a projection", () => {
    const read = statements.find((s) =>
      actionsOf(s).includes("dynamodb:GetItem"),
    )!;
    expect(read.Condition).toEqual({
      "ForAllValues:StringEquals": { "dynamodb:Attributes": ["createdAt"] },
      Null: { "dynamodb:Attributes": "false" },
      StringEqualsIfExists: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
    });
  });

  test("no Query, Scan or BatchGetItem is granted to the seeder", () => {
    const wide = statements.filter((s) =>
      actionsOf(s).some((a) =>
        [
          "dynamodb:Query",
          "dynamodb:Scan",
          "dynamodb:BatchGetItem",
          "dynamodb:GetRecords",
          "dynamodb:*",
        ].includes(a),
      ),
    );
    expect(wide).toEqual([]);
  });

  test("the seeder Python reads the row with exactly the projection the policy allows", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../arbiter/seedConfig/index.py"),
      "utf8",
    );
    const body = src.slice(src.indexOf("def _existing_created_at"));
    const call = body.slice(0, body.indexOf("except ClientError"));
    expect(call).toContain("table.get_item(");
    expect(call).toContain("ProjectionExpression='createdAt'");
  });
});
