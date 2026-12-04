/**
 * Wiring for the deleteApp cascade (CIT-536, CIT-541) in the
 * registry-agent-record-resolver function.
 *
 * The cascade needs, and this pins:
 *   - apps table: Query on GroupIndex (key rows) and DeleteItem (key rows,
 *     METADATA row). Already part of grantReadWriteData; pinned so a narrowing
 *     of that grant fails here.
 *   - agents table: DeleteItem for the projection row of the app.
 *   - governance ledger: PutItem only (the app-delete audit row). The
 *     ledger-specific shape is also covered in
 *     governance-ledger-audit-wiring.test.ts.
 *   - executions table: Query on the WorkflowIndex GSI ONLY (the in-flight
 *     warning), with EXECUTIONS_TABLE in the environment. No table-level
 *     access, no write.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as path from "path";
import * as fs from "fs";

const assetDirs = [
  path.resolve(__dirname, "../dist/lambda"),
  path.resolve(__dirname, "../src/schema"),
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
];
for (const dir of assetDirs) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";
import { RegistryStack } from "../lib/registry-stack";

jest.setTimeout(120000);

const HANDLER = "registry-agent-record-resolver.handler";

interface Stmt {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
}
interface CfnLambdaProps {
  Handler?: string;
  Environment?: { Variables?: Record<string, unknown> };
  Role?: { "Fn::GetAtt"?: [string, string] };
}
interface CfnPolicyProps {
  Roles?: Array<{ Ref: string }>;
  PolicyDocument?: { Statement?: Stmt[] };
}

const actionsOf = (s: Stmt): string[] =>
  Array.isArray(s.Action) ? s.Action : [s.Action ?? ""];

function build(withExecutions: boolean): Template {
  const app = new cdk.App();
  const env = { account: "123456789012", region: "us-east-1" };
  const backend = new BackendStack(app, "TestBackendDeleteCascade", {
    environment: "test",
    env,
  });
  const registry = new RegistryStack(app, "TestRegistryDeleteCascade", {
    environment: "test",
    env,
    appSyncApi: backend.appSyncApi,
    agentEventBus: backend.agentEventBus,
    appsTable: backend.appsTable,
    workflowsTable: backend.workflowsTable,
    agentConfigTable: backend.agentConfigTable,
    modelCatalogTable: backend.modelCatalogTable,
    idempotencyTable: backend.idempotencyTable,
    userPool: backend.userPool,
    adrsTable: backend.adrsTable,
    organisationTable: backend.organisationTable,
    projectsTable: backend.projectsTable,
    userOrgMembershipTable: backend.userOrgMembershipTable,
    ...(withExecutions ? { executionsTable: backend.executionsTable } : {}),
  });
  return Template.fromStack(registry);
}

function resolver(template: Template): CfnLambdaProps {
  const fns = template.findResources("AWS::Lambda::Function");
  const id = Object.keys(fns).find(
    (k) => (fns[k].Properties as CfnLambdaProps).Handler === HANDLER,
  );
  expect(id).toBeDefined();
  return fns[id!].Properties as CfnLambdaProps;
}

function statements(template: Template): Stmt[] {
  const roleRef = resolver(template).Role?.["Fn::GetAtt"]?.[0];
  return Object.values(template.findResources("AWS::IAM::Policy"))
    .filter((p) =>
      ((p.Properties as CfnPolicyProps).Roles ?? []).some(
        (r) => r.Ref === roleRef,
      ),
    )
    .flatMap(
      (p) => (p.Properties as CfnPolicyProps).PolicyDocument?.Statement ?? [],
    );
}

/** Statements whose Resource mentions the given text once serialised. */
const touching = (all: Stmt[], text: string): Stmt[] =>
  all.filter((s) => JSON.stringify(s.Resource).includes(text));

describe("registry-agent-record-resolver: deleteApp cascade wiring", () => {
  let template: Template;
  let all: Stmt[];

  beforeAll(() => {
    template = build(true);
    all = statements(template);
  });

  test("EXECUTIONS_TABLE is set for the in-flight check", () => {
    expect(resolver(template).Environment?.Variables).toHaveProperty(
      "EXECUTIONS_TABLE",
    );
  });

  test("executions: Query on the WorkflowIndex GSI and nothing else", () => {
    const stmts = touching(all, "ExecutionsTable");
    expect(stmts).toHaveLength(1);
    expect(actionsOf(stmts[0])).toEqual(["dynamodb:Query"]);
    expect(JSON.stringify(stmts[0].Resource)).toContain("/index/WorkflowIndex");
    expect(JSON.stringify(stmts[0].Resource)).not.toMatch(/index\/\*/);
  });

  test("apps table: Query (GroupIndex) and DeleteItem are granted", () => {
    const actions = touching(all, "AppsTable").flatMap(actionsOf);
    expect(actions).toEqual(
      expect.arrayContaining(["dynamodb:Query", "dynamodb:DeleteItem"]),
    );
    const resources = JSON.stringify(
      touching(all, "AppsTable").map((s) => s.Resource),
    );
    expect(resources).toContain("/index/*");
  });

  test("agents table: DeleteItem is granted for the projection row", () => {
    const actions = touching(all, "AgentConfigTable").flatMap(actionsOf);
    expect(actions).toContain("dynamodb:DeleteItem");
  });

  test("ledger: PutItem only, by the deterministic table name", () => {
    const ledger = all.filter((s) =>
      JSON.stringify(s.Resource).includes("citadel-governance-ledger-test"),
    );
    expect(ledger.length).toBeGreaterThanOrEqual(1);
    for (const s of ledger) expect(actionsOf(s)).toEqual(["dynamodb:PutItem"]);
  });

  test("without an executionsTable prop the function gets no executions access", () => {
    const bare = build(false);
    expect(resolver(bare).Environment?.Variables).not.toHaveProperty(
      "EXECUTIONS_TABLE",
    );
    expect(touching(statements(bare), "ExecutionsTable")).toHaveLength(0);
  });
});
