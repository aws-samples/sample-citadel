/**
 * CIT-744: the seeder writes a seed release and a pointer for each seeded
 * system agent (arbiter/seedConfig/seed_release.py), under the
 * all-organisations scope and nowhere else.
 *
 * Releases are keyed by `releaseId` (a content hash), so no IAM key condition
 * can tie a release row to the scope; the grant there is PutItem alone (never
 * Update or Delete: a release is create-only), and the create-only condition
 * is in the code. Pointers are keyed by `orgId`, so the grant there is
 * GetItem and PutItem limited by `dynamodb:LeadingKeys` to the sentinel
 * partition: the seeder cannot read or write another organisation's pointer.
 * The history table and every other release table action stay ungranted.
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
import { SEED_SCOPE_ORG_ID } from "../src/utils/seed-scope";

type Statement = {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};

function synth(withRelease: boolean): Template {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStackSeedRelease", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test",
  });
  const mkTable = (id: string, name: string, pk: string, sk?: string) =>
    new dynamodb.Table(backendStack, id, {
      tableName: name,
      partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
      ...(sk && { sortKey: { name: sk, type: dynamodb.AttributeType.STRING } }),
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  const stack = new ArbiterStack(app, "TestArbiterStackSeedRelease", {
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
    ...(withRelease && {
      agentReleasesTable: mkTable(
        "AgentReleasesTable",
        "citadel-agent-releases-test",
        "releaseId",
      ),
      environmentReleasePointersTable: mkTable(
        "EnvironmentReleasePointersTable",
        "citadel-environment-release-pointers-test",
        "orgId",
        "agentTargetId_environment",
      ),
    }),
  });
  return Template.fromStack(stack);
}

function seederStatements(template: Template): Statement[] {
  const policies = template.findResources("AWS::IAM::Policy");
  const out: Statement[] = [];
  for (const policy of Object.values(policies)) {
    const props = (policy as { Properties: Record<string, unknown> })
      .Properties;
    if (
      !JSON.stringify(props.Roles ?? []).includes(
        "SeedAgentConfigFunctionServiceRole",
      )
    )
      continue;
    out.push(...(props.PolicyDocument as { Statement: Statement[] }).Statement);
  }
  return out;
}

function seederEnv(template: Template): Record<string, unknown> {
  const fns = template.findResources("AWS::Lambda::Function");
  const match = Object.entries(fns).find(([id]) =>
    id.startsWith("SeedAgentConfigFunction"),
  )!;
  return (
    (
      match[1] as {
        Properties: { Environment?: { Variables?: Record<string, unknown> } };
      }
    ).Properties.Environment?.Variables ?? {}
  );
}

const actionsOf = (s: Statement): string[] =>
  Array.isArray(s.Action) ? s.Action : s.Action ? [s.Action] : [];

const touches = (s: Statement, table: string): boolean =>
  JSON.stringify(s.Resource).includes(table);

describe("ArbiterStack: the seeder's release grants (CIT-744)", () => {
  let template: Template;
  let statements: Statement[];
  beforeAll(() => {
    template = synth(true);
    statements = seederStatements(template);
  });

  test("the seed function carries the release tables and the dispatch environment", () => {
    const env = seederEnv(template);
    expect(env.AGENT_RELEASES_TABLE).toBeDefined();
    expect(env.ENVIRONMENT_RELEASE_POINTERS_TABLE).toBeDefined();
    expect(env.RELEASE_DISPATCH_ENVIRONMENT).toBe("TEST");
  });

  test("the releases table grant is PutItem alone, on the table itself", () => {
    const grants = statements.filter((s) => touches(s, "AgentReleasesTable"));
    expect(grants).toHaveLength(1);
    expect(grants[0].Effect).toBe("Allow");
    expect(actionsOf(grants[0])).toEqual(["dynamodb:PutItem"]);
    expect(JSON.stringify(grants[0].Resource)).not.toContain("/index/");
    expect(Array.isArray(grants[0].Resource)).toBe(false);
  });

  test("the pointers table grant is GetItem and PutItem on the table itself", () => {
    const grants = statements.filter((s) =>
      touches(s, "EnvironmentReleasePointersTable"),
    );
    expect(grants).toHaveLength(1);
    expect(grants[0].Effect).toBe("Allow");
    expect([...actionsOf(grants[0])].sort()).toEqual([
      "dynamodb:GetItem",
      "dynamodb:PutItem",
    ]);
    expect(JSON.stringify(grants[0].Resource)).not.toContain("/index/");
    expect(Array.isArray(grants[0].Resource)).toBe(false);
  });

  test("the pointers grant is limited to the all-organisations partition", () => {
    const grant = statements.find((s) =>
      touches(s, "EnvironmentReleasePointersTable"),
    )!;
    expect(SEED_SCOPE_ORG_ID).toBe("All Organizations");
    expect(grant.Condition).toEqual({
      "ForAllValues:StringEquals": {
        "dynamodb:LeadingKeys": [SEED_SCOPE_ORG_ID],
      },
    });
  });

  test("no update, delete, query, scan or batch action reaches either release table", () => {
    const forbidden = [
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:Query",
      "dynamodb:Scan",
      "dynamodb:BatchGetItem",
      "dynamodb:BatchWriteItem",
      "dynamodb:*",
    ];
    for (const s of statements.filter(
      (st) =>
        touches(st, "AgentReleasesTable") ||
        touches(st, "EnvironmentReleasePointersTable"),
    )) {
      expect(actionsOf(s).filter((a) => forbidden.includes(a))).toEqual([]);
    }
  });

  test("the seeder has no grant on the pointer history table", () => {
    expect(statements.filter((s) => touches(s, "History"))).toEqual([]);
  });

  test("the Python seeder writes under the same all-organisations value", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../arbiter/seedConfig/seed_release.py"),
      "utf8",
    );
    expect(src).toContain(`SEED_ORG_ID = '${SEED_SCOPE_ORG_ID}'`);
  });
});

describe("ArbiterStack: no release tables, no seeder release wiring (CIT-744)", () => {
  test("the seed function carries no release variable and no release grant", () => {
    const template = synth(false);
    const env = seederEnv(template);
    expect(env.AGENT_RELEASES_TABLE).toBeUndefined();
    expect(env.ENVIRONMENT_RELEASE_POINTERS_TABLE).toBeUndefined();
    expect(env.RELEASE_DISPATCH_ENVIRONMENT).toBeUndefined();
    const releaseGrants = seederStatements(template).filter(
      (s) =>
        touches(s, "AgentReleasesTable") ||
        touches(s, "EnvironmentReleasePointersTable"),
    );
    expect(releaseGrants).toEqual([]);
  });
});
