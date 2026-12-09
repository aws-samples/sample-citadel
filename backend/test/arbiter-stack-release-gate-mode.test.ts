/**
 * arbiter-stack-release-gate-mode.test.ts — CIT-734.
 *
 * The release gate (Supervisor step 5b, Step Runner `_check_release_gate`) runs in
 * its own staged mode, `/citadel/governance/release-gate/<env>`, read by
 * `arbiter/governance/release_gate_mode.py`. The parameter is seeded by
 * GovernanceStack (governance-stack-release-gate-seed.test.ts). This pins the
 * ArbiterStack half:
 *
 *   - the Supervisor and the Step Runner carry the parameter name in
 *     RELEASE_GATE_MODE_PARAMETER and may ssm:GetParameter that one parameter;
 *   - no other function carries it, no other role reads it, and this stack
 *     neither seeds nor writes it.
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

const nameFor = (env: string) => `/citadel/governance/release-gate/${env}`;

describe("ArbiterStack release-gate mode wiring", () => {
  const ENV = "dev";
  let template: Template;
  let resources: Record<string, Json>;
  beforeAll(() => {
    template = synth(ENV);
    resources = template.toJSON().Resources;
  });

  function functionEnv(prefix: string): Record<string, unknown> {
    const hit = Object.entries(
      template.findResources("AWS::Lambda::Function") as Record<string, Json>,
    ).find(([id]) => id.startsWith(prefix));
    if (!hit) throw new Error(`no function ${prefix}`);
    return hit[1].Properties?.Environment?.Variables ?? {};
  }

  // CDK moves a statement into a ManagedPolicy ("OverflowPolicy") when a role's
  // inline policy outgrows the size limit, as the Supervisor's has.
  const isRolePolicy = (r: Json) =>
    r.Type === "AWS::IAM::Policy" || r.Type === "AWS::IAM::ManagedPolicy";

  /** Role logical ids whose policies grant `action` on the release-gate parameter. */
  function rolesGranting(action: string): string[] {
    const roles = new Set<string>();
    for (const r of Object.values(resources)) {
      if (!isRolePolicy(r)) continue;
      const statements = r.Properties.PolicyDocument.Statement as Json[];
      const grants = statements.some((st) => {
        const actions = ([] as string[]).concat(st.Action);
        const resourceList = ([] as unknown[]).concat(st.Resource);
        return (
          actions.includes(action) &&
          resourceList.some((x) => JSON.stringify(x).includes("release-gate/"))
        );
      });
      if (!grants) continue;
      for (const role of r.Properties.Roles as Json[]) roles.add(role.Ref);
    }
    return [...roles].sort();
  }

  test("the Supervisor carries the parameter name", () => {
    expect(functionEnv("SupervisorAgent").RELEASE_GATE_MODE_PARAMETER).toBe(
      nameFor(ENV),
    );
  });

  test("the Step Runner carries the parameter name", () => {
    expect(functionEnv("StepRunnerFunction").RELEASE_GATE_MODE_PARAMETER).toBe(
      nameFor(ENV),
    );
  });

  test("no other function carries the parameter name", () => {
    const others = Object.entries(
      template.findResources("AWS::Lambda::Function") as Record<string, Json>,
    )
      .filter(
        ([id, r]) =>
          !id.startsWith("SupervisorAgent") &&
          !id.startsWith("StepRunnerFunction") &&
          r.Properties?.Environment?.Variables?.RELEASE_GATE_MODE_PARAMETER !==
            undefined,
      )
      .map(([id]) => id);
    expect(others).toEqual([]);
  });

  test("exactly the Supervisor and Step Runner roles may GetParameter it", () => {
    const roles = rolesGranting("ssm:GetParameter");
    expect(roles).toHaveLength(2);
    expect(roles.some((r) => r.startsWith("SupervisorAgentServiceRole"))).toBe(
      true,
    );
    expect(
      roles.some((r) => r.startsWith("StepRunnerFunctionServiceRole")),
    ).toBe(true);
  });

  test("the grant is on the one parameter, not a prefix or a wildcard", () => {
    const resourcesGranted = Object.values(resources)
      .filter(isRolePolicy)
      .flatMap((r) => r.Properties.PolicyDocument.Statement as Json[])
      .filter(
        (st) =>
          ([] as string[]).concat(st.Action).includes("ssm:GetParameter") &&
          JSON.stringify(st.Resource).includes("release-gate/"),
      )
      .map((st) => JSON.stringify(st.Resource));
    expect(resourcesGranted).toHaveLength(2);
    for (const resource of resourcesGranted) {
      expect(resource).toContain(`parameter${nameFor(ENV)}`);
      expect(resource).not.toContain("*");
    }
  });

  test("no role in this stack can write the parameter, and this stack seeds nothing for it", () => {
    expect(rolesGranting("ssm:PutParameter")).toEqual([]);
    const seeds = Object.values(
      template.findResources("Custom::AWS") as Record<string, Json>,
    ).filter((r) =>
      JSON.stringify(r.Properties ?? {}).includes("release-gate"),
    );
    expect(seeds).toEqual([]);
  });
});
