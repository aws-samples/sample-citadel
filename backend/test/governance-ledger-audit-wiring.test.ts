/**
 * governance-ledger-audit-wiring.test.ts — CDK template assertions for the
 * governance-ledger audit rows written by:
 *
 *   tool-config-resolver, workflow-resolver,
 *   organization-resolver, agent-config-resolver,
 *   user-management-resolver, datastore-resolver (BackendStack)
 *   registry-agent-record-resolver            (RegistryStack)
 *   app-publish-handler                       (GatewayStack)
 *   intake-orchestration-resolver             (ServicesStack)
 *
 * Each owning function must carry GOVERNANCE_LEDGER_TABLE set to the
 * deterministic table name `citadel-governance-ledger-<env>` and a
 * PutItem-ONLY statement on that table's ARN. The table is owned by
 * ArbiterStack, which is instantiated after all five stacks, so a construct
 * reference would create a cyclic stack dependency (same convention as
 * environmentReleasePointerWriterRole in backend-stack.ts). The grant is an
 * explicit PolicyStatement, deliberately NOT grantWriteData (which would add
 * UpdateItem/DeleteItem/BatchWriteItem on an append-only audit table).
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as fs from "fs";
import * as path from "path";
import {
  scaffoldBackendAssetDirs,
  scaffoldServiceDockerfiles,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs([
  "dist/lambda",
  "src/schema",
  "src/lambda/cognito-secret-handler",
]);
scaffoldServiceDockerfiles();
for (const dir of [
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";
import { GatewayStack } from "../lib/gateway-stack";
import { RegistryStack } from "../lib/registry-stack";
import { ServicesStack } from "../lib/services-stack";

jest.setTimeout(120000);

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const LEDGER_NAME = "citadel-governance-ledger-test";
const LEDGER_ARN = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${LEDGER_NAME}`;

interface Stmt {
  Effect?: string;
  Action: string | string[];
  Resource?: unknown;
}
interface FnResource {
  Properties?: {
    Handler?: string;
    Environment?: { Variables?: Record<string, unknown> };
    Role?: { "Fn::GetAtt"?: [string, string] };
  };
}
interface PolicyResource {
  Properties?: {
    Roles?: Array<{ Ref?: string }>;
    PolicyDocument?: { Statement?: Stmt[] };
  };
}

const actionsOf = (s: Stmt): string[] =>
  Array.isArray(s.Action) ? s.Action : [s.Action];

function fnFor(template: Template, handler: string): FnResource {
  const fns = template.findResources("AWS::Lambda::Function") as Record<
    string,
    FnResource
  >;
  const fn = Object.values(fns).find((f) => f.Properties?.Handler === handler);
  if (!fn) throw new Error(`No Lambda with handler ${handler}`);
  return fn;
}

function statementsFor(template: Template, fn: FnResource): Stmt[] {
  const roleId = fn.Properties!.Role!["Fn::GetAtt"]![0];
  const policies = template.findResources("AWS::IAM::Policy") as Record<
    string,
    PolicyResource
  >;
  const out: Stmt[] = [];
  for (const p of Object.values(policies)) {
    if (!(p.Properties?.Roles ?? []).some((r) => r.Ref === roleId)) continue;
    out.push(...(p.Properties?.PolicyDocument?.Statement ?? []));
  }
  return out;
}

/** Statements that touch the ledger table by its literal ARN string. */
function ledgerStatements(statements: Stmt[]): Stmt[] {
  return statements.filter((s) => {
    const resources = Array.isArray(s.Resource) ? s.Resource : [s.Resource];
    return resources.some((r) => r === LEDGER_ARN);
  });
}

function expectLedgerWiring(template: Template, handler: string): void {
  const fn = fnFor(template, handler);

  // env: deterministic name, not a construct reference.
  expect(fn.Properties?.Environment?.Variables?.GOVERNANCE_LEDGER_TABLE).toBe(
    LEDGER_NAME,
  );

  // grant: exactly dynamodb:PutItem on the ledger table ARN, nothing wider.
  const ledger = ledgerStatements(statementsFor(template, fn));
  expect(ledger.length).toBeGreaterThanOrEqual(1);
  for (const stmt of ledger) {
    expect(stmt.Effect).toBe("Allow");
    expect(actionsOf(stmt)).toEqual(["dynamodb:PutItem"]);
  }
}

function makeTable(scope: cdk.Stack, id: string, name: string) {
  return new dynamodb.Table(scope, id, {
    tableName: name,
    partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
}

describe("governance ledger audit wiring — BackendStack", () => {
  let template: Template;
  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "LedgerWiringBackend", {
      environment: "test",
      env: { account: ACCOUNT, region: REGION },
    });
    template = Template.fromStack(stack);
  });

  test.each([
    "tool-config-resolver.handler",
    "workflow-resolver.handler",
    "organization-resolver.handler",
    // deleteAgentConfig writes an 'agent-delete' row before it deletes.
    "agent-config-resolver.handler",
    // assignUserRole writes a 'user-role-assignment' row before it changes
    // anything (CIT-568).
    "user-management-resolver.handler",
    // deleteDataStore writes a 'datastore-delete-trust-refused' row when the
    // trust guard refuses the customer-role hop (CIT-652).
    "datastore-resolver.handler",
  ])("%s has GOVERNANCE_LEDGER_TABLE and a PutItem-only grant", (handler) => {
    expectLedgerWiring(template, handler);
  });

  describe("agent-config-resolver delete reference check", () => {
    const WRITE = /^dynamodb:(PutItem|UpdateItem|DeleteItem|BatchWriteItem)$/;

    test("has the apps and workflows table names in its environment", () => {
      const vars =
        fnFor(template, "agent-config-resolver.handler").Properties?.Environment
          ?.Variables ?? {};
      expect(vars.APPS_TABLE).toBeDefined();
      expect(vars.WORKFLOWS_TABLE).toBeDefined();
    });

    test.each(["AppsTable", "WorkflowsTable"])(
      "reads the %s but never writes it",
      (logicalIdPrefix) => {
        const stmts = statementsFor(
          template,
          fnFor(template, "agent-config-resolver.handler"),
        ).filter((st) =>
          JSON.stringify(st.Resource ?? "").includes(logicalIdPrefix),
        );
        const actions = stmts.flatMap(actionsOf);
        expect(actions).toContain("dynamodb:Query");
        expect(actions).toContain("dynamodb:Scan");
        expect(actions.filter((a) => WRITE.test(a))).toEqual([]);
      },
    );
  });
});

describe("governance ledger audit wiring — RegistryStack", () => {
  test("registry-agent-record-resolver has GOVERNANCE_LEDGER_TABLE and a PutItem-only grant", () => {
    const app = new cdk.App();
    const backend = new cdk.Stack(app, "MockBackend", {
      env: { account: ACCOUNT, region: REGION },
    });
    const stack = new RegistryStack(app, "LedgerWiringRegistry", {
      environment: "test",
      env: { account: ACCOUNT, region: REGION },
      appSyncApi: new appsync.GraphqlApi(backend, "MockApi", {
        name: "mock-api",
        schema: appsync.SchemaFile.fromAsset(
          path.resolve(__dirname, "../src/schema/schema.graphql"),
        ),
      }),
      agentEventBus: new events.EventBus(backend, "AgentEventBus", {
        eventBusName: "citadel-agents-test",
      }),
      appsTable: makeTable(backend, "AppsTable", "citadel-apps-test"),
      workflowsTable: makeTable(
        backend,
        "WorkflowsTable",
        "citadel-workflows-test",
      ),
      agentConfigTable: makeTable(
        backend,
        "AgentConfigTable",
        "citadel-agent-config-test",
      ),
      modelCatalogTable: makeTable(
        backend,
        "ModelCatalogTable",
        "citadel-model-catalog-test",
      ),
      idempotencyTable: makeTable(
        backend,
        "IdempotencyTable",
        "citadel-idempotency-test",
      ),
      userPool: new cognito.UserPool(backend, "UserPool"),
      adrsTable: makeTable(backend, "AdrsTable", "citadel-adrs-test"),
      organisationTable: makeTable(
        backend,
        "OrganisationTable",
        "citadel-organisations-test",
      ),
      projectsTable: makeTable(
        backend,
        "ProjectsTable",
        "citadel-projects-test",
      ),
      userOrgMembershipTable: makeTable(
        backend,
        "UserOrgMembershipTable",
        "citadel-user-org-membership-test",
      ),
    });
    expectLedgerWiring(
      Template.fromStack(stack),
      "registry-agent-record-resolver.handler",
    );
  });
});

describe("governance ledger audit wiring — GatewayStack", () => {
  test("app-publish-handler has GOVERNANCE_LEDGER_TABLE and a PutItem-only grant", () => {
    const app = new cdk.App();
    const helper = new cdk.Stack(app, "HelperStack", {
      env: { account: ACCOUNT, region: REGION },
    });
    const stack = new GatewayStack(app, "LedgerWiringGateway", {
      env: { account: ACCOUNT, region: REGION },
      environment: "test",
      appsTable: makeTable(helper, "AppsTable", "citadel-apps-test"),
      eventBus: new events.EventBus(helper, "EventBus", {
        eventBusName: "citadel-agents-test",
      }),
      idempotencyTable: makeTable(
        helper,
        "IdempotencyTable",
        "citadel-idempotency-test",
      ),
      agentConfigTable: makeTable(
        helper,
        "AgentConfigTable",
        "citadel-agents-test",
      ),
      organisationTable: makeTable(
        helper,
        "OrganisationTable",
        "citadel-organisations-test",
      ),
      projectsTable: makeTable(
        helper,
        "ProjectsTable",
        "citadel-projects-test",
      ),
    });
    expectLedgerWiring(
      Template.fromStack(stack),
      "app-publish-handler.handler",
    );
  });
});

describe("governance ledger audit wiring — ServicesStack", () => {
  test("intake-orchestration-resolver has GOVERNANCE_LEDGER_TABLE and a PutItem-only grant", () => {
    const app = new cdk.App();
    const prereq = new cdk.Stack(app, "LedgerWiringPrereq", {
      env: { account: ACCOUNT, region: REGION },
    });
    const stack = new ServicesStack(app, "LedgerWiringServices", {
      environment: "test",
      agentEventBus: new events.EventBus(prereq, "Bus", {
        eventBusName: "ledger-wiring-bus",
      }),
      documentBucket: new s3.Bucket(prereq, "DocBucket"),
      userOrgMembershipTable: new dynamodb.Table(prereq, "UserOrgMembership", {
        tableName: "citadel-user-org-membership-test",
        partitionKey: { name: "sub", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      }),
      appSyncApiArn: `arn:aws:appsync:${REGION}:${ACCOUNT}:apis/api123abc`,
      appSyncApiId: "api123abc",
      appSyncGraphqlUrl: `https://api123abc.appsync-api.${REGION}.amazonaws.com/graphql`,
      env: { account: ACCOUNT, region: REGION },
    });
    expectLedgerWiring(
      Template.fromStack(stack),
      "intake-orchestration-resolver.handler",
    );
  });
});
