/**
 * CIT-557: every grant that lets a Lambda mint IAM roles is conditioned on the
 * family's permissions boundary.
 *
 * Four stacks hold such grants (BackendStack: the datastore resolver and the
 * integration resolver; ArbiterStack: credential vender and worker wrapper;
 * GatewayStack: publish handler; RegistryStack: the import resolver). The
 * integration resolver is the only function that mints citadel-int-* roles
 * (CIT-782, which reverses CIT-595's "no function mints them"), and the import
 * resolver the only one that mints citadel-imp-* roles (CIT-218). The test
 * synthesises each one and reads the real policy
 * documents, so a grant written by hand, by a helper or by a CDK `grant*`
 * call is judged by what CloudFormation receives. A second check scans the
 * CDK sources so a stack this test does not synthesise cannot add a raw grant.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as fs from "fs";
import * as path from "path";
import {
  scaffoldArbiterStubs,
  scaffoldBackendAssetDirs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs([
  "dist/lambda",
  "src/schema",
  "src/lambda/seed-admin-user",
  "src/lambda/seed-organizations",
]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";
import { BackendStack } from "../lib/backend-stack";
import { GatewayStack } from "../lib/gateway-stack";
import { RegistryStack } from "../lib/registry-stack";
import {
  BOUNDARY_ARN_ENV_VAR,
  BOUNDARY_FAMILIES,
  BOUNDARY_ROLE_PREFIX,
  BOUNDARY_TAMPERING_ACTIONS,
  ROLE_MINTING_ACTIONS,
  boundaryPolicyArn,
  boundaryPolicyName,
  type BoundaryFamily,
} from "../src/utils/permissions-boundary";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const ENVIRONMENT = "test";

interface CfnStatement {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
}

interface CfnResource {
  Type: string;
  Properties?: {
    PolicyName?: string;
    Handler?: string;
    Environment?: { Variables?: Record<string, unknown> };
    PolicyDocument?: { Statement?: CfnStatement[] };
    Policies?: Array<{ PolicyDocument?: { Statement?: CfnStatement[] } }>;
    ManagedPolicyName?: string;
  };
}

interface Synthesised {
  readonly label: string;
  readonly template: Template;
}

function actionsOf(stmt: CfnStatement): string[] {
  const a = stmt.Action;
  return a === undefined ? [] : Array.isArray(a) ? a : [a];
}

function resourcesOf(stmt: CfnStatement): string[] {
  const r = stmt.Resource;
  if (typeof r === "string") return [r];
  if (Array.isArray(r)) {
    return r.filter((x): x is string => typeof x === "string");
  }
  return [];
}

function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*/g, ".*")}$`, "i").test(value);
}

/** Every IAM policy statement in a stack: standalone policies and inline role policies. */
function allStatements(template: Template): CfnStatement[] {
  const resources = template.toJSON().Resources as Record<string, CfnResource>;
  const out: CfnStatement[] = [];
  for (const r of Object.values(resources)) {
    if (r.Type === "AWS::IAM::Policy" || r.Type === "AWS::IAM::ManagedPolicy") {
      out.push(...(r.Properties?.PolicyDocument?.Statement ?? []));
    }
    if (r.Type === "AWS::IAM::Role") {
      for (const p of r.Properties?.Policies ?? []) {
        out.push(...(p.PolicyDocument?.Statement ?? []));
      }
    }
  }
  return out;
}

/**
 * Every statement with the logical id of the policy resource that holds it, so
 * a test can say which function a grant belongs to.
 */
function allStatementsWithOwner(
  template: Template,
): Array<{ owner: string; statement: CfnStatement }> {
  const resources = template.toJSON().Resources as Record<string, CfnResource>;
  const out: Array<{ owner: string; statement: CfnStatement }> = [];
  for (const [owner, r] of Object.entries(resources)) {
    if (r.Type === "AWS::IAM::Policy" || r.Type === "AWS::IAM::ManagedPolicy") {
      for (const statement of r.Properties?.PolicyDocument?.Statement ?? []) {
        out.push({ owner, statement });
      }
    }
  }
  return out;
}

const INTEGRATION_RESOLVER_POLICY =
  "IntegrationResolverFunctionServiceRoleDefaultPolicy";
const GATEWAY_REGISTRATION_POLICY =
  "GatewayRegistrationHandlerServiceRoleDefaultPolicy";
const IMPORT_RESOLVER_POLICY =
  "AgentImportResolverFunctionServiceRoleDefaultPolicy";
const AGENT_CONFIG_RESOLVER_POLICY =
  "AgentConfigResolverFunctionServiceRoleDefaultPolicy";

/** An Allow statement that creates a role or writes a role's policy. */
function isMintingStatement(stmt: CfnStatement): boolean {
  if (stmt.Effect !== "Allow") return false;
  return actionsOf(stmt).some(
    (a) =>
      a === "*" ||
      ROLE_MINTING_ACTIONS.some((minting) => globMatches(a, minting)),
  );
}

function familyOfResource(resource: string): BoundaryFamily | undefined {
  return BOUNDARY_FAMILIES.find((family) =>
    resource.endsWith(`:role/${BOUNDARY_ROLE_PREFIX[family]}*`),
  );
}

function createBackendStack(): Synthesised {
  const app = new cdk.App();
  const stack = new BackendStack(app, "GuardBackendStack", {
    environment: ENVIRONMENT,
    env: { account: ACCOUNT, region: REGION },
  });
  return { label: "BackendStack", template: Template.fromStack(stack) };
}

function createArbiterStack(): Synthesised {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const host = new cdk.Stack(app, "GuardArbiterHost", {
    env: { account: ACCOUNT, region: REGION },
  });
  const agentEventBus = new events.EventBus(host, "AgentEventBus", {
    eventBusName: "citadel-agents-test",
  });
  const mkTable = (id: string, name: string, pk: string) =>
    new dynamodb.Table(host, id, {
      tableName: name,
      partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  const appSyncApi = new appsync.GraphqlApi(host, "MockApi", {
    name: "mock-api",
    schema: appsync.SchemaFile.fromAsset(
      path.resolve(__dirname, "../src/schema/schema.graphql"),
    ),
  });
  const stack = new ArbiterStack(app, "GuardArbiterStack", {
    environment: ENVIRONMENT,
    env: { account: ACCOUNT, region: REGION },
    agentEventBus,
    agentConfigTable: mkTable(
      "AgentConfigTable",
      "citadel-agents-test",
      "agentId",
    ),
    codeBucket: new Bucket(host, "CodeBucket", {
      bucketName: "citadel-code-test",
    }),
    workflowsTable: mkTable(
      "WorkflowsTable",
      "citadel-workflows-test",
      "workflowId",
    ),
    executionsTable: mkTable(
      "ExecutionsTable",
      "citadel-executions-test",
      "executionId",
    ),
    fanoutFunction: new lambda.Function(host, "FanoutFunction", {
      runtime: lambda.Runtime.NODEJS_26_X,
      handler: "workflow-progress-fanout.handler",
      code: lambda.Code.fromAsset("dist/lambda"),
      timeout: cdk.Duration.seconds(30),
    }),
    appSyncEndpoint: appSyncApi.graphqlUrl,
    executionSpecificationsTable: mkTable(
      "ExecutionSpecificationsTable",
      "citadel-execution-specifications-test",
      "specId",
    ),
  });
  return { label: "ArbiterStack", template: Template.fromStack(stack) };
}

function createGatewayStack(): Synthesised {
  const app = new cdk.App();
  const host = new cdk.Stack(app, "GuardGatewayHost", {
    env: { account: ACCOUNT, region: REGION },
  });
  const mkTable = (id: string, name: string, pk: string) =>
    new dynamodb.Table(host, id, {
      tableName: name,
      partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  const stack = new GatewayStack(app, "GuardGatewayStack", {
    env: { account: ACCOUNT, region: REGION },
    environment: ENVIRONMENT,
    appsTable: mkTable("AppsTable", "citadel-apps-test", "appId"),
    eventBus: new events.EventBus(host, "EventBus", {
      eventBusName: "citadel-agents-test",
    }),
    idempotencyTable: mkTable(
      "IdempotencyTable",
      "citadel-idempotency-test",
      "eventId",
    ),
    agentConfigTable: mkTable(
      "AgentConfigTable",
      "citadel-agents-test",
      "agentId",
    ),
    organisationTable: mkTable(
      "OrganisationTable",
      "citadel-organisations-test",
      "orgId",
    ),
    projectsTable: mkTable("ProjectsTable", "citadel-projects-test", "id"),
  });
  return { label: "GatewayStack", template: Template.fromStack(stack) };
}

function createRegistryStack(): Synthesised {
  const app = new cdk.App();
  const host = new cdk.Stack(app, "GuardRegistryHost", {
    env: { account: ACCOUNT, region: REGION },
  });
  const mkTable = (id: string, name: string) =>
    new dynamodb.Table(host, id, {
      tableName: name,
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  const stack = new RegistryStack(app, "GuardRegistryStack", {
    environment: ENVIRONMENT,
    env: { account: ACCOUNT, region: REGION },
    appSyncApi: new appsync.GraphqlApi(host, "MockApi", {
      name: "mock-api",
      schema: appsync.SchemaFile.fromAsset(
        path.resolve(__dirname, "../src/schema/schema.graphql"),
      ),
    }),
    agentEventBus: new events.EventBus(host, "AgentEventBus", {
      eventBusName: "citadel-agents-test",
    }),
    appsTable: mkTable("AppsTable", "citadel-apps-test"),
    workflowsTable: mkTable("WorkflowsTable", "citadel-workflows-test"),
    agentConfigTable: mkTable("AgentConfigTable", "citadel-agent-config-test"),
    modelCatalogTable: mkTable(
      "ModelCatalogTable",
      "citadel-model-catalog-test",
    ),
    idempotencyTable: mkTable("IdempotencyTable", "citadel-idempotency-test"),
    userPool: new cognito.UserPool(host, "UserPool"),
    adrsTable: mkTable("AdrsTable", "citadel-adrs-test"),
    organisationTable: mkTable(
      "OrganisationTable",
      "citadel-organisations-test",
    ),
    projectsTable: mkTable("ProjectsTable", "citadel-projects-test"),
    userOrgMembershipTable: mkTable(
      "UserOrgMembershipTable",
      "citadel-user-org-membership-test",
    ),
  });
  return { label: "RegistryStack", template: Template.fromStack(stack) };
}

function createAllStacks(): Synthesised[] {
  return [
    createBackendStack(),
    createArbiterStack(),
    createGatewayStack(),
    createRegistryStack(),
  ];
}

describe("CIT-557 role-minting grants carry the permissions boundary condition", () => {
  let stacks: Synthesised[];

  beforeAll(() => {
    stacks = createAllStacks();
  });

  test("the four stacks hold role-minting grants for the agent, datastore, integration and import families", () => {
    const families = new Set<BoundaryFamily>();
    let count = 0;
    for (const { template } of stacks) {
      for (const stmt of allStatements(template).filter(isMintingStatement)) {
        count += 1;
        for (const r of resourcesOf(stmt)) {
          const f = familyOfResource(r);
          if (f) families.add(f);
        }
      }
    }
    // vender, worker wrapper, publish handler, datastore resolver,
    // integration resolver, import resolver
    expect(count).toBeGreaterThanOrEqual(6);
    // The integration resolver mints citadel-int-* roles for AWS_LAMBDA
    // integrations that name a capability broker (CIT-782).
    // The import resolver mints citadel-imp-* roles for the approved
    // platform-account imports (CIT-218).
    expect([...families].sort()).toEqual([
      "agent",
      "datastore",
      "import",
      "integration",
    ]);
  });

  test("only the integration resolver holds an allow on role creation or role policy writes for citadel-int-* roles", () => {
    const owners: string[] = [];
    for (const { template } of stacks) {
      for (const { owner, statement } of allStatementsWithOwner(template)) {
        if (
          isMintingStatement(statement) &&
          resourcesOf(statement).some(
            (r) => familyOfResource(r) === "integration",
          )
        ) {
          owners.push(owner);
        }
      }
    }
    expect(owners).toHaveLength(1);
    expect(owners[0]).toContain(INTEGRATION_RESOLVER_POLICY);
  });

  test("the integration resolver may mint only citadel-int-* roles, under the integration boundary", () => {
    const backend = stacks.find((s) => s.label === "BackendStack")!;
    const minting = allStatementsWithOwner(backend.template).filter(
      ({ owner, statement }) =>
        owner.includes(INTEGRATION_RESOLVER_POLICY) &&
        isMintingStatement(statement),
    );
    expect(minting).toHaveLength(1);
    const { statement } = minting[0];
    expect(actionsOf(statement).sort()).toEqual([
      "iam:CreateRole",
      "iam:PutRolePolicy",
    ]);
    expect(resourcesOf(statement)).toEqual([
      `arn:aws:iam::${ACCOUNT}:role/citadel-int-*`,
    ]);
    expect(statement.Condition?.StringEquals?.["iam:PermissionsBoundary"]).toBe(
      boundaryPolicyArn("integration", ACCOUNT, ENVIRONMENT),
    );
  });

  test("the integration resolver allows no other IAM action than minting and the management of citadel-int-* roles", () => {
    const backend = stacks.find((s) => s.label === "BackendStack")!;
    const iamActions = new Map<string, string[]>();
    for (const { owner, statement } of allStatementsWithOwner(
      backend.template,
    )) {
      if (!owner.includes(INTEGRATION_RESOLVER_POLICY)) continue;
      if (statement.Effect !== "Allow") continue;
      for (const a of actionsOf(statement).filter((x) =>
        x.startsWith("iam:"),
      )) {
        iamActions.set(a, [
          ...(iamActions.get(a) ?? []),
          ...resourcesOf(statement),
        ]);
      }
    }
    expect([...iamActions.keys()].sort()).toEqual([
      "iam:CreateRole",
      "iam:DeleteRole",
      "iam:DeleteRolePolicy",
      "iam:GetRole",
      "iam:PutRolePolicy",
      "iam:TagRole",
    ]);
    for (const resources of iamActions.values()) {
      expect([...new Set(resources)]).toEqual([
        `arn:aws:iam::${ACCOUNT}:role/citadel-int-*`,
      ]);
    }
  });

  test("only the import resolver holds an allow on role creation or role policy writes for citadel-imp-* roles", () => {
    const owners: string[] = [];
    for (const { template } of stacks) {
      for (const { owner, statement } of allStatementsWithOwner(template)) {
        if (
          isMintingStatement(statement) &&
          resourcesOf(statement).some((r) => familyOfResource(r) === "import")
        ) {
          owners.push(owner);
        }
      }
    }
    expect(owners).toHaveLength(1);
    expect(owners[0]).toContain(IMPORT_RESOLVER_POLICY);
  });

  test("the import resolver may mint only citadel-imp-* roles, under the import boundary", () => {
    const registry = stacks.find((s) => s.label === "RegistryStack")!;
    const minting = allStatementsWithOwner(registry.template).filter(
      ({ owner, statement }) =>
        owner.includes(IMPORT_RESOLVER_POLICY) && isMintingStatement(statement),
    );
    expect(minting).toHaveLength(1);
    const { statement } = minting[0];
    expect(actionsOf(statement).sort()).toEqual([
      "iam:CreateRole",
      "iam:PutRolePolicy",
    ]);
    expect(resourcesOf(statement)).toEqual([
      `arn:aws:iam::${ACCOUNT}:role/citadel-imp-*`,
    ]);
    expect(statement.Condition?.StringEquals?.["iam:PermissionsBoundary"]).toBe(
      boundaryPolicyArn("import", ACCOUNT, ENVIRONMENT),
    );
  });

  test("the import resolver allows no other IAM action than minting and the management of citadel-imp-* roles", () => {
    const registry = stacks.find((s) => s.label === "RegistryStack")!;
    const iamActions = new Map<string, string[]>();
    for (const { owner, statement } of allStatementsWithOwner(
      registry.template,
    )) {
      if (!owner.includes(IMPORT_RESOLVER_POLICY)) continue;
      if (statement.Effect !== "Allow") continue;
      for (const a of actionsOf(statement).filter((x) =>
        x.startsWith("iam:"),
      )) {
        iamActions.set(a, [
          ...(iamActions.get(a) ?? []),
          ...resourcesOf(statement),
        ]);
      }
    }
    expect([...iamActions.keys()].sort()).toEqual([
      "iam:CreateRole",
      "iam:DeleteRole",
      "iam:DeleteRolePolicy",
      "iam:GetRole",
      "iam:PutRolePolicy",
      "iam:TagRole",
    ]);
    for (const resources of iamActions.values()) {
      expect([...new Set(resources)]).toEqual([
        `arn:aws:iam::${ACCOUNT}:role/citadel-imp-*`,
      ]);
    }
  });

  test("the agent configuration resolver can delete citadel-imp-* roles and cannot create or change one", () => {
    const backend = stacks.find((s) => s.label === "BackendStack")!;
    const iamWrites = allStatementsWithOwner(backend.template).filter(
      ({ owner, statement }) =>
        owner.includes(AGENT_CONFIG_RESOLVER_POLICY) &&
        statement.Effect === "Allow" &&
        actionsOf(statement).some(
          (a) => a.startsWith("iam:") && !/^iam:(Get|List)/.test(a),
        ),
    );
    expect(iamWrites).toHaveLength(1);
    const { statement } = iamWrites[0];
    expect(actionsOf(statement).sort()).toEqual([
      "iam:DeleteRole",
      "iam:DeleteRolePolicy",
    ]);
    expect(resourcesOf(statement)).toEqual([
      `arn:aws:iam::${ACCOUNT}:role/citadel-imp-*`,
    ]);
    expect(isMintingStatement(statement)).toBe(false);
  });

  test("the message handler holds no IAM action at all", () => {
    const backend = stacks.find((s) => s.label === "BackendStack")!;
    const iamActions = allStatementsWithOwner(backend.template)
      .filter(({ owner }) =>
        owner.includes("AgentMessageHandlerFunctionServiceRoleDefaultPolicy"),
      )
      .flatMap(({ statement }) => actionsOf(statement))
      .filter((a) => a.startsWith("iam:"));
    expect(iamActions).toEqual([]);
  });

  test("the gateway registration handler can delete citadel-int-* roles and cannot create or change one", () => {
    const backend = stacks.find((s) => s.label === "BackendStack")!;
    const iamStatements = allStatementsWithOwner(backend.template).filter(
      ({ owner, statement }) =>
        owner.includes(GATEWAY_REGISTRATION_POLICY) &&
        actionsOf(statement).some((a) => a.startsWith("iam:")),
    );
    expect(iamStatements).toHaveLength(1);
    const { statement } = iamStatements[0];
    expect(statement.Effect).toBe("Allow");
    expect(actionsOf(statement).sort()).toEqual([
      "iam:DeleteRole",
      "iam:DeleteRolePolicy",
    ]);
    expect(resourcesOf(statement)).toEqual([
      `arn:aws:iam::${ACCOUNT}:role/citadel-int-*`,
    ]);
    expect(isMintingStatement(statement)).toBe(false);
  });

  test("every minting statement names one family's roles and requires that family's boundary", () => {
    const failures: string[] = [];
    for (const { label, template } of stacks) {
      for (const stmt of allStatements(template).filter(isMintingStatement)) {
        const resources = resourcesOf(stmt);
        const families = resources.map(familyOfResource);
        const family = families[0];
        if (
          resources.length !== 1 ||
          family === undefined ||
          families.some((f) => f !== family)
        ) {
          failures.push(
            `${label}: minting statement is not scoped to exactly one family's roles: ${JSON.stringify(resources)}`,
          );
          continue;
        }
        const expected = boundaryPolicyArn(family, ACCOUNT, ENVIRONMENT);
        const condition =
          stmt.Condition?.StringEquals?.["iam:PermissionsBoundary"];
        if (condition !== expected) {
          failures.push(
            `${label}: ${actionsOf(stmt).join(",")} on ${resources[0]} requires boundary ${JSON.stringify(condition)}, expected ${expected}`,
          );
        }
      }
    }
    expect(failures).toEqual([]);
  });

  test("a minting statement carries no condition other than the boundary equality", () => {
    for (const { template } of stacks) {
      for (const stmt of allStatements(template).filter(isMintingStatement)) {
        expect(Object.keys(stmt.Condition ?? {})).toEqual(["StringEquals"]);
        expect(Object.keys(stmt.Condition?.StringEquals ?? {})).toEqual([
          "iam:PermissionsBoundary",
        ]);
      }
    }
  });

  test("no statement allows changing or removing a role's boundary", () => {
    for (const { template } of stacks) {
      const offenders = allStatements(template).filter(
        (s) =>
          s.Effect === "Allow" &&
          actionsOf(s).some(
            (a) =>
              a === "*" ||
              BOUNDARY_TAMPERING_ACTIONS.some((t) => globMatches(a, t)),
          ),
      );
      expect(offenders).toEqual([]);
    }
  });

  test("a stack that holds a minting grant also denies boundary tampering", () => {
    for (const { label, template } of stacks) {
      const statements = allStatements(template);
      if (!statements.some(isMintingStatement)) continue;
      const deny = statements.find(
        (s) =>
          s.Effect === "Deny" &&
          BOUNDARY_TAMPERING_ACTIONS.every((t) => actionsOf(s).includes(t)),
      );
      expect({ label, denied: deny !== undefined }).toEqual({
        label,
        denied: true,
      });
    }
  });

  test("the backend stack creates one managed boundary policy per family", () => {
    const backend = stacks.find((s) => s.label === "BackendStack")!;
    const resources = backend.template.toJSON().Resources as Record<
      string,
      CfnResource
    >;
    const names = Object.values(resources)
      .filter((r) => r.Type === "AWS::IAM::ManagedPolicy")
      .map((r) => r.Properties?.ManagedPolicyName)
      .filter((n): n is string => typeof n === "string");
    for (const family of BOUNDARY_FAMILIES) {
      expect(names).toContain(boundaryPolicyName(family, ENVIRONMENT));
    }
  });
});

describe("CIT-557 functions that mint roles are told their boundary ARN", () => {
  // Every function whose code calls PolicyManager.ensureRole, or creates a
  // role itself, with the families it mints. The Python worker wrapper also
  // holds an agent grant but never mints a role (it asks the credential
  // vender), so it is not listed.
  const minters: Array<[string, string, BoundaryFamily[]]> = [
    ["BackendStack", "datastore-resolver.handler", ["datastore"]],
    ["BackendStack", "integration-resolver.handler", ["integration"]],
    ["RegistryStack", "agent-import-resolver.handler", ["import"]],
    ["ArbiterStack", "agent-credential-vender.handler", ["agent"]],
    ["GatewayStack", "app-publish-handler.handler", ["agent"]],
  ];
  let stacks: Synthesised[];

  beforeAll(() => {
    stacks = createAllStacks();
  });

  test.each(minters)(
    "%s: %s carries the boundary ARN of each family it mints",
    (label, handler, families) => {
      const template = stacks.find((s) => s.label === label)!.template;
      const functions = Object.values(
        template.toJSON().Resources as Record<string, CfnResource>,
      ).filter(
        (r) =>
          r.Type === "AWS::Lambda::Function" &&
          r.Properties?.Handler === handler,
      );
      expect(functions).toHaveLength(1);
      const variables = functions[0].Properties?.Environment?.Variables ?? {};
      for (const family of families) {
        expect(variables[BOUNDARY_ARN_ENV_VAR[family]]).toBe(
          boundaryPolicyArn(family, ACCOUNT, ENVIRONMENT),
        );
      }
    },
  );

  test("no function is told the boundary of a family it does not mint", () => {
    const wanted = new Map<string, BoundaryFamily[]>(
      minters.map(([label, handler, families]) => [
        `${label}:${handler}`,
        families,
      ]),
    );
    for (const { label, template } of stacks) {
      for (const r of Object.values(
        template.toJSON().Resources as Record<string, CfnResource>,
      )) {
        if (r.Type !== "AWS::Lambda::Function") continue;
        const variables = r.Properties?.Environment?.Variables ?? {};
        const told = BOUNDARY_FAMILIES.filter(
          (f) => BOUNDARY_ARN_ENV_VAR[f] in variables,
        );
        const allowed = wanted.get(`${label}:${r.Properties?.Handler}`) ?? [];
        expect(told.filter((f) => !allowed.includes(f))).toEqual([]);
      }
    }
  });
});

describe("CIT-557 no CDK source holds a raw role-minting grant", () => {
  const libDir = path.resolve(__dirname, "../lib");
  const allowed = new Set(["permissions-boundaries.ts"]);

  function sources(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__tests__" || entry.name === "python-build-image") {
          continue;
        }
        out.push(...sources(full));
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        out.push(full);
      }
    }
    return out;
  }

  test("only lib/permissions-boundaries.ts names a role-minting action", () => {
    const offenders: string[] = [];
    const mintingLiteral = new RegExp(
      `["'\`](${ROLE_MINTING_ACTIONS.concat([
        "iam:*",
        "iam:Create*",
        "iam:Put*",
        "iam:Attach*",
      ])
        .map((a) => a.replace(/[\\*]/g, "\\$&"))
        .join("|")})["'\`]`,
    );
    for (const file of sources(libDir)) {
      if (allowed.has(path.basename(file))) continue;
      const text = fs.readFileSync(file, "utf8");
      if (mintingLiteral.test(text))
        offenders.push(path.relative(libDir, file));
    }
    expect(offenders).toEqual([]);
  });
});
