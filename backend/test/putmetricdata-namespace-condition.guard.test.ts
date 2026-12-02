/**
 * PutMetricData namespace-condition guard (CIT-500).
 *
 * `cloudwatch:PutMetricData` has no resource-level scoping, so every grant has
 * `Resource: "*"`. The only way to narrow it is a `cloudwatch:namespace`
 * condition. This guard synthesizes the stacks wired as `bin/app.ts` wires
 * them and fails when any Allow statement that can grant PutMetricData has no
 * non-empty, non-wildcard `cloudwatch:namespace` condition.
 *
 * It also pins the exact namespace set of the four resolver roles that were
 * the last unconditioned grants (ToolConfigResolver, AgentConfigResolver,
 * WorkflowProgressFanout, ExecutionResolver). Each set is what the handler
 * emits through the CloudWatch API (`PutMetricDataCommand`), including the
 * shared `requireCallerOrg` helper in `utils/auth-event.ts`. EMF log lines
 * (`utils/emf.ts`, `emitUrlRefused`) need no IAM and are not part of the set.
 *
 * ProjectsStack and FrontendStack are not synthesized here: a source scan
 * asserts that no file in `lib/` outside the synthesized stacks names the
 * action, so adding one to either stack fails the test until it is covered.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as path from "path";
import {
  scaffoldArbiterStubs,
  scaffoldBackendAssetDirs,
  scaffoldServiceDockerfiles,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs([
  "dist/lambda",
  "src/schema",
  "src/lambda/cognito-secret-handler",
  "src/lambda/seed-admin-user",
  "src/lambda/seed-organizations",
]);
scaffoldServiceDockerfiles();
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";
import { BackendStack } from "../lib/backend-stack";
import { GatewayStack } from "../lib/gateway-stack";
import { GovernanceStack } from "../lib/governance-stack";
import { RegistryStack } from "../lib/registry-stack";
import { ServicesStack } from "../lib/services-stack";
import { TelemetryStack } from "../lib/telemetry-stack";

jest.setTimeout(240000);

const ENV = { account: "123456789012", region: "us-east-1" };

type StackKey =
  | "backend"
  | "registry"
  | "services"
  | "governance"
  | "gateway"
  | "telemetry"
  | "arbiter";

/** lib/ file that defines each synthesized stack. */
const STACK_SOURCE: Record<StackKey, string> = {
  backend: "backend-stack.ts",
  registry: "registry-stack.ts",
  services: "services-stack.ts",
  governance: "governance-stack.ts",
  gateway: "gateway-stack.ts",
  telemetry: "telemetry-stack.ts",
  arbiter: "arbiter-stack.ts",
};

function synthAllStacks(): Record<StackKey, Template> {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const environment = "test";
  const stackProps = { env: ENV, environment };

  const backend = new BackendStack(app, "GuardPmdBackend", stackProps);

  const registry = new RegistryStack(app, "GuardPmdRegistry", {
    ...stackProps,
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
  });

  const workerWrapperFunctionArn = `arn:aws:lambda:${ENV.region}:${ENV.account}:function:citadel-worker-wrapper-${environment}`;
  const services = new ServicesStack(app, "GuardPmdServices", {
    ...stackProps,
    agentEventBus: backend.agentEventBus,
    documentBucket: backend.documentBucket,
    appSyncApiArn: backend.appSyncApi.arn,
    appSyncApiId: backend.appSyncApi.apiId,
    appSyncGraphqlUrl: backend.appSyncApi.graphqlUrl,
    userPoolId: backend.userPool.userPoolId,
    userPoolArn: backend.userPool.userPoolArn,
    userOrgMembershipTable: backend.userOrgMembershipTable,
    workerWrapperFunctionArn,
  });

  const governance = new GovernanceStack(app, "GuardPmdGovernance", {
    ...stackProps,
    appSyncApi: backend.appSyncApi,
    agentEventBus: backend.agentEventBus,
    accessLogsBucket: backend.accessLogsBucket,
    adrsTable: backend.adrsTable,
    adrReopenAttemptsTable: backend.adrReopenAttemptsTable,
    executionSpecificationsTable: backend.executionSpecificationsTable,
    interrogationRoundsTable: backend.interrogationRoundsTable,
    agentDesignAssessmentsTable: backend.agentDesignAssessmentsTable,
    programReviewsTable: backend.programReviewsTable,
    projectsTable: backend.projectsTable,
    evalSuitesTable: backend.evalSuitesTable,
    evalCasesTable: backend.evalCasesTable,
    evalRunsTable: backend.evalRunsTable,
    evalRunCaseResultsTable: backend.evalRunCaseResultsTable,
    evalBaselinesTable: backend.evalBaselinesTable,
    evalComparisonsTable: backend.evalComparisonsTable,
    evalComparisonConfigTable: backend.evalComparisonConfigTable,
    executionsTable: backend.executionsTable,
    conversationsTable: backend.conversationsTable,
    agentReleasesTable: backend.agentReleasesTable,
    agentReleaseWriterRole: backend.agentReleaseWriterRole,
    agentConfigTable: backend.agentConfigTable,
    environmentReleasePointersTable: backend.environmentReleasePointersTable,
    environmentReleasePointerWriterRole:
      backend.environmentReleasePointerWriterRole,
    promotionPolicyConfigTable: backend.promotionPolicyConfigTable,
    promotionPolicyConfigWriterRole: backend.promotionPolicyConfigWriterRole,
    userOrgMembershipTable: backend.userOrgMembershipTable,
    alarmTopic: backend.alarmTopic,
    governanceUiBaseUrl: undefined,
  });

  const arbiter = new ArbiterStack(app, "GuardPmdArbiter", {
    ...stackProps,
    agentEventBus: backend.agentEventBus,
    agentConfigTable: backend.agentConfigTable,
    codeBucket: backend.codeBucket,
    workflowsTable: backend.workflowsTable,
    executionsTable: backend.executionsTable,
    fanoutFunction: backend.workflowProgressFanoutFunction,
    appSyncEndpoint: backend.appSyncApi.graphqlUrl,
    appsTable: backend.appsTable,
    executionSpecificationsTable: backend.executionSpecificationsTable,
    agentDesignAssessmentsTable: backend.agentDesignAssessmentsTable,
    dataStoresTable: backend.dataStoresTable,
    integrationsTable: backend.integrationsTable,
    appSyncApi: backend.appSyncApi,
    userPoolArn: backend.userPool.userPoolArn,
    agentReleasesTable: backend.agentReleasesTable,
    environmentReleasePointersTable: backend.environmentReleasePointersTable,
    smokeEchoLambdaFunction: services.smokeEchoLambdaFunction,
    releaseDefaultOrgId: "Default",
    alarmTopic: backend.alarmTopic,
  });

  const telemetry = new TelemetryStack(app, "GuardPmdTelemetry", {
    ...stackProps,
    agentEventBus: backend.agentEventBus,
    modelCatalogTable: backend.modelCatalogTable,
    userPool: backend.userPool,
    frontendOrigin: "https://frontend.example.test",
    executionsTable: backend.executionsTable,
    conversationsTable: backend.conversationsTable,
    projectsTable: backend.projectsTable,
    alarmTopic: backend.alarmTopic,
    appSyncApiId: backend.appSyncApi.apiId,
    workflowsTable: backend.workflowsTable,
    agentConfigTable: backend.agentConfigTable,
    executionSpecificationsTable: backend.executionSpecificationsTable,
    modelConfigTable: backend.modelConfigTable,
    governanceLedgerTable: arbiter.governanceLedgerTable,
    accessLogsBucket: backend.accessLogsBucket,
    evalCasesTable: backend.evalCasesTable,
    evalRunsTable: backend.evalRunsTable,
    evalRunCaseResultsTable: backend.evalRunCaseResultsTable,
    evalSamplingConfigTable: backend.evalSamplingConfigTable,
    evalProdSamplesTable: backend.evalProdSamplesTable,
    idempotencyTable: backend.idempotencyTable,
  });

  const gateway = new GatewayStack(app, "GuardPmdGateway", {
    ...stackProps,
    appsTable: backend.appsTable,
    eventBus: backend.agentEventBus,
    idempotencyTable: backend.idempotencyTable,
    agentConfigTable: backend.agentConfigTable,
    organisationTable: backend.organisationTable,
    projectsTable: backend.projectsTable,
  });

  return {
    backend: Template.fromStack(backend),
    registry: Template.fromStack(registry),
    services: Template.fromStack(services),
    governance: Template.fromStack(governance),
    gateway: Template.fromStack(gateway),
    telemetry: Template.fromStack(telemetry),
    arbiter: Template.fromStack(arbiter),
  };
}

// ---------------------------------------------------------------------------
// Template helpers
// ---------------------------------------------------------------------------

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const asArray = <T>(v: T | T[] | undefined): T[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];

/** True when an IAM action pattern can match cloudwatch:PutMetricData. */
function actionCoversPutMetricData(action: string): boolean {
  const escaped = action
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test("cloudwatch:putmetricdata");
}

/** Namespaces a statement is limited to; null when it has no usable condition. */
function namespaceCondition(stmt: Json): string[] | null {
  const cond = stmt.Condition as Json | undefined;
  if (!cond) return null;
  for (const op of ["StringEquals", "StringLike"]) {
    const values = cond[op]?.["cloudwatch:namespace"];
    if (values === undefined) continue;
    const list = asArray<string>(values);
    const usable =
      list.length > 0 &&
      list.every(
        (v) => typeof v === "string" && v.length > 0 && !v.includes("*"),
      );
    return usable ? list : null;
  }
  return null;
}

interface PmdStatement {
  where: string;
  statement: Json;
}

/** Allow statements granting PutMetricData in every policy of the template. */
function putMetricDataStatements(
  stack: string,
  template: Template,
): PmdStatement[] {
  const out: PmdStatement[] = [];
  const docs: Array<{ where: string; doc: Json }> = [];
  for (const [id, r] of Object.entries(
    template.findResources("AWS::IAM::Policy") as Json,
  )) {
    docs.push({ where: `${stack}/${id}`, doc: r.Properties?.PolicyDocument });
  }
  for (const [id, r] of Object.entries(
    template.findResources("AWS::IAM::ManagedPolicy") as Json,
  )) {
    docs.push({ where: `${stack}/${id}`, doc: r.Properties?.PolicyDocument });
  }
  for (const [id, r] of Object.entries(
    template.findResources("AWS::IAM::Role") as Json,
  )) {
    for (const p of asArray<Json>(r.Properties?.Policies)) {
      docs.push({ where: `${stack}/${id}`, doc: p.PolicyDocument });
    }
  }
  for (const { where, doc } of docs) {
    for (const s of asArray<Json>(doc?.Statement)) {
      if (s.Effect !== "Allow") continue;
      const covers = asArray<string>(s.Action).some(actionCoversPutMetricData);
      if (covers) out.push({ where, statement: s });
    }
  }
  return out;
}

/** Namespace sets (one per PutMetricData statement) attached to a handler's role. */
function namespacesForHandler(template: Template, handler: string): string[][] {
  const fns = template.findResources("AWS::Lambda::Function", {
    Properties: { Handler: handler },
  }) as Json;
  const roleIds = Object.values(fns).map(
    (f) => f.Properties?.Role?.["Fn::GetAtt"]?.[0] as string,
  );
  expect(roleIds.length).toBeGreaterThan(0);
  const sets: string[][] = [];
  for (const [, p] of Object.entries(
    template.findResources("AWS::IAM::Policy") as Json,
  )) {
    const attached = asArray<Json>(p.Properties?.Roles).some((r) =>
      roleIds.includes(r?.Ref),
    );
    if (!attached) continue;
    for (const s of asArray<Json>(p.Properties?.PolicyDocument?.Statement)) {
      if (s.Effect !== "Allow") continue;
      if (!asArray<string>(s.Action).some(actionCoversPutMetricData)) continue;
      sets.push(namespaceCondition(s) ?? ["<unconditioned>"]);
    }
  }
  return sets;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("helpers", () => {
  test("actionCoversPutMetricData matches exact, wildcard and service-wide actions", () => {
    expect(actionCoversPutMetricData("cloudwatch:PutMetricData")).toBe(true);
    expect(actionCoversPutMetricData("cloudwatch:Put*")).toBe(true);
    expect(actionCoversPutMetricData("cloudwatch:*")).toBe(true);
    expect(actionCoversPutMetricData("*")).toBe(true);
  });

  test("actionCoversPutMetricData rejects near-miss actions", () => {
    expect(actionCoversPutMetricData("cloudwatch:PutMetricAlarm")).toBe(false);
    expect(actionCoversPutMetricData("cloudwatch:GetMetricData")).toBe(false);
    expect(actionCoversPutMetricData("logs:PutLogEvents")).toBe(false);
  });

  test("namespaceCondition accepts a literal string and a literal list", () => {
    expect(
      namespaceCondition({
        Condition: { StringEquals: { "cloudwatch:namespace": "A/B" } },
      }),
    ).toEqual(["A/B"]);
    expect(
      namespaceCondition({
        Condition: { StringEquals: { "cloudwatch:namespace": ["A", "B"] } },
      }),
    ).toEqual(["A", "B"]);
  });

  test("namespaceCondition rejects a missing, empty, wildcard or wrong-key condition", () => {
    expect(namespaceCondition({})).toBeNull();
    expect(
      namespaceCondition({
        Condition: { StringEquals: { "cloudwatch:namespace": [] } },
      }),
    ).toBeNull();
    expect(
      namespaceCondition({
        Condition: { StringLike: { "cloudwatch:namespace": "*" } },
      }),
    ).toBeNull();
    expect(
      namespaceCondition({
        Condition: { StringEquals: { "aws:RequestedRegion": "us-east-1" } },
      }),
    ).toBeNull();
  });
});

describe("PutMetricData grants carry a cloudwatch:namespace condition", () => {
  let templates: Record<StackKey, Template>;

  beforeAll(() => {
    templates = synthAllStacks();
  });

  test("no synthesized PutMetricData statement lacks a cloudwatch:namespace condition", () => {
    const offenders: string[] = [];
    let seen = 0;
    for (const [stack, template] of Object.entries(templates)) {
      for (const { where, statement } of putMetricDataStatements(
        stack,
        template,
      )) {
        seen += 1;
        if (!namespaceCondition(statement)) offenders.push(where);
      }
    }
    expect(seen).toBeGreaterThan(10); // sanity: the scan finds the grants
    expect(offenders).toEqual([]);
  });

  test.each([
    [
      "ToolConfigResolver",
      "tool-config-resolver.handler",
      ["Citadel/Resolvers"],
    ],
    [
      "AgentConfigResolver",
      "agent-config-resolver.handler",
      ["Citadel/Resolvers"],
    ],
    [
      "WorkflowProgressFanout",
      "workflow-progress-fanout.handler",
      ["Citadel/Workflows"],
    ],
    [
      // Run counts published by publishAppsMetaReconcilerMetrics.
      "ReconcileAppsMetaScheduledFunction",
      "reconcile-apps-meta-scheduled-handler.handler",
      ["Citadel/Reconciler"],
    ],
    [
      // Own metric (NodeColdStart) + requireCallerOrg's OrgUnresolved metric.
      "ExecutionResolver",
      "execution-resolver.handler",
      ["Citadel/Resolvers", "Citadel/Workflows"],
    ],
  ])(
    "%s role is limited to exactly the namespaces its handler emits",
    (_name, handler, expected) => {
      const sets = namespacesForHandler(templates.backend, handler);
      expect(sets).toHaveLength(1);
      expect([...sets[0]].sort()).toEqual([...expected].sort());
    },
  );

  test("the action appears only in lib/ files whose stack this guard synthesizes", () => {
    const libDir = path.resolve(__dirname, "..", "lib");
    const covered = new Set(Object.values(STACK_SOURCE));
    const stray = fs
      .readdirSync(libDir)
      .filter((f) => f.endsWith(".ts") && !covered.has(f))
      .filter((f) =>
        fs
          .readFileSync(path.join(libDir, f), "utf8")
          .includes("cloudwatch:PutMetricData"),
      );
    expect(stray).toEqual([]);
  });
});
