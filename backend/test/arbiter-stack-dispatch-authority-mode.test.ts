/**
 * arbiter-stack-dispatch-authority-mode.test.ts — CIT-817.
 *
 * The Step Runner evaluates the authority graph for each workflow node it
 * dispatches (`_check_authority_gate`). It decides in its own staged mode,
 * `/citadel/governance/dispatch-authority/<env>`, read by
 * `arbiter/governance/dispatch_authority_mode.py`, and writes the finding to the
 * governance ledger. The parameter is seeded by GovernanceStack
 * (governance-stack-dispatch-authority-seed.test.ts). This pins the ArbiterStack
 * half:
 *
 *   - the Step Runner, and only the Step Runner, carries the parameter name in
 *     DISPATCH_AUTHORITY_MODE_PARAMETER and may ssm:GetParameter that one
 *     parameter; this stack neither seeds nor writes it;
 *   - the Step Runner carries GOVERNANCE_LEDGER_TABLE and LEDGER_RETENTION_DAYS
 *     and may dynamodb:PutItem, and nothing else, on the one ledger table.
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

jest.setTimeout(120000);

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function synth(environment: string): Template {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const mkTable = (id: string, name: string, pk: string) =>
    new dynamodb.Table(backendStack, id, {
      tableName: name,
      partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: `citadel-agents-${environment}`,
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
  const stack = new ArbiterStack(app, "TestArbiterStack", {
    environment,
    env: { account: "123456789012", region: "us-east-1" },
    agentEventBus,
    agentConfigTable: mkTable(
      "AgentConfigTable",
      `agents-${environment}`,
      "agentId",
    ),
    codeBucket: new Bucket(backendStack, "CodeBucket", {
      bucketName: `citadel-code-${environment}`,
    }),
    workflowsTable: mkTable(
      "WorkflowsTable",
      `workflows-${environment}`,
      "workflowId",
    ),
    executionsTable: mkTable(
      "ExecutionsTable",
      `executions-${environment}`,
      "executionId",
    ),
    fanoutFunction,
    appSyncEndpoint: appSyncApi.graphqlUrl,
    executionSpecificationsTable: mkTable(
      "SpecsTable",
      `specs-${environment}`,
      "specId",
    ),
    appsTable: mkTable("AppsTable", `apps-${environment}`, "appId"),
    agentReleasesTable: mkTable(
      "ReleasesTable",
      `releases-${environment}`,
      "agentId",
    ),
    environmentReleasePointersTable: mkTable(
      "PointersTable",
      `pointers-${environment}`,
      "pointerKey",
    ),
    organisationTable: mkTable("OrgTable", `orgs-${environment}`, "orgId"),
  });
  return Template.fromStack(stack);
}

const nameFor = (env: string) =>
  `/citadel/governance/dispatch-authority/${env}`;

describe("ArbiterStack dispatch-authority mode wiring", () => {
  const ENV = "dev";
  let template: Template;
  let resources: Record<string, Json>;
  beforeAll(() => {
    template = synth(ENV);
    resources = template.toJSON().Resources;
  });

  function functionEntry(prefix: string): Json {
    const hit = Object.entries(
      template.findResources("AWS::Lambda::Function") as Record<string, Json>,
    ).find(([id]) => id.startsWith(prefix));
    if (!hit) throw new Error(`no function ${prefix}`);
    return hit[1];
  }

  function functionEnv(prefix: string): Record<string, unknown> {
    return functionEntry(prefix).Properties?.Environment?.Variables ?? {};
  }

  // CDK moves a statement into a ManagedPolicy ("OverflowPolicy") when a role's
  // inline policy outgrows the size limit.
  const isRolePolicy = (r: Json) =>
    r.Type === "AWS::IAM::Policy" || r.Type === "AWS::IAM::ManagedPolicy";

  /** Role logical ids whose policies grant `action` on a resource that matches `needle`. */
  function rolesGranting(action: string, needle: string): string[] {
    const roles = new Set<string>();
    for (const r of Object.values(resources)) {
      if (!isRolePolicy(r)) continue;
      const statements = r.Properties.PolicyDocument.Statement as Json[];
      const grants = statements.some((st) => {
        const actions = ([] as string[]).concat(st.Action);
        const resourceList = ([] as unknown[]).concat(st.Resource);
        return (
          actions.includes(action) &&
          resourceList.some((x) => JSON.stringify(x).includes(needle))
        );
      });
      if (!grants) continue;
      for (const role of (r.Properties.Roles ?? []) as Json[])
        roles.add(role.Ref);
    }
    return [...roles].sort();
  }

  function stepRunnerStatements(): Json[] {
    return Object.values(resources)
      .filter(isRolePolicy)
      .filter((r) =>
        ((r.Properties.Roles ?? []) as Json[]).some((role) =>
          String(role.Ref).startsWith("StepRunnerFunctionServiceRole"),
        ),
      )
      .flatMap((r) => r.Properties.PolicyDocument.Statement as Json[]);
  }

  const ledgerRef = () => {
    const hit = Object.entries(resources).find(
      ([, r]) =>
        r.Type === "AWS::DynamoDB::Table" &&
        r.Properties?.TableName === `citadel-governance-ledger-${ENV}`,
    );
    if (!hit) throw new Error("no governance ledger table");
    return hit[0];
  };

  test("the Step Runner carries the parameter name", () => {
    expect(
      functionEnv("StepRunnerFunction").DISPATCH_AUTHORITY_MODE_PARAMETER,
    ).toBe(nameFor(ENV));
  });

  test("no other function carries the parameter name", () => {
    const others = Object.entries(
      template.findResources("AWS::Lambda::Function") as Record<string, Json>,
    )
      .filter(
        ([id, r]) =>
          !id.startsWith("StepRunnerFunction") &&
          r.Properties?.Environment?.Variables
            ?.DISPATCH_AUTHORITY_MODE_PARAMETER !== undefined,
      )
      .map(([id]) => id);
    expect(others).toEqual([]);
  });

  test("exactly the Step Runner role may GetParameter it", () => {
    const roles = rolesGranting("ssm:GetParameter", "dispatch-authority/");
    expect(roles).toHaveLength(1);
    expect(roles[0].startsWith("StepRunnerFunctionServiceRole")).toBe(true);
  });

  test("the grant is on the one parameter, not a prefix or a wildcard", () => {
    const granted = stepRunnerStatements()
      .filter(
        (st) =>
          ([] as string[]).concat(st.Action).includes("ssm:GetParameter") &&
          JSON.stringify(st.Resource).includes("dispatch-authority/"),
      )
      .map((st) => JSON.stringify(st.Resource));
    expect(granted).toHaveLength(1);
    expect(granted[0]).toContain(`parameter${nameFor(ENV)}`);
    expect(granted[0]).not.toContain("*");
  });

  test("no role in this stack can write the parameter, and this stack seeds nothing for it", () => {
    expect(rolesGranting("ssm:PutParameter", "dispatch-authority/")).toEqual(
      [],
    );
    const seeds = Object.values(
      template.findResources("Custom::AWS") as Record<string, Json>,
    ).filter((r) =>
      JSON.stringify(r.Properties ?? {}).includes("dispatch-authority"),
    );
    expect(seeds).toEqual([]);
  });

  test("the Step Runner writes its findings to the governance ledger table", () => {
    const env = functionEnv("StepRunnerFunction");
    expect(env.GOVERNANCE_LEDGER_TABLE).toEqual({ Ref: ledgerRef() });
  });

  test("the Step Runner stamps the ledger retention on the rows it writes", () => {
    expect(functionEnv("StepRunnerFunction").LEDGER_RETENTION_DAYS).toBe(
      functionEnv("SupervisorAgent").LEDGER_RETENTION_DAYS,
    );
  });

  test("the Step Runner may PutItem on the one ledger table and nothing else there", () => {
    const onLedger = stepRunnerStatements().filter((st) =>
      JSON.stringify(st.Resource).includes(ledgerRef()),
    );
    const actions = onLedger.flatMap((st) =>
      ([] as string[]).concat(st.Action),
    );
    expect(actions).toContain("dynamodb:PutItem");
    const writes = actions.filter(
      (a) =>
        a !== "dynamodb:PutItem" && /Update|Delete|Query|Scan|Batch/.test(a),
    );
    expect(writes).toEqual([]);
    for (const st of onLedger) {
      const resourceList = ([] as unknown[]).concat(st.Resource);
      expect(JSON.stringify(resourceList)).not.toContain("/index/");
    }
  });
});
