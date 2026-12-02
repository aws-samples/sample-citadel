/**
 * RegistryStack owns the agent import resolver, which runs four hops
 * (import-test, import-discover, import-describe, import-propose). Each
 * publishes the resolver's execution role ARN to
 * /citadel/<env>/cross-account-hops/<hop>.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as path from "path";
import { scaffoldBackendAssetDirs } from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

import { RegistryStack } from "../lib/registry-stack";
import { CROSS_ACCOUNT_HOPS } from "../src/utils/cross-account-hops";

const HOP_PATH = "/citadel/test/cross-account-hops";
const IMPORT_HOPS = [
  "import-test",
  "import-discover",
  "import-describe",
  "import-propose",
];

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("RegistryStack: cross-account hop roles", () => {
  let template: Template;
  beforeAll(() => {
    const app = new cdk.App();
    const env = { account: "123456789012", region: "us-east-1" };
    const backend = new cdk.Stack(app, "MockBackendStack", { env });
    const table = (id: string, name: string) =>
      new dynamodb.Table(backend, id, {
        tableName: name,
        partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
    const stack = new RegistryStack(app, "TestRegistryStack", {
      environment: "test",
      env,
      appSyncApi: new appsync.GraphqlApi(backend, "MockApi", {
        name: "mock-api",
        schema: appsync.SchemaFile.fromAsset(
          path.resolve(__dirname, "../src/schema/schema.graphql"),
        ),
      }),
      agentEventBus: new events.EventBus(backend, "AgentEventBus", {
        eventBusName: "citadel-agents-test",
      }),
      appsTable: table("AppsTable", "citadel-apps-test"),
      workflowsTable: table("WorkflowsTable", "citadel-workflows-test"),
      agentConfigTable: table("AgentConfigTable", "citadel-agent-config-test"),
      modelCatalogTable: table(
        "ModelCatalogTable",
        "citadel-model-catalog-test",
      ),
      idempotencyTable: table("IdempotencyTable", "citadel-idempotency-test"),
      userPool: new cognito.UserPool(backend, "UserPool"),
      adrsTable: table("AdrsTable", "citadel-adrs-test"),
      organisationTable: table(
        "OrganisationTable",
        "citadel-organisations-test",
      ),
      projectsTable: table("ProjectsTable", "citadel-projects-test"),
      userOrgMembershipTable: table(
        "UserOrgMembershipTable",
        "citadel-user-org-membership-test",
      ),
    });
    template = Template.fromStack(stack);
  });

  function importRoleLogicalId(): string {
    const fn = Object.values(
      template.findResources("AWS::Lambda::Function") as Record<string, Json>,
    ).find((f) => f.Properties.Handler === "agent-import-resolver.handler");
    expect(fn).toBeDefined();
    return fn!.Properties.Role["Fn::GetAtt"][0];
  }

  function hopParameters(): Record<string, Json> {
    const out: Record<string, Json> = {};
    for (const r of Object.values(
      template.findResources("AWS::SSM::Parameter") as Record<string, Json>,
    )) {
      const name = r.Properties.Name;
      if (typeof name === "string" && name.startsWith(`${HOP_PATH}/`)) {
        out[name.slice(HOP_PATH.length + 1)] = r;
      }
    }
    return out;
  }

  test.each(IMPORT_HOPS)(
    "hop %s publishes the agent import resolver's execution role ARN",
    (hop) => {
      const param = hopParameters()[hop];
      expect(param).toBeDefined();
      expect(param.Properties.Value).toEqual({
        "Fn::GetAtt": [importRoleLogicalId(), "Arn"],
      });
    },
  );

  test("publishes exactly the four import hops this stack runs", () => {
    expect(Object.keys(hopParameters()).sort()).toEqual(
      [...IMPORT_HOPS].sort(),
    );
  });

  test("together with BackendStack the stacks cover every hop", () => {
    const backend = ["datastore", "import-invoke", "import-attest"];
    expect([...backend, ...IMPORT_HOPS].sort()).toEqual(
      [...CROSS_ACCOUNT_HOPS].sort(),
    );
  });
});
